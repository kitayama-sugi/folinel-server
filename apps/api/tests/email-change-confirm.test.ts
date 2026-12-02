import { APIError } from 'better-auth/api';
import { and, eq, ne } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { session, user } from '../src/db/sqlite/schema';
import * as smtp from '../src/email/smtp';
import { sqliteDriver } from './helpers/sqlite-driver';

const app = createApp(authConfig.authHandler, { docsEnabled: false });
const endpoint = 'http://localhost/api/v1/account/email-change/confirm';
const authorization = { authorization: 'Bearer test-token' };
type AuthSession = NonNullable<
  Awaited<ReturnType<typeof authConfig.auth.api.getSession>>
>;
const internalError = {
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    message: '服务暂时不可用，请稍后重试。',
  },
};

function sqlText(statement: unknown) {
  if (typeof statement === 'string') return statement;
  if (statement && typeof statement === 'object' && 'text' in statement)
    return String(statement.text);
  return '';
}

function mockConfirmation(
  options: {
    role?: 'user' | 'admin' | 'super_admin';
    initialSession?:
      | 'missing'
      | 'banned'
      | 'unverified'
      | 'stale'
      | 'impersonated';
    lockedSessionMissing?: boolean;
    actorMissing?: boolean;
    actorBanned?: boolean;
    actorUnverified?: boolean;
    sessionQueryError?: boolean;
    actorEmail?: string;
    blocked?: boolean;
    occupied?: boolean;
    blockedAfterNative?: boolean;
    occupiedAfterNative?: boolean;
    native?:
      | 'wrong'
      | 'missing_otp'
      | 'expired'
      | 'limit'
      | 'no_consume'
      | 'wrong_user'
      | 'unknown_error'
      | 'unauthorized'
      | 'invalid_without_consume'
      | 'changed_on_error'
      | 'unique_conflict';
    originalAttempts?: number;
    differentConsumedIdentifier?: boolean;
    incorrectStoredAttempts?: boolean;
    revokeError?: boolean;
    remainingSessions?: boolean;
    auditError?: boolean;
    finalSessionMissing?: boolean;
    finalRoleChanged?: boolean;
  } = {},
) {
  const createdAt = new Date(Date.now() - 60_000);
  const expiresAt = new Date(Date.now() + 600_000);
  const originalUpdatedAt = new Date(Date.now() - 3_600_000);
  const nativeIdentifier = 'NativeMixedCaseIdentifier';
  const hash = 'h'.repeat(43);
  let actorEmail = options.actorEmail ?? 'old@example.com';
  let actorUpdatedAt = originalUpdatedAt;
  let nativeCalled = false;
  let revoked = false;
  let sessionReads = 0;
  type Verification = {
    id: string;
    identifier: string;
    value: string;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date;
  };
  let otp: Verification | null =
    options.native === 'missing_otp'
      ? null
      : {
          id: 'original-otp',
          identifier: options.differentConsumedIdentifier
            ? 'WrongIdentifier'
            : nativeIdentifier,
          value: `${hash}:${options.originalAttempts ?? 0}`,
          createdAt,
          updatedAt: createdAt,
          expiresAt,
        };
  const currentSession = () =>
    ({
      user: {
        id: 'actor-user',
        email: actorEmail,
        emailVerified: true,
        banned: false,
        role: options.role ?? 'user',
      },
      session: {
        id: 'current-session',
        userId: 'actor-user',
        createdAt,
        expiresAt,
        impersonatedBy: null,
      },
    }) as AuthSession;
  const query = vi.fn(async (statement: unknown, _parameters?: unknown[]) => {
    const text = sqlText(statement);
    if (text.includes('from "blocked_email_domain"'))
      return {
        rows:
          options.blocked || (nativeCalled && options.blockedAfterNative)
            ? [['example.com']]
            : [],
      };
    if (text.startsWith('select') && text.includes('from "user"')) {
      if (text.includes('lower('))
        return {
          rows:
            options.occupied || (nativeCalled && options.occupiedAfterNative)
              ? [['other-user']]
              : [],
        };
      return {
        rows: options.actorMissing
          ? []
          : [
              [
                'actor-user',
                actorEmail,
                !options.actorUnverified,
                options.actorBanned ?? false,
                nativeCalled && options.finalRoleChanged
                  ? 'admin'
                  : (options.role ?? 'user'),
                actorUpdatedAt,
              ],
            ],
      };
    }
    if (text.startsWith('select') && text.includes('from "session"')) {
      if (text.includes('<>'))
        return {
          rows:
            revoked && !options.remainingSessions ? [] : [['other-session']],
        };
      return {
        rows: options.lockedSessionMissing
          ? []
          : [['current-session', 'actor-user', expiresAt, createdAt, null]],
      };
    }
    if (text.startsWith('insert into "audit_event"') && options.auditError)
      throw new Error('不应披露的审计错误');
    return { rows: [], rowCount: 1 };
  });
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release: vi.fn() })) as never);
  const limiter = vi
    .spyOn(RateLimiterMemory.prototype, 'consume')
    .mockResolvedValue(new RateLimiterRes(9, 60_000, 1));
  const registrationMail = vi
    .spyOn(smtp, 'sendRegistrationCode')
    .mockResolvedValue();
  const changeMail = vi.spyOn(smtp, 'sendEmailChangeCode').mockResolvedValue();
  const consume = vi.fn(async (identifier: string) => {
    if (identifier !== nativeIdentifier)
      throw new Error('测试不允许项目构造或折叠 OTP 标识。');
    const result = otp;
    otp = null;
    return result;
  });
  const updateUser = vi.fn();
  const updateValue = vi.fn();
  const findValue = vi.fn(async (identifier: string) => {
    if (identifier !== nativeIdentifier)
      throw new Error('确认不得读取项目申请或发送间隔记录。');
    return otp;
  });
  const deleteMany = vi.fn();
  const getSession = vi.fn(async () => {
    sessionReads += 1;
    if (options.sessionQueryError) throw new Error('不应披露的会话读取错误');
    if (
      (sessionReads === 1 && options.initialSession === 'missing') ||
      (nativeCalled &&
        (options.finalSessionMissing || options.native === 'unauthorized'))
    )
      return null;
    const result = currentSession();
    if (sessionReads === 1) {
      if (options.initialSession === 'banned') result.user.banned = true;
      if (options.initialSession === 'unverified')
        result.user.emailVerified = false;
      if (options.initialSession === 'stale')
        result.session.createdAt = new Date(Date.now() - 16 * 60_000);
      if (options.initialSession === 'impersonated')
        result.session.impersonatedBy = 'acting-user';
    }
    return result;
  });
  const native = vi.fn();
  const context = {
    internalAdapter: {
      consumeVerificationValue: consume,
      updateUser,
      findVerificationValue: findValue,
      updateVerificationByIdentifier: updateValue,
    },
    adapter: { deleteMany },
  };
  const factory = vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((database) => {
      updateUser.mockImplementation(
        async (
          userId: string,
          data: { email: string; emailVerified: boolean },
        ) => {
          if (options.native === 'unique_conflict')
            throw Object.assign(new Error('不应披露的唯一约束错误'), {
              code: 'SQLITE_CONSTRAINT_UNIQUE',
              message: 'private database error',
            });
          actorEmail = data.email;
          actorUpdatedAt = new Date();
          await database.update(user).set(data).where(eq(user.id, userId));
          return currentSession().user;
        },
      );
      deleteMany.mockImplementation(async () => {
        if (options.revokeError) throw new Error('不应披露的会话撤销错误');
        revoked = true;
        await database
          .delete(session)
          .where(
            and(
              eq(session.userId, 'actor-user'),
              ne(session.id, 'current-session'),
            ),
          );
        return 3;
      });
      native.mockImplementation(
        async (input: { body: { newEmail: string; otp: string } }) => {
          nativeCalled = true;
          if (options.native === 'unauthorized')
            throw new APIError('UNAUTHORIZED', {
              code: 'UNAUTHORIZED',
              message: '不得披露',
            });
          if (options.native === 'unknown_error')
            throw new Error('不得披露的库错误');
          if (options.native === 'no_consume') return { success: true };
          if (options.native === 'invalid_without_consume')
            throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP' });
          if (options.native === 'expired')
            throw new APIError('BAD_REQUEST', { code: 'OTP_EXPIRED' });
          const consumed =
            await context.internalAdapter.consumeVerificationValue(
              nativeIdentifier,
            );
          if (!consumed)
            throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP' });
          if (options.native === 'limit')
            throw new APIError('FORBIDDEN', { code: 'TOO_MANY_ATTEMPTS' });
          if (
            options.native === 'wrong' ||
            options.native === 'changed_on_error'
          ) {
            otp = {
              ...consumed,
              id: 'restored-otp',
              value: `${hash}:${(options.originalAttempts ?? 0) + (options.incorrectStoredAttempts ? 0 : 1)}`,
            };
            if (options.native === 'changed_on_error')
              actorEmail = 'unexpected@example.com';
            throw new APIError('BAD_REQUEST', { code: 'INVALID_OTP' });
          }
          await context.internalAdapter.updateUser(
            options.native === 'wrong_user' ? 'other-user' : 'actor-user',
            { email: input.body.newEmail, emailVerified: true },
          );
          return { success: true };
        },
      );
      return {
        api: { getSession, changeEmailEmailOTP: native },
        $context: Promise.resolve(context),
      } as unknown as ReturnType<typeof authConfig.createTransactionAuth>;
    });
  return {
    query,
    connect,
    limiter,
    native,
    factory,
    consume,
    updateUser,
    updateValue,
    deleteMany,
    context,
    getSession,
    registrationMail,
    changeMail,
    otp: () => otp,
  };
}

function confirm(
  body: unknown = { newEmail: 'new@example.com', otp: '123456' },
  headers: Record<string, string> = authorization,
) {
  return app.handle(
    new Request(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('验证并确认更换邮箱', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('无需申请 ID，只确认新邮箱和 OTP，其他会话撤销与审计同事务提交', async () => {
    const mocked = mockConfirmation();
    const response = await confirm(
      {
        otp: '123456',
        newEmail: ' New@Example.com ',
        userId: 'other-user',
        role: 'super_admin',
      },
      { ...authorization, cookie: 'other=token' },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.has('set-auth-token')).toBe(false);
    expect(await response.json()).toEqual({
      data: { id: 'actor-user', email: 'new@example.com', emailVerified: true },
    });
    expect(mocked.factory).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      readOnlySession: true,
    });
    expect(mocked.native).toHaveBeenCalledExactlyOnceWith({
      body: { newEmail: 'new@example.com', otp: '123456' },
      headers: new Headers(authorization),
    });
    expect(mocked.deleteMany).toHaveBeenCalledExactlyOnceWith({
      model: 'session',
      where: [
        { field: 'userId', value: 'actor-user' },
        { field: 'id', value: 'current-session', operator: 'ne' },
      ],
    });
    expect(mocked.updateValue).not.toHaveBeenCalled();
    expect(mocked.otp()).toBeNull();
    expect(mocked.context.internalAdapter.consumeVerificationValue).toBe(
      mocked.consume,
    );
    expect(mocked.context.internalAdapter.updateUser).toBe(mocked.updateUser);
    const statements = mocked.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements[0]).toBe('begin');
    expect(
      statements.filter((statement) => statement.includes('for update')),
    ).toHaveLength(0);
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    const audit = mocked.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.email_changed',
      'actor-user',
      'success',
    ]);
    expect(mocked.registrationMail).not.toHaveBeenCalled();
    expect(mocked.changeMail).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 均可确认自己的申请，角色不变',
    async (role) => {
      const mocked = mockConfirmation({ role });
      expect((await confirm()).status).toBe(200);
      expect(mocked.updateUser.mock.calls[0]?.[0]).toBe('actor-user');
    },
  );

  it.each([{}, { cookie: 'session=token' }])(
    '没有 Bearer 或只有 Cookie 不进入数据库 %j',
    async (headers) => {
      const mocked = mockConfirmation();
      expect((await confirm(undefined, headers)).status).toBe(401);
      expect(mocked.connect).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: 'missing', status: 401, code: 'UNAUTHORIZED' },
    { kind: 'banned', status: 403, code: 'FORBIDDEN' },
    { kind: 'unverified', status: 403, code: 'EMAIL_NOT_VERIFIED' },
    { kind: 'stale', status: 403, code: 'SESSION_NOT_FRESH' },
    { kind: 'impersonated', status: 403, code: 'FORBIDDEN' },
  ] as const)('当前会话 $kind 不允许确认', async ({ kind, status, code }) => {
    const mocked = mockConfirmation({ initialSession: kind });
    const response = await confirm();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(mocked.native).not.toHaveBeenCalled();
  });

  it.each([
    { actorMissing: true },
    { actorBanned: true },
    { actorUnverified: true },
    { lockedSessionMissing: true },
  ])('行锁内重新检查账号及当前会话 %j', async (options) => {
    const mocked = mockConfirmation(options);
    expect([401, 403]).toContain((await confirm()).status);
    expect(mocked.native).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { newEmail: '', otp: '123456' },
    { newEmail: 'not-an-email', otp: '123456' },
    { newEmail: 'a'.repeat(255), otp: '123456' },
    { newEmail: 'new@example.com', otp: 123456 },
    { newEmail: 'new@example.com', otp: '12345' },
    { newEmail: 'new@example.com', otp: '1234567' },
    { newEmail: 'new@example.com', otp: '１２３４５６' },
    { newEmail: 'new@example.com', otp: ' 123456 ' },
    null,
  ])('无效新邮箱或 OTP 格式为固定 422 %j', async (body) => {
    const mocked = mockConfirmation();
    const response = await confirm(body);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(mocked.native).not.toHaveBeenCalled();
  });

  it('旧客户端仅提交申请 ID 不能代替新邮箱', async () => {
    const mocked = mockConfirmation();
    expect((await confirm({ requestId: 'old-id', otp: '123456' })).status).toBe(
      422,
    );
    expect(mocked.native).not.toHaveBeenCalled();
  });

  it.each([
    {
      options: { actorEmail: 'new@example.com' },
      status: 409,
      code: 'EMAIL_UNCHANGED',
    },
    { options: { blocked: true }, status: 403, code: 'EMAIL_DOMAIN_BLOCKED' },
    { options: { occupied: true }, status: 409, code: 'EMAIL_ALREADY_USED' },
  ])('$code 在 OTP 消费前拒绝', async ({ options, status, code }) => {
    const mocked = mockConfirmation(options);
    const response = await confirm();
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(mocked.native).not.toHaveBeenCalled();
    expect(mocked.deleteMany).not.toHaveBeenCalled();
  });

  it('错误验证码确认库已递增后提交失败，不修改邮箱、会话或审计', async () => {
    const mocked = mockConfirmation({ native: 'wrong', originalAttempts: 2 });
    const response = await confirm();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_VERIFICATION_CODE' },
    });
    expect(mocked.otp()?.value.endsWith(':3')).toBe(true);
    expect(mocked.updateUser).not.toHaveBeenCalled();
    expect(mocked.deleteMany).not.toHaveBeenCalled();
    const statements = mocked.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    expect(
      statements.some((statement) =>
        statement.startsWith('insert into "audit_event"'),
      ),
    ).toBe(false);
  });

  it('第五次错误只保存官方计数并拒绝继续验证，不写申请终态', async () => {
    const mocked = mockConfirmation({ native: 'wrong', originalAttempts: 4 });
    const response = await confirm();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_CHANGE_ATTEMPTS_EXCEEDED' },
    });
    expect(mocked.otp()?.value.endsWith(':5')).toBe(true);
    expect(mocked.updateValue).not.toHaveBeenCalled();
    expect(
      mocked.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('commit');
  });

  it('库已耗尽的 OTP 回滚其消费，维持官方计数的拒绝状态', async () => {
    const mocked = mockConfirmation({ native: 'limit', originalAttempts: 5 });
    const response = await confirm();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_CHANGE_ATTEMPTS_EXCEEDED' },
    });
    expect(mocked.updateValue).not.toHaveBeenCalled();
    expect(
      mocked.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('rollback');
  });

  it('没有目标邮箱 OTP 返回无效验证码，不写不可用标记', async () => {
    const mocked = mockConfirmation({ native: 'missing_otp' });
    const response = await confirm();
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_VERIFICATION_CODE' },
    });
    expect(mocked.updateValue).not.toHaveBeenCalled();
  });

  it('已过期的官方 OTP 返回 410，不变更用户', async () => {
    const mocked = mockConfirmation({ native: 'expired' });
    expect((await confirm()).status).toBe(410);
    expect(mocked.updateUser).not.toHaveBeenCalled();
  });

  it('确认尝试限流按当前用户，返回整数重试头', async () => {
    const mocked = mockConfirmation();
    mocked.limiter.mockRejectedValue(new RateLimiterRes(0, 17_000, 11));
    const response = await confirm(undefined, {
      ...authorization,
      'x-forwarded-for': '203.0.113.1',
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(mocked.limiter.mock.calls[0]?.[0]).toBe('actor-user');
    expect(mocked.native).not.toHaveBeenCalled();
  });

  it.each([
    { sessionQueryError: true },
    { native: 'no_consume' as const },
    { native: 'wrong_user' as const },
    { native: 'unknown_error' as const },
    { native: 'invalid_without_consume' as const },
    { native: 'changed_on_error' as const },
    { native: 'wrong' as const, incorrectStoredAttempts: true },
    { revokeError: true },
    { remainingSessions: true },
    { auditError: true },
    { finalRoleChanged: true },
  ])('库行为或写入异常必须回滚且不泄露细节 %j', async (options) => {
    const mocked = mockConfirmation(options);
    const response = await confirm();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    expect(
      mocked.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('rollback');
    expect(mocked.context.internalAdapter.consumeVerificationValue).toBe(
      mocked.consume,
    );
    expect(mocked.context.internalAdapter.updateUser).toBe(mocked.updateUser);
  });

  it.each([
    {
      options: { blockedAfterNative: true },
      status: 403,
      code: 'EMAIL_DOMAIN_BLOCKED',
    },
    {
      options: { occupiedAfterNative: true },
      status: 409,
      code: 'EMAIL_ALREADY_USED',
    },
    {
      options: { finalSessionMissing: true },
      status: 401,
      code: 'UNAUTHORIZED',
    },
    {
      options: { native: 'unique_conflict' as const },
      status: 500,
      code: 'INTERNAL_SERVER_ERROR',
    },
  ])(
    '原生成功路径之后 $code 回滚邮箱及验证码',
    async ({ options, status, code }) => {
      const mocked = mockConfirmation(options);
      const response = await confirm();
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(
        mocked.query.mock.calls.map(([statement]) => sqlText(statement)),
      ).toContain('rollback');
    },
  );

  it('原生 401 必须直接核对确实失效，而不是掩盖读取异常', async () => {
    mockConfirmation({ native: 'unauthorized' });
    expect((await confirm()).status).toBe(401);
  });

  it('成功路径中的消费记录标识异常也必须拒绝并回滚', async () => {
    const mocked = mockConfirmation({ differentConsumedIdentifier: true });
    const response = await confirm();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    expect(
      mocked.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('rollback');
  });

  it('原生更换、请求和撤销会话接口继续关闭', async () => {
    const mocked = mockConfirmation();
    for (const path of [
      '/api/auth/email-otp/change-email',
      '/api/auth/email-otp/request-email-change',
      '/api/auth/change-email',
      '/api/auth/revoke-other-sessions',
      '/api/auth/revoke-sessions',
      '/api/auth/admin/update-user',
    ]) {
      expect(
        (
          await app.handle(
            new Request(`http://localhost${path}`, {
              method: 'POST',
              headers: authorization,
            }),
          )
        ).status,
      ).toBe(404);
    }
    expect(mocked.connect).not.toHaveBeenCalled();
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
