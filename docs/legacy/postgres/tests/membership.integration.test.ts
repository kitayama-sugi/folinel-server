import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  membership,
  membershipPointGrant,
  redemptionCode,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import * as access from '../src/routes/memberships/access';
import {
  codeCreationLimiter,
  redemptionLimiter,
} from '../src/routes/memberships/access';
import * as members from '../src/routes/memberships/service';
import * as codeServices from '../src/routes/redemption-codes/service';
import {
  isolatedCreateSession,
  isolatedDeviceHeaders,
} from './fixtures/login-device';

const mail = vi.hoisted(() => ({ send: vi.fn() }));
const cryptoMock = vi.hoisted(() => ({ bytes: vi.fn() }));
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  cryptoMock.bytes.mockImplementation(actual.randomBytes);
  return { ...actual, randomBytes: cryptoMock.bytes };
});
const nativeCrypto =
  await vi.importActual<typeof import('node:crypto')>('node:crypto');
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));
const testUrl = process.env.MEMBERSHIP_TEST_DATABASE_URL;
const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
let validated = false;
const usedUsers = new Set<string>();
async function fixture(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
  password?: string,
) {
  const created = (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离会员测试',
        role,
        data: { emailVerified: true },
        ...(password === undefined ? {} : { password }),
      },
    })
  ).user;
  usedUsers.add(created.id);
  const current = await isolatedCreateSession(created.id);
  if (!current) throw new Error('隔离测试会话未建立。');
  return { user: created, token: current.token, current };
}
function call(path: string, token: string, method = 'GET', body?: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
async function createCode(
  token: string,
  body: unknown = { plan: 'pro', durationDays: 30 },
) {
  const response = await call(
    '/api/admin/v1/redemption-codes',
    token,
    'POST',
    body,
  );
  expect(response.status).toBe(201);
  const result = (await response.json()) as {
    data: { batchId: string; codes: Array<{ id: string; code: string }> };
  };
  const code = result.data.codes[0];
  if (!code) throw new Error('测试兑换码未返回。');
  return { ...code, batchId: result.data.batchId };
}
async function snapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    memberships: await db
      .select()
      .from(membership)
      .orderBy(membership.userId, membership.plan),
    grants: await db
      .select()
      .from(membershipPointGrant)
      .orderBy(membershipPointGrant.id),
    codes: await db.select().from(redemptionCode).orderBy(redemptionCode.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
    verification: await db.select().from(verification).orderBy(verification.id),
  });
}
async function authSnapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    codes: await db.select().from(verification).orderBy(verification.id),
  });
}
type Profile = {
  userId: string;
  memberships: Array<{
    plan: 'pro' | 'max' | 'lifetime';
    active: boolean;
    expiresAt: string | null;
  }>;
  giftedPoints: number;
};
async function profile(token: string, path = '/api/v1/account/memberships') {
  const response = await call(path, token);
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: Profile }).data;
}
function redeem(
  token: string,
  code: string,
  extra: Record<string, unknown> = {},
) {
  return call('/api/v1/account/memberships/redeem', token, 'POST', {
    ...extra,
    code,
  });
}
function disable(token: string, codeId: string, reason = '隔离测试停用') {
  return call(
    `/api/admin/v1/redemption-codes/${codeId}/status`,
    token,
    'PATCH',
    { disabled: true, reason },
  );
}
async function failure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
}
async function pair() {
  return {
    admin: await fixture('membership-admin@example.com', 'super_admin'),
    target: await fixture('membership-target@example.com'),
  };
}
function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    pause: async () => {
      enter();
      await ready;
    },
  };
}
function pauseGrant(paused: ReturnType<typeof gate>) {
  const original = members.applyMembershipCode;
  return vi
    .spyOn(members, 'applyMembershipCode')
    .mockImplementation(async (...args) => {
      await paused.pause();
      return original(...args);
    });
}
function sqlCode(error: unknown) {
  let current = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === 'object';
    depth += 1
  ) {
    if ('code' in current && typeof current.code === 'string')
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}
async function assertUserLocked(userId: string) {
  let locked = false;
  try {
    await db.transaction((transaction) =>
      transaction
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .for('update', { noWait: true }),
    );
  } catch (error) {
    if (sqlCode(error) !== '55P03') throw new Error('会员用户锁核验失败。');
    locked = true;
  }
  expect(locked).toBe(true);
}
async function independentServer(signal: AbortSignal) {
  const child = spawn('bun', ['tests/fixtures/membership-server.ts'], {
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      SMTP_FROM: 'invalid@example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
  });
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立会员HTTP服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立会员HTTP服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('独立会员HTTP端口无效。'));
        }
      });
    });
    return {
      origin: `http://127.0.0.1:${port}`,
      stop: async () => {
        child.kill('SIGTERM');
        await closed;
      },
    };
  } catch (error) {
    child.kill('SIGTERM');
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

describe.skipIf(!testUrl)(
  '会员与兑换码（独立 PostgreSQL，禁止真实发信）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('必须明确选择会员隔离库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_membership_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      )
        throw new Error('只允许本机 folinel_membership_test_ 独立空库。');
      for (const table of [
        user,
        account,
        session,
        verification,
        auditEvent,
        membership,
        redemptionCode,
        membershipPointGrant,
      ])
        expect((await db.select().from(table).limit(1)).length).toBe(0);
      expect(
        (await db.select().from(blockedEmailDomain))
          .map(({ domain }) => domain)
          .toSorted(),
      ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
      validated = true;
    });
    beforeEach(() => {
      cryptoMock.bytes.mockReset().mockImplementation(nativeCrypto.randomBytes);
      mail.send.mockReset().mockResolvedValue(undefined);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      if (validated) {
        for (const id of usedUsers) {
          await codeCreationLimiter.delete(id);
          await redemptionLimiter.delete(id);
        }
        usedUsers.clear();
        await db.delete(membershipPointGrant);
        await db.delete(membership);
        await db.delete(redemptionCode);
        await db.delete(auditEvent);
        await db.delete(verification);
        await db.delete(user);
      }
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('无会员的本人只读查询返回三个独立方案和零赠点，不改变会话／账号', async () => {
      const target = await fixture('member-empty@example.com');
      const before = await snapshot();
      const response = await call('/api/v1/account/memberships', target.token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: {
          userId: target.user.id,
          memberships: ['pro', 'max', 'lifetime'].map((plan) => ({
            plan,
            active: false,
            expiresAt: null,
          })),
          giftedPoints: 0,
        },
      });
      expect((await snapshot()) === before).toBe(true);
    });

    it('生成限时码后本人核销，重复提交幂等且角色／密码／会话不变', async () => {
      const admin = await fixture('member-super@example.com', 'super_admin');
      const target = await fixture('member-target@example.com');
      const code = await createCode(admin.token);
      const response = await call(
        '/api/v1/account/memberships/redeem',
        target.token,
        'POST',
        { code: code.code },
      );
      expect(response.status).toBe(200);
      const before = await snapshot();
      const repeated = await call(
        '/api/v1/account/memberships/redeem',
        target.token,
        'POST',
        { code: code.code },
      );
      expect(repeated.status).toBe(200);
      expect(await repeated.json()).toMatchObject({
        data: { replayed: true, giftedPoints: 0 },
      });
      expect((await snapshot()) === before).toBe(true);
    });

    it('首次买断只赠一次点数；另一张买断码不消费，Pro／Max可继续并存', async () => {
      const admin = await fixture('life-super@example.com', 'super_admin');
      const target = await fixture('life-target@example.com');
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 1234,
      });
      const other = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 9876,
      });
      expect(
        (
          await call(
            '/api/v1/account/memberships/redeem',
            target.token,
            'POST',
            { code: code.code },
          )
        ).status,
      ).toBe(200);
      const before = await snapshot();
      const rejected = await call(
        '/api/v1/account/memberships/redeem',
        target.token,
        'POST',
        { code: other.code },
      );
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({
        error: { code: 'LIFETIME_ALREADY_OWNED' },
      });
      expect((await snapshot()) === before).toBe(true);
      const pro = await createCode(admin.token);
      expect(
        (
          await call(
            '/api/v1/account/memberships/redeem',
            target.token,
            'POST',
            { code: pro.code },
          )
        ).status,
      ).toBe(200);
      const result = await call('/api/v1/account/memberships', target.token);
      expect(await result.json()).toMatchObject({
        data: {
          giftedPoints: 1234,
          memberships: [
            { plan: 'pro', active: true },
            { plan: 'max', active: false },
            { plan: 'lifetime', active: true, expiresAt: null },
          ],
        },
      });
      expect((await db.select().from(membershipPointGrant)).length).toBe(1);
    });

    it.each(['user', 'admin', 'super_admin'] as const)(
      '三角色%s均可兑换自己的会员，不自动变角色或建新会话',
      async (role) => {
        const admin = await fixture(
          'role-code-admin@example.com',
          'super_admin',
        );
        const target = await fixture('role-code-target@example.com', role);
        const code = await createCode(admin.token);
        const before = await authSnapshot();
        const response = await redeem(target.token, code.code, {
          userId: admin.user.id,
          role: 'super_admin',
          giftPoints: 999999,
          plan: 'lifetime',
          durationDays: 999,
        });
        expect(response.status).toBe(200);
        const data = (await response.json()) as {
          data: Profile & { replayed: boolean; codeId: string };
        };
        expect(data.data.userId).toBe(target.user.id);
        expect(data.data.giftedPoints).toBe(0);
        expect(data.data.memberships.map(({ active }) => active)).toEqual([
          true,
          false,
          false,
        ]);
        expect(
          response.headers.has('set-cookie') ||
            response.headers.has('set-auth-token'),
        ).toBe(false);
        expect((await authSnapshot()) === before).toBe(true);
        expect(mail.send).not.toHaveBeenCalled();
      },
    );

    it('同类未到期从原到期时间叠加，不以第二次请求时间覆盖或丢失原时长', async () => {
      const { admin, target } = await pair();
      const first = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 30,
      });
      const second = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 5,
      });
      expect((await redeem(target.token, first.code)).status).toBe(200);
      const old = (await profile(target.token)).memberships[0]?.expiresAt;
      if (!old) throw new Error('首个会员期限缺失。');
      expect((await redeem(target.token, second.code)).status).toBe(200);
      const after = (await profile(target.token)).memberships[0]?.expiresAt;
      expect(Date.parse(after ?? '') - Date.parse(old)).toBe(5 * 86_400_000);
    });

    it('已过期会员从核销当前时刻重新开通，不继续叠在历史期限之后', async () => {
      const { admin, target } = await pair();
      const old = new Date(Date.now() - 2 * 86_400_000);
      await db.insert(membership).values({
        userId: target.user.id,
        plan: 'max',
        expiresAt: new Date(Date.now() - 60_000),
        createdAt: old,
        updatedAt: old,
      });
      const before = await snapshot();
      expect((await profile(target.token)).memberships[1]?.active).toBe(false);
      expect((await snapshot()) === before).toBe(true);
      const code = await createCode(admin.token, {
        plan: 'max',
        durationDays: 2,
      });
      const start = Date.now();
      expect((await redeem(target.token, code.code)).status).toBe(200);
      const end = Date.now();
      const expires = Date.parse(
        (await profile(target.token)).memberships[1]?.expiresAt ?? '',
      );
      expect(
        expires >= start + 2 * 86_400_000 && expires <= end + 2 * 86_400_000,
      ).toBe(true);
    });

    it('Pro／Max／Lifetime可共存，限时到期仍保留买断和一次赠点，不自动清理记录', async () => {
      const { admin, target } = await pair();
      const items = [
        await createCode(admin.token, { plan: 'lifetime', giftPoints: 200 }),
        await createCode(admin.token, { plan: 'pro', durationDays: 1 }),
        await createCode(admin.token, { plan: 'max', durationDays: 2 }),
      ];
      for (const item of items)
        expect((await redeem(target.token, item.code)).status).toBe(200);
      expect(
        (await profile(target.token)).memberships.map(({ active }) => active),
      ).toEqual([true, true, true]);
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 3 * 86_400_000);
      const after = await profile(target.token);
      expect(after.memberships.map(({ active }) => active)).toEqual([
        false,
        false,
        true,
      ]);
      expect(after.giftedPoints).toBe(200);
      expect(after.memberships[2]?.expiresAt).toBeNull();
      expect((await snapshot()) === before).toBe(true);
    });

    it('固定天数跨夏令时仍按24小时计算，不使用本地自然日', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2027-03-01T12:00:00Z'));
      const { admin, target } = await pair();
      const old = new Date('2027-03-13T12:00:00-05:00');
      const created = new Date();
      await db.insert(membership).values({
        userId: target.user.id,
        plan: 'pro',
        expiresAt: old,
        createdAt: created,
        updatedAt: created,
      });
      const code = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 1,
      });
      expect((await redeem(target.token, code.code)).status).toBe(200);
      expect(
        Date.parse(
          (await profile(target.token)).memberships[0]?.expiresAt ?? '',
        ) - old.getTime(),
      ).toBe(86_400_000);
    });

    it('完整码仅生成时返回，数据库只有哈希／末四位；列表详情无原文或哈希', async () => {
      const { admin } = await pair();
      const response = await call(
        '/api/admin/v1/redemption-codes',
        admin.token,
        'POST',
        { plan: 'lifetime', giftPoints: 1000, count: 100 },
      );
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const result = (await response.json()) as {
        data: { batchId: string; codes: Array<{ id: string; code: string }> };
      };
      expect(result.data.codes.length).toBe(100);
      expect(new Set(result.data.codes.map(({ code }) => code)).size).toBe(100);
      const stored = await db.select().from(redemptionCode);
      expect(stored.length).toBe(100);
      expect(
        result.data.codes.every(
          ({ code }) => !JSON.stringify(stored).includes(code),
        ),
      ).toBe(true);
      const listing = await call(
        `/api/admin/v1/redemption-codes?limit=100&batchId=${result.data.batchId}`,
        admin.token,
      );
      expect(listing.status).toBe(200);
      const page = (await listing.json()) as {
        data: { codes: Array<Record<string, unknown>>; total: number };
      };
      expect(page.data.total).toBe(100);
      expect(
        page.data.codes.every(
          (item) => !('code' in item) && !('codeHash' in item),
        ),
      ).toBe(true);
      const first = result.data.codes[0];
      if (!first) throw new Error('批次没有返回码。');
      const detail = await call(
        `/api/admin/v1/redemption-codes/${first.id}`,
        admin.token,
      );
      expect(detail.status).toBe(200);
      const data = (await detail.json()) as { data: Record<string, unknown> };
      expect(Object.keys(data.data).toSorted()).toEqual([
        'batchId',
        'codeSuffix',
        'createdAt',
        'createdByUserId',
        'disableReason',
        'disabledAt',
        'durationDays',
        'expiresAt',
        'giftPoints',
        'id',
        'plan',
        'redeemedAt',
        'redeemedByUserId',
        'status',
      ]);
      expect(JSON.stringify(data).includes(first.code)).toBe(false);
      expect((await db.select().from(auditEvent)).length).toBe(1);
    });

    it('核销／幂等／会员查询不改变密码凭据、其它会话或存量 OTP，也不触发发信', async () => {
      const admin = await fixture(
        'preserve-member-admin@example.com',
        'super_admin',
      );
      const target = await fixture(
        'preserve-member-target@outlook.com',
        'user',
        'Isolated-membership-test-only-2026!',
      );
      const other = await isolatedCreateSession(target.user.id);
      if (!other) throw new Error('第二条测试会话未创建。');
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(session.id, other.id));
      await db.insert(verification).values({
        id: nativeCrypto.randomUUID(),
        identifier: 'membership-test-unrelated-verification',
        value: 'isolated-fixture-not-an-otp',
        expiresAt: new Date(Date.now() - 1000),
      });
      expect((await db.select().from(account)).length).toBe(1);
      const before = await authSnapshot();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 150,
      });
      expect((await redeem(target.token, code.code)).status).toBe(200);
      expect((await redeem(target.token, code.code)).status).toBe(200);
      expect((await profile(target.token)).giftedPoints).toBe(150);
      expect(
        (
          await call(
            `/api/admin/v1/users/${target.user.id}/memberships`,
            admin.token,
          )
        ).status,
      ).toBe(200);
      expect((await authSnapshot()) === before).toBe(true);
      expect(mail.send).not.toHaveBeenCalled();
    });

    it.each([
      { plan: 'pro' as const, durationDays: 3650 },
      { plan: 'lifetime' as const, giftPoints: 1_000_000 },
    ])(
      '合法上限 $plan 可生成并核销，不把会员转换成另一方案',
      async (benefit) => {
        const { admin, target } = await pair();
        const code = await createCode(admin.token, benefit);
        expect((await redeem(target.token, code.code)).status).toBe(200);
        const result = await profile(target.token);
        expect(
          result.memberships
            .filter(({ active }) => active)
            .map(({ plan }) => plan),
        ).toEqual([benefit.plan]);
        expect(result.giftedPoints).toBe(
          'giftPoints' in benefit ? benefit.giftPoints : 0,
        );
      },
    );

    it('会员只读快照不会在并发买断提交中读到有会员却没有赠点的中间状态', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 300,
      });
      const paused = gate();
      const factory = authConfig.createTransactionAuth;
      let pauseOnce = true;
      const interception = vi
        .spyOn(authConfig, 'createTransactionAuth')
        .mockImplementation((transaction, options) => {
          const scoped = factory(transaction, options);
          const original = scoped.api.getSession;
          vi.spyOn(scoped.api, 'getSession').mockImplementation((async (
            ...args: never[]
          ) => {
            const current = await (
              original as (...args: never[]) => Promise<unknown>
            )(...args);
            if (pauseOnce) {
              pauseOnce = false;
              await paused.pause();
            }
            return current;
          }) as never);
          return scoped;
        });
      const reading = call('/api/v1/account/memberships', target.token);
      try {
        await paused.entered;
        expect((await redeem(target.token, code.code)).status).toBe(200);
        paused.release();
        const old = await reading;
        expect(old.status).toBe(200);
        expect(await old.json()).toMatchObject({
          data: {
            giftedPoints: 0,
            memberships: [
              { active: false },
              { active: false },
              { active: false },
            ],
          },
        });
        expect((await profile(target.token)).giftedPoints).toBe(300);
      } finally {
        paused.release();
        await reading;
        interception.mockRestore();
      }
    });

    it('管理前置检查通过后再降级操作者，造码事务仍重新鉴权且不消耗限流', async () => {
      const { admin } = await pair();
      const original = codeServices.createRedemptionCodes;
      const interception = vi
        .spyOn(codeServices, 'createRedemptionCodes')
        .mockImplementation(async (...args) => {
          await db
            .update(user)
            .set({ role: 'user' })
            .where(eq(user.id, admin.user.id));
          return original(...args);
        });
      try {
        await failure(
          await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
            plan: 'pro',
            durationDays: 30,
          }),
          403,
          'FORBIDDEN',
        );
        expect((await db.select().from(redemptionCode)).length).toBe(0);
        expect((await db.select().from(auditEvent)).length).toBe(0);
        expect(await codeCreationLimiter.get(admin.user.id)).toBeNull();
      } finally {
        interception.mockRestore();
      }
    });

    it('普通目标在会员服务开始前晋升管理员，普通管理员不能沿用旧目标范围', async () => {
      const actor = await fixture(
        'membership-target-recheck-admin@example.com',
        'admin',
      );
      const target = await fixture('membership-target-recheck@example.com');
      const original = members.getAdminUserMemberships;
      const interception = vi
        .spyOn(members, 'getAdminUserMemberships')
        .mockImplementation(async (...args) => {
          await db
            .update(user)
            .set({ role: 'admin' })
            .where(eq(user.id, target.user.id));
          return original(...args);
        });
      try {
        await failure(
          await call(
            `/api/admin/v1/users/${target.user.id}/memberships`,
            actor.token,
          ),
          403,
          'FORBIDDEN',
        );
        expect((await db.select().from(auditEvent)).length).toBe(0);
      } finally {
        interception.mockRestore();
      }
    });

    it('直接调用服务也不能伪造操作者 ID 或绕过只允许超管的码权限', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      const forged = {
        actorUserId: admin.user.id,
        authorization: `Bearer ${target.token}`,
      };
      expect(
        (
          await codeServices.createRedemptionCodes({
            ...forged,
            benefit: { plan: 'pro', durationDays: 30 },
          })
        ).status,
      ).toBe('forbidden');
      expect(
        (
          await codeServices.listRedemptionCodes({
            ...forged,
            limit: 20,
            offset: 0,
          })
        ).status,
      ).toBe('forbidden');
      expect(
        (await codeServices.getRedemptionCode({ ...forged, codeId: code.id }))
          .status,
      ).toBe('forbidden');
      expect(
        (
          await codeServices.disableRedemptionCode({
            ...forged,
            codeId: code.id,
            disabled: true,
            reason: '伪造内部身份',
          })
        ).status,
      ).toBe('forbidden');
      expect(
        (
          await members.getAdminUserMemberships({
            ...forged,
            targetUserId: target.user.id,
          })
        ).status,
      ).toBe('forbidden');
      expect((await snapshot()) === before).toBe(true);
    });

    it('码状态筛选／分页与total一致，过期仅动态计算，查询不修改任何表', async () => {
      const { admin, target } = await pair();
      const result = await call(
        '/api/admin/v1/redemption-codes',
        admin.token,
        'POST',
        { plan: 'pro', durationDays: 10, count: 4 },
      );
      expect(result.status).toBe(201);
      const batch = (
        (await result.json()) as {
          data: { batchId: string; codes: Array<{ id: string; code: string }> };
        }
      ).data;
      const [used, disabled, expired] = batch.codes;
      if (!used || !disabled || !expired)
        throw new Error('状态测试批次不完整。');
      expect((await redeem(target.token, used.code)).status).toBe(200);
      expect((await disable(admin.token, disabled.id)).status).toBe(200);
      await db
        .update(redemptionCode)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(redemptionCode.id, expired.id));
      const before = await snapshot();
      for (const status of ['available', 'disabled', 'expired', 'redeemed']) {
        const response = await call(
          `/api/admin/v1/redemption-codes?status=${status}&plan=pro&batchId=${batch.batchId}&limit=1`,
          admin.token,
        );
        expect(response.status).toBe(200);
        const page = (await response.json()) as {
          data: { codes: Array<{ status: string }>; total: number };
        };
        expect(page.data.total).toBe(1);
        expect(page.data.codes.map((item) => item.status)).toEqual([status]);
      }
      const empty = await call(
        `/api/admin/v1/redemption-codes?limit=1&offset=4&batchId=${batch.batchId}`,
        admin.token,
      );
      const data = (await empty.json()) as {
        data: { codes: unknown[]; total: number };
      };
      expect(data.data.codes.length).toBe(0);
      expect(data.data.total).toBe(4);
      expect((await snapshot()) === before).toBe(true);
    });

    it.each(['admin', 'user'] as const)(
      '角色%s不能通过生成／列表／详情／停用访问码，也不能借body提权',
      async (role) => {
        const { admin } = await pair();
        const code = await createCode(admin.token);
        const actor = await fixture('code-denied@example.com', role);
        const before = await snapshot();
        for (const [path, method, body] of [
          [
            '/api/admin/v1/redemption-codes',
            'POST',
            {
              plan: 'pro',
              durationDays: 30,
            },
          ],
          ['/api/admin/v1/redemption-codes', 'GET', undefined],
          [`/api/admin/v1/redemption-codes/${code.id}`, 'GET', undefined],
          [
            `/api/admin/v1/redemption-codes/${code.id}/status`,
            'PATCH',
            { disabled: true, reason: '伪造管理请求' },
          ],
        ] as const)
          await failure(
            await call(path, actor.token, method, body),
            403,
            'FORBIDDEN',
          );
        // Elysia 在 beforeHandle 鉴权前校验正文；伪造字段先被严格 schema 拒绝。
        await failure(
          await call('/api/admin/v1/redemption-codes', actor.token, 'POST', {
            plan: 'pro',
            durationDays: 30,
            role: 'super_admin',
            actorUserId: admin.user.id,
          }),
          422,
          'INVALID_REQUEST',
        );
        expect((await snapshot()) === before).toBe(true);
      },
    );

    it('管理员仅普通会员只读，超管可查看三角色及自己，不开放会员修改', async () => {
      const { admin: superUser, target } = await pair();
      const admin = await fixture('ordinary-member-admin@example.com', 'admin');
      const code = await createCode(superUser.token, {
        plan: 'lifetime',
        giftPoints: 500,
      });
      expect((await redeem(target.token, code.code)).status).toBe(200);
      const before = await snapshot();
      expect(
        (
          await profile(
            admin.token,
            `/api/admin/v1/users/${target.user.id}/memberships`,
          )
        ).giftedPoints,
      ).toBe(500);
      for (const id of [admin.user.id, superUser.user.id])
        await failure(
          await call(`/api/admin/v1/users/${id}/memberships`, admin.token),
          403,
          'FORBIDDEN',
        );
      for (const id of [admin.user.id, superUser.user.id, target.user.id])
        expect(
          (await call(`/api/admin/v1/users/${id}/memberships`, superUser.token))
            .status,
        ).toBe(200);
      await failure(
        await call('/api/admin/v1/users/unknown/memberships', admin.token),
        404,
        'USER_NOT_FOUND',
      );
      expect(
        (
          await call(
            `/api/admin/v1/users/${target.user.id}/memberships`,
            superUser.token,
            'PATCH',
            { expiresAt: null, giftedPoints: 999999 },
          )
        ).status,
      ).toBe(404);
      expect((await snapshot()) === before).toBe(true);
    });

    it.each([
      'banned',
      'unverified',
      'impersonated',
      'expired',
      'missing',
    ] as const)(
      '本人资格%s拒绝核销，码／会员／赠点不变且不消耗尝试',
      async (kind) => {
        const { admin, target } = await pair();
        const code = await createCode(admin.token, {
          plan: 'lifetime',
          giftPoints: 100,
        });
        if (kind === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, target.user.id));
        if (kind === 'unverified')
          await db
            .update(user)
            .set({ emailVerified: false })
            .where(eq(user.id, target.user.id));
        if (kind === 'impersonated')
          await db
            .update(session)
            .set({ impersonatedBy: admin.user.id })
            .where(eq(session.id, target.current.id));
        if (kind === 'expired')
          await db
            .update(session)
            .set({ expiresAt: new Date(Date.now() - 1) })
            .where(eq(session.id, target.current.id));
        const before = await snapshot();
        const response = await redeem(
          kind === 'missing' ? 'invalid-session' : target.token,
          code.code,
        );
        expect([401, 403].includes(response.status)).toBe(true);
        expect((await snapshot()) === before).toBe(true);
        expect(await redemptionLimiter.get(target.user.id)).toBeNull();
      },
    );

    it('Cookie或客户端角色不能替代有效Bearer，核销也不要求近期登录', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      const cookieOnly = await app.handle(
        new Request('http://localhost/api/v1/account/memberships/redeem', {
          method: 'POST',
          headers: {
            cookie: 'pretend-session',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ code: code.code, role: 'super_admin' }),
        }),
      );
      await failure(cookieOnly, 401, 'UNAUTHORIZED');
      expect((await snapshot()) === before).toBe(true);
      await db
        .update(session)
        .set({ createdAt: new Date(Date.now() - 86_400_000) })
        .where(eq(session.id, target.current.id));
      expect((await redeem(target.token, code.code)).status).toBe(200);
    });

    it.each(['unknown', 'disabled', 'expired', 'used_by_other'] as const)(
      '不可用码%s统一409且不泄露核销人，不修改数据',
      async (kind) => {
        const { admin, target } = await pair();
        const code = await createCode(admin.token);
        let value = code.code;
        if (kind === 'unknown')
          value = 'MEM-00000000-00000000-00000000-00000000';
        if (kind === 'disabled')
          expect((await disable(admin.token, code.id)).status).toBe(200);
        if (kind === 'expired')
          await db
            .update(redemptionCode)
            .set({ expiresAt: new Date(Date.now() - 1) })
            .where(eq(redemptionCode.id, code.id));
        if (kind === 'used_by_other')
          expect((await redeem(admin.token, code.code)).status).toBe(200);
        const before = await snapshot();
        await failure(
          await redeem(target.token, value),
          409,
          'REDEMPTION_CODE_UNAVAILABLE',
        );
        expect((await snapshot()) === before).toBe(true);
      },
    );

    it('同码本人重试在码过期后仍幂等，并返回其它续期后的当前期限而非旧快照', async () => {
      const { admin, target } = await pair();
      const first = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 10,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const second = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 5,
      });
      expect((await redeem(target.token, first.code)).status).toBe(200);
      expect((await redeem(target.token, second.code)).status).toBe(200);
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 120_000);
      const response = await redeem(target.token, first.code);
      expect(response.status).toBe(200);
      const data = (await response.json()) as {
        data: Profile & { replayed: boolean };
      };
      expect(data.data.replayed).toBe(true);
      expect(data.data.memberships[0]?.expiresAt).toBe(
        (await profile(target.token)).memberships[0]?.expiresAt,
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('小写／首尾空白码可以核销，但不能改变内码或使用哈希代替秘密', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const [record] = await db
        .select()
        .from(redemptionCode)
        .where(eq(redemptionCode.id, code.id));
      if (!record) throw new Error('码记录不存在。');
      await failure(
        await redeem(target.token, record.codeHash),
        422,
        'INVALID_REQUEST',
      );
      expect(
        (await redeem(target.token, ` ${code.code.toLowerCase()} `)).status,
      ).toBe(200);
    });

    it('重复停用幂等不改原因，已用码不可停用或恢复，会员／赠点不变', async () => {
      const { admin, target } = await pair();
      const [first, second] = [
        await createCode(admin.token),
        await createCode(admin.token, { plan: 'lifetime', giftPoints: 100 }),
      ];
      expect((await disable(admin.token, first.id, ' 首次原因 ')).status).toBe(
        200,
      );
      const before = await snapshot();
      expect((await disable(admin.token, first.id, '覆盖原因')).status).toBe(
        200,
      );
      expect((await snapshot()) === before).toBe(true);
      expect((await redeem(target.token, second.code)).status).toBe(200);
      const after = await snapshot();
      await failure(
        await disable(admin.token, second.id),
        409,
        'REDEMPTION_CODE_ALREADY_REDEEMED',
      );
      await failure(
        await call(
          `/api/admin/v1/redemption-codes/${first.id}/status`,
          admin.token,
          'PATCH',
          { disabled: false, reason: '恢复' },
        ),
        422,
        'INVALID_REQUEST',
      );
      expect((await snapshot()) === after).toBe(true);
      await failure(
        await disable(admin.token, '11111111-1111-4111-8111-111111111111'),
        404,
        'REDEMPTION_CODE_NOT_FOUND',
      );
    });

    it('旧管理Bearer角色降为普通后不能造码或查看目标会员，仍可兑换自己的会员', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      await db
        .update(user)
        .set({ role: 'user' })
        .where(eq(user.id, admin.user.id));
      const before = await snapshot();
      await failure(
        await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
          plan: 'pro',
          durationDays: 30,
        }),
        403,
        'FORBIDDEN',
      );
      await failure(
        await call(
          `/api/admin/v1/users/${target.user.id}/memberships`,
          admin.token,
        ),
        403,
        'FORBIDDEN',
      );
      expect((await snapshot()) === before).toBe(true);
      expect((await redeem(admin.token, code.code)).status).toBe(200);
    });

    it('同码不同人并发只成功一次，不超发会员或点数', async () => {
      const { admin, target } = await pair();
      const other = await fixture('race-other-member@example.com');
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 333,
      });
      const responses = await Promise.all([
        redeem(target.token, code.code),
        redeem(other.token, code.code),
      ]);
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 409,
      ]);
      expect((await db.select().from(membership)).length).toBe(1);
      expect(
        (await db.select().from(membershipPointGrant)).map(
          ({ points }) => points,
        ),
      ).toEqual([333]);
      expect(
        (await db.select().from(auditEvent))
          .map(({ eventType }) => eventType)
          .toSorted(),
      ).toEqual(['membership.redeemed', 'redemption_codes.created']);
    });

    it('同人同码并发一个首次／一个幂等，时长和点数不重复', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 777,
      });
      const responses = await Promise.all([
        redeem(target.token, code.code),
        redeem(target.token, code.code),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      const body = await Promise.all(
        responses.map(
          (response) =>
            response.json() as Promise<{ data: { replayed: boolean } }>,
        ),
      );
      expect(body.map((item) => item.data.replayed).toSorted()).toEqual([
        false,
        true,
      ]);
      expect((await profile(target.token)).giftedPoints).toBe(777);
      expect((await db.select().from(membershipPointGrant)).length).toBe(1);
      expect((await db.select().from(auditEvent)).length).toBe(2);
    });

    it('同人不同限时码并发保留全部天数，不用最后写入覆盖前一次', async () => {
      const { admin, target } = await pair();
      const first = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 10,
      });
      const second = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 20,
      });
      const start = Date.now();
      const responses = await Promise.all([
        redeem(target.token, first.code),
        redeem(target.token, second.code),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      const expires = Date.parse(
        (await profile(target.token)).memberships[0]?.expiresAt ?? '',
      );
      expect(
        expires >= start + 30 * 86_400_000 &&
          expires <= Date.now() + 30 * 86_400_000,
      ).toBe(true);
      expect(
        (await db.select().from(redemptionCode)).every((row) =>
          Boolean(row.redeemedAt),
        ),
      ).toBe(true);
    });

    it('同人不同买断码并发仅消费一张，另一张仍可发给别人，赠点只有一次', async () => {
      const { admin, target } = await pair();
      const first = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 111,
      });
      const second = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 222,
      });
      const responses = await Promise.all([
        redeem(target.token, first.code),
        redeem(target.token, second.code),
      ]);
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 409,
      ]);
      expect(
        (await db.select().from(redemptionCode)).filter((row) => row.redeemedAt)
          .length,
      ).toBe(1);
      expect((await db.select().from(membershipPointGrant)).length).toBe(1);
    });

    it('成熟创建／核销限流生效，失败也计入；非法码不消耗点数', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      for (let attempt = 0; attempt < 2; attempt += 1)
        await createCode(admin.token);
      const before = await snapshot();
      const limited = await call(
        '/api/admin/v1/redemption-codes',
        admin.token,
        'POST',
        { plan: 'pro', durationDays: 30 },
      );
      await failure(limited, 429, 'RATE_LIMITED');
      expect(Number(limited.headers.get('retry-after')) > 0).toBe(true);
      await failure(
        await redeem(target.token, 'not-a-code'),
        422,
        'INVALID_REQUEST',
      );
      expect(await redemptionLimiter.get(target.user.id)).toBeNull();
      for (let attempt = 0; attempt < 10; attempt += 1)
        await failure(
          await redeem(target.token, 'MEM-00000000-00000000-00000000-00000000'),
          409,
          'REDEMPTION_CODE_UNAVAILABLE',
        );
      const denied = await redeem(target.token, code.code);
      await failure(denied, 429, 'RATE_LIMITED');
      expect(Number(denied.headers.get('retry-after')) > 0).toBe(true);
      expect((await snapshot()) === before).toBe(true);
    });

    it.each([
      {
        label: '过去失效时间',
        benefit: {
          plan: 'pro' as const,
          durationDays: 30,
          expiresAt: '2020-01-01T00:00:00Z',
        },
      },
      {
        label: '买断带时长',
        benefit: {
          plan: 'lifetime' as const,
          giftPoints: 100,
          durationDays: 30,
        },
      },
      {
        label: 'Pro带赠点',
        benefit: { plan: 'pro' as const, durationDays: 30, giftPoints: 100 },
      },
      { label: '缺少时长', benefit: { plan: 'max' as const } },
    ])('$label 服务内拒绝，不生成数据或消耗创建限流', async ({ benefit }) => {
      const { admin } = await pair();
      const before = await snapshot();
      const result = await codeServices.createRedemptionCodes({
        actorUserId: admin.user.id,
        authorization: `Bearer ${admin.token}`,
        benefit,
      });
      expect(result.status).toBe('invalid');
      expect((await snapshot()) === before).toBe(true);
      expect(await codeCreationLimiter.get(admin.user.id)).toBeNull();
    });

    it('随机源失败返回脱敏500；码／审计未写入，不输出底层异常', async () => {
      const { admin } = await pair();
      const before = await snapshot();
      cryptoMock.bytes.mockImplementation(() => {
        throw new Error('不应输出的随机源资料');
      });
      await failure(
        await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
          plan: 'pro',
          durationDays: 30,
        }),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('已有码哈希冲突时整批回滚，不把冲突详情或新原文当成成功', async () => {
      const { admin } = await pair();
      const code = await createCode(admin.token);
      const bytes = Buffer.from(code.code.slice(4).replaceAll('-', ''), 'hex');
      cryptoMock.bytes.mockReturnValue(bytes);
      const before = await snapshot();
      await failure(
        await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
          plan: 'pro',
          durationDays: 10,
        }),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('批内随机秘密重复不保存部分批次或创建审计', async () => {
      const { admin } = await pair();
      cryptoMock.bytes.mockReturnValue(Buffer.alloc(16, 1));
      const before = await snapshot();
      await failure(
        await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
          plan: 'pro',
          durationDays: 10,
          count: 2,
        }),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('创建INSERT真实CHECK失败整批回滚，不返回生成秘密', async () => {
      const { admin } = await pair();
      const before = await snapshot();
      await db.execute(
        sql`alter table redemption_code add constraint membership_test_reject_creation check (plan <> 'pro')`,
      );
      try {
        await failure(
          await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
            plan: 'pro',
            durationDays: 10,
            count: 2,
          }),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table redemption_code drop constraint membership_test_reject_creation`,
        );
      }
    });

    it('创建审计失败整批回滚，不返回可用秘密或保留无审计批次', async () => {
      const { admin } = await pair();
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint membership_test_reject_created_audit check (event_type <> 'redemption_codes.created')`,
      );
      try {
        await failure(
          await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
            plan: 'pro',
            durationDays: 10,
            count: 2,
          }),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint membership_test_reject_created_audit`,
        );
      }
    });

    it('整批码在 COMMIT 才触发延迟约束失败时也不返回原文、不保存批次或成功审计', async () => {
      const { admin } = await pair();
      const before = await snapshot();
      await db.execute(
        sql`create function membership_test_reject_commit() returns trigger language plpgsql as $$ begin raise exception using errcode = '23514', message = '隔离测试提交拒绝'; end; $$`,
      );
      await db.execute(
        sql`create constraint trigger membership_test_commit_rejection after insert on redemption_code deferrable initially deferred for each row execute function membership_test_reject_commit()`,
      );
      try {
        const response = await call(
          '/api/admin/v1/redemption-codes',
          admin.token,
          'POST',
          { plan: 'pro', durationDays: 10, count: 2 },
        );
        await failure(response, 500, 'INTERNAL_SERVER_ERROR');
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`drop trigger membership_test_commit_rejection on redemption_code`,
        );
        await db.execute(sql`drop function membership_test_reject_commit()`);
      }
      expect(
        (
          await call('/api/admin/v1/redemption-codes', admin.token, 'POST', {
            plan: 'max',
            durationDays: 1,
          })
        ).status,
      ).toBe(201);
    });

    it('停用在 COMMIT 阶段失败恢复未停用码，不能留下只有审计的操作', async () => {
      const { admin } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      await db.execute(
        sql`create function membership_test_reject_disable_commit() returns trigger language plpgsql as $$ begin raise exception using errcode = '23514', message = '隔离测试停用提交拒绝'; end; $$`,
      );
      await db.execute(
        sql`create constraint trigger membership_test_disable_commit_rejection after update on redemption_code deferrable initially deferred for each row execute function membership_test_reject_disable_commit()`,
      );
      try {
        await failure(
          await disable(admin.token, code.id),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`drop trigger membership_test_disable_commit_rejection on redemption_code`,
        );
        await db.execute(
          sql`drop function membership_test_reject_disable_commit()`,
        );
      }
      expect((await disable(admin.token, code.id)).status).toBe(200);
    });

    it.each(['code_update', 'membership_insert', 'gift_insert'] as const)(
      '真实触发器忽略%s不能伪成功，核销／会员／赠点／审计全回滚',
      async (kind) => {
        const { admin, target } = await pair();
        const code = await createCode(admin.token, {
          plan: 'lifetime',
          giftPoints: 100,
        });
        const before = await snapshot();
        await db.execute(
          sql`create function membership_test_ignore_write() returns trigger language plpgsql as $$ begin return null; end; $$`,
        );
        const table =
          kind === 'code_update'
            ? 'redemption_code'
            : kind === 'membership_insert'
              ? 'membership'
              : 'membership_point_grant';
        const action = kind === 'code_update' ? 'UPDATE' : 'INSERT';
        await db.execute(
          sql.raw(
            `create trigger membership_test_ignore before ${action} on ${table} for each row execute function membership_test_ignore_write()`,
          ),
        );
        try {
          await failure(
            await redeem(target.token, code.code),
            500,
            'INTERNAL_SERVER_ERROR',
          );
          expect((await snapshot()) === before).toBe(true);
        } finally {
          await db.execute(
            sql.raw(`drop trigger membership_test_ignore on ${table}`),
          );
          await db.execute(sql`drop function membership_test_ignore_write()`);
        }
        expect((await redeem(target.token, code.code)).status).toBe(200);
      },
    );

    it('真实触发器保存了错误赠点数，仍回滚会员和码', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const before = await snapshot();
      await db.execute(
        sql`create function membership_test_wrong_points() returns trigger language plpgsql as $$ begin new.points := new.points + 1; return new; end; $$`,
      );
      await db.execute(
        sql`create trigger membership_test_points before insert on membership_point_grant for each row execute function membership_test_wrong_points()`,
      );
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`drop trigger membership_test_points on membership_point_grant`,
        );
        await db.execute(sql`drop function membership_test_wrong_points()`);
      }
    });

    it('会员写入真实SQL失败，先写的码核销记录也回滚', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'pro',
        durationDays: 5,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table membership add constraint membership_test_reject_member check (plan <> 'pro')`,
      );
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table membership drop constraint membership_test_reject_member`,
        );
      }
      expect((await redeem(target.token, code.code)).status).toBe(200);
    });

    it('赠点INSERT真实SQL失败，不只提交买断会员与核销', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table membership_point_grant add constraint membership_test_reject_gift check (points < 100)`,
      );
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table membership_point_grant drop constraint membership_test_reject_gift`,
        );
      }
    });

    it('成功审计INSERT失败，码、会员与赠点一起回滚', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint membership_test_reject_audit check (event_type <> 'membership.redeemed')`,
      );
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint membership_test_reject_audit`,
        );
      }
    });

    it('只在COMMIT阶段失败的延迟唯一约束，仍恢复所有状态且同码可重试', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint membership_test_deferred_audit unique (event_type, target) deferrable initially deferred`,
      );
      const original = members.applyMembershipCode;
      let reached = false;
      const interception = vi
        .spyOn(members, 'applyMembershipCode')
        .mockImplementation(async (...args) => {
          const expires = await original(...args);
          await args[0].insert(auditEvent).values({
            actorUserId: args[1],
            eventType: 'membership.redeemed',
            target: args[2].id,
          });
          reached = true;
          return expires;
        });
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        await db.execute(
          sql`alter table audit_event drop constraint membership_test_deferred_audit`,
        );
      }
      expect((await redeem(target.token, code.code)).status).toBe(200);
    });

    it('停用成功审计失败恢复未停用码，不留半条管理操作', async () => {
      const { admin } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint membership_test_reject_disable check (event_type <> 'redemption_code.disabled')`,
      );
      try {
        await failure(
          await disable(admin.token, code.id),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint membership_test_reject_disable`,
        );
      }
    });

    it('核销内错误修改另一会员方案也全部回滚', async () => {
      const { admin, target } = await pair();
      const pro = await createCode(admin.token);
      const lifetime = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      expect((await redeem(target.token, pro.code)).status).toBe(200);
      const before = await snapshot();
      const original = members.applyMembershipCode;
      const interception = vi
        .spyOn(members, 'applyMembershipCode')
        .mockImplementation(async (...args) => {
          const expires = await original(...args);
          await args[0]
            .update(membership)
            .set({ expiresAt: new Date(Date.now() + 99 * 86_400_000) })
            .where(eq(membership.plan, 'pro'));
          return expires;
        });
      try {
        await failure(
          await redeem(target.token, lifetime.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('核销内改变账号角色／资料也回滚，不能成为另一条提权入口', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      const original = members.applyMembershipCode;
      const interception = vi
        .spyOn(members, 'applyMembershipCode')
        .mockImplementation(async (...args) => {
          const expires = await original(...args);
          await args[0]
            .update(user)
            .set({ role: 'admin', name: '非会员资料修改' })
            .where(eq(user.id, args[1]));
          return expires;
        });
      try {
        await failure(
          await redeem(target.token, code.code),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('会员只读事务阻止会话hook意外UPDATE，而不是读取时顺带写数据', async () => {
      const { target } = await pair();
      const before = await snapshot();
      const factory = authConfig.createTransactionAuth;
      let reached = false;
      const interception = vi
        .spyOn(authConfig, 'createTransactionAuth')
        .mockImplementation((transaction, options) => {
          const scoped = factory(transaction, options);
          const original = scoped.api.getSession;
          vi.spyOn(scoped.api, 'getSession').mockImplementation((async (
            ...args: never[]
          ) => {
            try {
              await transaction.execute(
                sql`update membership set updated_at = updated_at`,
              );
            } catch (error) {
              reached = sqlCode(error) === '25006';
              throw error;
            }
            return (original as (...args: never[]) => Promise<unknown>)(
              ...args,
            );
          }) as never);
          return scoped;
        });
      try {
        await failure(
          await call('/api/v1/account/memberships', target.token),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it.each(['code', 'session'] as const)(
      '最后一次会员读取期间%s跨过期，也不能在检查之后继续提交',
      async (kind) => {
        const { admin, target } = await pair();
        const deadline = new Date(Date.now() + 60_000);
        const code = await createCode(admin.token, {
          plan: 'lifetime',
          giftPoints: 100,
          ...(kind === 'code' ? { expiresAt: deadline.toISOString() } : {}),
        });
        const before = await snapshot();
        vi.useFakeTimers({ toFake: ['Date'] });
        const original = members.readMembershipProfile;
        let reads = 0;
        const interception = vi
          .spyOn(members, 'readMembershipProfile')
          .mockImplementation(async (...args) => {
            reads += 1;
            if (reads === 3)
              vi.setSystemTime(
                (kind === 'code'
                  ? deadline.getTime()
                  : target.current.expiresAt.getTime()) + 1,
              );
            return original(...args);
          });
        try {
          await failure(
            await redeem(target.token, code.code),
            kind === 'code' ? 409 : 401,
            kind === 'code' ? 'REDEMPTION_CODE_UNAVAILABLE' : 'UNAUTHORIZED',
          );
          expect(reads).toBe(3);
          expect((await snapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
          vi.useRealTimers();
        }
      },
    );

    it('码在权益写入后跨过期，不提交已写会员或赠点', async () => {
      const { admin, target } = await pair();
      const deadline = new Date(Date.now() + 60_000);
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
        expiresAt: deadline.toISOString(),
      });
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const original = members.applyMembershipCode;
      const interception = vi
        .spyOn(members, 'applyMembershipCode')
        .mockImplementation(async (...args) => {
          const expires = await original(...args);
          vi.setSystemTime(deadline.getTime() + 1);
          return expires;
        });
      try {
        await failure(
          await redeem(target.token, code.code),
          409,
          'REDEMPTION_CODE_UNAVAILABLE',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('当前会话在权益写入后过期，成功审计和全部权益也不能提交', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const original = members.applyMembershipCode;
      const interception = vi
        .spyOn(members, 'applyMembershipCode')
        .mockImplementation(async (...args) => {
          const expires = await original(...args);
          vi.setSystemTime(target.current.expiresAt.getTime() + 1);
          return expires;
        });
      try {
        await failure(
          await redeem(target.token, code.code),
          401,
          'UNAUTHORIZED',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('码及用户实际行锁持有时，后来的停用不能撤销已核销权益', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const paused = gate();
      const interception = pauseGrant(paused);
      const redeeming = redeem(target.token, code.code);
      let disabling: Promise<Response> | undefined;
      try {
        await paused.entered;
        await assertUserLocked(target.user.id);
        let codeLocked = false;
        try {
          await db.transaction((transaction) =>
            transaction
              .select({ id: redemptionCode.id })
              .from(redemptionCode)
              .where(eq(redemptionCode.id, code.id))
              .for('update', { noWait: true }),
          );
        } catch (error) {
          if (sqlCode(error) !== '55P03') throw new Error('兑换码锁测试失败。');
          codeLocked = true;
        }
        expect(codeLocked).toBe(true);
        disabling = disable(admin.token, code.id);
        paused.release();
        expect((await redeeming).status).toBe(200);
        await failure(await disabling, 409, 'REDEMPTION_CODE_ALREADY_REDEEMED');
        expect((await profile(target.token)).memberships[0]?.active).toBe(true);
      } finally {
        paused.release();
        await redeeming;
        if (disabling) await disabling;
        interception.mockRestore();
      }
    });

    it('停用先持有码锁，后来的核销不能跨过停用', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token);
      const paused = gate();
      const original = access.assertMembershipActorUnchanged;
      const interception = vi
        .spyOn(access, 'assertMembershipActorUnchanged')
        .mockImplementation(async (...args) => {
          const [row] = await args[0]
            .select()
            .from(redemptionCode)
            .where(eq(redemptionCode.id, code.id));
          if (row?.disabledAt) await paused.pause();
          return original(...args);
        });
      const disabling = disable(admin.token, code.id);
      let redeeming: Promise<Response> | undefined;
      try {
        await paused.entered;
        redeeming = redeem(target.token, code.code);
        paused.release();
        expect((await disabling).status).toBe(200);
        await failure(await redeeming, 409, 'REDEMPTION_CODE_UNAVAILABLE');
        expect((await db.select().from(membership)).length).toBe(0);
      } finally {
        paused.release();
        await disabling;
        if (redeeming) await redeeming;
        interception.mockRestore();
      }
    });

    it('核销先完成再停用账号，会员日期／赠点不被冻结或顺延，旧Bearer仍失效', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const paused = gate();
      const interception = pauseGrant(paused);
      const redeeming = redeem(target.token, code.code);
      let banning: Promise<Response> | undefined;
      try {
        await paused.entered;
        banning = call(
          `/api/admin/v1/users/${target.user.id}/status`,
          admin.token,
          'PATCH',
          { banned: true, reason: '隔离并发停用' },
        );
        paused.release();
        expect((await redeeming).status).toBe(200);
        expect((await banning).status).toBe(200);
        await failure(
          await call('/api/v1/account/memberships', target.token),
          401,
          'UNAUTHORIZED',
        );
        const member = await profile(
          admin.token,
          `/api/admin/v1/users/${target.user.id}/memberships`,
        );
        expect(member.giftedPoints).toBe(100);
        expect(member.memberships[2]?.active).toBe(true);
      } finally {
        paused.release();
        await redeeming;
        if (banning) await banning;
        interception.mockRestore();
      }
    });

    it('已有赠点来源却没有买断记录时失败关闭，不通过另一张码补发重复点数', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      expect((await redeem(target.token, code.code)).status).toBe(200);
      await db.delete(membership).where(eq(membership.userId, target.user.id));
      const before = await snapshot();
      await failure(
        await call('/api/v1/account/memberships', target.token),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      await failure(
        await redeem(target.token, code.code),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('历史数据把另一张买断码标为已用时，不能当作本人合法幂等来源', async () => {
      const { admin, target } = await pair();
      const first = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const other = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 200,
      });
      expect((await redeem(target.token, first.code)).status).toBe(200);
      await db
        .update(redemptionCode)
        .set({ redeemedAt: new Date(), redeemedByUserId: target.user.id })
        .where(eq(redemptionCode.id, other.id));
      const before = await snapshot();
      await failure(
        await redeem(target.token, other.code),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('新表启用RLS且无客户端策略／PUBLIC权限，数据库CHECK和唯一约束保护业务形状', async () => {
      const { admin, target } = await pair();
      const code = await createCode(admin.token, {
        plan: 'lifetime',
        giftPoints: 100,
      });
      const security = await db.execute(
        sql`select c.relname, c.relrowsecurity, (select count(*)::int from pg_policy where polrelid=c.oid) as policies, (select count(*)::int from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) where grantee=0) as public_grants from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname in ('membership','redemption_code','membership_point_grant')`,
      );
      expect(security.rows.length).toBe(3);
      expect(
        security.rows.every(
          (row) =>
            row.relrowsecurity && row.policies === 0 && row.public_grants === 0,
        ),
      ).toBe(true);
      expect((await redeem(target.token, code.code)).status).toBe(200);
      const grant = (await db.select().from(membershipPointGrant))[0];
      if (!grant) throw new Error('赠点记录不存在。');
      let duplicate = false;
      try {
        await db
          .insert(membershipPointGrant)
          .values({ userId: target.user.id, codeId: code.id, points: 100 });
      } catch (error) {
        duplicate = sqlCode(error) === '23505';
      }
      expect(duplicate).toBe(true);
      let badShape = false;
      try {
        await db
          .update(membership)
          .set({ expiresAt: new Date() })
          .where(eq(membership.plan, 'lifetime'));
      } catch (error) {
        badShape = sqlCode(error) === '23514';
      }
      expect(badShape).toBe(true);
    });

    it('没有服务端授权的数据库角色无法直读或改写会员、码与赠点，即使有客户端连接', async () => {
      const role = `folinel_member_client_${nativeCrypto.randomUUID().replaceAll('-', '')}`;
      // 临时角色仅存在于显式隔离测试集群，finally 删除；应用和迁移不创建角色。
      await db.execute(
        sql.raw(`create role "${role}" nologin nosuperuser nobypassrls`),
      );
      try {
        for (const table of [
          'membership',
          'redemption_code',
          'membership_point_grant',
        ]) {
          for (const command of [
            `select * from ${table}`,
            `delete from ${table}`,
          ]) {
            let denied = false;
            try {
              await db.transaction(async (transaction) => {
                await transaction.execute(sql.raw(`set local role "${role}"`));
                await transaction.execute(sql.raw(command));
              });
            } catch (error) {
              denied = sqlCode(error) === '42501';
            }
            expect(denied).toBe(true);
          }
        }
        const grants = await db.execute(
          sql`select r.rolname, c.relname from pg_roles r cross join pg_class c join pg_namespace n on n.oid = c.relnamespace cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(privilege) where r.rolname in ('anon', 'authenticated', 'service_role') and n.nspname = 'public' and c.relname in ('membership', 'redemption_code', 'membership_point_grant') and has_table_privilege(r.oid, c.oid, p.privilege)`,
        );
        expect(grants.rows.length).toBe(0);
      } finally {
        await db.execute(sql.raw(`drop role "${role}"`));
      }
    });

    it('独立Bun HTTP使用真实密码登录的签名Bearer完成码／会员／幂等／赠点，不越权或使用原生绕过', async () => {
      const testPassword = 'Isolated-HTTP-membership-2026!';
      const admin = await fixture(
        'http-membership-super@example.com',
        'super_admin',
        testPassword,
      );
      const target = await fixture(
        'http-membership-target@example.com',
        'user',
        testPassword,
      );
      const ordinaryAdmin = await fixture(
        'http-ordinary-admin@example.com',
        'admin',
        testPassword,
      );
      // 密码哈希与独立 Bun 启动在并行回归中可能超过默认 5 秒。
      // HTTP 与子进程共用总期限，失败也先结束服务器再清理数据库。
      const signal = AbortSignal.timeout(30_000);
      const server = await independentServer(signal);
      const http = (
        path: string,
        token: string,
        method = 'GET',
        body?: unknown,
      ) =>
        fetch(`${server.origin}${path}`, {
          method,
          signal,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      try {
        const login = async (email: string) => {
          const response = await fetch(
            `${server.origin}/api/auth/sign-in/email`,
            {
              method: 'POST',
              signal,
              headers: {
                ...(await isolatedDeviceHeaders(email)),
                'content-type': 'application/json',
              },
              body: JSON.stringify({ email, password: testPassword }),
            },
          );
          expect(response.status).toBe(200);
          const bearer = response.headers.get('set-auth-token');
          // 消费响应但不输出密码或登录凭据；随后只使用公开登录返回的签名 Bearer。
          await response.arrayBuffer();
          if (!bearer) throw new Error('公开密码登录没有返回会员测试 Bearer。');
          return bearer;
        };
        const adminBearer = await login(admin.user.email);
        const targetBearer = await login(target.user.email);
        const ordinaryBearer = await login(ordinaryAdmin.user.email);
        const created = await http(
          '/api/admin/v1/redemption-codes',
          adminBearer,
          'POST',
          { plan: 'lifetime', giftPoints: 555 },
        );
        expect(created.status).toBe(201);
        const data = (
          (await created.json()) as {
            data: { codes: Array<{ id: string; code: string }> };
          }
        ).data.codes[0];
        if (!data) throw new Error('HTTP未生成码。');
        expect(
          (
            await http(
              '/api/v1/account/memberships/redeem',
              targetBearer,
              'POST',
              { code: data.code },
            )
          ).status,
        ).toBe(200);
        const repeated = await http(
          '/api/v1/account/memberships/redeem',
          targetBearer,
          'POST',
          { code: data.code },
        );
        expect(repeated.status).toBe(200);
        expect(await repeated.json()).toMatchObject({
          data: { replayed: true, giftedPoints: 555 },
        });
        expect(repeated.headers.get('cache-control')).toBe('no-store');
        expect(
          repeated.headers.has('set-cookie') ||
            repeated.headers.has('set-auth-token'),
        ).toBe(false);
        const listing = await http(
          '/api/admin/v1/redemption-codes',
          adminBearer,
        );
        const listBody = await listing.json();
        expect(JSON.stringify(listBody).includes(data.code)).toBe(false);
        await failure(
          await http('/api/admin/v1/redemption-codes', ordinaryBearer),
          403,
          'FORBIDDEN',
        );
        expect(
          (
            await http(
              `/api/admin/v1/users/${target.user.id}/memberships`,
              ordinaryBearer,
            )
          ).status,
        ).toBe(200);
        expect(
          (
            await http('/api/auth/subscription/upgrade', targetBearer, 'POST', {
              plan: 'max',
            })
          ).status,
        ).toBe(404);
        expect(
          (
            await http('/api/v1/account/points', targetBearer, 'POST', {
              points: 999,
            })
          ).status,
        ).toBe(404);
        expect(mail.send).not.toHaveBeenCalled();
        expect((await db.select().from(membershipPointGrant)).length).toBe(1);
      } finally {
        await server.stop();
      }
    }, 60_000);
  },
);
