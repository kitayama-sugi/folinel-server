import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import {
  aiPurchaseCode,
  auditEvent,
  membership,
  session,
  user,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { publicErrorResponse } from '../src/plugins/error-response';
import { adminWalletRoutes, walletRoutes } from '../src/routes/ai-wallet';
import {
  finishWalletRequestInTransaction,
  reserveWalletInTransaction,
  walletConfig,
} from '../src/routes/ai-wallet/service';

const app = new Elysia()
  .onError(({ error }) => publicErrorResponse(error))
  .use(walletRoutes)
  .use(adminWalletRoutes);
let dir: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
beforeEach(async () => {
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '500');
  dir = mkdtempSync(join(tmpdir(), 'folio-wallet-api-'));
  const path = join(dir, 'wallet.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  const expiresAt = new Date(Date.now() + 60_000);
  await store.transaction(async (tx) => {
    for (const [id, role] of [
      ['root', 'super_admin'],
      ['admin', 'admin'],
      ['reader', 'user'],
      ['other', 'user'],
      ['pro', 'user'],
    ] as const) {
      await tx.insert(user).values({
        id,
        role,
        email: `${id}@example.test`,
        name: id,
        emailVerified: true,
      });
      await tx
        .insert(session)
        .values({ id, token: `${id}-wallet-test`, userId: id, expiresAt });
      if (role === 'user')
        await tx.insert(membership).values({
          userId: id,
          plan: id === 'pro' ? 'pro' : 'pro_plus',
          expiresAt,
        });
    }
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store?.close();
  rmSync(dir, { recursive: true, force: true });
});
const call = (path: string, who: string, method = 'GET', data?: unknown) =>
  app.handle(
    new Request(`http://localhost/api/v1/${path}`, {
      method,
      headers: {
        authorization: `Bearer ${who}-wallet-test`,
        'content-type': 'application/json',
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    }),
  );

it('独立超管权限、重复发放与冲正，不改变其他账号', async () => {
  const base = 'admin/ai-wallets/reader';
  const grantBody = { points: 3, requestId: crypto.randomUUID() };
  expect((await call(base, 'admin')).status).toBe(403);
  expect(
    (await call(`${base}/grants`, 'admin', 'POST', grantBody)).status,
  ).toBe(403);
  const first = await call(`${base}/grants`, 'root', 'POST', grantBody);
  expect(first.status).toBe(200);
  const grant = (await first.json()) as {
    data: { id: string; purchasedDelta: number };
  };
  expect(grant.data.purchasedDelta).toBe(1500);
  expect(
    await (await call(`${base}/grants`, 'root', 'POST', grantBody)).json(),
  ).toEqual(grant);
  expect(
    (await call(`${base}/grants`, 'root', 'POST', { ...grantBody, points: 4 }))
      .status,
  ).toBe(409);
  const reverse = (points: number) =>
    call(`${base}/reversals`, 'root', 'POST', {
      grantId: grant.data.id,
      points,
    });
  expect((await reverse(4)).status).toBe(409);
  expect((await reverse(2)).status).toBe(200);
  expect((await reverse(2)).status).toBe(200);
  expect((await reverse(1)).status).toBe(409);
  expect(await (await call(base, 'root')).json()).toMatchObject({
    data: { wallet: { purchasedUnits: 500, giftUnits: 500, unitScale: 500 } },
  });
  expect(await (await call('account/ai/wallet', 'other')).json()).toMatchObject(
    { data: { purchasedUnits: 0, giftUnits: 500 } },
  );
  expect(await (await call('account/ai/wallet', 'pro')).json()).toMatchObject({
    data: { eligible: false, giftUnits: 0 },
  });
});

it('点数码仅首次返回原文且只能入账一次', async () => {
  const path = 'admin/ai-purchase-codes';
  const issued = await call(path, 'root', 'POST', { points: 2 });
  expect(issued.status).toBe(200);
  const {
    data: { code, id },
  } = (await issued.json()) as { data: { code: string; id: string } };
  const redeem = (who: string) =>
    call('account/ai/wallet/redeem', who, 'POST', { code });
  expect((await redeem('pro')).status).toBe(403);
  expect(await (await redeem('reader')).json()).toEqual({
    data: { codeId: id, units: 1000, replayed: false },
  });
  expect(await (await redeem('reader')).json()).toEqual({
    data: { codeId: id, units: 1000, replayed: true },
  });
  expect((await redeem('other')).status).toBe(409);
  expect((await call(`${path}/${id}/disable`, 'root', 'PATCH')).status).toBe(
    409,
  );
  const listed = await call(path, 'root');
  const list = await listed.json();
  expect(list).toMatchObject({ data: [{ id, status: 'redeemed' }] });
  const saved = await store.transaction(async (tx) => ({
    codes: await tx.select().from(aiPurchaseCode),
    audit: await tx.select().from(auditEvent),
  }));
  expect(JSON.stringify([list, saved])).not.toContain(code);
  expect(JSON.stringify(list)).not.toContain('digest');
  expect(saved.audit.map((event) => event.eventType)).toEqual([
    'ai_wallet.code_issued',
    'ai_wallet.code_redeemed',
  ]);
});

it('冲正手动补点时正确扣除已结算的购买点消费', async () => {
  const base = 'admin/ai-wallets/reader';
  const granted = await call(`${base}/grants`, 'root', 'POST', {
    points: 2,
    requestId: crypto.randomUUID(),
  });
  expect(granted.status).toBe(200);
  const {
    data: { id: grantId },
  } = (await granted.json()) as { data: { id: string } };
  // 消耗全部 500 赠点 + 500 购买点，剩余可冲正额度应仅为 1 点（500 单位）
  await store.transaction(async (tx) => {
    const now = new Date();
    const config = walletConfig();
    await reserveWalletInTransaction(
      tx,
      {
        userId: 'reader',
        idempotencyKey: 'spend-purchased',
        inputUnits: 1000,
        outputLimitUnits: 0,
        category: 'generation',
      },
      now,
      config,
    );
    await finishWalletRequestInTransaction(
      tx,
      'reader',
      'spend-purchased',
      'settle',
      0,
      now,
    );
  });
  expect(
    (
      await call(`${base}/reversals`, 'root', 'POST', {
        grantId,
        points: 2,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call(`${base}/reversals`, 'root', 'POST', {
        grantId,
        points: 1,
      })
    ).status,
  ).toBe(200);
});
