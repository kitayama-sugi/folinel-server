import { APIError } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { user } from '../src/db/sqlite/schema';
import { adminSessionAuth } from '../src/plugins/admin-access';
import { sqliteDriver } from './helpers/sqlite-driver';

const { auth } = authConfig;
const app = createApp(authConfig.authHandler, { docsEnabled: false });
const endpoint = 'http://localhost/api/admin/v1/users';
const bearerHeaders = { authorization: 'Bearer test-token' };
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

function session(role = 'super_admin'): Session {
  return {
    user: { id: 'actor-user', role, banned: false },
    session: { impersonatedBy: null },
  } as Session;
}

function mockSession(role = 'super_admin') {
  return vi
    .spyOn(adminSessionAuth.api, 'getSession')
    .mockResolvedValue(session(role));
}

function sqlText(statement: unknown): string {
  if (typeof statement === 'string') return statement;
  if (statement && typeof statement === 'object' && 'text' in statement) {
    return String(statement.text);
  }
  return '';
}

function mockTransaction(
  options: {
    actorRole?: string | null;
    actorBanned?: boolean;
    targetRole?: string | null;
    targetBanned?: boolean;
    targetVerified?: boolean;
    targetId?: string;
    scopedSession?: Session | null;
    failure?: 'role' | 'audit';
    apiError?: 'UNAUTHORIZED' | 'FORBIDDEN';
    invalidResult?: 'id' | 'role';
  } = {},
) {
  const targetId = options.targetId ?? 'target-user';
  // 替换驱动连接，保留真实 Drizzle 的行锁 SQL、事务及字段映射。
  const query = vi.fn(async (statement: unknown, values?: unknown[]) => {
    const text = sqlText(statement);
    if (text.startsWith('select') && text.includes('from "user"')) {
      const rows: unknown[][] = [];
      if (options.actorRole !== null) {
        rows.push([
          'actor-user',
          options.actorRole ?? 'super_admin',
          options.actorBanned ?? false,
          true,
        ]);
      }
      if (options.targetRole !== null && targetId !== 'actor-user') {
        rows.push([
          targetId,
          options.targetRole ?? 'user',
          options.targetBanned ?? false,
          options.targetVerified ?? true,
        ]);
      }
      return { rows: rows.toReversed() };
    }
    if (text.startsWith('update "user"')) {
      if (options.failure === 'role') throw new Error('测试角色更新异常');
      return { rows: [[targetId, values?.[0]]] };
    }
    if (text.startsWith('insert into "audit_event"')) {
      if (options.failure === 'audit') throw new Error('测试角色审计异常');
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release })) as never);
  const getSession = vi.fn(async () =>
    options.scopedSession === undefined ? session() : options.scopedSession,
  );
  const setRole = vi.fn();
  const factory = vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((database) => {
      // 认证库在本组使用替身；真实 setRole、会话和回滚由独立库测试覆盖。
      setRole.mockImplementation(
        async (input: { body: { userId: string; role: 'admin' | 'user' } }) => {
          await database
            .update(user)
            .set({ role: input.body.role })
            .where(eq(user.id, input.body.userId))
            .returning({ id: user.id, role: user.role });
          if (options.apiError)
            throw new APIError(options.apiError, { message: '库调用失败测试' });
          return {
            user: {
              id:
                options.invalidResult === 'id'
                  ? 'wrong-user'
                  : input.body.userId,
              role:
                options.invalidResult === 'role'
                  ? 'super_admin'
                  : input.body.role,
              email: 'private-test@example.com',
              name: '不应返回的测试资料',
            },
          };
        },
      );
      return { api: { getSession, setRole } } as unknown as ReturnType<
        typeof authConfig.createTransactionAuth
      >;
    });
  return { query, release, connect, factory, getSession, setRole };
}

function grantRole(
  body: unknown = { role: 'admin' },
  targetId = 'target-user',
  headers: Record<string, string> = bearerHeaders,
) {
  return app.handle(
    new Request(`${endpoint}/${encodeURIComponent(targetId)}/role`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

function revokeRole(
  body: unknown = { role: 'user' },
  targetId = 'target-user',
  headers: Record<string, string> = bearerHeaders,
) {
  return grantRole(body, targetId, headers);
}

describe('超级管理员任命管理员', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('绑定本次事务调用官方角色 API，再提交最小审计，响应只返回 ID 和角色', async () => {
    mockSession();
    const transaction = mockTransaction();

    const response = await grantRole(undefined, 'target-user', {
      ...bearerHeaders,
      cookie: 'test=session',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: { id: 'target-user', role: 'admin' },
    });
    expect(transaction.factory).toHaveBeenCalledOnce();
    expect(transaction.getSession).toHaveBeenCalledExactlyOnceWith({
      headers: new Headers(bearerHeaders),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    expect(transaction.setRole).toHaveBeenCalledExactlyOnceWith({
      body: { userId: 'target-user', role: 'admin' },
      headers: new Headers(bearerHeaders),
    });
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements[0]).toBe('begin');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    const locked = statements.find((statement) =>
      statement.includes('from "user"'),
    );
    expect(locked).toContain('order by "user"."id" asc');
    expect(locked).not.toContain('for update');
    const audit = transaction.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.admin_granted',
      'target-user',
      'success',
    ]);
    expect(
      statements.filter((statement) => statement.startsWith('update')),
    ).toHaveLength(1);
    expect(transaction.release).toHaveBeenCalledOnce();
  });

  it.each([
    {},
    { role: 'super_admin' },
    { role: ['admin'] },
    { role: ['admin', 'super_admin'] },
    { role: 'admin,super_admin' },
    { role: 123 },
    { role: null },
    null,
  ])('非法或本步不支持的角色正文返回 422', async (body) => {
    mockSession();
    const transaction = mockTransaction();

    const response = await grantRole(body);

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('目标 ID 过长时返回 422，不建立事务', async () => {
    mockSession();
    const transaction = mockTransaction();
    expect((await grantRole(undefined, 'a'.repeat(129))).status).toBe(422);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('JSON 解析失败返回 400，不回显正文', async () => {
    const transaction = mockTransaction();
    const response = await app.handle(
      new Request(`${endpoint}/target-user/role`, {
        method: 'PATCH',
        headers: { ...bearerHeaders, 'content-type': 'application/json' },
        body: '{',
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_JSON', message: '请求正文不是有效的 JSON。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('缺少目标 ID 不开放集合角色设置', async () => {
    const transaction = mockTransaction();
    const response = await app.handle(
      new Request(`${endpoint}/role`, { method: 'PATCH' }),
    );
    expect(response.status).toBe(404);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('仅 Cookie 不能任命管理员', async () => {
    const getSession = mockSession();
    const transaction = mockTransaction();
    expect(
      (await grantRole(undefined, 'target-user', { cookie: 'test=session' }))
        .status,
    ).toBe(401);
    expect(getSession).not.toHaveBeenCalled();
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('失效会话返回 401，不写入角色', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(null);
    const transaction = mockTransaction();
    expect((await grantRole()).status).toBe(401);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])('%s 伪造操作者角色仍不能任命', async (role) => {
    mockSession(role);
    const transaction = mockTransaction();
    expect(
      (
        await grantRole(
          { role: 'admin', actorRole: 'super_admin' },
          'target-user',
          {
            ...bearerHeaders,
            'x-role': 'super_admin',
          },
        )
      ).status,
    ).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('停用或代登录会话不能任命 %j', async (state) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'actor-user', role: 'super_admin', banned: state.banned },
      session: { impersonatedBy: state.impersonatedBy },
    } as Session);
    const transaction = mockTransaction();
    expect((await grantRole()).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('目标与审计操作者只取自路径和服务端会话，忽略额外正文', async () => {
    mockSession();
    const transaction = mockTransaction();
    const response = await grantRole({
      role: 'admin',
      userId: 'wrong-user',
      actorUserId: 'forged-user',
    });
    expect(response.status).toBe(200);
    expect(transaction.setRole.mock.calls[0]?.[0]).toMatchObject({
      body: { userId: 'target-user', role: 'admin' },
    });
    const audit = transaction.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.admin_granted',
      'target-user',
      'success',
    ]);
  });

  it.each([
    { actorRole: null },
    { actorRole: 'admin' },
    { actorRole: 'user' },
    { actorBanned: true },
  ])('事务内当前操作者不再具备资格时拒绝 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction(state);
    expect((await grantRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
    expect(transaction.factory).not.toHaveBeenCalled();
  });

  it('事务认证读取发现会话已失效时返回 401', async () => {
    mockSession();
    const transaction = mockTransaction({ scopedSession: null });
    expect((await grantRole()).status).toBe(401);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it.each([
    {
      user: { id: 'different-user', role: 'super_admin', banned: false },
      session: { impersonatedBy: null },
    },
    {
      user: { id: 'actor-user', role: 'super_admin', banned: true },
      session: { impersonatedBy: null },
    },
    {
      user: { id: 'actor-user', role: 'super_admin', banned: false },
      session: { impersonatedBy: 'acting-user' },
    },
  ])('事务认证主体或状态不符合当前操作者时拒绝', async (current) => {
    mockSession();
    const transaction = mockTransaction({ scopedSession: current as Session });
    expect((await grantRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('不能通过任命接口改变自己的超级管理员角色', async () => {
    mockSession();
    const transaction = mockTransaction({ targetId: 'actor-user' });
    expect((await grantRole(undefined, 'actor-user')).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('不能操作其他超级管理员', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'super_admin' });
    expect((await grantRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('目标不存在返回固定 404，不记录成功审计', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: null });
    const response = await grantRole();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
    });
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('内部用户 ID 区分大小写，不做域名式规范化', async () => {
    mockSession();
    const transaction = mockTransaction();
    expect((await grantRole(undefined, 'TARGET-USER')).status).toBe(404);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it.each([
    { state: { targetRole: 'admin' }, code: 'USER_ALREADY_ADMIN' },
    { state: { targetBanned: true }, code: 'TARGET_USER_BANNED' },
    { state: { targetVerified: false }, code: 'TARGET_EMAIL_NOT_VERIFIED' },
  ])('当前目标不符合任命条件时返回 409 $code', async ({ state, code }) => {
    mockSession();
    const transaction = mockTransaction(state);
    const response = await grantRole();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code } });
    expect(transaction.setRole).not.toHaveBeenCalled();
    expect(
      transaction.query.mock.calls.some(([statement]) =>
        sqlText(statement).startsWith('insert'),
      ),
    ).toBe(false);
  });

  it('管理访问权限不能代替官方角色设置权限', async () => {
    mockSession();
    const transaction = mockTransaction();
    const permission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await grantRole()).status).toBe(403);
    expect(permission).toHaveBeenNthCalledWith(2, {
      body: { role: 'super_admin', permissions: { user: ['set-role'] } },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('锁定操作者后仍需重新检查当前角色设置权限', async () => {
    mockSession();
    const transaction = mockTransaction();
    const permission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await grantRole()).status).toBe(403);
    expect(permission).toHaveBeenNthCalledWith(3, {
      body: {
        role: 'super_admin',
        permissions: { management: ['access'], user: ['set-role'] },
      },
    });
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it.each(['role', 'audit'] as const)(
    '%s 写入异常先回滚，再返回通用 500',
    async (failure) => {
      mockSession();
      const transaction = mockTransaction({ failure });
      const response = await grantRole();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(statements).toContain('rollback');
      expect(statements).not.toContain('commit');
      expect(transaction.release).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { apiError: 'UNAUTHORIZED', status: 401 },
    { apiError: 'FORBIDDEN', status: 403 },
  ] as const)(
    '库异常 $apiError 即使发生在角色更新后，也必须先回滚',
    async ({ apiError, status }) => {
      mockSession();
      const transaction = mockTransaction({ apiError });
      const response = await grantRole();
      expect(response.status).toBe(status);
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(
        statements.some((statement) => statement.startsWith('update "user"')),
      ).toBe(true);
      expect(statements).toContain('rollback');
      expect(statements).not.toContain('commit');
      expect(
        statements.some((statement) => statement.startsWith('insert')),
      ).toBe(false);
    },
  );

  it.each(['id', 'role'] as const)(
    '库返回的 %s 不符合任命意图时回滚，不写审计',
    async (invalidResult) => {
      mockSession();
      const transaction = mockTransaction({ invalidResult });
      expect((await grantRole()).status).toBe(500);
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(statements).toContain('rollback');
      expect(
        statements.some((statement) => statement.startsWith('insert')),
      ).toBe(false);
    },
  );
});

describe('超级管理员撤销管理员', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('同一事务调用官方 API 撤销角色并提交最小审计，不转发 Cookie 或返回用户资料', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin' });

    const response = await revokeRole(undefined, 'target-user', {
      ...bearerHeaders,
      cookie: 'test=session',
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: { id: 'target-user', role: 'user' },
    });
    expect(transaction.factory).toHaveBeenCalledOnce();
    expect(transaction.getSession).toHaveBeenCalledExactlyOnceWith({
      headers: new Headers(bearerHeaders),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    expect(transaction.setRole).toHaveBeenCalledExactlyOnceWith({
      body: { userId: 'target-user', role: 'user' },
      headers: new Headers(bearerHeaders),
    });
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements[0]).toBe('begin');
    expect(statements).not.toContain("set local lock_timeout = '5s'");
    const locked = statements.find((statement) =>
      statement.includes('from "user"'),
    );
    expect(locked).toContain('order by "user"."id" asc');
    expect(locked).not.toContain('for update');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    const audit = transaction.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.admin_revoked',
      'target-user',
      'success',
    ]);
    expect(
      statements.filter((statement) => statement.startsWith('update')),
    ).toHaveLength(1);
    expect(transaction.release).toHaveBeenCalledOnce();
  });

  it.each([
    { targetBanned: true },
    { targetVerified: false },
    { targetBanned: true, targetVerified: false },
  ])('管理员的停用或验证状态不妨碍收回角色 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin', ...state });
    const response = await revokeRole();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { id: 'target-user', role: 'user' },
    });
    expect(transaction.setRole.mock.calls[0]?.[0]).toMatchObject({
      body: { userId: 'target-user', role: 'user' },
    });
  });

  it.each([
    {},
    { targetBanned: true },
    { targetVerified: false },
    { targetBanned: true, targetVerified: false },
  ])('目标已是普通用户返回 409，不更新角色或重复审计 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'user', ...state });
    const response = await revokeRole();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: 'USER_NOT_ADMIN',
        message: '目标账号不是管理员，无需撤销。',
      },
    });
    expect(transaction.setRole).not.toHaveBeenCalled();
    expect(
      transaction.query.mock.calls.some(([statement]) =>
        sqlText(statement).startsWith('insert'),
      ),
    ).toBe(false);
  });

  it.each(['actor-user', 'target-user'])(
    '不能撤销自己或其他超级管理员 %s',
    async (targetId) => {
      mockSession();
      const transaction = mockTransaction({
        targetId,
        targetRole: 'super_admin',
        targetBanned: true,
        targetVerified: false,
      });
      expect((await revokeRole(undefined, targetId)).status).toBe(403);
      expect(transaction.setRole).not.toHaveBeenCalled();
    },
  );

  it.each(['missing-user', 'TARGET-USER'])(
    '不存在或大小写不匹配的目标 %s 返回 404',
    async (targetId) => {
      mockSession();
      const transaction = mockTransaction({ targetRole: 'admin' });
      const response = await revokeRole(undefined, targetId);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
      });
      expect(transaction.setRole).not.toHaveBeenCalled();
    },
  );

  it('正文与查询中的覆盖字段不能改变操作者、目标或账号状态', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin' });
    const response = await app.handle(
      new Request(
        `${endpoint}/target-user/role?userId=wrong-user&actorUserId=forged-user&role=super_admin`,
        {
          method: 'PATCH',
          headers: { ...bearerHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            role: 'user',
            userId: 'wrong-user',
            actorUserId: 'forged-user',
            banned: false,
            emailVerified: true,
          }),
        },
      ),
    );
    expect(response.status).toBe(200);
    expect(transaction.setRole).toHaveBeenCalledExactlyOnceWith({
      body: { userId: 'target-user', role: 'user' },
      headers: new Headers(bearerHeaders),
    });
    const audit = transaction.query.mock.calls.find(([statement]) =>
      sqlText(statement).startsWith('insert into "audit_event"'),
    );
    expect(audit?.[1]?.slice(1)).toEqual([
      'actor-user',
      'user.admin_revoked',
      'target-user',
      'success',
    ]);
  });

  it.each([{}, { cookie: 'test=session' }])(
    '没有 Bearer 或只有 Cookie 不能撤销 %j',
    async (headers) => {
      const getSession = mockSession();
      const transaction = mockTransaction({ targetRole: 'admin' });
      expect((await revokeRole(undefined, 'target-user', headers)).status).toBe(
        401,
      );
      expect(getSession).not.toHaveBeenCalled();
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );

  it('失效会话不能撤销', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(null);
    const transaction = mockTransaction({ targetRole: 'admin' });
    expect((await revokeRole()).status).toBe(401);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])(
    '%s 即使伪造超级管理员角色也不能撤销',
    async (role) => {
      mockSession(role);
      const transaction = mockTransaction({ targetRole: 'admin' });
      expect(
        (
          await revokeRole(
            { role: 'user', actorRole: 'super_admin' },
            'target-user',
            {
              ...bearerHeaders,
              'x-role': 'super_admin',
            },
          )
        ).status,
      ).toBe(403);
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );

  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('停用或代登录操作者不能撤销 %j', async (state) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'actor-user', role: 'super_admin', banned: state.banned },
      session: { impersonatedBy: state.impersonatedBy },
    } as Session);
    const transaction = mockTransaction({ targetRole: 'admin' });
    expect((await revokeRole()).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each([
    { actorRole: null },
    { actorRole: 'admin' },
    { actorRole: 'user' },
    { actorBanned: true },
  ])('锁定后的操作者已失去资格时不能撤销 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin', ...state });
    expect((await revokeRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
    expect(transaction.factory).not.toHaveBeenCalled();
  });

  it('事务内会话已失效时不撤销角色', async () => {
    mockSession();
    const transaction = mockTransaction({
      targetRole: 'admin',
      scopedSession: null,
    });
    expect((await revokeRole()).status).toBe(401);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('事务内会话角色不是超级管理员时不能撤销', async () => {
    mockSession();
    const transaction = mockTransaction({
      targetRole: 'admin',
      scopedSession: session('admin'),
    });
    expect((await revokeRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it('只有管理访问权限仍不能撤销管理员', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin' });
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await revokeRole()).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('事务内角色设置权限再次检查失败时不能撤销', async () => {
    mockSession();
    const transaction = mockTransaction({ targetRole: 'admin' });
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await revokeRole()).status).toBe(403);
    expect(transaction.setRole).not.toHaveBeenCalled();
  });

  it.each(['role', 'audit'] as const)(
    '%s 写入失败回滚撤销，再返回脱敏 500',
    async (failure) => {
      mockSession();
      const transaction = mockTransaction({ targetRole: 'admin', failure });
      const response = await revokeRole();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(statements).toContain('rollback');
      expect(statements).not.toContain('commit');
      expect(transaction.release).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { apiError: 'UNAUTHORIZED', status: 401 },
    { apiError: 'FORBIDDEN', status: 403 },
  ] as const)(
    '库在撤销后抛出 $apiError 也必须先回滚',
    async ({ apiError, status }) => {
      mockSession();
      const transaction = mockTransaction({ targetRole: 'admin', apiError });
      expect((await revokeRole()).status).toBe(status);
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(
        statements.some((statement) => statement.startsWith('update "user"')),
      ).toBe(true);
      expect(statements).toContain('rollback');
      expect(statements).not.toContain('commit');
      expect(
        statements.some((statement) => statement.startsWith('insert')),
      ).toBe(false);
    },
  );

  it.each(['id', 'role'] as const)(
    '库返回 %s 与撤销意图不符时回滚，不写审计',
    async (invalidResult) => {
      mockSession();
      const transaction = mockTransaction({
        targetRole: 'admin',
        invalidResult,
      });
      expect((await revokeRole()).status).toBe(500);
      const statements = transaction.query.mock.calls.map(([statement]) =>
        sqlText(statement),
      );
      expect(statements).toContain('rollback');
      expect(
        statements.some((statement) => statement.startsWith('insert')),
      ).toBe(false);
    },
  );
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
