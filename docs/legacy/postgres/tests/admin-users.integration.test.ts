import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../src/app';
import * as authConfig from '../src/auth/config';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import * as smtp from '../src/email/smtp';
import { isolatedSignInEmail } from './fixtures/login-device';

const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.ADMIN_USER_TEST_DATABASE_URL;
const password = 'TestAdminUsersPassword123!';
let databaseValidated = false;
let actorId: string;
let actorToken: string;

interface UserPage {
  users: Array<{
    id: string;
    email: string;
    role: 'user' | 'admin' | 'super_admin';
    emailVerified: boolean;
    banned: boolean;
  }>;
  total: number;
  limit: number;
  offset: number;
}

async function createFixtureUser(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
  emailVerified = true,
  withPassword = false,
) {
  const created = await auth.api.createUser({
    body: {
      email,
      name: '不应披露的用户列表测试资料',
      role,
      password: withPassword ? password : undefined,
      data: { emailVerified },
    },
  });
  return { id: created.user.id, credentials: { email, password } };
}

async function signIn(credentials: { email: string; password: string }) {
  const response = await isolatedSignInEmail({
    body: credentials,
    asResponse: true,
  });
  expect(response.status).toBe(200);
  const token = response.headers.get('set-auth-token');
  expect(Boolean(token)).toBe(true);
  return token as string;
}

function listUsers(search = '', token = actorToken) {
  return app.handle(
    new Request(
      `http://localhost/api/admin/v1/users${search ? `?${search}` : ''}`,
      {
        headers: { authorization: `Bearer ${token}` },
      },
    ),
  );
}

function emailQuery(email: string, pagination: Record<string, string> = {}) {
  return new URLSearchParams({ ...pagination, email }).toString();
}

async function snapshot() {
  return {
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    verifications: await db
      .select()
      .from(verification)
      .orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  };
}

async function unchanged(before: Awaited<ReturnType<typeof snapshot>>) {
  // 失败时也不输出动态密码哈希、验证码或会话凭据。
  expect(JSON.stringify(await snapshot()) === JSON.stringify(before)).toBe(
    true,
  );
}

async function page(response: Response): Promise<UserPage> {
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: UserPage }).data;
}

function changeAfterHttpAuthorization(change: () => Promise<unknown>) {
  const original = auth.api.userHasPermission;
  let changed = false;
  vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
    input: Parameters<typeof original>[0],
  ) => {
    const result = await original(input);
    if (!changed && input?.body.permissions?.user?.includes('list')) {
      changed = true;
      await change();
    }
    return result;
  }) as never);
}

function queryText(statement: unknown) {
  if (typeof statement === 'string') return statement;
  if (statement && typeof statement === 'object' && 'text' in statement)
    return String(statement.text);
  return '';
}
function interceptTransactionQuery(
  match: (text: string) => boolean,
  intercept: (run: (...args: unknown[]) => unknown, args: unknown[]) => unknown,
) {
  const connect = postgresPool.connect.bind(postgresPool);
  const originals = new WeakMap<object, (...args: unknown[]) => unknown>();
  vi.spyOn(postgresPool, 'connect').mockImplementation(((
    ...args: unknown[]
  ) => {
    // pg.Pool.query 的 callback 连接保持原行为，只拦截 Drizzle 事务连接。
    if (args.length)
      return (connect as (...args: unknown[]) => unknown)(...args);
    return (async () => {
      const client = await connect();
      const query =
        originals.get(client) ??
        (client.query.bind(client) as (...args: unknown[]) => unknown);
      originals.set(client, query);
      vi.spyOn(client, 'query').mockImplementation(((
        ...queryArgs: unknown[]
      ) => {
        return match(queryText(queryArgs[0]))
          ? intercept(query, queryArgs)
          : query(...queryArgs);
      }) as never);
      return client;
    })();
  }) as never);
}
async function withConcurrentInsert(
  email: string,
  verify: () => Promise<void>,
) {
  if (!databaseValidated || !testUrl)
    throw new Error('尚未校验用户查询隔离库。');
  const outsider = new Pool({ connectionString: testUrl, max: 1 });
  let inserted = false;
  interceptTransactionQuery(
    (text) => text.includes('count(*)') && text.includes('from "user"'),
    async (run, args) => {
      if (!inserted) {
        inserted = true;
        await outsider.query(
          'insert into "user"(id,name,email) values($1,$2,$3)',
          ['concurrent-list-user', '并发只读快照测试', email],
        );
      }
      return run(...args);
    },
  );
  try {
    await verify();
    expect(inserted).toBe(true);
  } finally {
    await outsider.end();
  }
}

describe.skipIf(!testUrl)('用户列表与只读权限（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置用户查询的独立测试数据库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_admin_user_test_[a-z0-9_]+$/.test(target.pathname) ||
      target.search
    ) {
      throw new Error(
        '此测试仅允许本机 folinel_admin_user_test_ 开头的独立数据库。',
      );
    }
    for (const table of [user, account, session, verification, auditEvent])
      expect((await db.select().from(table).limit(1)).length).toBe(0);
    expect(
      (await db.select().from(blockedEmailDomain))
        .map(({ domain }) => domain)
        .toSorted(),
    ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
    databaseValidated = true;
  });

  beforeEach(async () => {
    const actor = await createFixtureUser(
      'user-list-actor@example.com',
      'super_admin',
      true,
      true,
    );
    actorId = actor.id;
    actorToken = await signIn(actor.credentials);
    vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (databaseValidated) {
      // 只在经过验证的隔离库内清理；业务 API 不提供审计删除。
      await db.delete(auditEvent);
      await db.delete(user);
    }
  });

  afterAll(async () => {
    await postgresPool.end();
  });

  it('真实查询包含三种角色及停用未验证账号，只披露五个字段，不改变资料或审计', async () => {
    const admin = await createFixtureUser(
      'user-list-admin@example.com',
      'admin',
    );
    const regular = await createFixtureUser(
      'user-list-regular@example.com',
      'user',
      false,
    );
    await db
      .update(user)
      .set({ banned: true, banReason: '不应披露的测试停用理由' })
      .where(eq(user.id, regular.id));
    const before = await db
      .select({
        id: user.id,
        role: user.role,
        emailVerified: user.emailVerified,
        banned: user.banned,
        banReason: user.banReason,
        updatedAt: user.updatedAt,
      })
      .from(user);

    const response = await listUsers();
    const result = await page(response);

    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(result).toMatchObject({ total: 3, limit: 20, offset: 0 });
    expect(result.users.map((record) => record.id)).toEqual(
      [actorId, admin.id, regular.id].toSorted(),
    );
    expect(result.users.find((record) => record.id === actorId)).toMatchObject({
      role: 'super_admin',
    });
    expect(result.users.find((record) => record.id === admin.id)).toMatchObject(
      { role: 'admin' },
    );
    expect(
      result.users.find((record) => record.id === regular.id),
    ).toMatchObject({ role: 'user', banned: true, emailVerified: false });
    for (const record of result.users) {
      expect(Object.keys(record).toSorted()).toEqual([
        'banned',
        'email',
        'emailVerified',
        'id',
        'role',
      ]);
    }
    expect(
      await db
        .select({
          id: user.id,
          role: user.role,
          emailVerified: user.emailVerified,
          banned: user.banned,
          banReason: user.banReason,
          updatedAt: user.updatedAt,
        })
        .from(user),
    ).toEqual(before);
    expect(await db.select({ id: auditEvent.id }).from(auditEvent)).toEqual([]);
    expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
  });

  it('默认只返回 20 条，最多返回 100 条，连续分页没有重复且总数准确', async () => {
    const targets = await Promise.all(
      Array.from({ length: 104 }, (_, index) =>
        createFixtureUser(`user-list-page-${index}@example.com`),
      ),
    );
    const expectedIds = [
      actorId,
      ...targets.map((record) => record.id),
    ].toSorted();
    const defaults = await page(await listUsers());
    expect(defaults.users).toHaveLength(20);
    expect(defaults).toMatchObject({ total: 105, limit: 20, offset: 0 });
    const first = await page(await listUsers('limit=100&offset=0'));
    const second = await page(await listUsers('limit=100&offset=100'));
    expect(first.users).toHaveLength(100);
    expect(second.users).toHaveLength(5);
    expect(second).toMatchObject({ total: 105, limit: 100, offset: 100 });
    const ids = [...first.users, ...second.users].map((record) => record.id);
    expect(ids).toEqual(expectedIds);
    expect(new Set(ids).size).toBe(105);
    expect((await listUsers('limit=101')).status).toBe(422);
  });

  it('超出末页返回空数组和真实总数，零 offset 的库省略字段不会导致错误', async () => {
    expect(await page(await listUsers('limit=1&offset=0'))).toMatchObject({
      total: 1,
      limit: 1,
      offset: 0,
    });
    expect(await page(await listUsers('limit=1&offset=99'))).toEqual({
      users: [],
      total: 1,
      limit: 1,
      offset: 99,
    });
  });

  it('客户端搜索与排序参数不会绕过固定查询范围', async () => {
    const regular = await createFixtureUser('user-list-regular@example.com');
    const result = await page(
      await listUsers(
        'filterField=role&filterValue=user&searchValue=missing&sortBy=email&sortDirection=desc',
      ),
    );
    expect(result.total).toBe(2);
    expect(result.users.map((record) => record.id)).toEqual(
      [actorId, regular.id].toSorted(),
    );
  });

  it('完整邮箱精确过滤同时约束本页与 total，不匹配前缀／域名扩展，也不改变数据', async () => {
    const target = await createFixtureUser('alice@example.com', 'admin');
    await createFixtureUser('prefix-alice@example.com');
    await createFixtureUser('alice@example.com.attacker.test');
    const before = await snapshot();
    const response = await listUsers(emailQuery(' Alice@Example.COM '));
    const result = await page(response);
    expect(result).toEqual({
      users: [
        {
          id: target.id,
          email: 'alice@example.com',
          role: 'admin',
          emailVerified: true,
          banned: false,
        },
      ],
      total: 1,
      limit: 20,
      offset: 0,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('set-auth-token')).toBe(false);
    expect(
      await page(
        await listUsers(
          emailQuery('alice@example.com', { limit: '1', offset: '1' }),
        ),
      ),
    ).toEqual({ users: [], total: 1, limit: 1, offset: 1 });
    await unchanged(before);
    expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin', 'super_admin'] as const)(
    '邮箱过滤可只读找到未验证／停用的 %s，权限仍取自操作者',
    async (role) => {
      const target = await createFixtureUser(
        'restricted-target@example.com',
        role,
        false,
      );
      await db
        .update(user)
        .set({ banned: true, banReason: '不应披露的测试原因' })
        .where(eq(user.id, target.id));
      const before = await snapshot();
      const result = await page(
        await listUsers(emailQuery(target.credentials.email)),
      );
      expect(result).toEqual({
        users: [
          {
            id: target.id,
            email: target.credentials.email,
            role,
            emailVerified: false,
            banned: true,
          },
        ],
        total: 1,
        limit: 20,
        offset: 0,
      });
      await unchanged(before);
    },
  );

  it('合法邮箱未命中或域名不同时返回过滤后的空列表，不是全量或 404', async () => {
    await createFixtureUser('alice@example.com');
    for (const email of ['missing@example.com', 'alice@example.net']) {
      expect(await page(await listUsers(emailQuery(email)))).toEqual({
        users: [],
        total: 0,
        limit: 20,
        offset: 0,
      });
    }
  });

  it('初始禁用域名只限制注册／更换邮箱，已有账号仍可被精确查询', async () => {
    const target = await createFixtureUser('existing@outlook.com');
    const result = await page(
      await listUsers(emailQuery(target.credentials.email)),
    );
    expect(result.total).toBe(1);
    expect(result.users.map(({ id }) => id)).toEqual([target.id]);
  });

  it.each([
    'admin+tag@example.com',
    'name_tag@example.com',
    "o'connor@example.com",
  ])(
    '真实 PostgreSQL 中的特殊邮箱 %s 是等值参数，不是通配符或 SQL',
    async (email) => {
      const target = await createFixtureUser(email);
      await createFixtureUser('admin@example.com');
      await createFixtureUser('namextag@example.com');
      await createFixtureUser('oconnor@example.com');
      const before = await snapshot();
      const result = await page(await listUsers(emailQuery(email)));
      expect(result.users.map(({ id }) => id)).toEqual([target.id]);
      expect(result.total).toBe(1);
      await unchanged(before);
    },
  );

  it('空值、空白或非法邮箱返回固定 422，不能取消过滤且不改变数据', async () => {
    const before = await snapshot();
    for (const email of ['', '   ', 'not-an-email', 'name%_tag@example.com']) {
      const response = await listUsers(emailQuery(email));
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
      });
    }
    await unchanged(before);
  });

  it.each(['user', 'admin'] as const)(
    '%s 按自己的邮箱和伪造角色精确查询仍被拒绝',
    async (role) => {
      const target = await createFixtureUser(
        'caller@example.com',
        role,
        true,
        true,
      );
      const token = await signIn(target.credentials);
      expect(
        (
          await listUsers(
            `${emailQuery(target.credentials.email)}&role=super_admin&actorUserId=${actorId}`,
            token,
          )
        ).status,
      ).toBe(403);
    },
  );

  it('HTTP 鉴权后超管降为管理员，按当前普通目标范围返回空匹配而非泄露自己的管理员资料', async () => {
    changeAfterHttpAuthorization(() =>
      db.update(user).set({ role: 'admin' }).where(eq(user.id, actorId)),
    );
    expect(
      await page(await listUsers(emailQuery('user-list-actor@example.com'))),
    ).toEqual({ users: [], total: 0, limit: 20, offset: 0 });
  });

  it('客户端原生字段和操作符不能改变 email eq 的实际 SQL 范围', async () => {
    const target = await createFixtureUser('alice@example.com');
    await createFixtureUser('prefix-alice@example.com');
    const result = await page(
      await listUsers(
        `${emailQuery('alice@example.com')}&filterField=role&filterValue=super_admin&filterOperator=ne&searchField=name&searchValue=alice&searchOperator=contains&sortBy=email&sortDirection=desc`,
      ),
    );
    expect(result.users.map(({ id }) => id)).toEqual([target.id]);
    expect(result.total).toBe(1);
  });

  it('邮箱未命中的本页与 total 仍来自同一快照，期间新增匹配用户在下次请求可见', async () => {
    await withConcurrentInsert('late-match@example.com', async () => {
      const search = emailQuery('late-match@example.com');
      expect(await page(await listUsers(search))).toEqual({
        users: [],
        total: 0,
        limit: 20,
        offset: 0,
      });
      const next = await page(await listUsers(search));
      expect(next.total).toBe(1);
      expect(next.users.map(({ email }) => email)).toEqual([
        'late-match@example.com',
      ]);
    });
  });

  it.each(['user', 'admin'] as const)(
    '%s 不能通过声明超级管理员扩大查询范围',
    async (role) => {
      const target = await createFixtureUser(
        'user-list-target@example.com',
        role,
        true,
        true,
      );
      const token = await signIn(target.credentials);
      const response = await listUsers(
        'role=super_admin&actorUserId=forged-user',
        token,
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: { code: 'FORBIDDEN', message: '当前账号无权访问管理接口。' },
      });
    },
  );

  it('停用及代登录的超级管理员不能查询', async () => {
    await db.update(user).set({ banned: true }).where(eq(user.id, actorId));
    expect((await listUsers()).status).toBe(403);
    await db.update(user).set({ banned: false }).where(eq(user.id, actorId));
    await db
      .update(session)
      .set({ impersonatedBy: 'acting-user' })
      .where(eq(session.userId, actorId));
    expect((await listUsers()).status).toBe(403);
  });

  it.each([
    { label: '角色降为普通用户', values: { role: 'user' } },
    { label: '账号停用', values: { banned: true } },
  ] as const)('HTTP 鉴权后操作者$label，查询快照内重新拒绝', async (state) => {
    changeAfterHttpAuthorization(() =>
      db.update(user).set(state.values).where(eq(user.id, actorId)),
    );
    expect((await listUsers()).status).toBe(403);
  });

  it('HTTP 鉴权后会话撤销，查询快照内返回 401', async () => {
    changeAfterHttpAuthorization(() =>
      db.delete(session).where(eq(session.userId, actorId)),
    );
    expect((await listUsers()).status).toBe(401);
  });

  it('HTTP 鉴权后会话过期返回 401，只读实例不尝试删除会话', async () => {
    changeAfterHttpAuthorization(() =>
      db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.userId, actorId)),
    );
    expect((await listUsers()).status).toBe(401);
    expect(
      (
        await db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, actorId))
      ).length,
    ).toBe(1);
  });

  it('需要刷新时仍只读，不更改现有会话时间', async () => {
    await db
      .update(session)
      .set({ expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1_000) })
      .where(eq(session.userId, actorId));
    const before = await db
      .select({
        id: session.id,
        expiresAt: session.expiresAt,
        updatedAt: session.updatedAt,
      })
      .from(session)
      .where(eq(session.userId, actorId));
    expect((await listUsers()).status).toBe(200);
    expect(
      await db
        .select({
          id: session.id,
          expiresAt: session.expiresAt,
          updatedAt: session.updatedAt,
        })
        .from(session)
        .where(eq(session.userId, actorId)),
    ).toEqual(before);
  });

  it('并发插入不会让单页与 total 分属不同快照，新请求读取新用户', async () => {
    await withConcurrentInsert('user-list-concurrent@example.com', async () => {
      const first = await page(await listUsers());
      expect(first.total).toBe(1);
      expect(first.users).toHaveLength(1);
      const second = await page(await listUsers());
      expect(second.total).toBe(2);
      expect(second.users).toHaveLength(2);
    });
  });

  it.each(
    (['page', 'total', 'session'] as const).flatMap((method) => [
      { method, filtered: false, label: '全体用户' },
      { method, filtered: true, label: '邮箱精确' },
    ]),
  )(
    '$method 在$label查询中真实 SQL 异常不能被空列表或 401 掩盖',
    async ({ method, filtered }) => {
      let reached = false;
      interceptTransactionQuery(
        (text) =>
          method === 'page'
            ? /^select "id", "email", "role"/.test(text)
            : method === 'total'
              ? text.includes('count(*)')
              : text.includes('from "session"'),
        (run) => {
          reached = true;
          return run(
            {
              text: 'select * from admin_user_test_missing_table',
              rowMode: 'array',
            },
            [],
          );
        },
      );
      const search = filtered ? emailQuery('user-list-actor@example.com') : '';
      const response = await listUsers(search);
      expect(response.status).toBe(500);
      expect(reached).toBe(true);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect((await db.select({ id: user.id }).from(user)).length).toBe(1);
      expect(await db.select({ id: auditEvent.id }).from(auditEvent)).toEqual(
        [],
      );
      vi.restoreAllMocks();
      expect((await listUsers(search)).status).toBe(200);
    },
  );

  it('允许只读查看超级管理员 ID，不开放任免超级管理员或原生查询路由', async () => {
    const result = await page(await listUsers());
    expect(result.users[0]?.id).toBe(actorId);
    const native = await app.handle(
      new Request('http://localhost/api/auth/admin/list-users', {
        headers: { authorization: `Bearer ${actorToken}` },
      }),
    );
    expect(native.status).toBe(404);
    const mutation = await app.handle(
      new Request(`http://localhost/api/admin/v1/users/${actorId}/role`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${actorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ role: 'user' }),
      }),
    );
    expect(mutation.status).toBe(403);
    expect(await db.select({ id: auditEvent.id }).from(auditEvent)).toEqual([]);
  });
});
