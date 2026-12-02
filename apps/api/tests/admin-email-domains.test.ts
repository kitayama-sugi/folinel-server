import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { auth } from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';
import { sqliteDriver } from './helpers/sqlite-driver';

const app = createApp(undefined, { docsEnabled: false });
const endpoint = 'http://localhost/api/admin/v1/blocked-email-domains';
const bearerHeaders = { authorization: 'Bearer test-token' };
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

function mockSession(role = 'super_admin') {
  return vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
    user: { id: 'test-user', role, banned: false },
    session: { impersonatedBy: null },
  } as Session);
}

function mockDomainRules(rules: string[]) {
  // 只替换驱动查询，不连接真实数据库；保留 Drizzle 的 SQL 生成和字段映射。
  return vi.spyOn(sqliteDriver, 'query').mockImplementation((async () => ({
    rows: rules.toSorted().map((domain) => [domain]),
  })) as never);
}

function listDomains(headers = bearerHeaders) {
  return app.handle(new Request(endpoint, { headers }));
}

describe('超级管理员查询禁用邮箱域名', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('使用只读排序查询返回当前规则，响应只包含域名', async () => {
    mockSession();
    const query = mockDomainRules(['outlook.com', 'live.com', 'hotmail.com']);

    const response = await listDomains();

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: [
        { domain: 'hotmail.com' },
        { domain: 'live.com' },
        { domain: 'outlook.com' },
      ],
    });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[1]?.[0]).toMatchObject({
      text: 'select "domain" from "blocked_email_domain" order by "blocked_email_domain"."domain" asc',
      rowMode: 'array',
    });
  });

  it('没有规则时返回成功和空数组', async () => {
    mockSession();
    mockDomainRules([]);

    const response = await listDomains();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: [] });
  });

  it('每次请求读取当前规则，不复用上一轮的列表', async () => {
    mockSession();
    const rules = ['outlook.com'];
    const query = mockDomainRules(rules);

    expect(await (await listDomains()).json()).toEqual({
      data: [{ domain: 'outlook.com' }],
    });
    rules.push('example.com');
    expect(await (await listDomains()).json()).toEqual({
      data: [{ domain: 'example.com' }, { domain: 'outlook.com' }],
    });
    expect(query).toHaveBeenCalledTimes(6);
  });

  it('仅携带 Cookie 时返回 401，不读取会话或域名规则', async () => {
    const getSession = mockSession();
    const query = mockDomainRules([]);

    const response = await app.handle(
      new Request(endpoint, { headers: { cookie: 'test=session' } }),
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: 'UNAUTHORIZED', message: '请先登录管理账号。' },
    });
    expect(getSession).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('Bearer 会话失效时返回 401，不查询域名规则', async () => {
    const getSession = vi
      .spyOn(adminSessionAuth.api, 'getSession')
      .mockResolvedValue(null);
    const query = mockDomainRules([]);

    const response = await listDomains();

    expect(response.status).toBe(401);
    expect(getSession).toHaveBeenCalledExactlyOnceWith({
      headers: new Headers(bearerHeaders),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])(
    '%s 即使伪造客户端角色也不能查询配置',
    async (role) => {
      mockSession(role);
      const query = mockDomainRules([]);

      const response = await app.handle(
        new Request(`${endpoint}?role=super_admin`, {
          headers: { ...bearerHeaders, 'x-role': 'super_admin' },
        }),
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: 'FORBIDDEN', message: '当前账号无权访问管理接口。' },
      });
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('同一 Bearer 会话降为管理员后立即失去查询权限', async () => {
    const getSession = mockSession();
    const query = mockDomainRules([]);

    expect((await listDomains()).status).toBe(200);
    getSession.mockResolvedValue({
      user: { id: 'test-user', role: 'admin', banned: false },
      session: { impersonatedBy: null },
    } as Session);
    expect((await listDomains()).status).toBe(403);
    expect(getSession).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('停用账号或代登录会话不能读取规则 %j', async (state) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'test-user', role: 'super_admin', banned: state.banned },
      session: { impersonatedBy: state.impersonatedBy },
    } as Session);
    const query = mockDomainRules([]);

    expect((await listDomains()).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('通过管理访问检查后仍必须具备独立的规则查询权限', async () => {
    mockSession();
    const query = mockDomainRules([]);
    const checkPermission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });

    expect((await listDomains()).status).toBe(403);
    expect(checkPermission).toHaveBeenNthCalledWith(2, {
      body: {
        role: 'super_admin',
        permissions: { blockedEmailDomain: ['list'] },
      },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('数据库查询失败时返回通用 500，不回显异常或伪装为空列表', async () => {
    mockSession();
    vi.spyOn(sqliteDriver, 'query').mockImplementation((async () => {
      throw new Error('数据库测试异常，不得回显');
    }) as never);

    const response = await listDomains();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });

  it('集合路径不开放批量删除规则', async () => {
    mockSession();
    const query = mockDomainRules([]);

    const response = await app.handle(
      new Request(endpoint, { method: 'DELETE', headers: bearerHeaders }),
    );

    expect(response.status).toBe(404);
    expect(query).not.toHaveBeenCalled();
  });

  it('响应校验失败仍属于服务端 500，不能当作请求参数错误', async () => {
    mockSession();
    vi.spyOn(sqliteDriver, 'query').mockImplementation((async () => ({
      rows: [[null]],
    })) as never);

    const response = await listDomains();

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
