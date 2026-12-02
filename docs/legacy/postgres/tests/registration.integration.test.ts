import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { BetterAuthOptions } from 'better-auth';
import { eq, notInArray, sql } from 'drizzle-orm';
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
import {
  registrationCodeLimiter,
  registrationConfirmLimiter,
} from '../src/auth/registration';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  loginDevice,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import * as smtp from '../src/email/smtp';
import { isolatedSignInEmail } from './fixtures/login-device';
import { usingVerificationCreateHooks } from './fixtures/verification-hooks';

const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.REGISTRATION_TEST_DATABASE_URL;
const password = 'CurrentRegistrationPassword123!';
const oldPassword = 'OldUnverifiedRegistrationPassword123!';
const seedDomains = ['hotmail.com', 'live.com', 'outlook.com'];
let validated = false;
const usedEmails = new Set<string>();

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  if (
    body &&
    typeof body === 'object' &&
    'email' in body &&
    typeof body.email === 'string'
  )
    usedEmails.add(body.email.trim().toLowerCase());
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

async function issue(email = 'new@example.com', selectedPassword = password) {
  const before = vi.mocked(smtp.sendRegistrationCode).mock.calls.length;
  const response = await post('/api/v1/auth/register', {
    email,
    password: selectedPassword,
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const body = (await response.json()) as {
    data: { expiresAt: string; resendAfter: number };
  };
  expect(Object.keys(body.data).toSorted()).toEqual([
    'expiresAt',
    'resendAfter',
  ]);
  expect(body.data.resendAfter).toBe(60);
  expect(Date.parse(body.data.expiresAt) > Date.now()).toBe(true);
  const otp = vi.mocked(smtp.sendRegistrationCode).mock.calls[before]?.[1];
  expect(typeof otp === 'string' && /^[0-9]{6}$/.test(otp)).toBe(true);
  return {
    email: email.trim().toLowerCase(),
    otp: otp as string,
    password: selectedPassword,
  };
}
function confirm(
  body: { email: string; otp: string; password: string },
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return post(
    '/api/v1/auth/verify-registration',
    { ...extra, ...body },
    headers,
  );
}
function wrongCode(otp: string) {
  return otp === '000000' ? '111111' : '000000';
}
async function otpRecord(email: string, type = 'sign-in') {
  return (
    await db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `${type}-otp-${email}`))
  )[0];
}
async function passCooldown(email: string) {
  await db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61_000) })
    .where(eq(verification.identifier, `registration-request:${email}`));
  await registrationCodeLimiter.delete(email);
}
async function snapshot() {
  return {
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    verifications: await db
      .select()
      .from(verification)
      .orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  };
}
async function unchanged(before: Awaited<ReturnType<typeof snapshot>>) {
  // 失败日志也不打印动态密码哈希、OTP 或会话凭据。
  expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(
    true,
  );
}
async function legacy(
  email: string,
  verified = false,
  role: 'user' | 'admin' | 'super_admin' = 'user',
) {
  return (
    await auth.api.createUser({
      body: {
        email,
        password: oldPassword,
        name: '存量隔离测试账号',
        role,
        data: { emailVerified: verified },
      },
    })
  ).user;
}
async function successful(response: Response, email: string) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  const body = (await response.json()) as {
    data: {
      token: string;
      user: { id: string; email: string; role: string; emailVerified: boolean };
    };
  };
  expect(body.data.user.email).toBe(email);
  expect(body.data.user.role).toBe('user');
  expect(body.data.user.emailVerified).toBe(true);
  expect(
    Boolean(body.data.token) &&
      body.data.token === response.headers.get('set-auth-token'),
  ).toBe(true);
  const current = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${body.data.token}` }),
    query: { disableRefresh: true },
  });
  expect(current?.user.id).toBe(body.data.user.id);
  return body.data;
}

function beforeNative(
  method: 'createVerificationOTP' | 'signInEmailOTP' | 'setPassword',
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
      const original = scoped.api[method];
      vi.spyOn(scoped.api, method).mockImplementation((async (
        ...args: never[]
      ) => {
        await operation(scoped, transaction);
        return (original as (...args: never[]) => Promise<unknown>)(...args);
      }) as never);
      return scoped;
    });
}

function withTestDatabaseHooks(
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
  const child = spawn('bun', ['tests/fixtures/registration-server.ts'], {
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
      child.once('error', () => reject(new Error('独立注册服务器启动失败。')));
      child.once('exit', () => reject(new Error('独立注册服务器提前退出。')));
      lines.once('line', (line) => {
        try {
          const { port } = JSON.parse(line) as { port: number };
          if (!Number.isInteger(port) || port <= 0) throw new Error();
          resolve(port);
        } catch {
          reject(new Error('独立注册服务器端口无效。'));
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

async function canLogin(email: string, value: string) {
  try {
    return Boolean(
      (await isolatedSignInEmail({ body: { email, password: value } })).token,
    );
  } catch {
    return false;
  }
}

describe.skipIf(!testUrl)(
  '无 ID 注册密码归属（独立 PostgreSQL，SMTP 替身）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请显式配置注册独立测试库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_registration_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      ) {
        throw new Error('只允许本机 folinel_registration_test_ 独立空库。');
      }
      for (const table of [user, account, session, verification, auditEvent])
        expect((await db.select().from(table).limit(1)).length).toBe(0);
      expect(
        (await db.select().from(blockedEmailDomain))
          .map(({ domain }) => domain)
          .toSorted(),
      ).toEqual(seedDomains);
      validated = true;
    });
    beforeEach(() => {
      vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
      vi.spyOn(smtp, 'sendEmailChangeCode').mockResolvedValue();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      if (validated) {
        for (const email of usedEmails) {
          await registrationCodeLimiter.delete(email);
          await registrationConfirmLimiter.delete(email);
        }
        usedEmails.clear();
        await db.delete(verification);
        await db.delete(auditEvent);
        await db.delete(user);
        await db
          .delete(blockedEmailDomain)
          .where(notInArray(blockedEmailDomain.domain, seedDomains));
        await db
          .insert(blockedEmailDomain)
          .values(seedDomains.map((domain) => ({ domain })))
          .onConflictDoNothing();
      }
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('申请注册只发码，不提前创建用户、密码或会话，也不返回流程 ID', async () => {
      const response = await post('/api/v1/auth/register', {
        email: 'new@example.com',
        password,
      });
      expect(response.status).toBe(200);
      for (const table of [user, account, session])
        expect((await db.select().from(table)).length).toBe(0);
      expect(vi.mocked(smtp.sendRegistrationCode)).toHaveBeenCalledOnce();
      expect(response.headers.has('set-auth-token')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
      const body = (await response.json()) as { data: Record<string, unknown> };
      expect(Object.keys(body.data).toSorted()).toEqual([
        'expiresAt',
        'resendAfter',
      ]);
    });

    it('有效 OTP 后保存本次密码并直接登录，旧预注册密码不再有效且内部 ID 不变', async () => {
      const email = 'legacy@example.com';
      const created = await auth.api.createUser({
        body: {
          email,
          password: oldPassword,
          name: '旧未验证测试账号',
          role: 'user',
          data: { emailVerified: false },
        },
      });
      const otp = await auth.api.createVerificationOTP({
        body: { email, type: 'sign-in' },
      });
      const response = await post('/api/v1/auth/verify-registration', {
        email,
        otp,
        password,
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: {
          token: string;
          user: { id: string; emailVerified: boolean; role: string };
        };
      };
      expect(body.data.user.id).toBe(created.user.id);
      expect(body.data.user.emailVerified).toBe(true);
      expect(body.data.user.role).toBe('user');
      expect(
        Boolean(body.data.token) &&
          body.data.token === response.headers.get('set-auth-token'),
      ).toBe(true);
      expect(await canLogin(email, password)).toBe(true);
      expect(await canLogin(email, oldPassword)).toBe(false);
      expect(
        (
          await db
            .select()
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'user.registered'))
        ).length,
      ).toBe(1);
    });

    it('完整新注册只在确认时建立普通账号、密码和可用 Bearer', async () => {
      const input = await issue(' New@Example.com ');
      expect((await db.select().from(user)).length).toBe(0);
      expect((await otpRecord(input.email))?.value !== input.otp).toBe(true);
      const result = await successful(await confirm(input), input.email);
      expect((await db.select().from(account)).length).toBe(1);
      expect((await db.select().from(session)).length).toBe(1);
      expect(await otpRecord(input.email)).toBeUndefined();
      expect(await canLogin(input.email, password)).toBe(true);
      expect(
        (await db.select().from(user).where(eq(user.id, result.user.id)))
          .length,
      ).toBe(1);
    });

    it('重复申请不保存任一密码，确认采用本次密码，不激活初始提交', async () => {
      const first = await issue('repeat@example.com', oldPassword);
      await passCooldown(first.email);
      const current = await issue(first.email, password);
      expect((await db.select().from(account)).length).toBe(0);
      await successful(await confirm(current), first.email);
      expect(await canLogin(first.email, password)).toBe(true);
      expect(await canLogin(first.email, oldPassword)).toBe(false);
    });

    it('同邮箱重发只需邮箱并轮换官方记录，当前验证码和本次密码仍可确认', async () => {
      const input = await issue();
      const previousRecord = await otpRecord(input.email);
      await passCooldown(input.email);
      const before = vi.mocked(smtp.sendRegistrationCode).mock.calls.length;
      expect(
        (await post('/api/v1/auth/resend', { email: input.email })).status,
      ).toBe(200);
      const nextOtp = vi.mocked(smtp.sendRegistrationCode).mock.calls[
        before
      ]?.[1] as string;
      const nextRecord = await otpRecord(input.email);
      expect(
        Boolean(
          previousRecord && nextRecord && previousRecord.id !== nextRecord.id,
        ),
      ).toBe(true);
      // 官方六位随机码可能偶然同值；验证记录必须轮换，不虚称保证数字不同。
      if (input.otp !== nextOtp)
        expect((await confirm(input)).status).toBe(400);
      await successful(await confirm({ ...input, otp: nextOtp }), input.email);
      expect(await canLogin(input.email, password)).toBe(true);
    });

    it('清除超过 100 个未证明归属的登录方式和旧会话，只保留新密码及新会话', async () => {
      const previous = await legacy('many@example.com');
      await db.insert(account).values(
        Array.from({ length: 110 }, (_, index) => ({
          id: `old-link-${index}`,
          userId: previous.id,
          accountId: `old-link-${index}`,
          providerId: `unproven-${index}`,
        })),
      );
      await db.insert(session).values(
        Array.from({ length: 110 }, (_, index) => ({
          id: `old-session-${index}`,
          token: `unproven-session-${index}`,
          userId: previous.id,
          expiresAt: new Date(Date.now() + 3_600_000),
          updatedAt: new Date(),
        })),
      );
      const input = await issue(previous.email);
      const result = await successful(await confirm(input), previous.email);
      expect(result.user.id).toBe(previous.id);
      const links = await db
        .select({ providerId: account.providerId })
        .from(account);
      expect(links).toEqual([{ providerId: 'credential' }]);
      expect((await db.select().from(session)).length).toBe(1);
      expect(await canLogin(previous.email, oldPassword)).toBe(false);
      expect(await canLogin(previous.email, password)).toBe(true);
    });

    it.each(['user', 'admin', 'super_admin'] as const)(
      '已验证 %s 不可通过注册或确认覆盖密码',
      async (role) => {
        const previous = await legacy('registered@example.com', true, role);
        const otp = await auth.api.createVerificationOTP({
          body: { email: previous.email, type: 'sign-in' },
        });
        const before = await snapshot();
        expect(
          (
            await post('/api/v1/auth/register', {
              email: previous.email,
              password,
            })
          ).status,
        ).toBe(409);
        expect(
          (await confirm({ email: previous.email, otp, password })).status,
        ).toBe(409);
        await unchanged(before);
        expect(vi.mocked(smtp.sendRegistrationCode)).not.toHaveBeenCalled();
        expect(await canLogin(previous.email, oldPassword)).toBe(true);
        expect(await canLogin(previous.email, password)).toBe(false);
      },
    );

    it.each(['banned', 'admin', 'super_admin'] as const)(
      '未验证账号 %s 不能借注册恢复或提权',
      async (kind) => {
        const previous = await legacy(
          'restricted@example.com',
          false,
          kind === 'banned' ? 'user' : kind,
        );
        if (kind === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, previous.id));
        const otp = await auth.api.createVerificationOTP({
          body: { email: previous.email, type: 'sign-in' },
        });
        const before = await snapshot();
        expect(
          (
            await post('/api/v1/auth/register', {
              email: previous.email,
              password,
            })
          ).status,
        ).toBe(403);
        expect(
          (await confirm({ email: previous.email, otp, password })).status,
        ).toBe(403);
        await unchanged(before);
      },
    );

    it.each(['alice@outlook.com', 'alice@team.hotmail.com', 'alice@LIVE.COM'])(
      '申请、重发、确认都执行注册域名规则 %s',
      async (email) => {
        expect(
          (await post('/api/v1/auth/register', { email, password })).status,
        ).toBe(403);
        expect((await post('/api/v1/auth/resend', { email })).status).toBe(403);
        expect((await confirm({ email, otp: '123456', password })).status).toBe(
          403,
        );
        expect((await db.select().from(verification)).length).toBe(0);
        expect(vi.mocked(smtp.sendRegistrationCode)).not.toHaveBeenCalled();
      },
    );

    it('已有已验证禁用域名用户仍可密码登录，不变成注册密码覆盖', async () => {
      const previous = await legacy('existing@outlook.com', true);
      expect(await canLogin(previous.email, oldPassword)).toBe(true);
      expect(
        (
          await post('/api/v1/auth/register', {
            email: previous.email,
            password,
          })
        ).status,
      ).toBe(409);
    });

    it('前端角色、目标 ID 和其他账号的 Cookie／Bearer 不影响注册主体', async () => {
      const other = await legacy('other@example.com', true);
      const signed = await isolatedSignInEmail({
        body: { email: other.email, password: oldPassword },
        returnHeaders: true,
      });
      const input = await issue();
      const result = await successful(
        await confirm(
          input,
          { userId: other.id, role: 'super_admin', registrationId: 'ignored' },
          {
            authorization: `Bearer ${signed.headers.get('set-auth-token')}`,
            cookie: signed.headers.get('set-cookie') ?? '',
          },
        ),
        input.email,
      );
      expect(result.user.id === other.id).toBe(false);
      expect(
        (
          await db
            .select({ role: user.role })
            .from(user)
            .where(eq(user.id, other.id))
        )[0]?.role,
      ).toBe('user');
      expect(await canLogin(other.email, oldPassword)).toBe(true);
    });

    it('错误 OTP 保存五次计数，之后正确码和清除内存限流也不能绕过', async () => {
      const input = await issue();
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        const response = await confirm({ ...input, otp: wrongCode(input.otp) });
        expect(response.status).toBe(attempt === 5 ? 403 : 400);
        expect(
          (await otpRecord(input.email))?.value.endsWith(`:${attempt}`),
        ).toBe(true);
        expect(response.headers.has('set-auth-token')).toBe(false);
      }
      await registrationConfirmLimiter.delete(input.email);
      expect((await confirm(input)).status).toBe(403);
      expect((await otpRecord(input.email))?.value.endsWith(':5')).toBe(true);
      for (const table of [user, account, session, auditEvent])
        expect((await db.select().from(table)).length).toBe(0);
    });

    it('错误后未耗尽的正确码仍可确认，新旧注册请求没有独立密码状态', async () => {
      const input = await issue();
      expect(
        (await confirm({ ...input, otp: wrongCode(input.otp) })).status,
      ).toBe(400);
      await successful(await confirm(input), input.email);
    });

    it('其他邮箱和邮箱验证用途的 OTP 不能作为注册证明', async () => {
      const input = await issue();
      const before = await snapshot();
      expect(
        (await confirm({ ...input, email: 'different@example.com' })).status,
      ).toBe(400);
      await unchanged(before);
      const otp = await auth.api.createVerificationOTP({
        body: { email: 'purpose@example.com', type: 'email-verification' },
      });
      expect(
        (await confirm({ email: 'purpose@example.com', otp, password })).status,
      ).toBe(400);
      expect(
        (
          await otpRecord('purpose@example.com', 'email-verification')
        )?.value.endsWith(':0'),
      ).toBe(true);
    });

    it('同邮箱并发申请只发一封邮件，另一请求读取跨进程发送间隔', async () => {
      const responses = await Promise.all([
        post('/api/v1/auth/register', {
          email: 'parallel@example.com',
          password,
        }),
        post('/api/v1/auth/resend', { email: 'parallel@example.com' }),
      ]);
      expect(responses.map((response) => response.status).toSorted()).toEqual([
        200, 429,
      ]);
      expect(vi.mocked(smtp.sendRegistrationCode)).toHaveBeenCalledOnce();
      expect((await db.select().from(user)).length).toBe(0);
    });

    it('确认成功和错误耗尽均不绕过持久重发间隔', async () => {
      const input = await issue();
      for (let attempt = 0; attempt < 5; attempt += 1)
        await confirm({ ...input, otp: wrongCode(input.otp) });
      await registrationCodeLimiter.delete(input.email);
      const denied = await post('/api/v1/auth/resend', { email: input.email });
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get('retry-after')) > 0).toBe(true);
      await passCooldown(input.email);
      await registrationConfirmLimiter.delete(input.email);
      const next = await issue(input.email);
      await successful(await confirm(next), input.email);
      expect(
        (await post('/api/v1/auth/resend', { email: input.email })).status,
      ).toBe(409);
    });

    it('并发确认和成功重放只创建一个账号、凭据、会话和成功审计', async () => {
      const input = await issue();
      const responses = await Promise.all([confirm(input), confirm(input)]);
      expect(responses.map((response) => response.status).toSorted()).toEqual([
        200, 409,
      ]);
      const before = await snapshot();
      expect((await confirm({ ...input, password: oldPassword })).status).toBe(
        409,
      );
      await unchanged(before);
      for (const table of [user, account, session, loginDevice])
        expect((await db.select().from(table)).length).toBe(1);
      expect(
        (await db.select({ type: auditEvent.eventType }).from(auditEvent))
          .map((row) => row.type)
          .toSorted(),
      ).toEqual(['session.device_logged_in', 'user.registered']);
    });

    it('并发错误累计精确五次，不创建半成品账号', async () => {
      const input = await issue();
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          confirm({ ...input, otp: wrongCode(input.otp) }),
        ),
      );
      expect(responses.map((response) => response.status).toSorted()).toEqual([
        400, 400, 400, 400, 403,
      ]);
      expect((await otpRecord(input.email))?.value.endsWith(':5')).toBe(true);
    });

    it('两个独立 Bun 进程经真实 HTTP，错误次数不丢失，正确确认只提交一次', async () => {
      const input = await issue();
      const servers: Awaited<ReturnType<typeof independentServer>>[] = [];
      const send = (origin: string, body: typeof input) =>
        fetch(`${origin}/api/v1/auth/verify-registration`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      try {
        const first = await independentServer();
        servers.push(first);
        const second = await independentServer();
        servers.push(second);
        for (const server of servers) {
          const response = await fetch(
            `${server.origin}/api/v1/auth/register`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ email: input.email, password }),
            },
          );
          // 两个进程均没有内存发码点数，仍不能绕过数据库间隔进入 SMTP。
          expect(response.status).toBe(429);
        }
        const guesses = await Promise.all(
          Array.from({ length: 5 }, (_, index) =>
            send(index % 2 ? first.origin : second.origin, {
              ...input,
              otp: wrongCode(input.otp),
            }),
          ),
        );
        expect(guesses.map((response) => response.status).toSorted()).toEqual([
          400, 400, 400, 400, 403,
        ]);
        expect((await send(first.origin, input)).status).toBe(403);
        const next = await issue('next@example.com');
        const responses = await Promise.all([
          send(first.origin, next),
          send(second.origin, next),
        ]);
        expect(responses.map((response) => response.status).toSorted()).toEqual(
          [200, 409],
        );
        expect(
          (await db.select({ type: auditEvent.eventType }).from(auditEvent))
            .map((row) => row.type)
            .toSorted(),
        ).toEqual(['session.device_logged_in', 'user.registered']);
      } finally {
        await Promise.all(servers.map((server) => server.stop()));
      }
    }, 30_000);

    it('SMTP 失败不保存新 OTP、用户、密码或会话，恢复后可以重新申请', async () => {
      vi.mocked(smtp.sendRegistrationCode).mockRejectedValue(
        new Error('不应回显的 SMTP 错误'),
      );
      const failed = await post('/api/v1/auth/register', {
        email: 'smtp@example.com',
        password,
      });
      expect(failed.status).toBe(503);
      for (const table of [user, account, session, auditEvent, verification])
        expect((await db.select().from(table)).length).toBe(0);
      vi.mocked(smtp.sendRegistrationCode).mockResolvedValue();
      await issue('smtp@example.com');
    });

    it('真实 SMTP helper 捕获失败时仍检查投递标记，不会吞成发码成功', async () => {
      vi.mocked(smtp.sendRegistrationCode).mockRestore();
      // 发送地址检查先于任何网络连接，禁止把这个测试变成真实发信。
      vi.stubEnv('SMTP_FROM', 'invalid@example.test');
      const response = await post('/api/v1/auth/register', {
        email: 'delivery-marker@example.com',
        password,
      });
      expect(response.status).toBe(503);
      for (const table of [user, account, session, verification, auditEvent])
        expect((await db.select().from(table)).length).toBe(0);
    });

    it.each(['initial', 'resend'] as const)(
      '官方生成返回 OTP 但 hook 拒绝保存时，%s 不发邮件且恢复原状态',
      async (kind) => {
        const email = 'unsaved@example.com';
        const previous = kind === 'resend' ? await issue(email) : undefined;
        if (previous) await passCooldown(email);
        const before = await snapshot();
        const sent = vi.mocked(smtp.sendRegistrationCode).mock.calls.length;
        let rejectedAtCreate = false;
        const interception = withTestDatabaseHooks({
          verification: {
            create: {
              before: async () => {
                rejectedAtCreate = true;
                return false;
              },
            },
          },
        });
        try {
          const response = await post(
            kind === 'initial'
              ? '/api/v1/auth/register'
              : '/api/v1/auth/resend',
            { email, password },
          );
          expect(response.status).toBe(500);
          expect(rejectedAtCreate).toBe(true);
          expect(vi.mocked(smtp.sendRegistrationCode).mock.calls.length).toBe(
            sent,
          );
          await unchanged(before);
        } finally {
          interception.mockRestore();
        }
        if (previous) await successful(await confirm(previous), email);
        else await issue(email);
      },
    );

    it.each(['otp', 'cooldown'] as const)(
      '发码 %s 保存阶段的真实 SQL 故障不发送不可用验证码，修复后可重试',
      async (part) => {
        const email = 'code-sql-fault@example.com';
        const before = await snapshot();
        let failedAtSave = false;
        const interception = withTestDatabaseHooks((transaction) => ({
          verification: {
            create: {
              before: async (record) => {
                if ((record.value === 'cooldown') === (part === 'cooldown')) {
                  failedAtSave = true;
                  await transaction.execute(
                    sql`select * from registration_test_missing_table`,
                  );
                }
              },
            },
          },
        }));
        try {
          expect(
            (await post('/api/v1/auth/register', { email, password })).status,
          ).toBe(500);
          expect(failedAtSave).toBe(true);
          expect(vi.mocked(smtp.sendRegistrationCode)).not.toHaveBeenCalled();
          await unchanged(before);
        } finally {
          interception.mockRestore();
        }
        await issue(email);
      },
    );

    it('SMTP 已接受后规则变更会回滚发码，恢复规则后仍可重新申请', async () => {
      const before = await snapshot();
      vi.mocked(smtp.sendRegistrationCode).mockImplementation(async () => {
        await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
      });
      expect(
        (
          await post('/api/v1/auth/register', {
            email: 'late-rule@example.com',
            password,
          })
        ).status,
      ).toBe(403);
      expect(vi.mocked(smtp.sendRegistrationCode)).toHaveBeenCalledOnce();
      await unchanged(before);
      await db
        .delete(blockedEmailDomain)
        .where(eq(blockedEmailDomain.domain, 'example.com'));
      vi.mocked(smtp.sendRegistrationCode).mockResolvedValue();
      await issue('late-rule@example.com');
    });

    it('重发 SMTP 失败恢复旧验证码、错误次数和发送间隔', async () => {
      const input = await issue();
      expect(
        (await confirm({ ...input, otp: wrongCode(input.otp) })).status,
      ).toBe(400);
      await passCooldown(input.email);
      const before = await snapshot();
      vi.mocked(smtp.sendRegistrationCode).mockRejectedValue(
        new Error('不应回显'),
      );
      expect(
        (await post('/api/v1/auth/resend', { email: input.email })).status,
      ).toBe(503);
      await unchanged(before);
      vi.mocked(smtp.sendRegistrationCode).mockResolvedValue();
      await successful(await confirm(input), input.email);
    });

    it.each(['new', 'legacy'] as const)(
      '实际密码 SQL 故障恢复 %s 的全部状态和正确码，修复后仍可确认',
      async (kind) => {
        const email = 'password-fault@example.com';
        if (kind === 'legacy') await legacy(email);
        const input = await issue(email);
        const before = await snapshot();
        const interception = beforeNative(
          'setPassword',
          async (scoped, transaction) => {
            const context = await scoped.$context;
            vi.spyOn(context.internalAdapter, 'linkAccount').mockImplementation(
              (async () => {
                // 在凭据保存步骤触发真实 SQL 失败，不让密码哈希进入失败行日志。
                await transaction.execute(
                  sql`select * from registration_test_missing_table`,
                );
              }) as never,
            );
          },
        );
        try {
          const response = await confirm(input);
          expect(response.status).toBe(500);
          expect(response.headers.has('set-auth-token')).toBe(false);
          await unchanged(before);
        } finally {
          interception.mockRestore();
        }
        await successful(await confirm(input), email);
        expect(await canLogin(email, password)).toBe(true);
      },
    );

    it.each(['session', 'audit'] as const)(
      '实际 %s SQL 故障不能返回部分成功，修复后可用同一码重试',
      async (part) => {
        const input = await issue();
        const before = await snapshot();
        const interception =
          part === 'session'
            ? beforeNative('signInEmailOTP', async (scoped, transaction) => {
                const context = await scoped.$context;
                vi.spyOn(
                  context.internalAdapter,
                  'createSession',
                ).mockImplementation((async () => {
                  // 不使用会输出动态 token 的会话插入 CHECK 故障。
                  await transaction.execute(
                    sql`select * from registration_test_missing_table`,
                  );
                }) as never);
              })
            : undefined;
        if (part === 'audit')
          await db.execute(
            sql`alter table audit_event add constraint registration_test_reject_audit check (event_type <> 'user.registered')`,
          );
        try {
          expect((await confirm(input)).status).toBe(500);
          await unchanged(before);
        } finally {
          if (part === 'session') interception?.mockRestore();
          else
            await db.execute(
              sql`alter table audit_event drop constraint registration_test_reject_audit`,
            );
        }
        await successful(await confirm(input), input.email);
      },
    );

    it('官方第五次错误计数 SQL 失败回滚次数，修复后仍精确耗尽', async () => {
      const input = await issue();
      for (let attempt = 0; attempt < 4; attempt += 1)
        expect(
          (await confirm({ ...input, otp: wrongCode(input.otp) })).status,
        ).toBe(400);
      const before = await snapshot();
      const interception = beforeNative(
        'signInEmailOTP',
        async (scoped, transaction) => {
          const context = await scoped.$context;
          const create = context.internalAdapter.createVerificationValue;
          vi.spyOn(
            context.internalAdapter,
            'createVerificationValue',
          ).mockImplementation(async (...args) => {
            // 只使第五次计数写入中断；不让 OTP 哈希进入 PostgreSQL CHECK 详情。
            if (args[0].value.endsWith(':5'))
              await transaction.execute(
                sql`select * from registration_test_missing_table`,
              );
            return create(...args);
          });
        },
      );
      try {
        expect(
          (await confirm({ ...input, otp: wrongCode(input.otp) })).status,
        ).toBe(500);
        await unchanged(before);
      } finally {
        interception.mockRestore();
      }
      expect(
        (await confirm({ ...input, otp: wrongCode(input.otp) })).status,
      ).toBe(403);
      expect((await otpRecord(input.email))?.value.endsWith(':5')).toBe(true);
    });

    it('密码保存前其他连接看不到新用户和会话，规则变更会回滚整个注册', async () => {
      const input = await issue();
      const before = await snapshot();
      beforeNative('setPassword', async () => {
        await unchanged(before);
        await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
      });
      expect((await confirm(input)).status).toBe(403);
      await unchanged(before);
    });

    it('原生找到错误用户也不允许将密码落到另一账号，事务恢复全部身份', async () => {
      const input = await issue();
      const other = await legacy('unrelated@example.com');
      const otherData = await (
        await auth.$context
      ).internalAdapter.findUserByEmail(other.email);
      const before = await snapshot();
      beforeNative('signInEmailOTP', async (scoped) => {
        const context = await scoped.$context;
        vi.spyOn(context.internalAdapter, 'findUserByEmail').mockResolvedValue(
          otherData,
        );
      });
      expect((await confirm(input)).status).toBe(500);
      await unchanged(before);
    });

    it('过期仍能识别时返回 410；被库清理后返回 400，不创建账号', async () => {
      const input = await issue();
      await db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(verification.identifier, `sign-in-otp-${input.email}`));
      expect((await confirm(input)).status).toBe(410);
      expect((await confirm(input)).status).toBe(400);
      expect((await db.select().from(user)).length).toBe(0);
    });

    it.each([
      {},
      { email: 'new@example.com', otp: '123456' },
      { email: 'bad-email', otp: '123456', password },
      { email: 'new@example.com', otp: '１２３４５６', password },
      { email: 'new@example.com', otp: 123456, password },
      { email: 'new@example.com', otp: '123456', password: 'short' },
    ])('错误正文不消费 OTP 或尝试点 %j', async (body) => {
      const input = await issue();
      const before = await snapshot();
      expect(
        (await post('/api/v1/auth/verify-registration', body)).status,
      ).toBe(422);
      await unchanged(before);
      await successful(await confirm(input), input.email);
    });

    it('缺码的合法确认受每邮箱 10 次内存限制，失败不返回任何会话', async () => {
      for (let attempt = 0; attempt < 10; attempt += 1)
        expect(
          (
            await confirm({
              email: 'missing@example.com',
              otp: '123456',
              password,
            })
          ).status,
        ).toBe(400);
      const response = await confirm({
        email: 'missing@example.com',
        otp: '123456',
        password,
      });
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after')) > 0).toBe(true);
      expect(response.headers.has('set-auth-token')).toBe(false);
    });

    it.each([
      '/api/auth/sign-up/email',
      '/api/auth/email-otp/verify-email',
      '/api/auth/sign-in/email-otp',
      '/api/auth/email-otp/send-verification-otp',
      '/api/auth/set-password',
      '/api/auth/reset-password',
      '/api/auth/admin/create-user',
    ])('原生入口 %s 不能绕过验证码后保存密码的流程', async (path) => {
      expect(
        (
          await post(path, {
            email: 'new@example.com',
            otp: '123456',
            password,
          })
        ).status,
      ).toBe(404);
      expect((await db.select().from(user)).length).toBe(0);
    });
  },
);
