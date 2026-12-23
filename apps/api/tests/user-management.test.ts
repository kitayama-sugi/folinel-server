import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as statusService from '../src/auth/admin-user-status';
import * as usersService from '../src/auth/admin-users';
import { type auth, authHandler } from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';

const app = createApp(authHandler, { docsEnabled: false });
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
const bearer = { authorization: 'Bearer test-token' };
function mockActor(role = 'super_admin') {
  return vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
    user: { id: 'actor', role, banned: false },
    session: { impersonatedBy: null },
  } as Session);
}
function call(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = bearer,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
async function read(response: Response, expectedStatus = 200) {
  expect(response.status).toBe(expectedStatus);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
  return response.json();
}
const detail = {
  id: 'target',
  email: 'target@example.com',
  role: 'user' as const,
  emailVerified: true,
  banned: false,
  name: '只读姓名',
  image: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  banReason: null,
  banExpires: null,
};

describe('用户管理新增接口契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each(['admin', 'super_admin'])(
    '%s 的停用仅转发白名单目标和策略，不接受客户端操作者／到期选项',
    async (role) => {
      mockActor(role);
      const change = vi
        .spyOn(statusService, 'changeAdminUserStatus')
        .mockResolvedValue({
          status: 'changed',
          data: { id: 'target', banned: true },
        });
      expect(
        await read(
          await call(
            '/api/v1/admin/users/target/status?actorUserId=forged',
            'PATCH',
            {
              banned: true,
              reason: '明确原因',
              actorUserId: 'forged',
              role: 'super_admin',
              banExpiresIn: 1,
            },
            { ...bearer, cookie: 'ignored=session' },
          ),
        ),
      ).toEqual({ data: { id: 'target', banned: true } });
      expect(change).toHaveBeenCalledExactlyOnceWith({
        actorUserId: 'actor',
        targetUserId: 'target',
        authorization: bearer.authorization,
        banned: true,
        reason: '明确原因',
      });
    },
  );
  it('恢复只提交明确 false，不把正文的理由或密码交给服务', async () => {
    mockActor();
    const change = vi
      .spyOn(statusService, 'changeAdminUserStatus')
      .mockResolvedValue({
        status: 'changed',
        data: { id: 'target', banned: false },
      });
    expect(
      await read(
        await call('/api/v1/admin/users/target/status', 'PATCH', {
          banned: false,
          reason: '不能附改理由',
          password: 'ignored',
        }),
      ),
    ).toEqual({ data: { id: 'target', banned: false } });
    expect(change).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'actor',
      targetUserId: 'target',
      authorization: bearer.authorization,
      banned: false,
    });
  });
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'missing', status: 404, code: 'USER_NOT_FOUND' },
    { outcome: 'already_banned', status: 409, code: 'USER_ALREADY_BANNED' },
    { outcome: 'not_banned', status: 409, code: 'USER_NOT_BANNED' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
  ] as const)(
    '停用服务 $outcome 映射为固定项目错误',
    async ({ outcome, status, code }) => {
      mockActor();
      vi.spyOn(statusService, 'changeAdminUserStatus').mockResolvedValue({
        status: outcome,
      });
      expect(
        await read(
          await call('/api/v1/admin/users/target/status', 'PATCH', {
            banned: true,
            reason: '测试原因',
          }),
          status,
        ),
      ).toMatchObject({ error: { code } });
    },
  );
  it('停用库异常固定 500，不回显底层原文', async () => {
    mockActor();
    vi.spyOn(statusService, 'changeAdminUserStatus').mockRejectedValue(
      new Error('不应回显的 SQL 或凭据'),
    );
    expect(
      await read(
        await call('/api/v1/admin/users/target/status', 'PATCH', {
          banned: true,
          reason: '测试原因',
        }),
        500,
      ),
    ).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
  it.each([
    {},
    { banned: 'true', reason: '原因' },
    { banned: true },
    { banned: true, reason: '' },
    { banned: true, reason: 1 },
    { banned: true, reason: 'x'.repeat(501) },
  ])('状态或理由 schema 无效时不调用服务', async (body) => {
    mockActor();
    const change = vi.spyOn(statusService, 'changeAdminUserStatus');
    expect(
      await read(
        await call('/api/v1/admin/users/target/status', 'PATCH', body),
        422,
      ),
    ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    expect(change).not.toHaveBeenCalled();
  });
  it('非法 JSON 固定 400，目标 ID 过长为 422', async () => {
    mockActor();
    const change = vi.spyOn(statusService, 'changeAdminUserStatus');
    expect(
      await read(
        await app.handle(
          new Request('http://localhost/api/v1/admin/users/target/status', {
            method: 'PATCH',
            headers: { ...bearer, 'content-type': 'application/json' },
            body: '{broken',
          }),
        ),
        400,
      ),
    ).toMatchObject({ error: { code: 'INVALID_JSON' } });
    expect(
      (
        await call(`/api/v1/admin/users/${'x'.repeat(129)}/status`, 'PATCH', {
          banned: false,
        })
      ).status,
    ).toBe(422);
    expect(change).not.toHaveBeenCalled();
  });
  it.each([{}, { cookie: 'ignored=session' }])(
    '仅 Cookie 或未登录不能调用管理写接口 %j',
    async (headers) => {
      mockActor();
      const change = vi.spyOn(statusService, 'changeAdminUserStatus');
      expect(
        (
          await call(
            '/api/v1/admin/users/target/status',
            'PATCH',
            { banned: false },
            headers,
          )
        ).status,
      ).toBe(401);
      expect(change).not.toHaveBeenCalled();
    },
  );
  it('普通用户没有管理入口，管理员仍无角色任免或域名配置权限', async () => {
    mockActor('user');
    const change = vi.spyOn(statusService, 'changeAdminUserStatus');
    expect(
      (
        await call('/api/v1/admin/users/target/status', 'PATCH', {
          banned: false,
        })
      ).status,
    ).toBe(403);
    expect(change).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    mockActor('admin');
    expect(
      (
        await call('/api/v1/admin/users/target/role', 'PATCH', {
          role: 'admin',
        })
      ).status,
    ).toBe(403);
    expect((await call('/api/v1/admin/blocked-email-domains')).status).toBe(
      403,
    );
    expect(
      (
        await call('/api/v1/admin/blocked-email-domains', 'POST', {
          domain: 'example.com',
        })
      ).status,
    ).toBe(403);
  });
  it('详情按路径内部 ID 查询，固定十一字段且 response schema 不放行额外凭据', async () => {
    mockActor();
    const extra = { ...detail, token: '不应出现在详情' };
    const get = vi.spyOn(usersService, 'getAdminUser').mockResolvedValue({
      status: 'found',
      data: extra,
    });
    const response = await call(
      '/api/v1/admin/users/target?userId=forged&role=super_admin',
    );
    expect(await read(response)).toEqual({ data: detail });
    expect(get).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'actor',
      targetUserId: 'target',
      authorization: bearer.authorization,
    });
  });
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'missing', status: 404, code: 'USER_NOT_FOUND' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
  ] as const)(
    '详情服务 $outcome 使用固定错误',
    async ({ outcome, status, code }) => {
      mockActor();
      vi.spyOn(usersService, 'getAdminUser').mockResolvedValue({
        status: outcome,
      });
      expect(
        await read(await call('/api/v1/admin/users/target'), status),
      ).toMatchObject({ error: { code } });
    },
  );
  it.each(['PATCH', 'DELETE'])(
    '详情不开放资料 %s，不调用读／写服务',
    async (method) => {
      mockActor();
      const get = vi.spyOn(usersService, 'getAdminUser');
      expect((await call('/api/v1/admin/users/target', method)).status).toBe(
        404,
      );
      expect(get).not.toHaveBeenCalled();
    },
  );
  it('筛选转发已公开字段并把 true／false 明确转换为 boolean，不接受伪造主体', async () => {
    mockActor('admin');
    const list = vi.spyOn(usersService, 'listAdminUsers').mockResolvedValue({
      status: 'listed',
      data: { users: [], total: 0, limit: 20, offset: 0 },
    });
    expect(
      (
        await call(
          '/api/v1/admin/users?role=user&emailVerified=false&banned=true&createdFrom=2026-01-01T00:00:00Z&createdTo=2026-12-31T00:00:00Z&keyword=alice&actorUserId=forged&filterField=password',
        )
      ).status,
    ).toBe(200);
    expect(list).toHaveBeenCalledExactlyOnceWith({
      actorUserId: 'actor',
      authorization: bearer.authorization,
      limit: 20,
      offset: 0,
      email: undefined,
      role: 'user',
      emailVerified: false,
      banned: true,
      createdFrom: '2026-01-01T00:00:00Z',
      createdTo: '2026-12-31T00:00:00Z',
      keyword: 'alice',
    });
  });
});
