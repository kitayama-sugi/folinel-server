import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { deviceLimitFor } from '../src/auth/device-policy';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as t from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import {
  finishAiRequest,
  getOwnAiPoints,
  reserveAiPoints,
} from '../src/routes/ai-points/service';
import { redeemMembershipCode } from '../src/routes/redemption-codes/service';
import { codeHash } from '../src/routes/redemption-codes/state';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const anchor = new Date('2026-11-30T02:00:00Z');
const now = new Date('2026-12-09T02:00:00Z');
const nextMonth = new Date('2026-12-30T02:00:00Z');
const authorization = 'Bearer ai-test-token';
const options = () => ({ database: store, now });
async function balance(at = now) {
  return getOwnAiPoints(authorization, { database: store, now: at });
}
async function reserve(overrides = {}) {
  return reserveAiPoints(
    authorization,
    {
      requestId: randomUUID(),
      inputText: '测试输入',
      maxOutputCharacters: 100,
      ...overrides,
    },
    options(),
  );
}
async function finish(
  id: string,
  outcome: 'completed' | 'cancelled' | 'failed' = 'completed',
  outputText = '回答',
  at = now,
) {
  return finishAiRequest(
    { userId: 'owner', id, outcome, outputText },
    { database: store, now: at },
  );
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-ai-points-'));
  const path = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('AI_MONTHLY_POINTS', '100');
  vi.stubEnv('AI_INPUT_POINTS_PER_1000_CHARS', '2');
  vi.stubEnv('AI_OUTPUT_POINTS_PER_1000_CHARS', '3');
  await store.transaction(async (tx) => {
    await tx.insert(t.user).values({
      id: 'owner',
      name: '隔离测试',
      email: 'ai@example.test',
      emailVerified: true,
    });
    const deviceId = randomUUID();
    await tx.insert(t.loginDevice).values({
      id: deviceId,
      userId: 'owner',
      credentialHash: 'a'.repeat(64),
      createdAt: anchor,
      lastLoggedInAt: anchor,
    });
    await tx.insert(t.session).values({
      id: 'session',
      userId: 'owner',
      token: 'ai-test-token',
      deviceId,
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

describe('AI 月度点数真实 SQLite', () => {
  it('有效Pro+并发查询只发放一次，历史方案没有官方AI权益', async () => {
    const results = await Promise.all([balance(), balance(), balance()]);
    expect(new Set(results.map((v) => v.period?.id)).size).toBe(1);
    expect(results[0]?.period).toMatchObject({
      grantedUnits: 100000,
      availableUnits: 100000,
    });
    for (const plan of ['pro', 'max', 'lifetime'] as const) {
      await store.transaction(async (tx) => {
        await tx.delete(t.membership);
        await tx.insert(t.membership).values({
          userId: 'owner',
          plan,
          expiresAt:
            plan === 'lifetime' ? null : new Date('2027-01-01T00:00:00Z'),
        });
      });
      expect(await balance()).toMatchObject({ eligible: false, period: null });
      await expect(reserve()).rejects.toMatchObject({
        reason: 'membership_required',
      });
    }
  });
  it('输入与输出一起结算、释放剩余预留，保存价格快照', async () => {
    const { request } = await reserve();
    expect(request.reservedUnits).toBe(308);
    expect((await balance()).period?.reservedUnits).toBe(308);
    vi.stubEnv('AI_INPUT_POINTS_PER_1000_CHARS', '9');
    vi.stubEnv('AI_OUTPUT_POINTS_PER_1000_CHARS', '9');
    expect(await finish(request.id)).toMatchObject({
      state: 'settled',
      chargedUnits: 14,
    });
    expect((await balance()).period).toMatchObject({
      reservedUnits: 0,
      spentUnits: 14,
      availableUnits: 99986,
    });
    expect(
      await store.transaction((tx) => tx.select().from(t.aiLedger)),
    ).toHaveLength(2);
  });
  it('同请求ID并发重试只预留一次，不同输入冲突；结束回调幂等', async () => {
    const requestId = randomUUID();
    const results = await Promise.all([
      reserve({ requestId }),
      reserve({ requestId }),
    ]);
    expect(results.map((v) => v.replayed).sort()).toEqual([false, true]);
    await expect(
      reserve({ requestId, inputText: '另一个内容' }),
    ).rejects.toMatchObject({ reason: 'conflict' });
    const id = results[0]?.request.id;
    if (!id) throw new Error('缺少请求ID。');
    const result = await finish(id);
    expect(await finish(id)).toEqual(result);
    await expect(finish(id, 'failed')).rejects.toMatchObject({
      reason: 'conflict',
    });
    expect(
      await store.transaction((tx) => tx.select().from(t.aiLedger)),
    ).toHaveLength(2);
  });
  it('并发不能透支，余额不足自动缩短输出上限', async () => {
    vi.stubEnv('AI_MONTHLY_POINTS', '1');
    const results = await Promise.allSettled([
      reserve({ maxOutputCharacters: 1000 }),
      reserve({ maxOutputCharacters: 1000 }),
    ]);
    expect(results.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((v) => v.status === 'rejected')).toHaveLength(1);
    expect((await balance()).period).toMatchObject({
      reservedUnits: 998,
      availableUnits: 2,
    });
  });
  it.each([
    ['failed', '部分回答', 0],
    ['cancelled', '', 0],
    ['cancelled', '回答', 14],
  ] as const)('%s／%s 对应扣点 %i', async (outcome, text, charged) => {
    const { request } = await reserve();
    expect((await finish(request.id, outcome, text)).chargedUnits).toBe(
      charged,
    );
    expect((await balance()).period).toMatchObject({
      spentUnits: charged,
      reservedUnits: 0,
    });
  });
  it('跨月不结转，旧请求只结算到旧周期', async () => {
    const { request } = await reserve();
    const next = await balance(nextMonth);
    expect(next.period?.id).not.toBe(request.periodId);
    await finish(request.id, 'completed', '回答', nextMonth);
    expect((await balance(nextMonth)).period).toMatchObject({
      spentUnits: 0,
      reservedUnits: 0,
      availableUnits: 100000,
    });
    const old = await store.transaction((tx) =>
      tx.select().from(t.aiPeriod).where(eq(t.aiPeriod.id, request.periodId)),
    );
    expect(old[0]).toMatchObject({ spentUnits: 14, reservedUnits: 0 });
  });
  it('调月度额度不修改已有周期，下个周期使用新额度', async () => {
    await balance();
    vi.stubEnv('AI_MONTHLY_POINTS', '200');
    expect((await balance()).period?.grantedUnits).toBe(100000);
    expect((await balance(nextMonth)).period?.grantedUnits).toBe(200000);
  });
  it('会员到期拒绝新请求，但旧预留仍可完成结算', async () => {
    const { request } = await reserve();
    await store.transaction((tx) =>
      tx
        .update(t.membership)
        .set({ expiresAt: now })
        .where(eq(t.membership.userId, 'owner')),
    );
    expect(await balance()).toMatchObject({ eligible: false, period: null });
    await expect(reserve()).rejects.toMatchObject({
      reason: 'membership_required',
    });
    expect((await finish(request.id)).chargedUnits).toBe(14);
  });
  it('错误输出长度／身份不能结算其他请求', async () => {
    const { request } = await reserve({ maxOutputCharacters: 2 });
    await expect(
      finish(request.id, 'completed', '超过两字'),
    ).rejects.toMatchObject({ reason: 'invalid' });
    await expect(
      finishAiRequest(
        {
          userId: 'other',
          id: request.id,
          outcome: 'completed',
          outputText: '好',
        },
        options(),
      ),
    ).rejects.toMatchObject({ reason: 'missing' });
    expect((await balance()).period?.reservedUnits).toBe(14);
  });
  it('流水失败原子回滚余额与请求状态', async () => {
    const { request } = await reserve();
    await store.transaction((tx) =>
      tx.run(
        sql`CREATE TRIGGER fail_ai_ledger BEFORE INSERT ON ai_ledger WHEN NEW.phase = 'finish' BEGIN SELECT RAISE(ABORT, 'test'); END`,
      ),
    );
    await expect(finish(request.id)).rejects.toThrow();
    expect((await balance()).period).toMatchObject({
      reservedUnits: 308,
      spentUnits: 0,
    });
    expect(
      (await store.transaction((tx) => tx.select().from(t.aiRequest)))[0]
        ?.state,
    ).toBe('reserved');
  });
  it('真实HTTP认证、配置关闭、禁用、撤销与无写入接口', async () => {
    const app = createApp();
    const get = (
      auth = authorization,
      path = '/api/v1/account/ai-points',
      method = 'GET',
    ) =>
      app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: { authorization: auth },
        }),
      );
    expect((await get('')).status).toBe(401);
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      data: { eligible: true, unitScale: 1000 },
    });
    expect(
      (await get(authorization, '/api/v1/account/ai-points', 'POST')).status,
    ).toBe(404);
    vi.stubEnv('AI_MONTHLY_POINTS', '');
    expect((await get()).status).toBe(503);
    await store.transaction((tx) =>
      tx.update(t.user).set({ banned: true }).where(eq(t.user.id, 'owner')),
    );
    expect((await get()).status).toBe(403);
  });
  it('撤销会话或未绑定设备不能读取／消费点数', async () => {
    await store.transaction((tx) =>
      tx.update(t.session).set({ deviceId: null }),
    );
    await expect(balance()).rejects.toMatchObject({ status: 'unauthorized' });
    await expect(reserve()).rejects.toMatchObject({ status: 'unauthorized' });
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
  it('请求UUID大小写重试归一，不重复预留', async () => {
    const requestId = randomUUID();
    const first = await reserve({ requestId });
    const replay = await reserve({ requestId: requestId.toUpperCase() });
    expect(replay).toMatchObject({
      replayed: true,
      request: { id: first.request.id },
    });
  });
  it('数据库拒绝缺少终态原因、透支以及重复流水', async () => {
    const { request } = await reserve();
    await expect(
      store.transaction((tx) =>
        tx
          .update(t.aiRequest)
          .set({ state: 'released', finishedAt: now })
          .where(eq(t.aiRequest.id, request.id)),
      ),
    ).rejects.toThrow();
    await expect(
      store.transaction((tx) =>
        tx
          .update(t.aiPeriod)
          .set({ spentUnits: 100001 })
          .where(eq(t.aiPeriod.id, request.periodId)),
      ),
    ).rejects.toThrow();
    const [entry] = await store.transaction((tx) =>
      tx.select().from(t.aiLedger),
    );
    if (!entry) throw new Error('缺少流水。');
    await expect(
      store.transaction((tx) =>
        tx.insert(t.aiLedger).values({ ...entry, id: randomUUID() }),
      ),
    ).rejects.toThrow();
    expect((await balance()).period).toMatchObject({
      reservedUnits: 308,
      spentUnits: 0,
    });
  });
  it('已撤销／过期会话、未验证邮箱不能发放或预留', async () => {
    await store.transaction((tx) =>
      tx.update(t.user).set({ emailVerified: false }),
    );
    await expect(balance()).rejects.toMatchObject({ status: 'unverified' });
    await expect(reserve()).rejects.toMatchObject({ status: 'unverified' });
    await store.transaction(async (tx) => {
      await tx.update(t.user).set({ emailVerified: true });
      await tx
        .update(t.session)
        .set({ expiresAt: new Date(Date.now() - 1000) });
    });
    await expect(balance()).rejects.toMatchObject({ status: 'unauthorized' });
    expect(
      await store.transaction((tx) => tx.select().from(t.aiPeriod)),
    ).toEqual([]);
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
        await call('/api/admin/v1/redemption-codes', 'POST', {
          plan: 'pro_plus',
          durationDays: 60,
        })
      ).status,
    ).toBe(403);
    await store.transaction((tx) =>
      tx.update(t.user).set({ role: 'super_admin' }),
    );
    const created = await call('/api/admin/v1/redemption-codes', 'POST', {
      plan: 'pro_plus',
      durationDays: 60,
    });
    expect(created.status).toBe(201);
    const data = (await created.json()) as {
      data: { codes: { id: string; code: string }[] };
    };
    const code = data.data.codes[0];
    if (!code) throw new Error('缺少生成的码。');
    const page = await call('/api/admin/v1/redemption-codes?plan=pro_plus');
    expect(await page.json()).toMatchObject({
      data: { total: 1, codes: [{ plan: 'pro_plus', id: code.id }] },
    });
    expect(
      await (await call('/api/admin/v1/redemption-codes?plan=pro')).json(),
    ).toMatchObject({ data: { total: 0, codes: [] } });
    expect(
      (await call(`/api/admin/v1/redemption-codes/${code.id}`)).status,
    ).toBe(200);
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
      await (await call('/api/v1/account/ai-points?userId=other')).json(),
    ).toMatchObject({
      data: { eligible: true, period: { availableUnits: 100000 } },
    });
  });
  it('预留流水失败时连同新周期一起回滚', async () => {
    await store.transaction((tx) =>
      tx.run(
        sql`CREATE TRIGGER fail_ai_reserve BEFORE INSERT ON ai_ledger BEGIN SELECT RAISE(ABORT, 'test'); END`,
      ),
    );
    await expect(reserve()).rejects.toThrow();
    expect(
      await store.transaction((tx) => tx.select().from(t.aiPeriod)),
    ).toEqual([]);
    expect(
      await store.transaction((tx) => tx.select().from(t.aiRequest)),
    ).toEqual([]);
  });
  it('Pro+继承不限设备，过期回Free；不启用历史Max', () => {
    expect(
      deviceLimitFor(
        [{ plan: 'pro_plus', expiresAt: new Date(now.getTime() + 1) }],
        now.getTime(),
      ),
    ).toBeNull();
    expect(
      deviceLimitFor([{ plan: 'pro_plus', expiresAt: now }], now.getTime()),
    ).toBe(2);
    expect(
      deviceLimitFor(
        [{ plan: 'max', expiresAt: new Date(now.getTime() + 1) }],
        now.getTime(),
      ),
    ).toBe(2);
  });
});
