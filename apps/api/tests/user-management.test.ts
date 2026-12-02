import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as statusService from '../src/auth/admin-user-status';
import * as usersService from '../src/auth/admin-users';
import { auth, authHandler } from '../src/auth/config';
import * as sessions from '../src/auth/session-management';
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
const sessionItem = {
  id: 'session-target',
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2026-12-01T00:00:00.000Z',
  isCurrent: true,
  ipAddress: null,
  userAgent: null,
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
            '/api/admin/v1/users/target/status?actorUserId=forged',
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
        await call('/api/admin/v1/users/target/status', 'PATCH', {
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
          await call('/api/admin/v1/users/target/status', 'PATCH', {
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
        await call('/api/admin/v1/users/target/status', 'PATCH', {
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
        await call('/api/admin/v1/users/target/status', 'PATCH', body),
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
          new Request('http://localhost/api/admin/v1/users/target/status', {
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
        await call(`/api/admin/v1/users/${'x'.repeat(129)}/status`, 'PATCH', {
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
            '/api/admin/v1/users/target/status',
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
        await call('/api/admin/v1/users/target/status', 'PATCH', {
          banned: false,
        })
      ).status,
    ).toBe(403);
    expect(change).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    mockActor('admin');
    expect(
      (
        await call('/api/admin/v1/users/target/role', 'PATCH', {
          role: 'admin',
        })
      ).status,
    ).toBe(403);
    expect((await call('/api/admin/v1/blocked-email-domains')).status).toBe(
      403,
    );
    expect(
      (
        await call('/api/admin/v1/blocked-email-domains', 'POST', {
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
      '/api/admin/v1/users/target?userId=forged&role=super_admin',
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
        await read(await call('/api/admin/v1/users/target'), status),
      ).toMatchObject({ error: { code } });
    },
  );
  it.each(['PATCH', 'DELETE'])(
    '详情不开放资料 %s，不调用读／写服务',
    async (method) => {
      mockActor();
      const get = vi.spyOn(usersService, 'getAdminUser');
      expect((await call('/api/admin/v1/users/target', method)).status).toBe(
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
          '/api/admin/v1/users?role=user&emailVerified=false&banned=true&createdFrom=2026-01-01T00:00:00Z&createdTo=2026-12-31T00:00:00Z&keyword=alice&actorUserId=forged&filterField=password',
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

describe('本人及后台会话接口契约', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('本人列表固定六字段，不返回 token，也不转发客户端目标或 Cookie', async () => {
    const extra = { ...sessionItem, token: '不应返回的字段' };
    const list = vi.spyOn(sessions, 'listOwnSessions').mockResolvedValue({
      status: 'listed',
      data: { sessions: [extra] },
    });
    expect(
      await read(
        await call('/api/v1/account/sessions?userId=forged', 'GET', undefined, {
          ...bearer,
          cookie: 'ignored=session',
        }),
      ),
    ).toEqual({ data: { sessions: [sessionItem] } });
    expect(list).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
    });
  });
  it('本人单条撤销只把路径 ID 和当前 Bearer 交给服务', async () => {
    const revoke = vi
      .spyOn(sessions, 'revokeOwnSession')
      .mockResolvedValue({ status: 'revoked', data: { revokedCount: 1 } });
    expect(
      await read(
        await call(
          '/api/v1/account/sessions/session-target?userId=forged',
          'DELETE',
        ),
      ),
    ).toEqual({ data: { revokedCount: 1 } });
    expect(revoke).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
      sessionId: 'session-target',
    });
  });
  it('本人撤销其它不用正文，额外选项不能撤销当前或他人', async () => {
    const revoke = vi
      .spyOn(sessions, 'revokeOwnOtherSessions')
      .mockResolvedValue({ status: 'revoked', data: { revokedCount: 0 } });
    expect(
      await read(
        await call('/api/v1/account/sessions/revoke-others', 'POST', {
          userId: 'forged',
          revokeCurrent: true,
        }),
      ),
    ).toEqual({ data: { revokedCount: 0 } });
    expect(revoke).toHaveBeenCalledExactlyOnceWith({
      authorization: bearer.authorization,
    });
  });
  it.each([{}, { cookie: 'ignored=session' }])(
    '本人会话也只接受 Bearer，不调用服务 %j',
    async (headers) => {
      const list = vi.spyOn(sessions, 'listOwnSessions');
      const revoke = vi.spyOn(sessions, 'revokeOwnOtherSessions');
      expect(
        (await call('/api/v1/account/sessions', 'GET', undefined, headers))
          .status,
      ).toBe(401);
      expect(
        (
          await call(
            '/api/v1/account/sessions/revoke-others',
            'POST',
            undefined,
            headers,
          )
        ).status,
      ).toBe(401);
      expect(list).not.toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
    },
  );
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
  ] as const)(
    '本人会话服务 $outcome 映射错误',
    async ({ outcome, status, code }) => {
      vi.spyOn(sessions, 'listOwnSessions').mockResolvedValue({
        status: outcome,
      });
      vi.spyOn(sessions, 'revokeOwnSession').mockResolvedValue({
        status: outcome,
      });
      vi.spyOn(sessions, 'revokeOwnOtherSessions').mockResolvedValue({
        status: outcome,
      });
      for (const response of [
        await call('/api/v1/account/sessions'),
        await call('/api/v1/account/sessions/session-target', 'DELETE'),
        await call('/api/v1/account/sessions/revoke-others', 'POST'),
      ])
        expect(await read(response, status)).toMatchObject({ error: { code } });
    },
  );
  it('本人未知、过期或他人会话 ID 使用统一 404', async () => {
    vi.spyOn(sessions, 'revokeOwnSession').mockResolvedValue({
      status: 'session_missing',
    });
    expect(
      await read(
        await call('/api/v1/account/sessions/session-target', 'DELETE'),
        404,
      ),
    ).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
  });
  it('会话服务异常固定 500，不发布 token 或底层错误', async () => {
    vi.spyOn(sessions, 'revokeOwnOtherSessions').mockRejectedValue(
      new Error('不应回显的会话数据'),
    );
    expect(
      await read(
        await call('/api/v1/account/sessions/revoke-others', 'POST'),
        500,
      ),
    ).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
  it('非法 ID 在路由校验时拒绝，不调用撤销服务', async () => {
    const revoke = vi.spyOn(sessions, 'revokeOwnSession');
    expect(
      (await call(`/api/v1/account/sessions/${'x'.repeat(129)}`, 'DELETE'))
        .status,
    ).toBe(422);
    expect(revoke).not.toHaveBeenCalled();
  });
  it.each(['admin', 'super_admin'])(
    '%s 后台会话只转发获准的路径目标与当前操作者',
    async (role) => {
      mockActor(role);
      const list = vi
        .spyOn(sessions, 'listAdminUserSessions')
        .mockResolvedValue({ status: 'listed', data: { sessions: [] } });
      const single = vi
        .spyOn(sessions, 'revokeAdminUserSession')
        .mockResolvedValue({ status: 'revoked', data: { revokedCount: 1 } });
      const all = vi
        .spyOn(sessions, 'revokeAdminUserSessions')
        .mockResolvedValue({ status: 'revoked', data: { revokedCount: 0 } });
      expect(
        (await call('/api/admin/v1/users/target/sessions?actorUserId=forged'))
          .status,
      ).toBe(200);
      expect(
        (
          await call(
            '/api/admin/v1/users/target/sessions/session-target',
            'DELETE',
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await call('/api/admin/v1/users/target/sessions', 'DELETE', {
            userId: 'forged',
          })
        ).status,
      ).toBe(200);
      expect(list).toHaveBeenCalledExactlyOnceWith({
        actorUserId: 'actor',
        targetUserId: 'target',
        authorization: bearer.authorization,
      });
      expect(single).toHaveBeenCalledExactlyOnceWith({
        actorUserId: 'actor',
        targetUserId: 'target',
        authorization: bearer.authorization,
        sessionId: 'session-target',
      });
      expect(all).toHaveBeenCalledExactlyOnceWith({
        actorUserId: 'actor',
        targetUserId: 'target',
        authorization: bearer.authorization,
      });
    },
  );
  it.each([
    { outcome: 'unauthorized', status: 401, code: 'UNAUTHORIZED' },
    { outcome: 'forbidden', status: 403, code: 'FORBIDDEN' },
    { outcome: 'missing', status: 404, code: 'USER_NOT_FOUND' },
    { outcome: 'invalid', status: 422, code: 'INVALID_REQUEST' },
  ] as const)(
    '后台会话服务 $outcome 映射固定错误',
    async ({ outcome, status, code }) => {
      mockActor();
      vi.spyOn(sessions, 'listAdminUserSessions').mockResolvedValue({
        status: outcome,
      });
      vi.spyOn(sessions, 'revokeAdminUserSession').mockResolvedValue({
        status: outcome,
      });
      vi.spyOn(sessions, 'revokeAdminUserSessions').mockResolvedValue({
        status: outcome,
      });
      for (const response of [
        await call('/api/admin/v1/users/target/sessions'),
        await call(
          '/api/admin/v1/users/target/sessions/session-target',
          'DELETE',
        ),
        await call('/api/admin/v1/users/target/sessions', 'DELETE'),
      ])
        expect(await read(response, status)).toMatchObject({ error: { code } });
    },
  );
  it('后台单条归属或有效性不符为 SESSION_NOT_FOUND', async () => {
    mockActor();
    vi.spyOn(sessions, 'revokeAdminUserSession').mockResolvedValue({
      status: 'session_missing',
    });
    expect(
      await read(
        await call(
          '/api/admin/v1/users/target/sessions/session-target',
          'DELETE',
        ),
        404,
      ),
    ).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
  });
  it('有管理访问权限但没有具体会话权限时仍拒绝', async () => {
    mockActor();
    const list = vi.spyOn(sessions, 'listAdminUserSessions');
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await call('/api/admin/v1/users/target/sessions')).status).toBe(
      403,
    );
    expect(list).not.toHaveBeenCalled();
  });
  it('普通用户不能使用后台列表或撤销接口', async () => {
    mockActor('user');
    const list = vi.spyOn(sessions, 'listAdminUserSessions');
    const all = vi.spyOn(sessions, 'revokeAdminUserSessions');
    expect((await call('/api/admin/v1/users/target/sessions')).status).toBe(
      403,
    );
    expect(
      (await call('/api/admin/v1/users/target/sessions', 'DELETE')).status,
    ).toBe(403);
    expect(list).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));
