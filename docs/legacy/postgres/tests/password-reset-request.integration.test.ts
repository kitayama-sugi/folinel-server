import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { BetterAuthOptions } from 'better-auth';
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
import { passwordResetRequestLimiter } from '../src/auth/password-reset';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import { isolatedSignInEmail } from './fixtures/login-device';
import { usingVerificationCreateHooks } from './fixtures/verification-hooks';

const mocks = vi.hoisted(() => ({ sendPasswordResetCode: vi.fn() }));
vi.mock('../src/email/smtp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/email/smtp')>()),
  sendPasswordResetCode: mocks.sendPasswordResetCode,
}));

const testUrl = process.env.PASSWORD_RESET_TEST_DATABASE_URL;
const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const password = 'TestPasswordResetRequest123!';
const endpoint = '/api/v1/auth/password-reset/request';
let validated = false;
const usedEmails = new Set<string>();

function request(
  email: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  usedEmails.add(email.trim().toLowerCase());
  return app.handle(
    new Request(`http://localhost${endpoint}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, email }),
    }),
  );
}
async function fixture(
  email: string,
  emailVerified = true,
  role: 'user' | 'admin' | 'super_admin' = 'user',
) {
  return (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离找回密码测试账号',
        role,
        password,
        data: { emailVerified },
      },
    })
  ).user;
}
async function accountSnapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}

async function allSnapshot() {
  return JSON.stringify([
    await accountSnapshot(),
    await db.select().from(verification).orderBy(verification.id),
  ]);
}
async function otpRecord(email: string, type = 'forget-password') {
  return (
    await db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `${type}-otp-${email}`))
  )[0];
}
async function issue(email: string) {
  const before = mocks.sendPasswordResetCode.mock.calls.length;
  expect((await request(email)).status).toBe(200);
  const otp = mocks.sendPasswordResetCode.mock.calls[before]?.[1];
  expect(typeof otp === 'string' && /^[0-9]{6}$/.test(otp)).toBe(true);
  return otp as string;
}
async function passCooldown(email: string) {
  await db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61_000) })
    .where(eq(verification.identifier, `password-reset-request:${email}`));
  await passwordResetRequestLimiter.delete(email);
}
function beforeGeneration(
  operation: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const scoped = factory(transaction, options);
      const create = scoped.api.createVerificationOTP;
      vi.spyOn(scoped.api, 'createVerificationOTP').mockImplementation(
        async (...args: Parameters<typeof create>) => {
          await operation(scoped, transaction);
          return create(...args);
        },
      );
      return scoped;
    });
}
function withTestHooks(
  hooks:
    | NonNullable<BetterAuthOptions['databaseHooks']>
    | ((
        transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
      ) => NonNullable<BetterAuthOptions['databaseHooks']>),
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const createHooks =
        (typeof hooks === 'function' ? hooks(transaction) : hooks).verification
          ?.create ?? {};
      return usingVerificationCreateHooks(auth, createHooks, () =>
        factory(transaction, options),
      );
    });
}

async function independentServer() {
  const child = spawn('bun', ['tests/fixtures/password-reset-server.ts'], {
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      SMTP_FROM: 'invalid@example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立找回密码服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立找回密码服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const { port } = JSON.parse(line) as { port: number };
          if (!Number.isInteger(port) || port <= 0) throw new Error();
          resolve(port);
        } catch {
          reject(new Error('独立找回密码服务器端口无效。'));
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
  '找回密码申请发码（独立 PostgreSQL，SMTP 替身）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请明确选择找回密码独立测试库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_password_reset_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      )
        throw new Error('只允许本机 folinel_password_reset_test_ 独立空库。');
      for (const table of [user, account, session, verification, auditEvent])
        expect((await db.select().from(table).limit(1)).length).toBe(0);
      expect(
        (await db.select().from(blockedEmailDomain))
          .map(({ domain }) => domain)
          .toSorted(),
      ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
      validated = true;
    });
    beforeEach(() => {
      mocks.sendPasswordResetCode.mockReset().mockResolvedValue(undefined);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      if (validated) {
        for (const email of usedEmails)
          await passwordResetRequestLimiter.delete(email);
        usedEmails.clear();
        await db.delete(verification);
        await db.delete(auditEvent);
        await db.delete(user);
      }
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('已验证普通账号申请只发六位找回 OTP，不改变密码、验证、角色、会话或审计', async () => {
      const target = await fixture('request-core@example.com');
      const signed = await isolatedSignInEmail({
        body: { email: target.email, password },
        returnHeaders: true,
      });
      const before = await accountSnapshot();
      const response = await request(
        ' Request-Core@Example.COM ',
        { password: 'IgnoredPassword123!', role: 'super_admin' },
        {
          authorization: `Bearer ${signed.headers.get('set-auth-token')}`,
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('set-auth-token')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
      const body = (await response.json()) as {
        data: { expiresAt: string; resendAfter: number };
      };
      expect(Object.keys(body.data).toSorted()).toEqual([
        'expiresAt',
        'resendAfter',
      ]);
      expect(body.data.resendAfter).toBe(60);
      expect(Date.parse(body.data.expiresAt) > Date.now()).toBe(true);
      expect(mocks.sendPasswordResetCode).toHaveBeenCalledOnce();
      const [email, otp] = mocks.sendPasswordResetCode.mock.calls[0] ?? [];
      expect(email).toBe(target.email);
      expect(typeof otp === 'string' && /^[0-9]{6}$/.test(otp)).toBe(true);
      const record = (
        await db
          .select()
          .from(verification)
          .where(
            eq(verification.identifier, `forget-password-otp-${target.email}`),
          )
      )[0];
      expect(
        Boolean(record) &&
          record?.value !== otp &&
          record?.value.endsWith(':0'),
      ).toBe(true);
      // 失败时也不输出动态密码哈希、OTP 或会话凭据。
      expect((await accountSnapshot()) === before).toBe(true);
    });

    it('不存在的邮箱返回明确 404，不自动注册、保存 OTP 或发送邮件', async () => {
      const response = await request('missing-core@example.com');
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({
        error: { code: 'EMAIL_NOT_REGISTERED' },
      });
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
      for (const table of [user, account, session, verification, auditEvent])
        expect((await db.select().from(table)).length).toBe(0);
    });

    it('已有未验证或停用账号返回不同的明确 403，不成为邮箱激活／恢复入口', async () => {
      const unverified = await fixture('unverified-core@example.com', false);
      const banned = await fixture('banned-core@example.com');
      await db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
      const before = await accountSnapshot();
      const first = await request(unverified.email);
      const second = await request(banned.email);
      expect(first.status).toBe(403);
      expect(await first.json()).toMatchObject({
        error: { code: 'EMAIL_NOT_VERIFIED' },
      });
      expect(second.status).toBe(403);
      expect(await second.json()).toMatchObject({
        error: { code: 'USER_BANNED' },
      });
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
      expect((await db.select().from(verification)).length).toBe(0);
      expect((await accountSnapshot()) === before).toBe(true);
    });
    it.each(['user', 'admin', 'super_admin'] as const)(
      '已验证未停用的 %s 都能申请，不改变角色或原密码',
      async (role) => {
        const target = await fixture('role@example.com', true, role);
        const before = await accountSnapshot();
        await issue(target.email);
        expect((await accountSnapshot()) === before).toBe(true);
      },
    );

    it.each([
      'existing@outlook.com',
      'existing@team.hotmail.com',
      'existing@live.com',
    ])('已有禁用域名账号 %s 不受新注册规则拦截', async (email) => {
      await fixture(email);
      await issue(email);
    });

    it('停用优先于未验证，已过停用期限的字段也不由申请接口自动恢复', async () => {
      const target = await fixture('past-ban@example.com', false);
      await db
        .update(user)
        .set({ banned: true, banExpires: new Date(Date.now() - 1000) })
        .where(eq(user.id, target.id));
      const before = await accountSnapshot();
      const response = await request(target.email);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: 'USER_BANNED' },
      });
      expect((await accountSnapshot()) === before).toBe(true);
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
    });

    it('其他账号 Cookie／Bearer 和前端用户 ID 不改变按邮箱限定的发码目标', async () => {
      const other = await fixture('other@example.com', true, 'super_admin');
      const target = await fixture('target@example.com');
      const signed = await isolatedSignInEmail({
        body: { email: other.email, password },
        returnHeaders: true,
      });
      const before = await accountSnapshot();
      expect(
        (
          await request(
            target.email,
            { userId: other.id, role: 'super_admin', requestId: 'ignored' },
            {
              authorization: `Bearer ${signed.headers.get('set-auth-token')}`,
              cookie: signed.headers.get('set-cookie') ?? '',
            },
          )
        ).status,
      ).toBe(200);
      expect(mocks.sendPasswordResetCode.mock.calls[0]?.[0]).toBe(target.email);
      expect(await otpRecord(other.email)).toBeUndefined();
      expect((await accountSnapshot()) === before).toBe(true);
    });

    it('同邮箱成功发码至少间隔 60 秒，重发使用同一入口且轮换官方记录', async () => {
      const target = await fixture('resend@example.com');
      const firstOtp = await issue(target.email);
      const first = await otpRecord(target.email);
      const before = await allSnapshot();
      const denied = await request(target.email);
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get('retry-after')) > 0).toBe(true);
      expect((await allSnapshot()) === before).toBe(true);
      await passCooldown(target.email);
      const secondOtp = await issue(target.email);
      const second = await otpRecord(target.email);
      expect(Boolean(first && second && first.id !== second.id)).toBe(true);
      expect(
        (
          await db
            .select()
            .from(verification)
            .where(
              eq(
                verification.identifier,
                `forget-password-otp-${target.email}`,
              ),
            )
        ).length,
      ).toBe(1);
      if (firstOtp !== secondOtp) {
        await expect(
          auth.api.checkVerificationOTP({
            body: {
              email: target.email,
              type: 'forget-password',
              otp: firstOtp,
            },
          }),
        ).rejects.toBeInstanceOf(Error);
      }
    });

    it('清空当前进程限流器仍保留数据库成功发码间隔', async () => {
      const target = await fixture('durable@example.com');
      await issue(target.email);
      await passwordResetRequestLimiter.delete(target.email);
      const before = await allSnapshot();
      expect((await request(target.email)).status).toBe(429);
      expect(mocks.sendPasswordResetCode).toHaveBeenCalledOnce();
      expect((await allSnapshot()) === before).toBe(true);
    });

    it('同邮箱并发请求只提交一次发码和间隔，另一请求返回 429', async () => {
      const target = await fixture('parallel@example.com');
      const before = await accountSnapshot();
      const responses = await Promise.all([
        request(target.email),
        request(target.email),
      ]);
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 429,
      ]);
      expect(mocks.sendPasswordResetCode).toHaveBeenCalledOnce();
      expect((await db.select().from(verification)).length).toBe(2);
      expect((await accountSnapshot()) === before).toBe(true);
    });

    it('SMTP 未接受前不提前返回或提交验证码，也不改变账号会话', async () => {
      const target = await fixture('await-smtp@example.com');
      const before = await accountSnapshot();
      let entered: (() => void) | undefined;
      let accept: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const accepted = new Promise<void>((resolve) => {
        accept = resolve;
      });
      mocks.sendPasswordResetCode.mockImplementationOnce(async () => {
        entered?.();
        await accepted;
      });
      let completed = false;
      const pending = request(target.email).then((response) => {
        completed = true;
        return response;
      });
      try {
        await started;
        expect(completed).toBe(false);
        expect((await db.select().from(verification)).length).toBe(0);
        expect((await accountSnapshot()) === before).toBe(true);
      } finally {
        accept?.();
      }
      expect((await pending).status).toBe(200);
      expect((await db.select().from(verification)).length).toBe(2);
    });

    it('SMTP 失败回滚新码和发送间隔，恢复后可以重新申请', async () => {
      const target = await fixture('smtp@example.com');
      const before = await allSnapshot();
      mocks.sendPasswordResetCode.mockRejectedValue(
        new Error('不应回显的 SMTP 原始信息'),
      );
      const response = await request(target.email);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error: { code: 'EMAIL_DELIVERY_FAILED' },
      });
      expect((await allSnapshot()) === before).toBe(true);
      mocks.sendPasswordResetCode.mockResolvedValue(undefined);
      await issue(target.email);
    });

    it('重发投递失败恢复旧 OTP、官方错误次数和旧间隔', async () => {
      const target = await fixture('retry@example.com');
      const otp = await issue(target.email);
      const wrong = otp === '000000' ? '111111' : '000000';
      await expect(
        auth.api.checkVerificationOTP({
          body: { email: target.email, type: 'forget-password', otp: wrong },
        }),
      ).rejects.toBeInstanceOf(Error);
      expect((await otpRecord(target.email))?.value.endsWith(':1')).toBe(true);
      await passCooldown(target.email);
      const before = await allSnapshot();
      mocks.sendPasswordResetCode.mockRejectedValue(new Error('不应回显'));
      expect((await request(target.email)).status).toBe(503);
      expect((await allSnapshot()) === before).toBe(true);
      mocks.sendPasswordResetCode.mockResolvedValue(undefined);
      await issue(target.email);
      expect((await otpRecord(target.email))?.value.endsWith(':0')).toBe(true);
    });

    it('真实 SMTP helper 的发送地址检查失败仍是 503，测试不连接网络', async () => {
      const target = await fixture('real-helper@example.com');
      const actual =
        await vi.importActual<typeof import('../src/email/smtp')>(
          '../src/email/smtp',
        );
      mocks.sendPasswordResetCode.mockImplementation(
        actual.sendPasswordResetCode,
      );
      vi.stubEnv('SMTP_FROM', 'invalid@example.test');
      const before = await allSnapshot();
      expect((await request(target.email)).status).toBe(503);
      expect((await allSnapshot()) === before).toBe(true);
    });

    it('资格错误和连续发送失败都消耗每邮箱每进程的 3 次尝试', async () => {
      for (let attempt = 0; attempt < 3; attempt += 1)
        expect((await request('rate-missing@example.com')).status).toBe(404);
      expect((await request('rate-missing@example.com')).status).toBe(429);
      const target = await fixture('rate-smtp@example.com');
      mocks.sendPasswordResetCode.mockRejectedValue(new Error('测试投递失败'));
      for (let attempt = 0; attempt < 3; attempt += 1)
        expect((await request(target.email)).status).toBe(503);
      expect((await request(target.email)).status).toBe(429);
      expect(mocks.sendPasswordResetCode).toHaveBeenCalledTimes(3);
      expect((await db.select().from(verification)).length).toBe(0);
    });

    it('找回用途与注册／邮箱验证记录隔离，不改变其他用途验证码', async () => {
      const target = await fixture('purposes@example.com');
      await auth.api.createVerificationOTP({
        body: { email: target.email, type: 'sign-in' },
      });
      await auth.api.createVerificationOTP({
        body: { email: target.email, type: 'email-verification' },
      });
      const before = JSON.stringify([
        await otpRecord(target.email, 'sign-in'),
        await otpRecord(target.email, 'email-verification'),
      ]);
      await issue(target.email);
      expect(
        JSON.stringify([
          await otpRecord(target.email, 'sign-in'),
          await otpRecord(target.email, 'email-verification'),
        ]) === before,
      ).toBe(true);
    });

    it.each(['otp', 'cooldown'] as const)(
      '官方创建 %s 被 hook 拒绝时不发邮件，回滚后可恢复',
      async (part) => {
        const target = await fixture('no-save@example.com');
        const before = await allSnapshot();
        let rejectedAtCreate = false;
        const interception = withTestHooks({
          verification: {
            create: {
              before: async (record) => {
                if ((record.value === 'cooldown') === (part === 'cooldown')) {
                  rejectedAtCreate = true;
                  return false;
                }
              },
            },
          },
        });
        try {
          expect((await request(target.email)).status).toBe(500);
          expect(rejectedAtCreate).toBe(true);
          expect((await allSnapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
        await issue(target.email);
      },
    );

    it.each(['otp', 'cooldown'] as const)(
      '实际 %s 保存阶段 SQL 故障恢复全部状态，不发送不可用新码',
      async (part) => {
        const target = await fixture('sql-fault@example.com');
        await issue(target.email);
        await passCooldown(target.email);
        const sent = mocks.sendPasswordResetCode.mock.calls.length;
        const before = await allSnapshot();
        let failedAtSave = false;
        const interception = withTestHooks((transaction) => ({
          verification: {
            create: {
              before: async (record) => {
                if ((record.value === 'cooldown') === (part === 'cooldown')) {
                  failedAtSave = true;
                  await transaction.execute(
                    sql`select * from password_reset_test_missing_table`,
                  );
                }
              },
            },
          },
        }));
        try {
          expect((await request(target.email)).status).toBe(500);
          expect(failedAtSave).toBe(true);
          expect((await allSnapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        expect(mocks.sendPasswordResetCode.mock.calls.length).toBe(sent);
        await issue(target.email);
      },
    );

    it.each(['short-expiry', 'invalid-hash'] as const)(
      '库保存的 OTP 为 %s 异常时不发信，恢复后能重试',
      async (fault) => {
        const target = await fixture('stored-fault@example.com');
        const before = await allSnapshot();
        const interception = withTestHooks({
          verification: {
            create: {
              before: async (record) => ({
                data: {
                  ...record,
                  ...(fault === 'short-expiry'
                    ? { expiresAt: new Date(Date.now() + 1000) }
                    : { value: 'invalid-hash:0' }),
                },
              }),
            },
          },
        });
        try {
          expect((await request(target.email)).status).toBe(500);
          expect((await allSnapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
        await issue(target.email);
      },
    );

    it('发送间隔被 hook 删除后不能把发码当成功，也不能发送不可用新码', async () => {
      const target = await fixture('lost-cooldown@example.com');
      const before = await allSnapshot();
      const interception = withTestHooks((transaction) => ({
        verification: {
          create: {
            after: async (record) => {
              if (record.value === 'cooldown') {
                await transaction
                  .delete(verification)
                  .where(eq(verification.identifier, record.identifier));
              }
            },
          },
        },
      }));
      try {
        expect((await request(target.email)).status).toBe(500);
        expect((await allSnapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
      await issue(target.email);
    });

    it('发送间隔的创建时间异常不能绕过数据库的 60 秒间隔', async () => {
      const target = await fixture('stale-cooldown@example.com');
      const before = await allSnapshot();
      const interception = withTestHooks({
        verification: {
          create: {
            before: async (record) => {
              if (record.value === 'cooldown')
                return {
                  data: { ...record, createdAt: new Date(Date.now() - 61_000) },
                };
            },
          },
        },
      });
      try {
        expect((await request(target.email)).status).toBe(500);
        expect((await allSnapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
      await issue(target.email);
    });

    it('SMTP 耗时计入数据库发送间隔，客户端返回值仍保守为 60 秒', async () => {
      const target = await fixture('elapsed@example.com');
      vi.useFakeTimers({ toFake: ['Date'] });
      mocks.sendPasswordResetCode.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 10_000);
      });
      const response = await request(target.email);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        data: { resendAfter: 60 },
      });
      const denied = await request(target.email);
      expect(denied.status).toBe(429);
      expect(denied.headers.get('retry-after')).toBe('50');
    });

    it('SMTP 接受时已超过 OTP 期限仍回滚，不返回过期的发码成功', async () => {
      const target = await fixture('expired-delivery@example.com');
      const before = await allSnapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      mocks.sendPasswordResetCode.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 601_000);
      });
      expect((await request(target.email)).status).toBe(500);
      expect((await allSnapshot()) === before).toBe(true);
      expect(mocks.sendPasswordResetCode).toHaveBeenCalledOnce();
    });

    it('库或 SMTP hook 改变锁定账号时回滚，不能借发码恢复停用状态', async () => {
      const target = await fixture('state-change@example.com');
      const before = await allSnapshot();
      const interception = beforeGeneration(async (_scoped, transaction) => {
        mocks.sendPasswordResetCode.mockImplementationOnce(async () => {
          await transaction
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, target.id));
        });
      });
      try {
        expect((await request(target.email)).status).toBe(500);
        expect((await allSnapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      await issue(target.email);
    });

    it('SMTP 已接受但真实数据库提交失败仍是 500，并恢复旧 OTP 和发送间隔', async () => {
      const target = await fixture('commit-failure@example.com');
      await issue(target.email);
      await passCooldown(target.email);
      const before = await allSnapshot();
      await db.execute(
        sql`alter table verification add constraint password_reset_test_deferred_identifier unique (identifier) deferrable initially deferred`,
      );
      const interception = withTestHooks((transaction) => ({
        verification: {
          create: {
            after: async (record) => {
              if (record.value !== 'cooldown') return;
              // 延迟唯一约束只在 COMMIT 失败；固定测试值不含真实验证码。
              await transaction.insert(verification).values([
                {
                  id: 'test-commit-collision-one',
                  identifier: 'password-reset-test:collision',
                  value: 'test',
                  expiresAt: record.expiresAt,
                },
                {
                  id: 'test-commit-collision-two',
                  identifier: 'password-reset-test:collision',
                  value: 'test',
                  expiresAt: record.expiresAt,
                },
              ]);
            },
          },
        },
      }));
      try {
        const response = await request(target.email);
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: '服务暂时不可用，请稍后重试。',
          },
        });
        expect(mocks.sendPasswordResetCode).toHaveBeenCalledTimes(2);
        expect((await allSnapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        await db.execute(
          sql`alter table verification drop constraint password_reset_test_deferred_identifier`,
        );
      }
      await issue(target.email);
    });

    it('异常历史大小写邮箱不静默合并或发送到错误账号', async () => {
      const target = await fixture('historical@example.com');
      await db
        .update(user)
        .set({ email: 'Historical@Example.com' })
        .where(eq(user.id, target.id));
      const before = await allSnapshot();
      expect((await request(target.email)).status).toBe(500);
      expect((await allSnapshot()) === before).toBe(true);
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
    });

    it('同规范化邮箱存在两个历史账号时失败关闭，不择一发码', async () => {
      const target = await fixture('duplicates@example.com');
      const other = await fixture('other-duplicate@example.com');
      await db
        .update(user)
        .set({ email: 'Duplicates@Example.com' })
        .where(eq(user.id, other.id));
      const before = await allSnapshot();
      expect((await request(target.email)).status).toBe(500);
      expect((await allSnapshot()) === before).toBe(true);
      expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
    });

    it('独立 Bun HTTP 进程仍执行持久间隔、状态限制、投递回滚和原生白名单', async () => {
      const target = await fixture('bun-target@example.com');
      const unverified = await fixture('bun-unverified@example.com', false);
      const banned = await fixture('bun-banned@example.com');
      await db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
      await issue(target.email);
      const server = await independentServer();
      const http = (email: string, path = endpoint) =>
        fetch(`${server.origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email }),
        });
      try {
        const before = await allSnapshot();
        const interval = await http(target.email);
        expect(interval.status).toBe(429);
        expect(Number(interval.headers.get('retry-after')) > 0).toBe(true);
        for (const [email, status, code] of [
          ['bun-missing@example.com', 404, 'EMAIL_NOT_REGISTERED'],
          [unverified.email, 403, 'EMAIL_NOT_VERIFIED'],
          [banned.email, 403, 'USER_BANNED'],
          ['not-email', 422, 'INVALID_REQUEST'],
        ] as const) {
          const response = await http(email);
          expect(response.status).toBe(status);
          expect(await response.json()).toMatchObject({ error: { code } });
          expect(response.headers.get('cache-control')).toBe('no-store');
        }
        for (const path of [
          '/api/auth/email-otp/request-password-reset',
          '/api/auth/email-otp/check-verification-otp',
          '/api/auth/email-otp/reset-password',
          '/api/auth/admin/set-user-password',
        ])
          expect((await http(target.email, path)).status).toBe(404);
        expect((await allSnapshot()) === before).toBe(true);
        await passCooldown(target.email);
        const beforeFailure = await allSnapshot();
        const failed = await http(target.email);
        expect(failed.status).toBe(503);
        expect(await failed.json()).toMatchObject({
          error: { code: 'EMAIL_DELIVERY_FAILED' },
        });
        expect(failed.headers.has('set-auth-token')).toBe(false);
        expect(failed.headers.has('set-cookie')).toBe(false);
        expect((await allSnapshot()) === beforeFailure).toBe(true);
      } finally {
        await server.stop();
      }
    });

    it.each(['', '   ', 'not-email', 'name%_tag@example.com', 'a'.repeat(255)])(
      '非法邮箱 %s 不保存数据、消耗尝试点数或调用 SMTP',
      async (email) => {
        const before = await allSnapshot();
        expect((await request(email)).status).toBe(422);
        expect((await allSnapshot()) === before).toBe(true);
        expect(
          await passwordResetRequestLimiter.get(email.trim().toLowerCase()),
        ).toBeNull();
        expect(mocks.sendPasswordResetCode).not.toHaveBeenCalled();
      },
    );
  },
);
