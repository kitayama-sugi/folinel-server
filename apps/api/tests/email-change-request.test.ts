import { APIError } from 'better-auth/api';
import type { EmailOTPOptions } from 'better-auth/plugins/email-otp';
import { eq } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { verification } from '../src/db/sqlite/schema';
import { sendEmailChangeCode } from '../src/email/smtp';
import { sqliteDriver } from './helpers/sqlite-driver';

vi.mock('../src/email/smtp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/email/smtp')>()),
  sendEmailChangeCode: vi.fn(),
}));

const { auth } = authConfig;
const app = createApp(authConfig.authHandler, { docsEnabled: false });
const endpoint = 'http://localhost/api/v1/account/email-change/request';
const bearerHeaders = { authorization: 'Bearer test-token' };
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

function currentSession(role = 'user'): Session {
  return {
    user: {
      id: 'actor-user',
      role,
      email: 'old@example.com',
      emailVerified: true,
      banned: false,
    },
    session: {
      createdAt: new Date(Date.now() - 60_000),
      impersonatedBy: null,
    },
  } as Session;
}

function sqlText(statement: unknown): string {
  if (typeof statement === 'string') return statement;
  if (statement && typeof statement === 'object' && 'text' in statement) {
    return String(statement.text);
  }
  return '';
}

function mockRequest(
  options: {
    initialSession?: Session | null;
    lockedSession?: Session | null;
    finalSession?: Session | null;
    sessionError?: boolean;
    actorBanned?: boolean;
    actorVerified?: boolean;
    actorMissing?: boolean;
    actorEmail?: string;
    blocked?: boolean;
    blockedAfterSend?: boolean;
    occupied?: boolean;
    occupiedAfterSend?: boolean;
    occupiedAtNative?: boolean;
    previous?: { value: string; createdAt: Date; expiresAt: Date; id: string };
    metadataError?: boolean;
    metadataResult?: 'missing' | 'other_value' | 'other_identifier';
    auditError?: boolean;
    deliveryError?: boolean;
    nativeError?: 'UNAUTHORIZED' | 'FORBIDDEN' | 'INTERNAL_SERVER_ERROR';
    missingCapture?: boolean;
    invalidNativeResult?: boolean;
  } = {},
) {
  let sent = false;
  let nativeCalled = false;
  let reads = 0;
  const records = new Map<string, unknown[]>();
  const query = vi.fn(async (statement: unknown, _parameters?: unknown[]) => {
    const text = sqlText(statement);
    if (
      text.includes('from "verification"') &&
      text.startsWith('select') &&
      text.includes('"value"')
    )
      return { rows: [...records.values()] };
    if (text.includes('from "blocked_email_domain"')) {
      return {
        rows:
          options.blocked || (sent && options.blockedAfterSend)
            ? [['example.com']]
            : [],
      };
    }
    if (text.startsWith('select') && text.includes('from "user"')) {
      if (text.includes('lower(')) {
        return {
          rows:
            options.occupied ||
            (sent && options.occupiedAfterSend) ||
            (nativeCalled && options.occupiedAtNative)
              ? [['other-user']]
              : [],
        };
      }
      return {
        rows: options.actorMissing
          ? []
          : [
              [
                'actor-user',
                options.actorEmail ?? 'old@example.com',
                options.actorVerified ?? true,
                options.actorBanned ?? false,
              ],
            ],
      };
    }
    if (text.startsWith('insert into "audit_event"') && options.auditError) {
      throw new Error('不应回显的审计错误');
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release })) as never);
  const limit = vi
    .spyOn(RateLimiterMemory.prototype, 'consume')
    .mockResolvedValue(new RateLimiterRes(2, 60_000, 1));
  const sender = vi.mocked(sendEmailChangeCode).mockImplementation(async () => {
    sent = true;
    if (options.deliveryError) throw new Error('不应回显的 SMTP 错误');
  });
  const getSession = vi.fn(async () => {
    reads += 1;
    if (options.sessionError) throw new Error('不应回显的会话错误');
    if (reads === 1)
      return options.initialSession === undefined
        ? currentSession()
        : options.initialSession;
    if (reads === 2)
      return options.lockedSession === undefined
        ? currentSession()
        : options.lockedSession;
    return options.finalSession === undefined
      ? currentSession()
      : options.finalSession;
  });
  const createValue = vi.fn();
  const removeValue = vi.fn();
  const findValue = vi.fn(async () =>
    options.previous
      ? { identifier: 'email-change-request:actor-user', ...options.previous }
      : null,
  );
  const requestOtp = vi.fn();
  const factory = vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((database) => {
      const internalAdapter = {
        findVerificationValue: findValue,
        deleteVerificationByIdentifier: removeValue,
        createVerificationValue: createValue,
      };
      createValue.mockImplementation(
        async (data: {
          value: string;
          identifier: string;
          expiresAt: Date;
        }) => {
          const interval = data.value === 'cooldown';
          if (interval && options.metadataError)
            throw new Error('不应回显的申请记录错误');
          await database
            .insert(verification)
            .values({ id: 'request-id', ...data });
          if (interval && options.metadataResult === 'missing') return null;
          const row = {
            id: interval ? 'interval-record' : 'otp-record',
            ...data,
            value:
              interval && options.metadataResult === 'other_value'
                ? 'wrong'
                : data.value,
            identifier:
              interval && options.metadataResult === 'other_identifier'
                ? 'email-change-request:other-user'
                : data.identifier,
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          records.set(row.id, [
            row.id,
            row.identifier,
            row.value,
            row.expiresAt,
            row.createdAt,
            row.updatedAt,
          ]);
          return row;
        },
      );
      removeValue.mockImplementation(async (identifier: string) => {
        await database
          .delete(verification)
          .where(eq(verification.identifier, identifier));
      });
      requestOtp.mockImplementation(
        async (input: { body: { newEmail: string } }) => {
          nativeCalled = true;
          await internalAdapter.createVerificationValue({
            identifier: 'unit-native-otp',
            value: `${'a'.repeat(43)}:0`,
            expiresAt: new Date(Date.now() + 600_000),
          });
          if (options.nativeError)
            throw new APIError(options.nativeError, {
              message: '不应回显的认证库错误',
            });
          if (!options.missingCapture && !options.occupiedAtNative) {
            const plugin = auth.options.plugins.find(
              (candidate) => candidate.id === 'email-otp',
            ) as { options: EmailOTPOptions };
            await plugin.options.sendVerificationOTP(
              {
                email: input.body.newEmail,
                otp: '123456',
                type: 'change-email',
              },
              {
                context: { session: currentSession() },
              } as never,
            );
          }
          return { success: !options.invalidNativeResult };
        },
      );
      return {
        api: { getSession, requestEmailChangeEmailOTP: requestOtp },
        $context: Promise.resolve({
          internalAdapter,
        }),
      } as unknown as ReturnType<typeof authConfig.createTransactionAuth>;
    });
  return {
    query,
    release,
    connect,
    limit,
    sender,
    getSession,
    factory,
    requestOtp,
    createValue,
    removeValue,
  };
}

function requestChange(
  body: unknown = { newEmail: 'new@example.com' },
  headers: Record<string, string> = bearerHeaders,
) {
  return app.handle(
    new Request(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

const internalError = {
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    message: '服务暂时不可用，请稍后重试。',
  },
};

describe('申请更换自己的邮箱', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('官方 OTP、发送间隔和审计同事务提交，等待 SMTP，不返回申请 ID', async () => {
    const transaction = mockRequest();
    const response = await requestChange(
      { newEmail: ' New@Example.com ' },
      { ...bearerHeaders, cookie: 'test=session' },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const result = (await response.json()) as {
      data: { newEmail: string; expiresAt: string };
    };
    expect(Object.keys(result.data).toSorted()).toEqual([
      'expiresAt',
      'newEmail',
    ]);
    expect(result.data.newEmail).toBe('new@example.com');
    expect(Number.isFinite(Date.parse(result.data.expiresAt))).toBe(true);
    expect(transaction.factory).toHaveBeenCalledTimes(2);
    expect(transaction.factory).toHaveBeenCalledWith(expect.anything(), {
      readOnlySession: true,
    });
    expect(transaction.requestOtp).toHaveBeenCalledExactlyOnceWith({
      body: { newEmail: 'new@example.com' },
      headers: new Headers(bearerHeaders),
    });
    expect(transaction.limit.mock.calls[0]?.[0]).toBe('actor-user');
    expect(transaction.sender.mock.calls[0]?.[0]).toBe('new@example.com');
    expect(transaction.sender).toHaveBeenCalledOnce();
    const stored = transaction.createValue.mock.calls[1]?.[0];
    expect(stored.value).toBe('cooldown');
    expect(stored.identifier).toBe('email-change-request:actor-user');
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements[0]).toBe('begin');
    expect(
      statements.find((statement) => statement.includes('from "user"')),
    ).not.toContain('for update');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    expect(
      statements.some((statement) => statement.startsWith('update "user"')),
    ).toBe(false);
    const audit = transaction.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.email_change_requested',
      'actor-user',
      'success',
    ]);
  });

  it.each(['user', 'admin', 'super_admin'])(
    '%s 都只能申请自己账号的邮箱变更',
    async (role) => {
      const transaction = mockRequest({
        initialSession: currentSession(role),
        lockedSession: currentSession(role),
        finalSession: currentSession(role),
      });
      expect(
        (
          await requestChange({
            newEmail: 'new@example.com',
            userId: 'other-user',
            role: 'super_admin',
          })
        ).status,
      ).toBe(200);
      expect(transaction.createValue.mock.calls[1]?.[0].identifier).toBe(
        'email-change-request:actor-user',
      );
    },
  );

  it.each([{}, { cookie: 'test=session' }])(
    '没有 Bearer 或只有 Cookie 返回 401 %j',
    async (headers) => {
      const transaction = mockRequest();
      expect((await requestChange(undefined, headers)).status).toBe(401);
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );

  it('失效会话返回 401，不生成验证码', async () => {
    const transaction = mockRequest({ initialSession: null });
    expect((await requestChange()).status).toBe(401);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it.each([
    { code: 'FORBIDDEN', change: { banned: true } },
    { code: 'EMAIL_NOT_VERIFIED', change: { emailVerified: false } },
  ])('账号状态 $code 在发码前拒绝', async ({ code, change }) => {
    const base = currentSession();
    const transaction = mockRequest({
      initialSession: { ...base, user: { ...base.user, ...change } },
    });
    const response = await requestChange();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('代登录会话不能更换邮箱', async () => {
    const base = currentSession();
    const transaction = mockRequest({
      initialSession: {
        ...base,
        session: { ...base.session, impersonatedBy: 'acting-user' },
      },
    });
    expect((await requestChange()).status).toBe(403);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('超过 15 分钟的会话必须重新登录', async () => {
    const base = currentSession();
    const transaction = mockRequest({
      initialSession: {
        ...base,
        session: {
          ...base.session,
          createdAt: new Date(Date.now() - 16 * 60_000),
        },
      },
    });
    const response = await requestChange();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'SESSION_NOT_FRESH' },
    });
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it.each([
    { actorBanned: true },
    { actorVerified: false },
    { lockedSession: null },
  ])('取得用户行锁后重新检查资格 %j', async (state) => {
    const transaction = mockRequest(state);
    expect([401, 403]).toContain((await requestChange()).status);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { newEmail: '' },
    { newEmail: 'not-an-email' },
    { newEmail: 123 },
    { newEmail: null },
    { newEmail: 'a'.repeat(255) },
    null,
  ])('非法新邮箱返回固定 422 %j', async (body) => {
    const transaction = mockRequest();
    const response = await requestChange(body);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it.each([
    {
      body: { newEmail: ' OLD@Example.com ' },
      options: {},
      status: 409,
      code: 'EMAIL_UNCHANGED',
    },
    {
      body: { newEmail: 'new@example.com' },
      options: { occupied: true },
      status: 409,
      code: 'EMAIL_ALREADY_USED',
    },
    {
      body: { newEmail: 'new@example.com' },
      options: { blocked: true },
      status: 403,
      code: 'EMAIL_DOMAIN_BLOCKED',
    },
  ])(
    '$code 在生成或投递验证码前拒绝',
    async ({ body, options, status, code }) => {
      const transaction = mockRequest(options);
      const response = await requestChange(body);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(transaction.requestOtp).not.toHaveBeenCalled();
      expect(transaction.sender).not.toHaveBeenCalled();
    },
  );

  it('60 秒内的成功申请触发持久重发间隔', async () => {
    const transaction = mockRequest({
      previous: {
        id: 'previous-request',
        value: JSON.stringify({
          version: 1,
          userId: 'actor-user',
          currentEmail: 'old@example.com',
          newEmail: 'previous@example.com',
        }),
        createdAt: new Date(Date.now() - 5_000),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    const response = await requestChange();
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after')) > 0).toBe(true);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('成熟库的尝试限流返回 429，不转发客户端邮箱或 IP 作为键', async () => {
    const transaction = mockRequest();
    transaction.limit.mockRejectedValue(new RateLimiterRes(0, 25_000, 4));
    const response = await requestChange(undefined, {
      ...bearerHeaders,
      'x-forwarded-for': '203.0.113.1',
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('25');
    expect(transaction.limit.mock.calls[0]?.[0]).toBe('actor-user');
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('限流库未知异常返回通用 500，不当作成功或普通限流', async () => {
    const transaction = mockRequest();
    transaction.limit.mockRejectedValue(new Error('不应回显的限流错误'));
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('发送间隔的时间损坏返回 500，不能绕过限流', async () => {
    const transaction = mockRequest({
      previous: {
        id: 'previous-request',
        value: 'cooldown',
        createdAt: new Date(Number.NaN),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it('无效 JSON 返回固定 400，不生成或投递验证码', async () => {
    const transaction = mockRequest();
    const response = await app.handle(
      new Request(endpoint, {
        method: 'POST',
        headers: { ...bearerHeaders, 'content-type': 'application/json' },
        body: '{"newEmail":',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(transaction.requestOtp).not.toHaveBeenCalled();
  });

  it.each(['metadataError', 'auditError', 'sessionError'] as const)(
    '%s 返回通用 500，不能泄露底层错误',
    async (failure) => {
      const transaction = mockRequest({ [failure]: true });
      const response = await requestChange();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(internalError);
      expect(
        transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
      ).toContain('rollback');
    },
  );

  it.each(['missing', 'other_value', 'other_identifier'] as const)(
    '库返回异常发送间隔 %s 时发信前回滚',
    async (metadataResult) => {
      const transaction = mockRequest({ metadataResult });
      const response = await requestChange();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(internalError);
      expect(transaction.sender).not.toHaveBeenCalled();
      expect(
        transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
      ).toContain('rollback');
    },
  );

  it('锁定用户的原邮箱数据损坏时不发布不可确认的申请，也不发信', async () => {
    const transaction = mockRequest({ actorEmail: 'invalid-stored-email' });
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    expect(transaction.sender).not.toHaveBeenCalled();
    expect(
      transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('rollback');
  });

  it('SMTP 失败回滚申请、OTP 和审计，返回脱敏 503', async () => {
    const transaction = mockRequest({ deliveryError: true });
    const response = await requestChange();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: 'EMAIL_DELIVERY_FAILED',
        message: '验证码邮件发送失败，请稍后重试。',
      },
    });
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements).toContain('rollback to prepare_otp');
    expect(statements.filter((s) => s === 'begin')).toHaveLength(1);
    expect(
      statements.some((statement) =>
        statement.includes('insert into "audit_event"'),
      ),
    ).toBe(false);
  });

  it('邮件发送耗尽申请期限时回滚，不返回已经过期的成功申请', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const transaction = mockRequest();
    transaction.sender.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 11 * 60_000);
    });
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements).toContain('rollback');
    expect(statements.at(-1)).toBe('rollback');
  });

  it.each([
    {
      options: { blockedAfterSend: true },
      status: 403,
      code: 'EMAIL_DOMAIN_BLOCKED',
    },
    {
      options: { occupiedAfterSend: true },
      status: 409,
      code: 'EMAIL_ALREADY_USED',
    },
    { options: { finalSession: null }, status: 401, code: 'UNAUTHORIZED' },
  ])(
    'SMTP 后状态变化 $code 必须回滚，不能提交不可用申请',
    async ({ options, status, code }) => {
      const transaction = mockRequest(options);
      const response = await requestChange();
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(transaction.sender).toHaveBeenCalledOnce();
      expect(
        transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
      ).toContain('rollback');
    },
  );

  it('原生库发现并发占用且不发码时，不能误报已发送', async () => {
    const transaction = mockRequest({ occupiedAtNative: true });
    const response = await requestChange();
    expect(response.status).toBe(409);
    expect(transaction.sender).not.toHaveBeenCalled();
  });

  it.each([{ missingCapture: true }, { invalidNativeResult: true }])(
    '库或回调结果异常时不发邮件、不提交申请 %j',
    async (options) => {
      const transaction = mockRequest(options);
      const response = await requestChange();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(internalError);
      expect(transaction.sender).not.toHaveBeenCalled();
    },
  );

  it('库 401 再次直接读取确认为失效会话后才映射', async () => {
    const transaction = mockRequest({
      nativeError: 'UNAUTHORIZED',
      finalSession: null,
    });
    expect((await requestChange()).status).toBe(401);
    expect(
      transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
    ).toContain('rollback');
  });

  it('库 401 但会话仍有效时返回 500，不掩盖库中间层异常', async () => {
    mockRequest({ nativeError: 'UNAUTHORIZED' });
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual(internalError);
  });

  it('原生更换邮箱或管理端改邮箱绕过入口保持关闭', async () => {
    const transaction = mockRequest();
    for (const path of [
      '/api/auth/email-otp/request-email-change',
      '/api/auth/email-otp/change-email',
      '/api/auth/change-email',
      '/api/auth/admin/update-user',
    ]) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: bearerHeaders,
        }),
      );
      expect(response.status).toBe(404);
    }
    expect(transaction.connect).not.toHaveBeenCalled();
  });
});

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
