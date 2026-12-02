import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { auth, authHandler } from '../src/auth/config';
import { isEmailDomainBlocked } from '../src/auth/email-domain-policy';
import {
  requestRegistrationCode,
  verifyRegistration,
} from '../src/auth/registration';
import { database, sqliteDriver } from './helpers/sqlite-driver';

vi.mock('../src/auth/registration', () => ({
  requestRegistrationCode: vi.fn(),
  verifyRegistration: vi.fn(),
}));

const app = createApp(authHandler, { docsEnabled: false });
const details = {
  id: 'new-user',
  email: 'alice@example.com',
  emailVerified: true,
  role: 'user',
} as const;
const deadline = '2026-11-25T23:00:00.000Z';

function request(
  body: unknown = { email: 'alice@example.com', password: 'TestPassword123!' },
  path = '/api/v1/auth/register',
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

function mockDomainRules(rules: string[]) {
  return vi.spyOn(sqliteDriver, 'query').mockImplementation((async (
    _query: unknown,
    domains: string[],
  ) => ({
    rows: rules.filter((rule) => domains.includes(rule)).map((rule) => [rule]),
  })) as never);
}

describe('无 ID 注册接口契约', () => {
  beforeEach(() => {
    vi.mocked(requestRegistrationCode).mockResolvedValue({
      status: 'sent',
      data: { expiresAt: deadline, resendAfter: 60 },
    });
    vi.mocked(verifyRegistration).mockResolvedValue({
      status: 'registered',
      data: { token: 'test-bearer', user: details },
      deviceToken: `DEV-${'d'.repeat(64)}`,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('申请只传邮箱给发码服务，初始密码和前端角色不作为持久状态', async () => {
    const response = await request({
      email: ' Alice@Example.com ',
      password: 'TestPassword123!',
      role: 'super_admin',
      userId: 'other',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('set-auth-token')).toBe(false);
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(await response.json()).toEqual({
      data: { expiresAt: deadline, resendAfter: 60 },
    });
    expect(requestRegistrationCode).toHaveBeenCalledExactlyOnceWith({
      email: ' Alice@Example.com ',
    });
  });
  it('重发只需要邮箱，不需要密码或流程 ID', async () => {
    expect(
      (await request({ email: details.email }, '/api/v1/auth/resend')).status,
    ).toBe(200);
    expect(requestRegistrationCode).toHaveBeenCalledExactlyOnceWith({
      email: details.email,
    });
  });
  it('确认仅提交邮箱、原始密码和六位字符串 OTP，成功返回一致的 Bearer', async () => {
    const body = {
      email: details.email,
      password: 'TestPassword123!',
      otp: '012345',
    };
    const response = await request(
      { ...body, role: 'super_admin', userId: 'other' },
      '/api/v1/auth/verify-registration',
      { cookie: 'other=session', authorization: 'Bearer other' },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('set-auth-token')).toBe('test-bearer');
    expect(response.headers.has('set-cookie')).toBe(false);
    expect(await response.json()).toEqual({
      data: { token: 'test-bearer', user: details },
    });
    expect(verifyRegistration).toHaveBeenCalledExactlyOnceWith(body);
  });

  it('注册自动登录仅在响应头发布已提交的设备凭据，不增加成功体秘密字段', async () => {
    const deviceToken = `DEV-${'a'.repeat(64)}`;
    const result = {
      status: 'registered' as const,
      data: { token: 'test-bearer', user: details },
      deviceToken,
    };
    vi.mocked(verifyRegistration).mockResolvedValue(result);
    const response = await request(
      { email: details.email, otp: '123456', password: 'TestPassword123!' },
      '/api/v1/auth/verify-registration',
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('set-device-token') === deviceToken).toBe(true);
    expect(response.headers.get('access-control-expose-headers')).toContain(
      'set-device-token',
    );
    expect(await response.json()).toEqual({ data: result.data });
  });

  it('设备秘密只从请求头传给注册服务，正文设备 ID／秘密不能覆盖', async () => {
    const deviceToken = `DEV-${'b'.repeat(64)}`;
    const body = {
      email: details.email,
      otp: '123456',
      password: 'TestPassword123!',
    };
    const response = await request(
      {
        ...body,
        deviceToken: `DEV-${'c'.repeat(64)}`,
        deviceId: 'other-device',
      },
      '/api/v1/auth/verify-registration',
      { 'x-device-token': deviceToken },
    );
    expect(response.status).toBe(200);
    expect(verifyRegistration).toHaveBeenCalledExactlyOnceWith({
      ...body,
      deviceToken,
    });
  });

  it('会话设备关联使用官方服务端附加字段，不能由客户端输入', () => {
    expect(auth.options.session?.additionalFields?.deviceId).toMatchObject({
      type: 'string',
      input: false,
      required: false,
    });
  });

  it.each([
    { status: 'blocked', http: 403, code: 'EMAIL_DOMAIN_BLOCKED' },
    { status: 'forbidden', http: 403, code: 'FORBIDDEN' },
    {
      status: 'already_registered',
      http: 409,
      code: 'EMAIL_ALREADY_REGISTERED',
    },
    { status: 'delivery_failed', http: 503, code: 'EMAIL_DELIVERY_FAILED' },
  ] as const)('发码失败 $code 不返回半成品用户或凭据', async (failure) => {
    vi.mocked(requestRegistrationCode).mockResolvedValue({
      status: failure.status,
    });
    const response = await request();
    expect(response.status).toBe(failure.http);
    expect(await response.json()).toMatchObject({
      error: { code: failure.code },
    });
    expect(response.headers.has('set-auth-token')).toBe(false);
  });
  it.each([
    { status: 'invalid_code', http: 400, code: 'INVALID_VERIFICATION_CODE' },
    { status: 'exhausted', http: 403, code: 'REGISTRATION_ATTEMPTS_EXCEEDED' },
    { status: 'expired', http: 410, code: 'REGISTRATION_CODE_EXPIRED' },
    {
      status: 'already_registered',
      http: 409,
      code: 'EMAIL_ALREADY_REGISTERED',
    },
  ] as const)('确认失败 $code 没有任何登录凭据', async (failure) => {
    vi.mocked(verifyRegistration).mockResolvedValue({ status: failure.status });
    const response = await request(
      { email: details.email, otp: '123456', password: 'TestPassword123!' },
      '/api/v1/auth/verify-registration',
    );
    expect(response.status).toBe(failure.http);
    expect(await response.json()).toMatchObject({
      error: { code: failure.code },
    });
    expect(response.headers.has('set-auth-token')).toBe(false);
    expect(response.headers.has('set-cookie')).toBe(false);
  });
  it('成熟限流的拒绝映射整数秒重试头', async () => {
    vi.mocked(requestRegistrationCode).mockResolvedValue({
      status: 'limited',
      retryAfter: 17,
    });
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
  });
  it('未知服务错误由统一边界返回脱敏 500', async () => {
    vi.mocked(verifyRegistration).mockRejectedValue(
      new Error('不应回显的数据库或密码错误'),
    );
    const response = await request(
      { email: details.email, otp: '123456', password: 'TestPassword123!' },
      '/api/v1/auth/verify-registration',
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('原生库直接返回裸 500 时也不能回显内部信息或发布凭据', async () => {
    vi.spyOn(auth, 'handler').mockResolvedValue(
      Response.json(
        { code: 'UPSTREAM_FAILURE', message: 'opaque-private-detail' },
        {
          status: 500,
          headers: {
            'set-auth-token': 'private-auth-value',
            'set-device-token': 'private-device-value',
          },
        },
      ),
    );
    const response = await request({}, '/api/auth/sign-out');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
    expect(
      response.headers.has('set-auth-token') ||
        response.headers.has('set-device-token'),
    ).toBe(false);
  });

  it.each([
    {},
    null,
    { email: '' },
    { email: details.email, password: 'short' },
    { email: details.email, password: 'a'.repeat(129) },
  ])('不符合初始输入契约的正文不发码 %j', async (body) => {
    expect((await request(body)).status).toBe(422);
    expect(requestRegistrationCode).not.toHaveBeenCalled();
  });
  it.each([
    {},
    { email: details.email, otp: 123456, password: 'TestPassword123!' },
    { email: details.email, otp: ' 123456 ', password: 'TestPassword123!' },
  ])('无效确认正文不进入验证码服务 %j', async (body) => {
    expect(
      (await request(body, '/api/v1/auth/verify-registration')).status,
    ).toBe(422);
    expect(verifyRegistration).not.toHaveBeenCalled();
  });
  it('错误 JSON 返回固定 400，不回显请求正文', async () => {
    const response = await app.handle(
      new Request('http://localhost/api/v1/auth/verify-registration', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"password":',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(verifyRegistration).not.toHaveBeenCalled();
  });

  it.each([
    '/api/auth/sign-up/email',
    '/api/auth/email-otp/verify-email',
    '/api/auth/sign-in/email-otp',
    '/api/auth/email-otp/send-verification-otp',
    '/api/auth/set-password',
    '/api/auth/reset-password',
    '/api/auth/update-session',
  ])('原生 %s 不绕过项目注册验证', async (path) => {
    expect((await request(undefined, path)).status).toBe(404);
    expect(requestRegistrationCode).not.toHaveBeenCalled();
    expect(verifyRegistration).not.toHaveBeenCalled();
  });
  it('全局禁用未证明邮箱的密码注册及默认验证登录，不影响密码登录能力', () => {
    expect(auth.options.emailAndPassword).toMatchObject({
      enabled: true,
      disableSignUp: true,
      requireEmailVerification: true,
      autoSignIn: false,
    });
    expect(auth.options.emailVerification).toMatchObject({
      sendOnSignUp: false,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
    });
    expect(auth.options.logger).toMatchObject({ disabled: true });
  });
});

describe('域名规则规范化继续复用', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each(['alice@例子.com', 'alice@xn--fsqu00a.com', 'alice@sub.例子.com.'])(
    '域名表示 %s 匹配同一 Punycode 禁用配置',
    async (email) => {
      mockDomainRules(['xn--fsqu00a.com']);
      expect(
        await database.transaction((tx) => isEmailDomainBlocked(email, tx)),
      ).toBe(true);
    },
  );
});

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
