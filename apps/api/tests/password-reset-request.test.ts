import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler } from '../src/auth/config';
import { requestPasswordResetCode } from '../src/auth/password-reset';

vi.mock('../src/auth/password-reset', () => ({
  requestPasswordResetCode: vi.fn(),
}));
const app = createApp(authHandler, { docsEnabled: false });
const path = '/api/v1/auth/password-reset/request';
const deadline = '2026-11-26T12:00:00.000Z';
function request(
  body: unknown = { email: 'alice@example.com' },
  endpoint = path,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${endpoint}`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}
describe('找回密码申请契约', () => {
  beforeEach(() => {
    vi.mocked(requestPasswordResetCode).mockResolvedValue({
      status: 'sent',
      data: { expiresAt: deadline, resendAfter: 60 },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('无需会话，只将邮箱交给服务，不接受前端密码／角色／ID 或发放会话', async () => {
    const email = ' Alice@Example.com ';
    const response = await request(
      {
        email,
        password: 'IgnoredPassword123!',
        role: 'super_admin',
        userId: 'other',
      },
      path,
      { cookie: 'other=session', authorization: 'Bearer other' },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { expiresAt: deadline, resendAfter: 60 },
    });
    expect(requestPasswordResetCode).toHaveBeenCalledExactlyOnceWith({ email });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('set-auth-token')).toBe(false);
    expect(response.headers.has('set-cookie')).toBe(false);
  });
  it.each([
    { status: 'missing', http: 404, code: 'EMAIL_NOT_REGISTERED' },
    { status: 'unverified', http: 403, code: 'EMAIL_NOT_VERIFIED' },
    { status: 'banned', http: 403, code: 'USER_BANNED' },
    { status: 'invalid', http: 422, code: 'INVALID_REQUEST' },
    { status: 'delivery_failed', http: 503, code: 'EMAIL_DELIVERY_FAILED' },
  ] as const)(
    '按用户选择明确返回 $code，不回显资料或发布凭据',
    async ({ status, http, code }) => {
      vi.mocked(requestPasswordResetCode).mockResolvedValue({ status });
      const response = await request();
      expect(response.status).toBe(http);
      expect(await response.json()).toMatchObject({ error: { code } });
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('set-auth-token')).toBe(false);
      expect(response.headers.has('set-cookie')).toBe(false);
    },
  );
  it('发送间隔或成熟限流返回整数秒 Retry-After', async () => {
    vi.mocked(requestPasswordResetCode).mockResolvedValue({
      status: 'limited',
      retryAfter: 19,
    });
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('19');
  });
  it('库或数据库异常返回统一脱敏 500', async () => {
    vi.mocked(requestPasswordResetCode).mockRejectedValue(
      new Error('不应回显的数据库或用户资料'),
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
    {},
    null,
    [],
    { email: '' },
    { email: 123 },
    { email: 'a'.repeat(255) },
  ])('无效正文不进入发码服务 %j', async (body) => {
    expect((await request(body)).status).toBe(422);
    expect(requestPasswordResetCode).not.toHaveBeenCalled();
  });
  it('错误 JSON 不回显正文', async () => {
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"email":',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(requestPasswordResetCode).not.toHaveBeenCalled();
  });
  it.each([
    '/api/auth/email-otp/request-password-reset',
    '/api/auth/forget-password/email-otp',
    '/api/auth/email-otp/send-verification-otp',
    '/api/auth/email-otp/check-verification-otp',
    '/api/auth/email-otp/reset-password',
    '/api/auth/request-password-reset',
    '/api/auth/reset-password',
    '/api/auth/admin/set-user-password',
  ])('不开放原生绕过或重置入口 %s', async (endpoint) => {
    expect(
      (
        await request(
          {
            email: 'alice@example.com',
            otp: '123456',
            password: 'IgnoredPassword123!',
          },
          endpoint,
        )
      ).status,
    ).toBe(404);
    expect(requestPasswordResetCode).not.toHaveBeenCalled();
  });
  it.each(['GET', 'PATCH', 'DELETE'])(
    '申请只开放 POST，不通过 %s 修改账户',
    async (method) => {
      expect(
        (await app.handle(new Request(`http://localhost${path}`, { method })))
          .status,
      ).toBe(404);
      expect(requestPasswordResetCode).not.toHaveBeenCalled();
    },
  );
});
