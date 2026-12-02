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

function sqlText(statement: unknown): string {
  if (typeof statement === 'string') return statement;
  if (statement && typeof statement === 'object' && 'text' in statement) {
    return String(statement.text);
  }
  return '';
}

function mockTransaction(
  options: {
    role?: string | null;
    banned?: boolean;
    missing?: boolean;
    failure?: 'delete' | 'audit';
  } = {},
) {
  // 只替换事务连接，保留真实 Drizzle 的 SQL、提交／回滚和字段映射。
  const query = vi.fn(async (statement: unknown, values?: unknown[]) => {
    const text = sqlText(statement);
    if (text.startsWith('select') && text.includes('from "user"')) {
      return {
        rows:
          options.role === null
            ? []
            : [[options.role ?? 'super_admin', options.banned ?? false]],
      };
    }
    if (text.startsWith('delete from "blocked_email_domain"')) {
      if (options.failure === 'delete') throw new Error('测试规则删除异常');
      return { rows: options.missing ? [] : [[values?.[0]]] };
    }
    if (text.startsWith('insert into "audit_event"')) {
      if (options.failure === 'audit') throw new Error('测试删除审计异常');
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release })) as never);
  return { connect, query, release };
}

function deleteRule(
  domain: string,
  headers: Record<string, string> = bearerHeaders,
) {
  return app.handle(
    new Request(`${endpoint}/${encodeURIComponent(domain)}`, {
      method: 'DELETE',
      headers,
    }),
  );
}

describe('超级管理员删除禁用邮箱域名', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [' Example.COM ', 'example.com'],
    ['mail.Example.com', 'mail.example.com'],
    ['例子.com', 'xn--fsqu00a.com'],
    ['xn--fsqu00a.com', 'xn--fsqu00a.com'],
    ['example.com.', 'example.com'],
  ])('规范化路径 %s，精确删除规则并提交成功审计', async (input, domain) => {
    mockSession();
    const transaction = mockTransaction();

    const response = await deleteRule(input);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ data: { domain } });
    const statements = transaction.query.mock.calls.map(([query]) =>
      sqlText(query),
    );
    expect(statements[0]).toBe('begin');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    const actorRead = transaction.query.mock.calls.find(([query]) =>
      sqlText(query).includes('from "user"'),
    );
    expect(sqlText(actorRead?.[0])).not.toContain('for update');
    expect(actorRead?.[1]?.[0]).toBe('test-user');
    const deletes = transaction.query.mock.calls.filter(([query]) =>
      sqlText(query).startsWith('delete'),
    );
    expect(deletes).toHaveLength(1);
    expect(sqlText(deletes[0]?.[0])).toContain(
      'delete from "blocked_email_domain"',
    );
    expect(sqlText(deletes[0]?.[0])).toContain('where');
    expect(sqlText(deletes[0]?.[0])).toContain('returning "domain"');
    expect(deletes[0]?.[1]).toEqual([domain]);
    const auditInsert = transaction.query.mock.calls.find(([query]) =>
      sqlText(query).startsWith('insert into "audit_event"'),
    );
    expect(auditInsert?.[1]?.slice(1)).toEqual([
      'test-user',
      'blocked_email_domain.deleted',
      domain,
      'success',
    ]);
    expect(transaction.release).toHaveBeenCalledOnce();
  });

  it.each([
    ' ',
    'localhost',
    'com',
    'https://example.com',
    'user@example.com',
    'example.com/path',
    'example.com:443',
    '127.0.0.1',
    '::1',
    '*.example.com',
    'foo..example.com',
    '-foo.com',
    'foo-.com',
    'foo_bar.com',
    '%65xample.com',
    'ex\tample.com',
    'example.com..',
    'xn--iñvalid.com',
    `${'a'.repeat(64)}.com`,
  ])('拒绝无效路径域名 %s，不建立写事务', async (domain) => {
    mockSession();
    const transaction = mockTransaction();

    const response = await deleteRule(domain);

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: 'INVALID_EMAIL_DOMAIN',
        message: '请输入有效的邮箱域名。',
      },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('路径参数超过接口长度限制时返回统一 422', async () => {
    mockSession();
    const transaction = mockTransaction();

    const response = await deleteRule('a'.repeat(1025));

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['%ZZ', 'example.com%2Fpath', 'example.com%252Fpath'])(
    '非法转义或编码分隔符 %s 不能绕过校验',
    async (encoded) => {
      mockSession();
      const transaction = mockTransaction();

      const response = await app.handle(
        new Request(`${endpoint}/${encoded}`, {
          method: 'DELETE',
          headers: bearerHeaders,
        }),
      );

      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({
        error: { code: 'INVALID_EMAIL_DOMAIN' },
      });
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );

  it('允许正常 URI 编码，不再手动解码域名', async () => {
    mockSession();
    mockTransaction();

    const response = await app.handle(
      new Request(`${endpoint}/%65xample.com`, {
        method: 'DELETE',
        headers: bearerHeaders,
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { domain: 'example.com' } });
  });

  it('不开放缺少域名的集合／批量删除', async () => {
    mockSession();
    const transaction = mockTransaction();

    const response = await app.handle(
      new Request(endpoint, { method: 'DELETE', headers: bearerHeaders }),
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: { code: 'NOT_FOUND', message: '接口不存在。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('仅携带 Cookie 不能删除，也不读取会话', async () => {
    const getSession = mockSession();
    const transaction = mockTransaction();

    expect(
      (await deleteRule('example.com', { cookie: 'test=session' })).status,
    ).toBe(401);
    expect(getSession).not.toHaveBeenCalled();
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('失效会话不能建立写事务', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(null);
    const transaction = mockTransaction();

    expect((await deleteRule('example.com')).status).toBe(401);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])('%s 伪造角色仍不能删除', async (role) => {
    mockSession(role);
    const transaction = mockTransaction();

    const response = await app.handle(
      new Request(`${endpoint}/example.com?role=super_admin`, {
        method: 'DELETE',
        headers: { ...bearerHeaders, 'x-role': 'super_admin' },
      }),
    );

    expect(response.status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('停用账号或代登录会话不能删除 %j', async (state) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'test-user', role: 'super_admin', banned: state.banned },
      session: { impersonatedBy: state.impersonatedBy },
    } as Session);
    const transaction = mockTransaction();

    expect((await deleteRule('example.com')).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('只读取路径域名和服务端操作者，不采信正文或查询中的覆盖字段', async () => {
    mockSession();
    const transaction = mockTransaction();

    const response = await app.handle(
      new Request(`${endpoint}/example.com?actorUserId=forged-user`, {
        method: 'DELETE',
        headers: { ...bearerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          domain: 'outlook.com',
          actorUserId: 'forged-user',
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { domain: 'example.com' } });
    const auditInsert = transaction.query.mock.calls.find(([query]) =>
      sqlText(query).startsWith('insert into "audit_event"'),
    );
    expect(auditInsert?.[1]?.[1]).toBe('test-user');
  });

  it('规则不存在时返回 404，不写删除审计', async () => {
    mockSession();
    const transaction = mockTransaction({ missing: true });

    const response = await deleteRule('example.com');

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: 'EMAIL_DOMAIN_NOT_BLOCKED',
        message: '该邮箱域名不在禁用规则中。',
      },
    });
    expect(
      transaction.query.mock.calls.some(([query]) =>
        sqlText(query).startsWith('insert into "audit_event"'),
      ),
    ).toBe(false);
  });

  it.each([
    { role: 'admin', banned: false },
    { role: 'super_admin', banned: true },
    { role: null, banned: false },
  ])('鉴权后账号变化时，事务内阻止删除 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction(state);

    expect((await deleteRule('example.com')).status).toBe(403);
    expect(
      transaction.query.mock.calls.some(([query]) =>
        /^(delete|insert)/u.test(sqlText(query)),
      ),
    ).toBe(false);
  });

  it('仅有管理访问权限还不能删除', async () => {
    mockSession();
    const transaction = mockTransaction();
    const permission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });

    expect((await deleteRule('example.com')).status).toBe(403);
    expect(permission).toHaveBeenNthCalledWith(2, {
      body: {
        role: 'super_admin',
        permissions: { blockedEmailDomain: ['delete'] },
      },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('事务内再次检查删除权限，权限不足时不写任何业务数据', async () => {
    mockSession();
    const transaction = mockTransaction();
    const permission = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });

    expect((await deleteRule('example.com')).status).toBe(403);
    expect(permission).toHaveBeenNthCalledWith(3, {
      body: {
        role: 'super_admin',
        permissions: { management: ['access'], blockedEmailDomain: ['delete'] },
      },
    });
    expect(
      transaction.query.mock.calls.some(([query]) =>
        /^(delete|insert)/u.test(sqlText(query)),
      ),
    ).toBe(false);
  });

  it.each(['delete', 'audit'] as const)(
    '%s 写入失败会回滚并返回固定 500',
    async (failure) => {
      mockSession();
      const transaction = mockTransaction({ failure });

      const response = await deleteRule('example.com');

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      const statements = transaction.query.mock.calls.map(([query]) =>
        sqlText(query),
      );
      expect(statements).toContain('rollback');
      expect(statements).not.toContain('commit');
      expect(transaction.release).toHaveBeenCalledOnce();
    },
  );

  it('会话读取失败时返回固定 500，不建立删除事务', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockRejectedValue(
      new Error('测试会话异常'),
    );
    const transaction = mockTransaction();

    const response = await deleteRule('example.com');

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('事务内权限检查异常也会回滚，不删除规则', async () => {
    mockSession();
    const transaction = mockTransaction();
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: true })
      .mockRejectedValueOnce(new Error('测试权限检查异常'));

    const response = await deleteRule('example.com');

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(
      transaction.query.mock.calls.map(([query]) => sqlText(query)),
    ).toContain('rollback');
    expect(
      transaction.query.mock.calls.some(([query]) =>
        /^(delete|insert)/u.test(sqlText(query)),
      ),
    ).toBe(false);
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
