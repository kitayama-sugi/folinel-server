import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler } from '../src/auth/config';
import { confirmPasswordReset } from '../src/auth/password-reset-confirm';

vi.mock('../src/auth/password-reset-confirm', () => ({
  confirmPasswordReset: vi.fn(),
}));
const app = createApp(authHandler, { docsEnabled: false });
const endpoint = '/api/v1/auth/password-reset/confirm';
const password = 'ResetContractPassword123!';
function request(
  body: unknown = { email: 'alice@example.com', otp: '123456', password },
  headers: Record<string, string> = {},
  path = endpoint,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('找回密码确认契约', () => {
  beforeEach(() => {
    vi.mocked(confirmPasswordReset).mockResolvedValue({
      status: 'reset',
      data: { reset: true },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('无需会话，只交给服务邮箱、OTP和原始密码；客户端角色／ID／撤销选项无效', async () => {
    const email = ' Alice@Example.com ';
    const value = ` ${password} `;
    const response = await request(
      {
        email,
        otp: '123456',
        password: value,
        userId: 'other',
        role: 'super_admin',
        requestId: 'ignored',
        revokeSessions: false,
        autoSignIn: true,
      },
      { cookie: 'ignored-cookie', authorization: 'Basic ignored' },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { reset: true } });
    const input = vi.mocked(confirmPasswordReset).mock.calls[0]?.[0];
    expect(Object.keys(input ?? {}).toSorted()).toEqual([
      'email',
      'otp',
      'password',
    ]);
    expect(
      input?.email === email &&
        input.otp === '123456' &&
        input.password === value,
    ).toBe(true);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(
      response.headers.has('set-cookie') ||
        response.headers.has('set-auth-token'),
    ).toBe(false);
  });

  it.each([
    { status: 'invalid', http: 422, code: 'INVALID_REQUEST' },
    { status: 'missing', http: 404, code: 'EMAIL_NOT_REGISTERED' },
    { status: 'unverified', http: 403, code: 'EMAIL_NOT_VERIFIED' },
    { status: 'banned', http: 403, code: 'USER_BANNED' },
    { status: 'invalid_code', http: 400, code: 'INVALID_VERIFICATION_CODE' },
    { status: 'expired', http: 410, code: 'PASSWORD_RESET_CODE_EXPIRED' },
    {
      status: 'exhausted',
      http: 403,
      code: 'PASSWORD_RESET_ATTEMPTS_EXCEEDED',
    },
    { status: 'unchanged', http: 409, code: 'PASSWORD_UNCHANGED' },
    { status: 'not_set', http: 409, code: 'PASSWORD_NOT_SET' },
  ] as const)(
    '固定项目错误 $code 不回显输入或发放凭据',
    async ({ status, http, code }) => {
      vi.mocked(confirmPasswordReset).mockResolvedValue({ status });
      const response = await request();
      expect(response.status).toBe(http);
      const body = (await response.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe(code);
      expect(
        body.error.message.includes(password) ||
          body.error.message.includes('123456'),
      ).toBe(false);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(
        response.headers.has('set-cookie') ||
          response.headers.has('set-auth-token'),
      ).toBe(false);
    },
  );

  it('限流带整数秒 Retry-After', async () => {
    vi.mocked(confirmPasswordReset).mockResolvedValue({
      status: 'limited',
      retryAfter: 17,
    });
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
  });
  it('数据库或库异常只返回脱敏500', async () => {
    vi.mocked(confirmPasswordReset).mockRejectedValue(
      new Error('不应回显的用户密码或数据库资料'),
    );
    const response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    { label: '空对象', body: {} },
    { label: '空值', body: null },
    { label: '数组', body: [] },
    { label: '空邮箱', body: { email: '', otp: '123456', password } },
    { label: '邮箱非字符串', body: { email: 123, otp: '123456', password } },
    {
      label: '邮箱原始过长',
      body: { email: 'x'.repeat(255), otp: '123456', password },
    },
    {
      label: 'OTP非字符串',
      body: { email: 'alice@example.com', otp: 123456, password },
    },
    {
      label: 'OTP过短',
      body: { email: 'alice@example.com', otp: '12345', password },
    },
    {
      label: 'OTP过长',
      body: { email: 'alice@example.com', otp: '1234567', password },
    },
    {
      label: 'OTP非ASCII数字',
      body: { email: 'alice@example.com', otp: '１２３４５６', password },
    },
    {
      label: 'OTP含空白',
      body: { email: 'alice@example.com', otp: ' 123456 ', password },
    },
    {
      label: '密码非字符串',
      body: { email: 'alice@example.com', otp: '123456', password: 123 },
    },
    {
      label: '密码过短',
      body: { email: 'alice@example.com', otp: '123456', password: 'short' },
    },
    {
      label: '密码过长',
      body: {
        email: 'alice@example.com',
        otp: '123456',
        password: 'x'.repeat(129),
      },
    },
  ])('$label 不调用确认服务', async ({ body }) => {
    const response = await request(body);
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: 'INVALID_REQUEST' },
    });
    expect(confirmPasswordReset).not.toHaveBeenCalled();
  });
  it('无效JSON固定400，不进入服务', async () => {
    const response = await app.handle(
      new Request(`http://localhost${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"password":',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(confirmPasswordReset).not.toHaveBeenCalled();
  });
  it.each(['GET', 'PATCH', 'DELETE'])(
    '确认只开放POST，不通过%s修改账户',
    async (method) => {
      expect(
        (
          await app.handle(
            new Request(`http://localhost${endpoint}`, { method }),
          )
        ).status,
      ).toBe(404);
      expect(confirmPasswordReset).not.toHaveBeenCalled();
    },
  );
  it.each([
    '/api/auth/email-otp/request-password-reset',
    '/api/auth/forget-password/email-otp',
    '/api/auth/email-otp/check-verification-otp',
    '/api/auth/email-otp/reset-password',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password',
    '/api/auth/set-password',
    '/api/auth/admin/set-user-password',
  ])('原生入口%s不能绕过项目资格、会话及审计规则', async (path) => {
    expect((await request(undefined, {}, path)).status).toBe(404);
    expect(confirmPasswordReset).not.toHaveBeenCalled();
  });
});
