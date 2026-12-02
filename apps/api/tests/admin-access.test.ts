import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { auth, authHandler } from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';

const app = createApp(authHandler, { docsEnabled: false });

function getAdminSession(headers?: Record<string, string>) {
  return app.handle(
    new Request('http://localhost/api/admin/v1/me', { headers }),
  );
}

const bearerHeaders = { authorization: 'Bearer test-token' };
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

describe('管理接口鉴权', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('缺少 Bearer 凭据时返回 401，即使请求携带 Cookie', async () => {
    const getSession = vi
      .spyOn(adminSessionAuth.api, 'getSession')
      .mockResolvedValue(null);

    const response = await getAdminSession({ cookie: 'test=session' });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      error: { code: 'UNAUTHORIZED' },
    });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('会话无效时返回 401，并且只把 Bearer 凭据交给 Better Auth', async () => {
    const getSession = vi
      .spyOn(adminSessionAuth.api, 'getSession')
      .mockResolvedValue(null);

    const response = await getAdminSession({
      ...bearerHeaders,
      cookie: 'test=session',
    });

    expect(response.status).toBe(401);
    expect(getSession).toHaveBeenCalledExactlyOnceWith({
      headers: new Headers(bearerHeaders),
      query: { disableCookieCache: true, disableRefresh: true },
    });
  });

  it('同一会话按每次读取的角色授权，忽略客户端声明的角色', async () => {
    const getSession = vi.spyOn(adminSessionAuth.api, 'getSession');
    for (const [role, expectedStatus] of [
      ['user', 403],
      ['admin', 200],
      ['user', 403],
      ['super_admin', 200],
    ] as const) {
      getSession.mockResolvedValue({
        user: { id: 'test-user', role },
        session: { impersonatedBy: null },
      } as Session);
      const response = await getAdminSession({
        ...bearerHeaders,
        'x-role': 'super_admin',
      });

      expect(response.status).toBe(expectedStatus);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(
        expectedStatus === 200
          ? { data: { id: 'test-user', role } }
          : {
              error: {
                code: 'FORBIDDEN',
                message: '当前账号无权访问管理接口。',
              },
            },
      );
    }
    expect(getSession).toHaveBeenCalledTimes(4);
  });

  it('账号角色为 admin 时仍需具备管理访问权限', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'test-user', role: 'admin' },
      session: { impersonatedBy: null },
    } as Session);
    const checkPermission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValue({ error: null, success: false });

    expect((await getAdminSession(bearerHeaders)).status).toBe(403);
    expect(checkPermission).toHaveBeenCalledExactlyOnceWith({
      body: { role: 'admin', permissions: { management: ['access'] } },
    });
  });

  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('拒绝停用账号和代登录会话 %j', async ({ banned, impersonatedBy }) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'test-user', role: 'admin', banned },
      session: { impersonatedBy },
    } as Session);

    expect((await getAdminSession(bearerHeaders)).status).toBe(403);
  });

  it('原生 Better Auth 管理路由不对外开放', async () => {
    for (const [method, path] of [
      ['GET', '/api/auth/admin/list-users'],
      ['POST', '/api/auth/admin/set-role'],
      ['POST', '/api/auth/admin/create-user'],
      ['POST', '/api/auth/admin/has-permission'],
    ] as const) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: bearerHeaders,
        }),
      );
      expect(response.status).toBe(404);
    }
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
