import { APIError } from 'better-auth/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { adminSessionAuth } from '../src/plugins/admin-access';
import { sqliteDriver } from './helpers/sqlite-driver';

const { auth } = authConfig;
const app = createApp(authConfig.authHandler, { docsEnabled: false });
const endpoint = 'http://localhost/api/admin/v1/users';
const bearerHeaders = { authorization: 'Bearer test-token' };
type Session = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
type FixtureUser = {
  id: string;
  email: string;
  role: string;
  emailVerified: boolean;
  banned: boolean | null;
};
const fixtureAdmin: FixtureUser = {
  id: 'A-admin',
  email: 'admin@example.com',
  role: 'admin',
  emailVerified: true,
  banned: false,
};
const fixtures: FixtureUser[] = [
  fixtureAdmin,
  {
    id: 'B-super',
    email: 'super@example.com',
    role: 'super_admin',
    emailVerified: true,
    banned: false,
  },
  {
    id: 'C-user',
    email: 'user@example.com',
    role: 'user',
    emailVerified: false,
    banned: true,
  },
];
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
  if (statement && typeof statement === 'object' && 'text' in statement)
    return String(statement.text);
  return '';
}
function mockList(
  options: {
    users?: FixtureUser[];
    scopedSession?: Session | null;
    sessionFailure?: boolean;
    queryFailure?: 'users' | 'count' | 'commit';
    invalidTotal?: unknown;
    missingTotal?: boolean;
    ignoreFilters?: boolean;
    ignoreLimit?: boolean;
  } = {},
) {
  // 驱动替身只提供本测试的 eq／分页记录；组合条件由真实 PostgreSQL 测试验证。
  const query = vi.fn(async (statement: unknown, values: unknown[] = []) => {
    let position = 0;
    const text = sqlText(statement).replace(/\?/g, () => `$${++position}`);
    if (/^(insert|update|delete)/.test(text))
      throw new Error('用户查询不得写入数据。');
    if (text === 'commit' && options.queryFailure === 'commit')
      throw new Error('测试提交失败。');
    if (!text.startsWith('select ')) return { rows: [] };
    const counting = text.includes('count(*)');
    if (options.queryFailure === (counting ? 'count' : 'users'))
      throw new Error('不应回显的数据库错误。');
    const parameter = (match: RegExpMatchArray | null) =>
      match ? values[Number(match[1]) - 1] : undefined;
    const email = parameter(text.match(/"user"\."email" = \$(\d+)/));
    const roles = [...text.matchAll(/"user"\."role" = \$(\d+)/g)].map(
      (match) => values[Number(match[1]) - 1],
    );
    const available = options.users ?? fixtures;
    const filtered = options.ignoreFilters
      ? available
      : available.filter(
          (record) =>
            (email === undefined || record.email === email) &&
            roles.every((role) => record.role === role),
        );
    if (counting) {
      if (options.missingTotal) return { rows: [] };
      return {
        rows: [
          [
            Object.hasOwn(options, 'invalidTotal')
              ? options.invalidTotal
              : filtered.length,
          ],
        ],
      };
    }
    const limit = Number(parameter(text.match(/ limit \$(\d+)/)) ?? 20);
    const offset = Number(parameter(text.match(/ offset \$(\d+)/)) ?? 0);
    const records = options.ignoreLimit
      ? filtered
      : filtered.slice(offset, offset + limit);
    return {
      rows: records.map(({ id, email, role, emailVerified, banned }) => [
        id,
        email,
        role,
        emailVerified,
        banned,
      ]),
    };
  });
  const release = vi.fn();
  const connect = vi
    .spyOn(sqliteDriver, 'connect')
    .mockImplementation((async () => ({ query, release })) as never);
  const getSession = vi.fn(async () => {
    if (options.sessionFailure)
      throw new Error('测试会话数据库错误，不应回显。');
    return options.scopedSession === undefined
      ? session()
      : options.scopedSession;
  });
  const factory = vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation(
      () =>
        ({ api: { getSession } }) as unknown as ReturnType<
          typeof authConfig.createTransactionAuth
        >,
    );
  return { query, release, connect, factory, getSession };
}
function listUsers(
  search = '',
  headers: Record<string, string> = bearerHeaders,
) {
  return app.handle(
    new Request(`${endpoint}${search ? `?${search}` : ''}`, { headers }),
  );
}
function emailQuery(email: string, pagination: Record<string, string> = {}) {
  return new URLSearchParams({ ...pagination, email }).toString();
}
const internalError = {
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    message: '服务暂时不可用，请稍后重试。',
  },
};

describe('管理用户分页／精确匹配与权限范围', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('只读快照投影固定五字段，默认分页且仅向库传 Bearer', async () => {
    mockSession();
    const transaction = mockList();
    const response = await listUsers('', {
      ...bearerHeaders,
      cookie: 'test=session',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: { users: fixtures, total: 3, limit: 20, offset: 0 },
    });
    expect(transaction.factory).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { readOnlySession: true },
    );
    expect(transaction.getSession).toHaveBeenCalledExactlyOnceWith({
      headers: new Headers(bearerHeaders),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(statements[0]).toBe('begin');
    expect(statements).toContain('commit');
    expect(statements).not.toContain('rollback');
    expect(
      statements.some((text) => /^(insert|update|delete)/.test(text)),
    ).toBe(false);
    expect(
      statements.find((text) => text.startsWith('select "id"')),
    ).not.toMatch(/name|password|token|ban_reason/);
    expect(transaction.release).toHaveBeenCalledOnce();
  });

  it.each([
    { search: 'limit=1', limit: 1, offset: 0 },
    { search: 'limit=100&offset=1', limit: 100, offset: 1 },
    { search: 'offset=1000000', limit: 20, offset: 1_000_000 },
  ])('整数分页正确保留本次参数 $search', async ({ search, limit, offset }) => {
    mockSession();
    mockList();
    const response = await listUsers(search);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { total: 3, limit, offset },
    });
  });
  it('末页之外仍返回过滤后真实总数，不把 offset 当过滤条件', async () => {
    mockSession();
    mockList();
    expect(await (await listUsers('limit=2&offset=99')).json()).toEqual({
      data: { users: [], total: 3, limit: 2, offset: 99 },
    });
  });
  it('真实空列表为成功，空 banned 返回 false 而不写入数据库', async () => {
    mockSession();
    mockList({ users: [] });
    expect(await (await listUsers()).json()).toEqual({
      data: { users: [], total: 0, limit: 20, offset: 0 },
    });
    vi.restoreAllMocks();
    mockSession();
    mockList({ users: [{ ...fixtureAdmin, banned: null }] });
    expect(await (await listUsers()).json()).toMatchObject({
      data: { users: [{ banned: false }] },
    });
  });
  it('原生字段／操作符／排序和伪造操作者被忽略，已公开 role 仅用于筛选', async () => {
    mockSession();
    const transaction = mockList();
    const response = await listUsers(
      'filterField=email&filterValue=ignored&sortBy=email&sortDirection=desc&searchValue=private&actorUserId=forged&role=user',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      data: { total: 1, users: [{ id: 'C-user' }] },
    });
    const statements = transaction.query.mock.calls.map(([statement]) =>
      sqlText(statement),
    );
    expect(
      statements
        .filter((text) => text.startsWith('select '))
        .every((text) => text.includes('"user"."role" = ?')),
    ).toBe(true);
    const parameters = transaction.query.mock.calls.flatMap(
      ([, values]) => values ?? [],
    );
    expect(parameters).not.toContain('forged');
    expect(parameters).not.toContain('private');
  });

  it.each(fixtures)(
    '完整邮箱精确找到 $role，保持过滤后 total 和五字段',
    async (target) => {
      mockSession();
      const transaction = mockList();
      const response = await listUsers(emailQuery(target.email));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        data: { users: [target], total: 1, limit: 20, offset: 0 },
      });
      const selects = transaction.query.mock.calls.filter(([statement]) =>
        sqlText(statement).startsWith('select '),
      );
      expect(selects).toHaveLength(2);
      for (const [statement, values] of selects) {
        expect(sqlText(statement)).toContain('"user"."email" = ?');
        expect(values).toContain(target.email);
        expect(sqlText(statement)).not.toContain(target.email);
      }
    },
  );
  it('邮箱 trim 和大小写与注册一致，不做部分匹配', async () => {
    mockSession();
    mockList();
    expect(
      await (await listUsers(emailQuery(' Admin@Example.COM '))).json(),
    ).toMatchObject({ data: { users: [{ id: 'A-admin' }], total: 1 } });
  });
  it('合法未命中为 200 空列表，已有禁用域名可以查询', async () => {
    mockSession();
    mockList();
    expect(
      await (await listUsers(emailQuery('missing@example.com'))).json(),
    ).toEqual({ data: { users: [], total: 0, limit: 20, offset: 0 } });
    vi.restoreAllMocks();
    mockSession();
    mockList({ users: [{ ...fixtureAdmin, email: 'existing@outlook.com' }] });
    expect((await listUsers(emailQuery('existing@outlook.com'))).status).toBe(
      200,
    );
  });
  it('匹配后再分页，邮箱唯一总数在空页仍为一', async () => {
    mockSession();
    mockList();
    expect(
      await (
        await listUsers(
          emailQuery('admin@example.com', { limit: '1', offset: '1' }),
        )
      ).json(),
    ).toEqual({ data: { users: [], total: 1, limit: 1, offset: 1 } });
  });
  it.each([
    'admin+tag@example.com',
    'name_tag@example.com',
    "o'connor@example.com",
  ])('特殊邮箱 %s 作为等值参数，不解释为 SQL 或通配符', async (email) => {
    mockSession();
    const transaction = mockList({ users: [{ ...fixtureAdmin, email }] });
    expect((await listUsers(emailQuery(email))).status).toBe(200);
    const selects = transaction.query.mock.calls.filter(([statement]) =>
      sqlText(statement).startsWith('select '),
    );
    for (const [statement, values] of selects) {
      expect(values).toContain(email);
      expect(sqlText(statement)).not.toContain(email);
    }
  });
  it('原始邮箱 254 字符可查询，不能隐式扩大上限', async () => {
    const email = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
    expect(email.length).toBe(254);
    mockSession();
    mockList({ users: [{ ...fixtureAdmin, email }] });
    expect((await listUsers(emailQuery(email))).status).toBe(200);
  });
  it.each([
    '',
    '   ',
    'admin',
    '@example.com',
    'admin@',
    'admin@example',
    'admin@example.com,super@example.com',
    '[admin@example.com]',
    'name%_tag@example.com',
    'admin@example.com\nx',
    'a'.repeat(255),
  ])('非法邮箱不建立查询事务或回退全量 %s', async (email) => {
    mockSession();
    const transaction = mockList();
    const response = await listUsers(emailQuery(email));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
    });
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it('未编码加号按 URL 标准成为空格，不猜测邮箱', async () => {
    mockSession();
    const transaction = mockList();
    expect((await listUsers('email=admin+tag%40example.com')).status).toBe(422);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it('重复字段使用 Elysia 最后值，最后空值不能取消过滤', async () => {
    mockSession();
    mockList();
    expect(
      await (
        await listUsers(
          `${emailQuery('admin@example.com')}&${emailQuery('super@example.com')}`,
        )
      ).json(),
    ).toMatchObject({ data: { users: [{ id: 'B-super' }] } });
    expect(
      (await listUsers(`${emailQuery('admin@example.com')}&email=`)).status,
    ).toBe(422);
  });

  it('管理员的默认列表和 total 均只包含普通目标', async () => {
    mockSession('admin');
    mockList({ scopedSession: session('admin') });
    expect(await (await listUsers()).json()).toEqual({
      data: { users: [fixtures[2]], total: 1, limit: 20, offset: 0 },
    });
  });
  it('管理员按超管邮箱查询仍为空，不披露超管存在或总数', async () => {
    mockSession('admin');
    mockList({ scopedSession: session('admin') });
    expect(
      await (await listUsers(emailQuery('super@example.com'))).json(),
    ).toEqual({ data: { users: [], total: 0, limit: 20, offset: 0 } });
  });
  it.each(['admin', 'super_admin'])(
    '管理员请求 role=%s 不能扩大范围',
    async (role) => {
      mockSession('admin');
      const transaction = mockList({ scopedSession: session('admin') });
      expect((await listUsers(`role=${role}`)).status).toBe(403);
      expect(
        transaction.query.mock.calls.some(([statement]) =>
          sqlText(statement).startsWith('select '),
        ),
      ).toBe(false);
    },
  );
  it('SQL 返回范围外角色时整体 500，不把越权资料交给客户端', async () => {
    mockSession('admin');
    mockList({ scopedSession: session('admin'), ignoreFilters: true });
    expect(await (await listUsers()).json()).toEqual(internalError);
  });
  it('HTTP 时为超管、事务时为管理员，按当前范围缩小而非保留超管权限', async () => {
    mockSession();
    mockList({ scopedSession: session('admin') });
    expect(await (await listUsers()).json()).toMatchObject({
      data: { users: [fixtures[2]], total: 1 },
    });
  });
  it('普通用户伪造 role 或操作者不能查询', async () => {
    mockSession('user');
    const transaction = mockList();
    expect(
      (
        await listUsers('role=super_admin&actorUserId=forged', {
          ...bearerHeaders,
          'x-role': 'super_admin',
        })
      ).status,
    ).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it.each([{}, { cookie: 'test=session' }])(
    '只 Cookie 或缺少 Bearer 不能查询 %j',
    async (headers) => {
      const get = mockSession();
      const transaction = mockList();
      expect((await listUsers('', headers)).status).toBe(401);
      expect(get).not.toHaveBeenCalled();
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );
  it('失效 Bearer 不查询数据库', async () => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue(null);
    const transaction = mockList();
    expect((await listUsers()).status).toBe(401);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it.each([
    { banned: true, impersonatedBy: null },
    { banned: false, impersonatedBy: 'acting-user' },
  ])('停用／代登录不能查询', async ({ banned, impersonatedBy }) => {
    vi.spyOn(adminSessionAuth.api, 'getSession').mockResolvedValue({
      user: { id: 'actor-user', role: 'super_admin', banned },
      session: { impersonatedBy },
    } as Session);
    const transaction = mockList();
    expect((await listUsers()).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it('HTTP 具体权限不足时拒绝，管理访问不等于可读用户', async () => {
    mockSession();
    const transaction = mockList();
    vi.spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await listUsers()).status).toBe(403);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it('事务内会话撤销返回 401，不查询用户', async () => {
    mockSession();
    const transaction = mockList({ scopedSession: null });
    expect((await listUsers()).status).toBe(401);
    expect(
      transaction.query.mock.calls.some(([statement]) =>
        sqlText(statement).startsWith('select '),
      ),
    ).toBe(false);
  });
  it.each([
    {
      user: { id: 'different-user', role: 'super_admin', banned: false },
      session: { impersonatedBy: null },
    },
    {
      user: { id: 'actor-user', role: 'user', banned: false },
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
  ])('事务内主体、当前角色或资格不符时拒绝', async (current) => {
    mockSession();
    const transaction = mockList({ scopedSession: current as Session });
    expect((await listUsers()).status).toBe(403);
    expect(
      transaction.query.mock.calls.some(([statement]) =>
        sqlText(statement).startsWith('select '),
      ),
    ).toBe(false);
  });
  it('事务内再次检查具体权限，不能只依赖 HTTP 检查', async () => {
    mockSession();
    const transaction = mockList();
    const check = vi
      .spyOn(auth.api, 'userHasPermission')
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: true })
      .mockResolvedValueOnce({ error: null, success: false });
    expect((await listUsers()).status).toBe(403);
    expect(check).toHaveBeenNthCalledWith(3, {
      body: {
        role: 'super_admin',
        permissions: { management: ['access'], user: ['list'] },
      },
    });
    expect(
      transaction.query.mock.calls.some(([statement]) =>
        sqlText(statement).startsWith('select '),
      ),
    ).toBe(false);
  });

  it.each([
    'limit=0',
    'limit=-1',
    'limit=101',
    'limit=1.5',
    'limit=abc',
    'limit=',
    'offset=-1',
    'offset=1000001',
    'offset=1.5',
    'offset=abc',
    'offset=',
    'limit=1&limit=101',
  ])('非法分页不建立事务 %s', async (search) => {
    mockSession();
    const transaction = mockList();
    expect((await listUsers(search)).status).toBe(422);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it.each([
    'role=owner',
    'emailVerified=1',
    'emailVerified=',
    'banned=False',
    'keyword=',
    'keyword=+++',
    `keyword=${'x'.repeat(101)}`,
    'createdFrom=2026-01-01',
    'createdFrom=2026-02-30T00:00:00Z',
    'createdFrom=2026-07-01T00:00:00Z&createdTo=2026-06-01T00:00:00Z',
  ])('非法新筛选不回退全量 %s', async (search) => {
    mockSession();
    const transaction = mockList();
    expect((await listUsers(search)).status).toBe(422);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
  it.each(['users', 'count', 'commit'] as const)(
    '数据库 %s 异常不能伪装空列表或回显底层内容',
    async (queryFailure) => {
      mockSession();
      const transaction = mockList({ queryFailure });
      const response = await listUsers();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual(internalError);
      expect(
        transaction.query.mock.calls.map(([statement]) => sqlText(statement)),
      ).toContain('rollback');
      expect(transaction.release).toHaveBeenCalledOnce();
    },
  );
  it.each([-1, 1.5, Number.NaN, 0, undefined])(
    '异常总数不伪装为成功 %s',
    async (invalidTotal) => {
      mockSession();
      mockList({ invalidTotal });
      expect(await (await listUsers()).json()).toEqual(internalError);
    },
  );
  it('总数查询没有记录也是 500，不把失败当真实空列表', async () => {
    mockSession();
    mockList({ missingTotal: true });
    expect(await (await listUsers()).json()).toEqual(internalError);
  });
  it('SQL 返回过多条数时拒绝，不能扩大分页披露', async () => {
    mockSession();
    mockList({ ignoreLimit: true });
    expect(await (await listUsers('limit=1')).json()).toEqual(internalError);
  });
  it('未配置或多角色值不进入响应', async () => {
    mockSession();
    mockList({ users: [{ ...fixtureAdmin, role: 'admin,super_admin' }] });
    expect(await (await listUsers()).json()).toEqual(internalError);
  });
  it('直接会话数据库异常为固定 500，不当作普通凭据失效', async () => {
    mockSession();
    mockList({ sessionFailure: true });
    expect(await (await listUsers()).json()).toEqual(internalError);
  });
  it('库读取异常对象即便包含 401 也不冒充有效空列表或已过期', async () => {
    mockSession();
    const transaction = mockList();
    transaction.getSession.mockRejectedValue(
      new APIError('UNAUTHORIZED', { message: '不应回显的库读取失败' }),
    );
    expect(await (await listUsers()).json()).toEqual(internalError);
  });
  it.each(['POST', 'DELETE'])(
    '集合不开放 %s，不创建或删除用户',
    async (method) => {
      mockSession();
      const transaction = mockList();
      expect(
        (
          await app.handle(
            new Request(endpoint, { method, headers: bearerHeaders }),
          )
        ).status,
      ).toBe(404);
      expect(transaction.connect).not.toHaveBeenCalled();
    },
  );
  it('详情也不开放资料编辑／删除，原生通用查询仍关闭', async () => {
    mockSession();
    const transaction = mockList();
    for (const [method, path] of [
      ['PATCH', `${endpoint}/actor-user`],
      ['DELETE', `${endpoint}/actor-user`],
      ['GET', 'http://localhost/api/auth/admin/list-users'],
      ['GET', 'http://localhost/api/auth/admin/get-user'],
    ] as const)
      expect(
        (
          await app.handle(
            new Request(path, { method, headers: bearerHeaders }),
          )
        ).status,
      ).toBe(404);
    expect(transaction.connect).not.toHaveBeenCalled();
  });
});
vi.mock('../src/plugins/device-access', () => ({
  checkDeviceRequest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../src/db/sqlite/runtime', async () => ({
  db: (await import('./helpers/sqlite-driver')).database,
}));
