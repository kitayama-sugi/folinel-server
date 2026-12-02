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
import { passwordResetConfirmLimiter } from '../src/auth/password-reset-confirm';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import {
  isolatedDeviceHeaders,
  isolatedSignInEmail,
} from './fixtures/login-device';
import { usingVerificationCreateHooks } from './fixtures/verification-hooks';

const mocks = vi.hoisted(() => ({
  sendPasswordResetCode: vi.fn(),
  registration: vi.fn(),
  emailChange: vi.fn(),
}));
vi.mock('../src/email/smtp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/email/smtp')>()),
  sendPasswordResetCode: mocks.sendPasswordResetCode,
  sendRegistrationCode: mocks.registration,
  sendEmailChangeCode: mocks.emailChange,
}));

const testUrl = process.env.PASSWORD_RESET_CONFIRM_TEST_DATABASE_URL;
const { auth, authHandler } = authConfig;
const authOptions: BetterAuthOptions = auth.options;
const app = createApp(authHandler, { docsEnabled: false });
const endpoint = '/api/v1/auth/password-reset/confirm';
const password = 'OldPasswordResetConfirm123!';
const newPassword = 'NewPasswordResetConfirm456!';
const usedEmails = new Set<string>();
let validated = false;

async function fixture(
  email = 'reset-confirm@example.com',
  options: {
    role?: 'user' | 'admin' | 'super_admin';
    emailVerified?: boolean;
    password?: string;
  } = {},
) {
  usedEmails.add(email);
  return (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离找回确认测试',
        role: options.role ?? 'user',
        password: options.password ?? password,
        data: { emailVerified: options.emailVerified ?? true },
      },
    })
  ).user;
}
function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  method = 'POST',
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}
async function issue(email: string) {
  const calls = mocks.sendPasswordResetCode.mock.calls.length;
  expect(
    (await post('/api/v1/auth/password-reset/request', { email })).status,
  ).toBe(200);
  const otp = mocks.sendPasswordResetCode.mock.calls[calls]?.[1];
  if (typeof otp !== 'string' || !/^[0-9]{6}$/.test(otp))
    throw new Error('测试找回验证码未发出。');
  return otp;
}
async function snapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    codes: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}

async function accountSnapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}
function confirm(
  email: string,
  otp: string,
  value = newPassword,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  usedEmails.add(email.trim().toLowerCase());
  return post(endpoint, { ...extra, email, otp, password: value }, headers);
}
async function signIn(email: string, value = password) {
  return post(
    '/api/auth/sign-in/email',
    { email, password: value },
    await isolatedDeviceHeaders(email),
  );
}
async function signedToken(email: string, value = password) {
  const result = await isolatedSignInEmail({
    body: { email, password: value },
    returnHeaders: true,
  });
  const token = result.headers.get('set-auth-token');
  if (!token) throw new Error('测试会话未建立。');
  return token;
}
async function readSession(token: string) {
  return auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
    query: { disableRefresh: true, disableCookieCache: true },
  });
}
async function otpRecord(email: string) {
  return (
    await db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `forget-password-otp-${email}`))
  )[0];
}
async function passCooldown(email: string) {
  await db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61_000) })
    .where(eq(verification.identifier, `password-reset-request:${email}`));
  await passwordResetRequestLimiter.delete(email);
}
async function assertFailure(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code } });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
}
type ScopedAuth = ReturnType<typeof authConfig.createTransactionAuth>;
type Database = Parameters<typeof authConfig.createTransactionAuth>[0];
function beforeNativeReset(
  operation: (scoped: ScopedAuth, transaction: Database) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const scoped = factory(transaction, options);
      const reset = scoped.api.resetPasswordEmailOTP;
      vi.spyOn(scoped.api, 'resetPasswordEmailOTP').mockImplementation((async (
        ...args: never[]
      ) => {
        await operation(scoped, transaction);
        return (reset as (...args: never[]) => Promise<unknown>)(...args);
      }) as never);
      return scoped;
    });
}
type AccountUpdateHooks = NonNullable<
  NonNullable<
    NonNullable<BetterAuthOptions['databaseHooks']>['account']
  >['update']
>;
function withAccountUpdateHooks(
  hooks: AccountUpdateHooks | ((transaction: Database) => AccountUpdateHooks),
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const previous = authOptions.databaseHooks;
      const original = previous?.account?.update;
      const extra = typeof hooks === 'function' ? hooks(transaction) : hooks;
      authOptions.databaseHooks = {
        ...previous,
        account: {
          ...previous?.account,
          update: {
            before: async (record, context) => {
              const result = await original?.before?.(record, context);
              if (result === false) return false;
              const actual =
                result && typeof result === 'object'
                  ? ({ ...record, ...result.data } as typeof record)
                  : record;
              const changed = await extra.before?.(actual, context);
              if (changed === false) return false;
              return changed && typeof changed === 'object'
                ? { data: { ...actual, ...changed.data } }
                : result;
            },
            after: async (record, context) => {
              await original?.after?.(record, context);
              await extra.after?.(record, context);
            },
          },
        },
      };
      try {
        return factory(transaction, options);
      } finally {
        authOptions.databaseHooks = previous;
      }
    });
}
type VerificationCreateHooks = NonNullable<
  NonNullable<
    NonNullable<BetterAuthOptions['databaseHooks']>['verification']
  >['create']
>;
function withVerificationHooks(hooks: VerificationCreateHooks) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) =>
      usingVerificationCreateHooks(auth, hooks, () =>
        factory(transaction, options),
      ),
    );
}
function afterNativeReset(
  operation: (transaction: Database) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const previous = authOptions.emailAndPassword;
      if (!previous) throw new Error('测试密码配置不存在。');
      authOptions.emailAndPassword = {
        ...previous,
        onPasswordReset: async (...args) => {
          await previous?.onPasswordReset?.(...args);
          await operation(transaction);
        },
      };
      try {
        return factory(transaction, options);
      } finally {
        authOptions.emailAndPassword = previous;
      }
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
    if (sqlCode(error) !== '55P03') throw new Error('用户行锁测试失败。');
    locked = true;
  }
  expect(locked).toBe(true);
}
async function independentServer() {
  const child = spawn(
    'bun',
    ['tests/fixtures/password-reset-confirm-server.ts'],
    {
      env: {
        ...process.env,
        DATABASE_URL: testUrl,
        SMTP_FROM: 'invalid@example.test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立找回确认服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立找回确认服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const { port } = JSON.parse(line) as { port: number };
          if (!Number.isInteger(port) || port <= 0) throw new Error();
          resolve(port);
        } catch {
          reject(new Error('独立找回确认服务器端口无效。'));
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
  '找回密码确认（独立 PostgreSQL，禁止真实发信）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请明确选择找回确认隔离库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_password_reset_confirm_test_[a-z0-9_]+$/.test(
          target.pathname,
        ) ||
        target.search
      )
        throw new Error(
          '只允许本机 folinel_password_reset_confirm_test_ 独立空库。',
        );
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
      for (const sender of Object.values(mocks))
        sender.mockReset().mockResolvedValue(undefined);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      if (validated) {
        for (const email of usedEmails) {
          await passwordResetRequestLimiter.delete(email);
          await passwordResetConfirmLimiter.delete(email);
        }
        usedEmails.clear();
        await db.delete(verification);
        await db.delete(auditEvent);
        await db.delete(user);
      }
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('有效找回码重置密码并撤销全部旧会话，不自动登录，写一次成功审计', async () => {
      const target = await fixture();
      await isolatedSignInEmail({ body: { email: target.email, password } });
      const otp = await issue(target.email);
      const response = await post(endpoint, {
        email: target.email,
        otp,
        password: newPassword,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ data: { reset: true } });
      expect(
        response.headers.has('set-cookie') ||
          response.headers.has('set-auth-token'),
      ).toBe(false);
      expect((await db.select().from(session)).length).toBe(0);
      const [stored] = await db
        .select()
        .from(account)
        .where(eq(account.userId, target.id));
      const context = await auth.$context;
      expect(
        Boolean(
          stored?.password &&
            (await context.password.verify({
              hash: stored.password,
              password: newPassword,
            })),
        ),
      ).toBe(true);
      expect(
        (await db.select().from(auditEvent)).map(({ eventType }) => eventType),
      ).toEqual(['user.password_reset']);
    });

    it('错误码不能重置，官方错误计数持久增加但账号／密码／会话不变', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const before = JSON.parse(await snapshot()) as Record<string, unknown>;
      const wrong = otp === '000000' ? '111111' : '000000';
      const response = await post(endpoint, {
        email: target.email,
        otp: wrong,
        password: newPassword,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'INVALID_VERIFICATION_CODE' },
      });
      const after = JSON.parse(await snapshot()) as Record<string, unknown>;
      for (const key of ['users', 'accounts', 'sessions', 'audits'])
        expect(JSON.stringify(after[key]) === JSON.stringify(before[key])).toBe(
          true,
        );
      const [record] = await db
        .select()
        .from(verification)
        .where(
          eq(verification.identifier, `forget-password-otp-${target.email}`),
        );
      expect(record?.value.endsWith(':1')).toBe(true);
    });

    it('有效码提交原密码返回409并回滚，仍能用同码设置不同密码', async () => {
      const target = await fixture();
      await isolatedSignInEmail({ body: { email: target.email, password } });
      const otp = await issue(target.email);
      const before = await snapshot();
      const response = await post(endpoint, {
        email: target.email,
        otp,
        password,
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: 'PASSWORD_UNCHANGED' },
      });
      expect((await snapshot()) === before).toBe(true);
      expect(
        (
          await post(endpoint, {
            email: target.email,
            otp,
            password: newPassword,
          })
        ).status,
      ).toBe(200);
    });

    it.each(['user', 'admin', 'super_admin'] as const)(
      '角色%s能凭邮箱证明重置，身份／资料／验证状态保持不变',
      async (role) => {
        const target = await fixture(`reset-${role}@example.com`, { role });
        await db
          .update(user)
          .set({
            image: 'https://example.test/avatar.png',
            banReason: '历史只读线索',
          })
          .where(eq(user.id, target.id));
        const before = JSON.stringify(await db.select().from(user));
        const otp = await issue(target.email);
        const response = await confirm(target.email, otp);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ data: { reset: true } });
        expect(JSON.stringify(await db.select().from(user)) === before).toBe(
          true,
        );
        expect((await db.select().from(session)).length).toBe(0);
        const events = await db.select().from(auditEvent);
        expect(events.length).toBe(1);
        expect(
          events[0]?.actorUserId === target.id &&
            events[0]?.target === target.id &&
            events[0]?.eventType === 'user.password_reset',
        ).toBe(true);
        expect(events[0]?.outcome).toBe('success');
        expect(mocks.sendPasswordResetCode).toHaveBeenCalledTimes(1);
        expect(mocks.registration).not.toHaveBeenCalled();
        expect(mocks.emailChange).not.toHaveBeenCalled();
      },
    );

    it('邮箱trim／小写规范化，已有禁用域名及子域名不拦截确认', async () => {
      const target = await fixture('reset@sub.outlook.com');
      const otp = await issue(target.email);
      expect((await confirm(' Reset@Sub.Outlook.Com ', otp)).status).toBe(200);
      expect((await signIn(target.email, newPassword)).status).toBe(200);
    });

    it('完整清理超过100条会话及过期／代登录残留，只影响目标账号', async () => {
      const target = await fixture();
      const other = await fixture('reset-unaffected@example.com');
      const token = await signedToken(target.email);
      const otherToken = await signedToken(other.email);
      const otherBefore = await accountSnapshot();
      const current = new Date();
      await db.insert(session).values(
        Array.from({ length: 125 }, (_, index) => ({
          id: `reset-session-${index}`,
          token: `isolated-reset-session-${index}`,
          userId: target.id,
          createdAt: current,
          updatedAt: current,
          expiresAt: new Date(
            current.getTime() + (index % 2 ? 60_000 : -60_000),
          ),
          impersonatedBy: index % 3 ? null : other.id,
        })),
      );
      const otp = await issue(target.email);
      expect(
        (
          await confirm(
            target.email,
            otp,
            newPassword,
            {
              userId: other.id,
              role: 'super_admin',
              revokeSessions: false,
              autoSignIn: true,
            },
            { authorization: `Bearer ${otherToken}`, cookie: 'ignored-cookie' },
          )
        ).status,
      ).toBe(200);
      expect(
        (await db.select().from(session).where(eq(session.userId, target.id)))
          .length,
      ).toBe(0);
      expect((await readSession(token)) === null).toBe(true);
      expect(Boolean(await readSession(otherToken))).toBe(true);
      const otherAfter = JSON.parse(await accountSnapshot()) as Record<
        string,
        Array<{ id: string; userId?: string }>
      >;
      const otherInitial = JSON.parse(otherBefore) as typeof otherAfter;
      for (const key of ['users', 'accounts', 'sessions']) {
        const selectOther = (rows: Array<{ id: string; userId?: string }>) =>
          rows.filter((row) => row.id === other.id || row.userId === other.id);
        expect(
          JSON.stringify(selectOther(otherAfter[key] ?? [])) ===
            JSON.stringify(selectOther(otherInitial[key] ?? [])),
        ).toBe(true);
      }
      expect((await signIn(target.email)).status).toBe(401);
      expect((await signIn(target.email, newPassword)).status).toBe(200);
    });

    it.each([
      {
        label: '未知邮箱',
        change: 'missing',
        status: 404,
        code: 'EMAIL_NOT_REGISTERED',
      },
      {
        label: '发码后取消验证',
        change: 'unverified',
        status: 403,
        code: 'EMAIL_NOT_VERIFIED',
      },
      {
        label: '发码后停用',
        change: 'banned',
        status: 403,
        code: 'USER_BANNED',
      },
      {
        label: '存量停用已到期仍不自动恢复',
        change: 'expired_ban',
        status: 403,
        code: 'USER_BANNED',
      },
    ])(
      '$label ：确认重新检查资格，不消费验证码或恢复身份',
      async ({ change, status, code }) => {
        const target = await fixture();
        const otp = await issue(target.email);
        let email = target.email;
        if (change === 'missing') email = 'missing-confirm@example.com';
        else if (change === 'unverified')
          await db
            .update(user)
            .set({ emailVerified: false })
            .where(eq(user.id, target.id));
        else
          await db
            .update(user)
            .set({
              banned: true,
              emailVerified: false,
              banReason: '隔离停用原因',
              banExpires:
                change === 'expired_ban' ? new Date(Date.now() - 60_000) : null,
            })
            .where(eq(user.id, target.id));
        const before = await snapshot();
        await assertFailure(await confirm(email, otp), status, code);
        expect((await snapshot()) === before).toBe(true);
      },
    );

    it('发码后邮箱改变时旧邮箱404，新邮箱也不能使用旧邮箱用途的验证码', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const changedEmail = 'changed-reset@example.com';
      usedEmails.add(changedEmail);
      await db
        .update(user)
        .set({ email: changedEmail })
        .where(eq(user.id, target.id));
      const before = await snapshot();
      await assertFailure(
        await confirm(target.email, otp),
        404,
        'EMAIL_NOT_REGISTERED',
      );
      await assertFailure(
        await confirm(changedEmail, otp),
        400,
        'INVALID_VERIFICATION_CODE',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('成功单次消费后不能重放或再改密码，发送间隔保留', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const identifier = `password-reset-request:${target.email}`;
      const intervalBefore = JSON.stringify(
        await db
          .select()
          .from(verification)
          .where(eq(verification.identifier, identifier)),
      );
      expect((await confirm(target.email, otp)).status).toBe(200);
      const before = await snapshot();
      await assertFailure(
        await confirm(target.email, otp, `${newPassword}again`),
        400,
        'INVALID_VERIFICATION_CODE',
      );
      expect((await snapshot()) === before).toBe(true);
      expect(
        JSON.stringify(
          await db
            .select()
            .from(verification)
            .where(eq(verification.identifier, identifier)),
        ) === intervalBefore,
      ).toBe(true);
      const response = await post('/api/v1/auth/password-reset/request', {
        email: target.email,
      });
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after')) > 0).toBe(true);
    });

    it('五次错误持久耗尽，清空内存限流或重开实例也不能用正确码绕过', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const wrong = otp === '000000' ? '111111' : '000000';
      const before = await accountSnapshot();
      const source = await otpRecord(target.email);
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await assertFailure(
          await confirm(target.email, wrong),
          attempt === 5 ? 403 : 400,
          attempt === 5
            ? 'PASSWORD_RESET_ATTEMPTS_EXCEEDED'
            : 'INVALID_VERIFICATION_CODE',
        );
        const current = await otpRecord(target.email);
        expect(current?.value.endsWith(`:${attempt}`)).toBe(true);
        expect(
          current?.expiresAt.getTime() === source?.expiresAt.getTime(),
        ).toBe(true);
        expect((await accountSnapshot()) === before).toBe(true);
      }
      await passwordResetConfirmLimiter.delete(target.email);
      const exhausted = await snapshot();
      await assertFailure(
        await confirm(target.email, otp),
        403,
        'PASSWORD_RESET_ATTEMPTS_EXCEEDED',
      );
      expect((await snapshot()) === exhausted).toBe(true);
      await passCooldown(target.email);
      const fresh = await issue(target.email);
      expect((await otpRecord(target.email))?.value.endsWith(':0')).toBe(true);
      expect((await confirm(target.email, fresh)).status).toBe(200);
    });

    it('四次错误后正确码仍可成功，不额外耗一次错误', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const wrong = otp === '000000' ? '111111' : '000000';
      for (let attempt = 0; attempt < 4; attempt += 1)
        expect((await confirm(target.email, wrong)).status).toBe(400);
      expect((await confirm(target.email, otp)).status).toBe(200);
      expect((await db.select().from(auditEvent)).length).toBe(1);
    });

    it('同邮箱并发错误不能丢计数，第五次之后的错误及正确码均耗尽', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const wrong = otp === '000000' ? '111111' : '000000';
      const responses = await Promise.all(
        Array.from({ length: 6 }, () => confirm(target.email, wrong)),
      );
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        400, 400, 400, 400, 403, 403,
      ]);
      expect((await otpRecord(target.email))?.value.endsWith(':5')).toBe(true);
      await assertFailure(
        await confirm(target.email, otp),
        403,
        'PASSWORD_RESET_ATTEMPTS_EXCEEDED',
      );
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it.each(['sign-in', 'email-verification'] as const)(
      '不能把%s用途验证码当成找回密码证明',
      async (type) => {
        const target = await fixture();
        const otp = await auth.api.createVerificationOTP({
          body: { email: target.email, type },
        });
        const before = await snapshot();
        await assertFailure(
          await confirm(target.email, otp),
          400,
          'INVALID_VERIFICATION_CODE',
        );
        expect((await snapshot()) === before).toBe(true);
      },
    );

    it('不同邮箱的找回码不能跨账号使用，原邮箱的码和错误次数不受影响', async () => {
      const target = await fixture();
      const other = await fixture('other-code@example.com');
      const otp = await issue(target.email);
      const before = await snapshot();
      await assertFailure(
        await confirm(other.email, otp),
        400,
        'INVALID_VERIFICATION_CODE',
      );
      expect((await snapshot()) === before).toBe(true);
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it.each(['valid', 'wrong', 'expired'] as const)(
      '确认%s只处理目标找回码，不触发其它邮箱／用途的过期验证码清理',
      async (kind) => {
        const target = await fixture();
        const other = await fixture('expired-other-code@example.com');
        const otp = await issue(target.email);
        await auth.api.createVerificationOTP({
          body: { email: other.email, type: 'sign-in' },
        });
        const otherIdentifier = `sign-in-otp-${other.email}`;
        await db
          .update(verification)
          .set({ expiresAt: new Date(Date.now() - 1_000) })
          .where(eq(verification.identifier, otherIdentifier));
        if (kind === 'expired')
          await db
            .update(verification)
            .set({ expiresAt: new Date(Date.now() - 1_000) })
            .where(
              eq(
                verification.identifier,
                `forget-password-otp-${target.email}`,
              ),
            );
        const before = JSON.stringify(
          await db
            .select()
            .from(verification)
            .where(eq(verification.identifier, otherIdentifier)),
        );
        const supplied =
          kind === 'wrong' ? (otp === '000000' ? '111111' : '000000') : otp;
        expect((await confirm(target.email, supplied)).status).toBe(
          kind === 'valid' ? 200 : kind === 'wrong' ? 400 : 410,
        );
        expect(
          JSON.stringify(
            await db
              .select()
              .from(verification)
              .where(eq(verification.identifier, otherIdentifier)),
          ) === before,
        ).toBe(true);
      },
    );

    it('更换邮箱OTP不能重置密码；找回成功也不删除更换邮箱用途的未过期码', async () => {
      const target = await fixture();
      const token = await signedToken(target.email);
      const newEmail = 'change-purpose@example.com';
      expect(
        (
          await post(
            '/api/v1/account/email-change/request',
            { newEmail },
            { authorization: `Bearer ${token}` },
          )
        ).status,
      ).toBe(200);
      const changeOtp = mocks.emailChange.mock.calls[0]?.[1] as string;
      const before = await snapshot();
      await assertFailure(
        await confirm(target.email, changeOtp),
        400,
        'INVALID_VERIFICATION_CODE',
      );
      expect((await snapshot()) === before).toBe(true);
      const changeCodes = (await db.select().from(verification)).filter(
        ({ identifier }) =>
          identifier !== `password-reset-request:${target.email}` &&
          identifier !== `forget-password-otp-${target.email}`,
      );
      const otp = await issue(target.email);
      expect((await confirm(target.email, otp)).status).toBe(200);
      const after = (await db.select().from(verification)).filter(
        ({ identifier }) =>
          identifier !== `password-reset-request:${target.email}` &&
          identifier !== `forget-password-otp-${target.email}`,
      );
      expect(JSON.stringify(after) === JSON.stringify(changeCodes)).toBe(true);
    });

    it('过期码返回410，只清理过期找回码，密码／会话／发送间隔不变', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      await db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(
          eq(verification.identifier, `forget-password-otp-${target.email}`),
        );
      const before = await accountSnapshot();
      const intervalBefore = JSON.stringify(
        await db
          .select()
          .from(verification)
          .where(
            eq(
              verification.identifier,
              `password-reset-request:${target.email}`,
            ),
          ),
      );
      await assertFailure(
        await confirm(target.email, otp),
        410,
        'PASSWORD_RESET_CODE_EXPIRED',
      );
      expect((await accountSnapshot()) === before).toBe(true);
      expect(await otpRecord(target.email)).toBeUndefined();
      expect(
        JSON.stringify(await db.select().from(verification)) === intervalBefore,
      ).toBe(true);
    });

    it.each([
      { label: '最短密码', value: '12345678' },
      { label: '最长密码', value: 'x'.repeat(128) },
      { label: '保留首尾空白', value: ' NewWithSpaces123! ' },
      { label: '保留大小写', value: 'cASESensitive123!' },
    ])('$label 按原始字符保存并可登录', async ({ value }) => {
      const target = await fixture();
      const otp = await issue(target.email);
      expect((await confirm(target.email, otp, value)).status).toBe(200);
      expect((await signIn(target.email, value)).status).toBe(200);
      if (value.trim() !== value)
        expect((await signIn(target.email, value.trim())).status).toBe(401);
    });

    it('新旧Unicode等效也拒绝，验证码不消费；错误码不能探测相同密码', async () => {
      const oldValue = 'Caf\u00e9Password123!';
      const sameValue = 'Cafe\u0301Password123!';
      const target = await fixture('unicode-reset@example.com', {
        password: oldValue,
      });
      const otp = await issue(target.email);
      const before = await snapshot();
      await assertFailure(
        await confirm(target.email, otp, sameValue),
        409,
        'PASSWORD_UNCHANGED',
      );
      expect((await snapshot()) === before).toBe(true);
      const wrong = otp === '000000' ? '111111' : '000000';
      await assertFailure(
        await confirm(target.email, wrong, sameValue),
        400,
        'INVALID_VERIFICATION_CODE',
      );
      expect((await otpRecord(target.email))?.value.endsWith(':1')).toBe(true);
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it.each([
      {
        label: '非法邮箱',
        input: { email: 'not-email', otp: '123456', password: newPassword },
      },
      {
        label: '空OTP',
        input: {
          email: 'invalid-reset@example.com',
          otp: '',
          password: newPassword,
        },
      },
      {
        label: '邮箱原始过长',
        input: {
          email: `${' '.repeat(254)}invalid-reset@example.com`,
          otp: '123456',
          password: newPassword,
        },
      },
      {
        label: '非ASCII数字',
        input: {
          email: 'invalid-reset@example.com',
          otp: '１２３４５６',
          password: newPassword,
        },
      },
      {
        label: '密码过短',
        input: {
          email: 'invalid-reset@example.com',
          otp: '123456',
          password: 'short',
        },
      },
      {
        label: '密码过长',
        input: {
          email: 'invalid-reset@example.com',
          otp: '123456',
          password: 'x'.repeat(129),
        },
      },
    ])('$label 在服务内也不能绕过校验，且不消耗限流', async ({ input }) => {
      const before = await snapshot();
      const { confirmPasswordReset } = await import(
        '../src/auth/password-reset-confirm'
      );
      expect((await confirmPasswordReset(input)).status).toBe('invalid');
      expect((await snapshot()) === before).toBe(true);
      expect(await passwordResetConfirmLimiter.get(input.email)).toBeNull();
    });

    it('每邮箱内存限流10次，与持久五次OTP计数独立且规范化不能绕过', async () => {
      const email = 'rate-confirm@example.com';
      usedEmails.add(email);
      const before = await snapshot();
      for (let attempt = 0; attempt < 10; attempt += 1)
        expect((await confirm(email, '123456')).status).toBe(404);
      const limited = await confirm(' Rate-Confirm@Example.com ', '123456');
      await assertFailure(limited, 429, 'RATE_LIMITED');
      expect(Number(limited.headers.get('retry-after')) > 0).toBe(true);
      expect((await snapshot()) === before).toBe(true);
      const other = 'rate-other-confirm@example.com';
      expect((await confirm(other, '123456')).status).toBe(404);
    });

    it.each(['missing', 'empty'] as const)(
      '没有可重置凭据%s返回409，不自动创建新的登录方式',
      async (mode) => {
        const target = await fixture();
        const otp = await issue(target.email);
        if (mode === 'missing')
          await db.delete(account).where(eq(account.userId, target.id));
        else
          await db
            .update(account)
            .set({ password: null })
            .where(eq(account.userId, target.id));
        const before = await snapshot();
        await assertFailure(
          await confirm(target.email, otp),
          409,
          'PASSWORD_NOT_SET',
        );
        expect((await snapshot()) === before).toBe(true);
      },
    );

    it.each([
      'credential_duplicate',
      'credential_relation',
      'code_duplicate',
      'code_malformed',
      'historical_case',
      'historical_duplicate',
    ] as const)('异常历史数据%s失败关闭，不择一重置或合并', async (mode) => {
      const target = await fixture();
      const otp = await issue(target.email);
      const [credential] = await db
        .select()
        .from(account)
        .where(eq(account.userId, target.id));
      const code = await otpRecord(target.email);
      if (!credential || !code) throw new Error('隔离异常数据准备失败。');
      if (mode === 'credential_duplicate')
        await db
          .insert(account)
          .values({ ...credential, id: 'duplicate-reset-credential' });
      else if (mode === 'credential_relation')
        await db
          .update(account)
          .set({ accountId: 'wrong-internal-id' })
          .where(eq(account.id, credential.id));
      else if (mode === 'code_duplicate')
        await db
          .insert(verification)
          .values({ ...code, id: 'duplicate-reset-code' });
      else if (mode === 'code_malformed')
        await db
          .update(verification)
          .set({ value: 'malformed-official-hash:0' })
          .where(eq(verification.id, code.id));
      else if (mode === 'historical_case')
        await db
          .update(user)
          .set({ email: target.email.toUpperCase() })
          .where(eq(user.id, target.id));
      else {
        const other = await fixture('duplicate-historical-reset@example.com');
        await db
          .update(user)
          .set({ email: target.email.toUpperCase() })
          .where(eq(user.id, other.id));
      }
      const before = await snapshot();
      await assertFailure(
        await confirm(target.email, otp),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect((await snapshot()) === before).toBe(true);
    });

    it('非密码登录凭据不受影响，不把邮箱变成内部关联主键', async () => {
      const target = await fixture();
      await db.insert(account).values({
        id: 'other-reset-provider',
        accountId: 'external-identity',
        providerId: 'isolated-provider',
        userId: target.id,
        updatedAt: new Date(),
      });
      const before = JSON.stringify(
        await db
          .select()
          .from(account)
          .where(eq(account.id, 'other-reset-provider')),
      );
      const otp = await issue(target.email);
      expect((await confirm(target.email, otp)).status).toBe(200);
      expect(
        JSON.stringify(
          await db
            .select()
            .from(account)
            .where(eq(account.id, 'other-reset-provider')),
        ) === before,
      ).toBe(true);
    });

    it('同码并发只有一次重置及成功审计，后来的新密码不能覆盖', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const values = [`${newPassword}A`, `${newPassword}B`];
      const responses = await Promise.all(
        values.map((value) => confirm(target.email, otp, value)),
      );
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 400,
      ]);
      expect((await db.select().from(auditEvent)).length).toBe(1);
      expect((await db.select().from(session)).length).toBe(0);
      const success = responses.findIndex(({ status }) => status === 200);
      expect((await signIn(target.email, values[success])).status).toBe(200);
      expect((await signIn(target.email, values[1 - success])).status).toBe(
        401,
      );
    });

    it.each(['wrong', 'valid'] as const)(
      '官方恢复%s码时hook拒绝保存，500回滚原码／计数／凭据／会话',
      async (kind) => {
        const target = await fixture();
        await signedToken(target.email);
        const otp = await issue(target.email);
        const before = await snapshot();
        let reached = false;
        const interception = withVerificationHooks({
          before: async () => {
            reached = true;
            return false;
          },
        });
        try {
          const supplied =
            kind === 'valid' ? otp : otp === '000000' ? '111111' : '000000';
          await assertFailure(
            await confirm(target.email, supplied),
            500,
            'INTERNAL_SERVER_ERROR',
          );
          expect(reached).toBe(true);
          expect((await snapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        expect((await confirm(target.email, otp)).status).toBe(200);
      },
    );

    it('库预校验恢复时篡改计数，不能把其第二次消费误当同一证明', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const before = await snapshot();
      let reached = false;
      const interception = withVerificationHooks({
        before: async (record) => {
          reached = true;
          return {
            data: { ...record, value: record.value.replace(/:[0-9]+$/, ':3') },
          };
        },
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('官方密码更新hook返回false不能伪成功，完整回滚且同码可重试', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const before = await snapshot();
      let reached = false;
      const interception = withAccountUpdateHooks({
        before: async () => {
          reached = true;
          return false;
        },
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it('库hook保存另一密码哈希时核验失败，不消费码或发布成功', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const before = await snapshot();
      const wrongHash = await (await auth.$context).password.hash(
        'OtherResetPassword123!',
      );
      let reached = false;
      const interception = withAccountUpdateHooks({
        before: async () => {
          reached = true;
          return { data: { password: wrongHash } };
        },
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('原生重置后hook改变账号角色或验证状态也全部回滚，不复用为权限入口', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const before = await snapshot();
      let reached = false;
      const interception = afterNativeReset(async (transaction) => {
        reached = true;
        await transaction
          .update(user)
          .set({ role: 'admin', emailVerified: false })
          .where(eq(user.id, target.id));
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it.each(['skip', 'partial'] as const)(
      '官方会话撤销%s不能伪成功，密码／OTP／会话／审计全部回滚',
      async (mode) => {
        const target = await fixture();
        await signedToken(target.email);
        await signedToken(target.email);
        const otp = await issue(target.email);
        const before = await snapshot();
        let reached = false;
        const interception = beforeNativeReset(async (scoped, transaction) => {
          const context = await scoped.$context;
          vi.spyOn(
            context.internalAdapter,
            'deleteUserSessions',
          ).mockImplementation(async (id) => {
            reached = true;
            if (mode === 'partial') {
              const [first] = await transaction
                .select()
                .from(session)
                .where(eq(session.userId, id))
                .limit(1);
              if (first)
                await transaction
                  .delete(session)
                  .where(eq(session.id, first.id));
            }
          });
        });
        try {
          await assertFailure(
            await confirm(target.email, otp),
            500,
            'INTERNAL_SERVER_ERROR',
          );
          expect(reached).toBe(true);
          expect((await snapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        expect((await confirm(target.email, otp)).status).toBe(200);
      },
    );

    it('真实SQL密码写入阶段失败，已消费OTP及已撤销会话仍一起回滚', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const before = await snapshot();
      let reached = false;
      const interception = withAccountUpdateHooks((transaction) => ({
        before: async () => {
          try {
            await transaction.execute(sql`select 1 / 0`);
          } catch (error) {
            reached = sqlCode(error) === '22012';
            throw error;
          }
        },
      }));
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it('真实审计INSERT约束失败，不能只提交密码和撤销', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint reset_confirm_test_reject_audit check (event_type <> 'user.password_reset')`,
      );
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint reset_confirm_test_reject_audit`,
        );
      }
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it('只在COMMIT触发的延迟唯一约束失败，恢复原密码／码／会话且无成功审计', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint reset_confirm_test_deferred_audit unique (event_type) deferrable initially deferred`,
      );
      let reached = false;
      const interception = afterNativeReset(async (transaction) => {
        await transaction.insert(auditEvent).values({
          actorUserId: target.id,
          target: target.id,
          eventType: 'user.password_reset',
        });
        reached = true;
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        await db.execute(
          sql`alter table audit_event drop constraint reset_confirm_test_deferred_audit`,
        );
      }
      expect((await confirm(target.email, otp)).status).toBe(200);
    });

    it.each(['missing_proof', 'new_cookie'] as const)(
      '异常库响应%s失败关闭，不凭success:true提交',
      async (mode) => {
        const target = await fixture();
        await signedToken(target.email);
        const otp = await issue(target.email);
        const before = await snapshot();
        const factory = authConfig.createTransactionAuth;
        const interception = vi
          .spyOn(authConfig, 'createTransactionAuth')
          .mockImplementation((transaction, options) => {
            const scoped = factory(transaction, options);
            const reset = scoped.api.resetPasswordEmailOTP;
            vi.spyOn(scoped.api, 'resetPasswordEmailOTP').mockImplementation(
              (async (...args: never[]) => {
                if (mode === 'missing_proof')
                  return {
                    response: { success: true },
                    headers: new Headers(),
                  };
                const result = await (
                  reset as (...args: never[]) => Promise<{
                    response: { success: boolean };
                    headers: Headers;
                  }>
                )(...args);
                result.headers.set('set-cookie', 'unexpected-session');
                return result;
              }) as never,
            );
            return scoped;
          });
        try {
          await assertFailure(
            await confirm(target.email, otp),
            500,
            'INTERNAL_SERVER_ERROR',
          );
          expect((await snapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
      },
    );

    it('OTP在预校验后、密码哈希期间过期仍拒绝，原子恢复全部状态', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const code = await otpRecord(target.email);
      if (!code) throw new Error('测试找回验证码不存在。');
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const interception = beforeNativeReset(async (scoped) => {
        const context = await scoped.$context;
        const hash = context.password.hash;
        vi.spyOn(context.password, 'hash').mockImplementation(async (value) => {
          const result = await hash(value);
          vi.setSystemTime(code.expiresAt.getTime() + 1);
          return result;
        });
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          410,
          'PASSWORD_RESET_CODE_EXPIRED',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('OTP消费瞬间跨过有效期返回410而非500，全部状态回滚', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const code = await otpRecord(target.email);
      if (!code) throw new Error('测试找回验证码不存在。');
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const interception = beforeNativeReset(async (scoped) => {
        const context = await scoped.$context;
        const consume = context.internalAdapter.consumeVerificationValue;
        vi.spyOn(
          context.internalAdapter,
          'consumeVerificationValue',
        ).mockImplementation(async (identifier) => {
          vi.setSystemTime(code.expiresAt.getTime() + 1);
          return consume(identifier);
        });
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          410,
          'PASSWORD_RESET_CODE_EXPIRED',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('原生写入后、项目审计前过期也不能返回成功', async () => {
      const target = await fixture();
      await signedToken(target.email);
      const otp = await issue(target.email);
      const code = await otpRecord(target.email);
      if (!code) throw new Error('测试找回验证码不存在。');
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const interception = afterNativeReset(async () => {
        vi.setSystemTime(code.expiresAt.getTime() + 1);
      });
      try {
        await assertFailure(
          await confirm(target.email, otp),
          410,
          'PASSWORD_RESET_CODE_EXPIRED',
        );
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('重置持有同邮箱锁时重发在其之后发新码，不被旧确认误删', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const code = await otpRecord(target.email);
      await passCooldown(target.email);
      const paused = gate();
      const interception = beforeNativeReset(() => paused.pause());
      const resetting = confirm(target.email, otp);
      let sending: Promise<Response> | undefined;
      try {
        await paused.entered;
        await assertUserLocked(target.id);
        const attempt = await db.transaction((transaction) =>
          transaction.execute(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${`password-reset:${target.email}`}, 0)) as acquired`,
          ),
        );
        expect(attempt.rows[0]?.acquired).toBe(false);
        sending = post('/api/v1/auth/password-reset/request', {
          email: target.email,
        });
        paused.release();
        expect((await resetting).status).toBe(200);
        expect((await sending).status).toBe(200);
        const fresh = await otpRecord(target.email);
        expect(
          Boolean(fresh && fresh.id !== code?.id && fresh.value.endsWith(':0')),
        ).toBe(true);
        expect((await db.select().from(auditEvent)).length).toBe(1);
      } finally {
        paused.release();
        await resetting;
        if (sending) await sending;
        interception.mockRestore();
      }
    });

    it('在途旧密码登录先完成时，新建会话也被随后的重置完整撤销', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const paused = gate();
      const previous = authOptions.databaseHooks;
      const originalCreate = previous?.session?.create;
      let entered = false;
      // 登录在 config 模块内创建事务实例；通过官方配置进入实际建会话阶段。
      authOptions.databaseHooks = {
        ...previous,
        session: {
          ...previous?.session,
          create: {
            ...originalCreate,
            before: async (record, context) => {
              const result = await originalCreate?.before?.(record, context);
              if (result === false) return false;
              const actual =
                result && typeof result === 'object'
                  ? { ...record, ...result.data }
                  : record;
              if (actual.userId === target.id && !entered) {
                entered = true;
                await paused.pause();
              }
              return result;
            },
          },
        },
      };
      const incoming = signIn(target.email);
      let resetting: Promise<Response> | undefined;
      try {
        await paused.entered;
        await assertUserLocked(target.id);
        resetting = confirm(target.email, otp);
        paused.release();
        const signed = await incoming;
        expect(signed.status).toBe(200);
        expect((await resetting).status).toBe(200);
        const token = signed.headers.get('set-auth-token');
        expect(Boolean(token)).toBe(true);
        expect((await readSession(token ?? 'invalid')) === null).toBe(true);
        expect((await db.select().from(session)).length).toBe(0);
        expect((await signIn(target.email)).status).toBe(401);
      } finally {
        paused.release();
        await incoming;
        if (resetting) await resetting;
        authOptions.databaseHooks = previous;
      }
    });

    it('重置先持有用户锁，排队的旧密码登录失败，新密码之后正常登录', async () => {
      const target = await fixture();
      const otp = await issue(target.email);
      const paused = gate();
      const interception = beforeNativeReset(() => paused.pause());
      const resetting = confirm(target.email, otp);
      let oldLogin: Promise<Response> | undefined;
      let newLogin: Promise<Response> | undefined;
      try {
        await paused.entered;
        await assertUserLocked(target.id);
        oldLogin = signIn(target.email);
        newLogin = signIn(target.email, newPassword);
        paused.release();
        expect((await resetting).status).toBe(200);
        expect((await oldLogin).status).toBe(401);
        const signed = await newLogin;
        expect(signed.status).toBe(200);
        expect(
          Boolean(
            await readSession(
              signed.headers.get('set-auth-token') ?? 'invalid',
            ),
          ),
        ).toBe(true);
        expect((await db.select().from(session)).length).toBe(1);
      } finally {
        paused.release();
        await resetting;
        if (oldLogin) await oldLogin;
        if (newLogin) await newLogin;
        interception.mockRestore();
      }
    });

    it('重置先完成时排队的已登录改密码失去旧Bearer，不能再覆盖新密码', async () => {
      const target = await fixture();
      const token = await signedToken(target.email);
      const otp = await issue(target.email);
      const paused = gate();
      const interception = beforeNativeReset(() => paused.pause());
      const resetting = confirm(target.email, otp);
      let changing: Promise<Response> | undefined;
      try {
        await paused.entered;
        changing = post(
          '/api/v1/account/password',
          { currentPassword: password, newPassword: 'ConcurrentChange123!' },
          { authorization: `Bearer ${token}` },
          'PATCH',
        );
        paused.release();
        expect((await resetting).status).toBe(200);
        await assertFailure(await changing, 401, 'UNAUTHORIZED');
        expect(
          (await db.select().from(auditEvent)).map(
            ({ eventType }) => eventType,
          ),
        ).toEqual(['user.password_reset']);
        expect((await signIn(target.email, newPassword)).status).toBe(200);
      } finally {
        paused.release();
        await resetting;
        if (changing) await changing;
        interception.mockRestore();
      }
    });

    it('重置先完成时排队的更换邮箱因旧会话被撤销而失败，不改变邮箱', async () => {
      const target = await fixture();
      const token = await signedToken(target.email);
      const newEmail = 'race-email-reset@example.com';
      expect(
        (
          await post(
            '/api/v1/account/email-change/request',
            { newEmail },
            { authorization: `Bearer ${token}` },
          )
        ).status,
      ).toBe(200);
      const changeOtp = mocks.emailChange.mock.calls[0]?.[1];
      const otp = await issue(target.email);
      const paused = gate();
      const interception = beforeNativeReset(() => paused.pause());
      const resetting = confirm(target.email, otp);
      let changing: Promise<Response> | undefined;
      try {
        await paused.entered;
        changing = post(
          '/api/v1/account/email-change/confirm',
          { newEmail, otp: changeOtp },
          { authorization: `Bearer ${token}` },
        );
        paused.release();
        expect((await resetting).status).toBe(200);
        await assertFailure(await changing, 401, 'UNAUTHORIZED');
        expect((await db.select().from(user))[0]?.email).toBe(target.email);
      } finally {
        paused.release();
        await resetting;
        if (changing) await changing;
        interception.mockRestore();
      }
    });

    it('停用先持有目标锁时，排队重置看到停用后403，不复活密码或会话', async () => {
      const target = await fixture();
      const admin = await fixture('reset-ban-admin@example.com', {
        role: 'super_admin',
      });
      const adminToken = await signedToken(admin.email);
      const otp = await issue(target.email);
      const beforeCode = JSON.stringify(await otpRecord(target.email));
      const paused = gate();
      const factory = authConfig.createTransactionAuth;
      const interception = vi
        .spyOn(authConfig, 'createTransactionAuth')
        .mockImplementation((transaction, options) => {
          const scoped = factory(transaction, options);
          const ban = scoped.api.banUser;
          vi.spyOn(scoped.api, 'banUser').mockImplementation((async (
            ...args: never[]
          ) => {
            await paused.pause();
            return (ban as (...args: never[]) => Promise<unknown>)(...args);
          }) as never);
          return scoped;
        });
      const banning = post(
        `/api/admin/v1/users/${target.id}/status`,
        { banned: true, reason: '隔离并发停用' },
        { authorization: `Bearer ${adminToken}` },
        'PATCH',
      );
      let resetting: Promise<Response> | undefined;
      try {
        await paused.entered;
        await assertUserLocked(target.id);
        resetting = confirm(target.email, otp);
        paused.release();
        expect((await banning).status).toBe(200);
        await assertFailure(await resetting, 403, 'USER_BANNED');
        expect(
          JSON.stringify(await otpRecord(target.email)) === beforeCode,
        ).toBe(true);
        expect(
          (await db.select().from(auditEvent)).map(
            ({ eventType }) => eventType,
          ),
        ).toEqual(['user.banned']);
      } finally {
        paused.release();
        await banning;
        if (resetting) await resetting;
        interception.mockRestore();
      }
    });

    it('重置先完成再停用，最终仍停用且无旧会话，不改变两项业务策略', async () => {
      const target = await fixture();
      const admin = await fixture('reset-after-ban-admin@example.com', {
        role: 'super_admin',
      });
      const adminToken = await signedToken(admin.email);
      const otp = await issue(target.email);
      const paused = gate();
      const interception = beforeNativeReset(() => paused.pause());
      const resetting = confirm(target.email, otp);
      let banning: Promise<Response> | undefined;
      try {
        await paused.entered;
        banning = post(
          `/api/admin/v1/users/${target.id}/status`,
          { banned: true, reason: '隔离后置停用' },
          { authorization: `Bearer ${adminToken}` },
          'PATCH',
        );
        paused.release();
        expect((await resetting).status).toBe(200);
        expect((await banning).status).toBe(200);
        expect(
          (await db.select().from(user).where(eq(user.id, target.id)))[0]
            ?.banned,
        ).toBe(true);
        expect(
          (await db.select().from(session).where(eq(session.userId, target.id)))
            .length,
        ).toBe(0);
        expect(
          (await db.select().from(auditEvent))
            .map(({ eventType }) => eventType)
            .toSorted(),
        ).toEqual(['user.banned', 'user.password_reset']);
      } finally {
        paused.release();
        await resetting;
        if (banning) await banning;
        interception.mockRestore();
      }
    });

    it('独立Bun HTTP进程执行匿名确认、全部退出、跨进程耗尽及原生白名单', async () => {
      const target = await fixture('http-confirm@example.com');
      const token = await signedToken(target.email);
      const otp = await issue(target.email);
      const exhausted = await fixture('http-exhausted@example.com');
      const exhaustedOtp = await issue(exhausted.email);
      const wrong = exhaustedOtp === '000000' ? '111111' : '000000';
      for (let attempt = 0; attempt < 5; attempt += 1)
        await confirm(exhausted.email, wrong);
      const server = await independentServer();
      const http = (path: string, body: unknown) =>
        fetch(`${server.origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      try {
        await assertFailure(
          await http(endpoint, {
            email: exhausted.email,
            otp: exhaustedOtp,
            password: newPassword,
          }),
          403,
          'PASSWORD_RESET_ATTEMPTS_EXCEEDED',
        );
        const response = await http(endpoint, {
          email: target.email,
          otp,
          password: newPassword,
          role: 'admin',
          autoSignIn: true,
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ data: { reset: true } });
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(
          response.headers.has('set-cookie') ||
            response.headers.has('set-auth-token'),
        ).toBe(false);
        const old = await fetch(`${server.origin}/api/auth/get-session`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect((await old.json()) === null).toBe(true);
        expect(
          (
            await http('/api/auth/sign-in/email', {
              email: target.email,
              password,
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await http('/api/auth/sign-in/email', {
              email: target.email,
              password: newPassword,
            })
          ).status,
        ).toBe(200);
        for (const path of [
          '/api/auth/email-otp/reset-password',
          '/api/auth/email-otp/check-verification-otp',
          '/api/auth/reset-password',
          '/api/auth/admin/set-user-password',
        ])
          expect(
            (
              await http(path, {
                email: target.email,
                otp,
                password: newPassword,
              })
            ).status,
          ).toBe(404);
        await assertFailure(
          await http(endpoint, {
            email: 'missing-http@example.com',
            otp,
            password: newPassword,
          }),
          404,
          'EMAIL_NOT_REGISTERED',
        );
        await assertFailure(
          await http(endpoint, { email: target.email }),
          422,
          'INVALID_REQUEST',
        );
        expect(mocks.sendPasswordResetCode).toHaveBeenCalledTimes(2);
      } finally {
        await server.stop();
      }
    });
  },
);
