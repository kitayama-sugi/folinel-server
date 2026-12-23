import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { redeemMembershipCode } from '../src/routes/redemption-codes/service';
import { codeHash } from '../src/routes/redemption-codes/state';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const anchor = new Date('2026-11-30T02:00:00Z');
const authorization = 'Bearer ai-test-token';
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-ai-anchor-'));
  const path = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '50000');
  await store.transaction(async (tx) => {
    await tx.insert(t.user).values({
      id: 'owner',
      name: '隔离测试',
      email: 'ai@example.test',
      emailVerified: true,
    });
    await tx.insert(t.session).values({
      id: 'session',
      userId: 'owner',
      token: 'ai-test-token',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      createdAt: anchor,
      updatedAt: anchor,
    });
    await tx.insert(t.membership).values({
      userId: 'owner',
      plan: 'pro_plus',
      expiresAt: new Date('2027-12-31T00:00:00Z'),
      createdAt: anchor,
      updatedAt: anchor,
    });
    await tx
      .insert(t.aiSubscription)
      .values({ userId: 'owner', anchorAt: anchor });
  });
});
afterEach(async () => {
  await store?.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it('Pro+兑换与重试、提前续费、过期重开维护正确周期锚点', async () => {
  const redeem = async () => {
    const code = `MEM-${randomUUID().replaceAll('-', '').toUpperCase().match(/.{8}/g)?.join('-')}`;
    await store.transaction((tx) =>
      tx.insert(t.redemptionCode).values({
        id: randomUUID(),
        batchId: randomUUID(),
        codeHash: codeHash(code),
        codeSuffix: code.slice(-4),
        plan: 'pro_plus',
        durationDays: 30,
        createdByUserId: 'owner',
      }),
    );
    const result = await redeemMembershipCode({ authorization, code }, store);
    expect(result.status).toBe('ok');
    return code;
  };
  const code = await redeem();
  expect(
    (await store.transaction((tx) => tx.select().from(t.aiSubscription)))[0]
      ?.anchorAt,
  ).toEqual(anchor);
  expect(
    await redeemMembershipCode({ authorization, code }, store),
  ).toMatchObject({ status: 'ok', data: { replayed: true } });
  await store.transaction((tx) =>
    tx.update(t.membership).set({ expiresAt: new Date(Date.now() - 1000) }),
  );
  const start = Date.now();
  await redeem();
  expect(
    (
      await store.transaction((tx) => tx.select().from(t.aiSubscription))
    )[0]?.anchorAt.getTime(),
  ).toBeGreaterThanOrEqual(start);
});
it('超管可生成／筛选Pro+码，普通用户被拒绝且不能绕过目标归属', async () => {
  const app = createApp();
  const call = (path: string, method = 'GET', body?: unknown) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
  expect(
    (
      await call('/api/v1/admin/redemption-codes', 'POST', {
        plan: 'pro_plus',
        durationDays: 60,
      })
    ).status,
  ).toBe(403);
  await store.transaction((tx) =>
    tx.update(t.user).set({ role: 'super_admin' }),
  );
  const created = await call('/api/v1/admin/redemption-codes', 'POST', {
    plan: 'pro_plus',
    durationDays: 60,
  });
  expect(created.status).toBe(201);
  const data = (await created.json()) as {
    data: { codes: { id: string; code: string }[] };
  };
  const code = data.data.codes[0];
  if (!code) throw new Error('缺少生成的码。');
  const page = await call('/api/v1/admin/redemption-codes?plan=pro_plus');
  expect(await page.json()).toMatchObject({
    data: { total: 1, codes: [{ plan: 'pro_plus', id: code.id }] },
  });
  expect(
    await (await call('/api/v1/admin/redemption-codes?plan=pro')).json(),
  ).toMatchObject({ data: { total: 0, codes: [] } });
  expect((await call(`/api/v1/admin/redemption-codes/${code.id}`)).status).toBe(
    200,
  );
  await store.transaction(async (tx) => {
    await tx.update(t.user).set({ role: 'user' });
    await tx.delete(t.membership);
    await tx.delete(t.aiSubscription);
  });
  const redeemed = await call('/api/v1/account/memberships/redeem', 'POST', {
    code: code.code,
  });
  expect(redeemed.status).toBe(200);
  expect(await redeemed.json()).toMatchObject({
    data: {
      memberships: [
        { plan: 'pro', active: false },
        { plan: 'pro_plus', active: true },
      ],
    },
  });
  expect(
    await (await call('/api/v1/account/ai/wallet?userId=other')).json(),
  ).toMatchObject({
    data: { eligible: true, giftUnits: 50000 },
  });
});
