import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler } from '../src/auth/config';
import { changeOwnPassword } from '../src/auth/password-change';

vi.mock('../src/auth/password-change', () => ({ changeOwnPassword: vi.fn() }));
const app = createApp(authHandler, { docsEnabled: false });
const endpoint = '/api/v1/account/password';
const password = 'CurrentPasswordTest123!';
const newPassword = 'NewPasswordTest456!';
function request(
  body: unknown = { currentPassword: password, newPassword },
  authorization = 'Bearer test-session-reference',
  extra: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${endpoint}`, {
      method: 'PATCH',
      headers: { ...extra, authorization, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('已登录改密码契约', () => {
  beforeEach(() => {
    vi.mocked(changeOwnPassword).mockResolvedValue({
      status: 'changed',
      data: { changed: true },
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('只传当前密码、新密码和Bearer，不接受用户ID／角色／撤销选项或返回凭据', async () => {
    const response = await request(
      {
        currentPassword: password,
        newPassword,
        userId: 'other',
        role: 'super_admin',
        revokeOtherSessions: false,
        requestId: 'ignored',
      },
      undefined,
      { cookie: 'other-session' },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { changed: true } });
    const input = vi.mocked(changeOwnPassword).mock.calls[0]?.[0];
    expect(Object.keys(input ?? {}).toSorted()).toEqual([
      'authorization',
      'currentPassword',
      'newPassword',
    ]);
    expect(
      input?.currentPassword === password && input.newPassword === newPassword,
    ).toBe(true);
    expect(
      response.headers.has('set-auth-token') ||
        response.headers.has('set-cookie'),
    ).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it.each([
    { status: 'invalid', http: 422, code: 'INVALID_REQUEST' },
    { status: 'unauthorized', http: 401, code: 'UNAUTHORIZED' },
    { status: 'forbidden', http: 403, code: 'FORBIDDEN' },
    { status: 'unverified', http: 403, code: 'EMAIL_NOT_VERIFIED' },
    { status: 'invalid_password', http: 400, code: 'INVALID_CURRENT_PASSWORD' },
    { status: 'unchanged', http: 409, code: 'PASSWORD_UNCHANGED' },
    { status: 'not_set', http: 409, code: 'PASSWORD_NOT_SET' },
  ] as const)(
    '业务失败 $code 使用固定错误格式，不回显密码',
    async ({ status, http, code }) => {
      vi.mocked(changeOwnPassword).mockResolvedValue({ status });
      const response = await request();
      expect(response.status).toBe(http);
      const body = (await response.json()) as {
        error: { code: string; message: string };
      };
      expect(body.error.code).toBe(code);
      expect(
        body.error.message.includes(password) ||
          body.error.message.includes(newPassword),
      ).toBe(false);
      expect(response.headers.get('cache-control')).toBe('no-store');
    },
  );

  it('限流返回整数秒Retry-After，失败不附加Cookie或Bearer', async () => {
    vi.mocked(changeOwnPassword).mockResolvedValue({
      status: 'limited',
      retryAfter: 17,
    });
    const response = await request();
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('17');
    expect(
      response.headers.has('set-cookie') ||
        response.headers.has('set-auth-token'),
    ).toBe(false);
  });
  it('数据库或库异常只返回脱敏500', async () => {
    vi.mocked(changeOwnPassword).mockRejectedValue(
      new Error('不应输出的密码／数据库信息'),
    );
    const response = await request();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });

  it.each([
    { label: '空对象', body: {} },
    { label: '空值', body: null },
    { label: '数组', body: [] },
    { label: '空当前密码', body: { currentPassword: '', newPassword } },
    { label: '当前密码非字符串', body: { currentPassword: 123, newPassword } },
    {
      label: '新密码非字符串',
      body: { currentPassword: password, newPassword: 123 },
    },
    {
      label: '新密码过短',
      body: { currentPassword: password, newPassword: 'short' },
    },
    {
      label: '新密码过长',
      body: { currentPassword: password, newPassword: 'x'.repeat(129) },
    },
    {
      label: '当前密码过长',
      body: { currentPassword: 'x'.repeat(129), newPassword },
    },
  ])('$label 不调用服务', async ({ body }) => {
    expect((await request(body)).status).toBe(422);
    expect(changeOwnPassword).not.toHaveBeenCalled();
  });
  it.each(['', 'Basic test', 'Bearer ', 'Bearer two values'])(
    '无效认证头不调用服务',
    async (authorization) => {
      const response = await request(undefined, authorization, {
        cookie: 'old-cookie',
      });
      expect(response.status).toBe(401);
      expect(changeOwnPassword).not.toHaveBeenCalled();
    },
  );
  it('格式错误JSON返回固定400，不回显输入', async () => {
    const response = await app.handle(
      new Request(`http://localhost${endpoint}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-session-reference',
        },
        body: '{"currentPassword":',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(changeOwnPassword).not.toHaveBeenCalled();
  });
  it.each(['GET', 'POST', 'DELETE'])(
    '只开放PATCH，不通过%s修改密码',
    async (method) => {
      expect(
        (
          await app.handle(
            new Request(`http://localhost${endpoint}`, { method }),
          )
        ).status,
      ).toBe(404);
      expect(changeOwnPassword).not.toHaveBeenCalled();
    },
  );
  it.each([
    '/api/auth/change-password',
    '/api/auth/verify-password',
    '/api/auth/set-password',
    '/api/auth/admin/set-user-password',
    '/api/auth/email-otp/reset-password',
  ])('不开放原生改密或重置绕过 %s', async (path) => {
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-session-reference',
        },
        body: JSON.stringify({ currentPassword: password, newPassword }),
      }),
    );
    expect(response.status).toBe(404);
    expect(changeOwnPassword).not.toHaveBeenCalled();
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
