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
    duplicate?: boolean;
    failure?: 'rule' | 'audit';
  } = {},
) {
  // 替换事务连接，保留真实 Drizzle 的 SQL、事务提交／回滚和字段映射。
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
    if (text.startsWith('insert into "blocked_email_domain"')) {
      if (options.failure === 'rule') throw new Error('测试规则写入异常');
      return { rows: options.duplicate ? [] : [[values?.[0]]] };
    }
    if (text.startsWith('insert into "audit_event"')) {
      if (options.failure === 'audit') throw new Error('测试审计写入异常');
    }
    return { rows: [] };
  });
  const release = vi.fn();
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release })) as never);
  return { connect, query, release };
}

function createRule(
  body: unknown,
  headers: Record<string, string> = bearerHeaders,
) {
  return app.handle(
    new Request(endpoint, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

describe('超级管理员新增禁用邮箱域名', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [' Example.COM ', 'example.com'],
    ['mail.Example.com', 'mail.example.com'],
    ['例子.com', 'xn--fsqu00a.com'],
    ['xn--fsqu00a.com', 'xn--fsqu00a.com'],
    ['example.com.', 'example.com'],
  ])('规范化 %s，在同一事务写入规则和审计', async (input, domain) => {
    mockSession();
    const transaction = mockTransaction();

    const response = await createRule({ domain: input });

    expect(response.status).toBe(201);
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
    const auditInsert = transaction.query.mock.calls.find(([query]) =>
      sqlText(query).startsWith('insert into "audit_event"'),
    );
    expect(auditInsert?.[1]?.slice(1)).toEqual([
      'test-user',
      'blocked_email_domain.created',
      domain,
      'success',
    ]);
    expect(transaction.release).toHaveBeenCalledOnce();
  });

  it.each([
    '',
    '   ',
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
    `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`,
  ])('拒绝无效域名 %s，且不建立数据库事务', async (domain) => {
    mockSession();
    const transaction = mockTransaction();

    const response = await createRule({ domain });

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: 'INVALID_EMAIL_DOMAIN',
        message: '请输入有效的邮箱域名。',
      },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { domain: 123 },
    { domain: null },
    [],
    null,
    { domain: 'a'.repeat(1025) },
  ])('请求结构不合法时返回统一 422', async (body) => {
    mockSession();
    const transaction = mockTransaction();
    const response = await createRule(body);

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('JSON 解析失败时返回通用 400，不回显正文或底层异常', async () => {
    const transaction = mockTransaction();
    const response = await app.handle(
      new Request(endpoint, {
        method: 'POST',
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

  it('缺少 Bearer 时即使携带 Cookie 也不能新增', async () => {
    const getSession = mockSession();
    const transaction = mockTransaction();

    expect(
      (await createRule({ domain: 'example.com' }, { cookie: 'test=session' }))
        .status,
    ).toBe(401);
    expect(getSession).not.toHaveBeenCalled();
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('失效会话不能建立写事务', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(null);
    const transaction = mockTransaction();

    expect((await createRule({ domain: 'example.com' })).status).toBe(401);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin'])('%s 伪造请求角色仍不能新增', async (role) => {
    mockSession(role);
    const transaction = mockTransaction();

    const response = await createRule(
      { domain: 'example.com', role: 'super_admin' },
      { ...bearerHeaders, 'x-role': 'super_admin' },
    );

    expect(response.status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it('审计操作者仅来自服务端会话，不采信请求中的操作者 ID', async () => {
    mockSession();
    const transaction = mockTransaction();

    const response = await createRule({
      domain: 'example.com',
      actorUserId: 'forged-user',
    });

    expect(response.status).toBe(201);
    const auditInsert = transaction.query.mock.calls.find(([query]) =>
      sqlText(query).startsWith('insert into "audit_event"'),
    );
    expect(auditInsert?.[1]?.[1]).toBe('test-user');
  });

  it('已存在相同规则时返回 409，不重复写审计', async () => {
    mockSession();
    const transaction = mockTransaction({ duplicate: true });

    const response = await createRule({ domain: 'EXAMPLE.COM' });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: 'EMAIL_DOMAIN_ALREADY_BLOCKED',
        message: '该邮箱域名已存在于禁用规则中。',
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
  ])('鉴权后账号变化时，事务内重新拒绝写入 %j', async (state) => {
    mockSession();
    const transaction = mockTransaction(state);

    expect((await createRule({ domain: 'example.com' })).status).toBe(403);
    expect(
      transaction.query.mock.calls.some(([query]) =>
        sqlText(query).startsWith('insert'),
      ),
    ).toBe(false);
  });

  it('未获得新增配置权限时不建立事务', async () => {
    mockSession();
    const transaction = mockTransaction();
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });

    expect((await createRule({ domain: 'example.com' })).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });

  it.each(['rule', 'audit'] as const)(
    '%s 写入失败会回滚并返回通用 500',
    async (failure) => {
      mockSession();
      const transaction = mockTransaction({ failure });

      const response = await createRule({ domain: 'example.com' });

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
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
