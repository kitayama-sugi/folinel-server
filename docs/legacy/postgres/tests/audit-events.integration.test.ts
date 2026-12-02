import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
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
  loginDevice,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import { listAuditEvents } from '../src/routes/audit/service';
import { isolatedSignInEmail } from './fixtures/login-device';

const testUrl = process.env.AUDIT_TEST_DATABASE_URL;
const app = createApp(authConfig.authHandler, { docsEnabled: false });
let validated = false;
let actorId: string;
let token: string;
const password = 'AuditIsolatedPassword123!';
const eventIds = Array.from(
  { length: 5 },
  (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
);
const call = (params: Record<string, string> = {}, selectedToken = token) =>
  app.handle(
    new Request(
      `http://localhost/api/admin/v1/audit-events?${new URLSearchParams(params)}`,
      { headers: { authorization: `Bearer ${selectedToken}` } },
    ),
  );
async function page(params: Record<string, string> = {}) {
  const response = await call(params);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return ((await response.json()) as { data: unknown }).data as {
    events: Array<{
      id: string;
      actorUserId: string;
      eventType: string;
      target: string;
      outcome: string;
      createdAt: string;
    }>;
    limit: number;
    nextCursor: string | null;
  };
}
async function fixture(role: 'user' | 'admin' | 'super_admin' = 'super_admin') {
  const email = `audit-${randomUUID()}@example.test`;
  const created = await authConfig.auth.api.createUser({
    body: {
      email,
      name: '不应输出的昵称',
      password,
      role,
      data: { emailVerified: true },
    },
  });
  const response = await isolatedSignInEmail({
    body: { email, password },
    asResponse: true,
  });
  if (!response.ok || !response.headers.get('set-auth-token'))
    throw new Error('审计隔离夹具登录失败。');
  return {
    id: created.user.id,
    token: response.headers.get('set-auth-token') as string,
  };
}
async function insertEvent(
  id: string,
  at: string,
  options: {
    actor?: string;
    type?: string;
    target?: string;
    outcome?: string;
  } = {},
) {
  // 参数化写入仅用于已显式验证的隔离数据库，不走业务写入口。
  if (!validated) throw new Error('未确认隔离库。');
  await db.execute(
    sql`insert into audit_event (id,actor_user_id,event_type,target,outcome,created_at) values (${id}::uuid,${options.actor ?? actorId},${options.type ?? 'user.banned'},${options.target ?? 'target-user'},${options.outcome ?? 'success'},${at}::timestamptz)`,
  );
}
async function snapshot() {
  const values = await Promise.all([
    db.select().from(user).orderBy(user.id),
    db.select().from(account).orderBy(account.id),
    db.select().from(session).orderBy(session.id),
    db.select().from(loginDevice).orderBy(loginDevice.id),
    db.select().from(verification).orderBy(verification.id),
    db.select().from(auditEvent).orderBy(auditEvent.id),
  ]);
  return JSON.stringify(values);
}
function changeBeforeRead(change: () => Promise<unknown>) {
  const original = authConfig.auth.api.userHasPermission;
  let changed = false;
  vi.spyOn(authConfig.auth.api, 'userHasPermission').mockImplementation((async (
    input: Parameters<typeof original>[0],
  ) => {
    const allowed = await original(input);
    if (!changed && input?.body.permissions?.auditEvent?.includes('list')) {
      changed = true;
      await change();
    }
    return allowed;
  }) as never);
}

describe.skipIf(!testUrl)('审计查询（显式独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('必须显式指定审计隔离库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_audit_test_[a-z0-9_]+$/.test(target.pathname) ||
      target.search
    )
      throw new Error('只允许本机 folinel_audit_test_ 独立库。');
    for (const table of [
      user,
      account,
      session,
      verification,
      auditEvent,
      loginDevice,
    ])
      expect((await db.select().from(table).limit(1)).length).toBe(0);
    validated = true;
  });
  beforeEach(async () => {
    const actor = await fixture();
    actorId = actor.id;
    token = actor.token;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (validated) {
      await db.delete(auditEvent);
      await db.delete(user);
      await db.delete(verification);
    }
  });
  afterAll(async () => {
    await postgresPool.end();
  });

  it('空库返回默认空页，不写入任何业务记录或刷新会话', async () => {
    const before = await snapshot();
    expect(await page()).toEqual({ events: [], limit: 20, nextCursor: null });
    expect((await snapshot()) === before).toBe(true);
  });
  it('显示三种操作者的存量记录，只返回六字段和原结果', async () => {
    const regular = await fixture('user');
    const admin = await fixture('admin');
    for (const [index, id] of [actorId, regular.id, admin.id].entries())
      await insertEvent(
        eventIds[index] as string,
        '2026-12-01T01:00:00.123456Z',
        { actor: id, outcome: index === 1 ? 'failure' : 'success' },
      );
    const before = await snapshot();
    const result = await page();
    expect(result.events.map((x) => x.id)).toEqual(
      eventIds.slice(0, 3).reverse(),
    );
    expect(result.events.map((x) => x.actorUserId).sort()).toEqual(
      [actorId, regular.id, admin.id].sort(),
    );
    expect(result.events.some((x) => x.outcome === 'failure')).toBe(true);
    for (const event of result.events)
      expect(Object.keys(event).sort()).toEqual([
        'actorUserId',
        'createdAt',
        'eventType',
        'id',
        'outcome',
        'target',
      ]);
    expect((await snapshot()) === before).toBe(true);
  });
  it.each(['user', 'admin'] as const)(
    '%s 的真实 Bearer 不可读取',
    async (role) => {
      const other = await fixture(role);
      expect((await call({}, other.token)).status).toBe(403);
      expect(
        (
          await listAuditEvents({
            actorUserId: other.id,
            authorization: `Bearer ${other.token}`,
            filters: { limit: 20 },
          })
        ).status,
      ).toBe('forbidden');
    },
  );
  it.each([
    'downgraded',
    'banned',
    'revoked',
    'expired',
    'impersonated',
  ] as const)('HTTP 通过后 %s 在业务事务复核拒绝', async (state) => {
    changeBeforeRead(async () => {
      if (state === 'downgraded')
        await db
          .update(user)
          .set({ role: 'admin' })
          .where(eq(user.id, actorId));
      if (state === 'banned')
        await db.update(user).set({ banned: true }).where(eq(user.id, actorId));
      if (state === 'revoked')
        await db.delete(session).where(eq(session.userId, actorId));
      if (state === 'expired')
        await db
          .update(session)
          .set({ expiresAt: new Date(0) })
          .where(eq(session.userId, actorId));
      if (state === 'impersonated')
        await db
          .update(session)
          .set({ impersonatedBy: actorId })
          .where(eq(session.userId, actorId));
    });
    expect((await call()).status).toBe(
      ['revoked', 'expired'].includes(state) ? 401 : 403,
    );
  });
  it('直接调用服务也不能伪造认证主体', async () => {
    expect(
      (
        await listAuditEvents({
          actorUserId: 'forged',
          authorization: `Bearer ${token}`,
          filters: { limit: 20 },
        })
      ).status,
    ).toBe('forbidden');
  });
  it('未绑定会话被原设备策略拒绝', async () => {
    await db
      .update(session)
      .set({ deviceId: null })
      .where(eq(session.userId, actorId));
    expect((await call()).status).toBe(401);
  });
  it('组合筛选全部同时满足，时间范围包含边界并支持时区', async () => {
    const other = await fixture('user');
    await insertEvent(eventIds[0] as string, '2026-12-01T00:00:00Z');
    await insertEvent(eventIds[1] as string, '2026-12-01T01:00:00Z');
    await insertEvent(eventIds[2] as string, '2026-12-01T00:30:00Z', {
      type: 'user.restored',
    });
    await insertEvent(eventIds[3] as string, '2026-12-01T00:30:00Z', {
      actor: other.id,
    });
    await insertEvent(eventIds[4] as string, '2026-12-01T01:00:00.000001Z');
    const result = await page({
      actorUserId: actorId,
      eventType: 'user.banned',
      createdFrom: '2026-12-01T08:00:00+08:00',
      createdTo: '2026-12-01T09:00:00+08:00',
    });
    expect(result.events.map((x) => x.id)).toEqual([eventIds[1], eventIds[0]]);
  });
  it.each([
    { eventType: 'unknown' },
    { actorUserId: 'unknown' },
    { eventType: 'user.%' },
    { eventType: "' OR 1=1 --" },
  ])('未知／通配符／SQL 文本按精确参数匹配 %#', async (filters) => {
    await insertEvent(eventIds[0] as string, '2026-12-01T00:00:00Z');
    expect((await page(filters)).events).toEqual([]);
  });
  it('同一毫秒内的微秒顺序及相同时间 ID 顺序翻页不丢不重', async () => {
    const times = ['.123001', '.123999', '.123999', '.123500', '.123002'];
    for (let i = 0; i < 5; i++)
      await insertEvent(
        eventIds[i] as string,
        `2026-12-01T00:00:00${times[i]}Z`,
      );
    const expected = [
      eventIds[2],
      eventIds[1],
      eventIds[3],
      eventIds[4],
      eventIds[0],
    ];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const result = await page({ limit: '1', ...(cursor ? { cursor } : {}) });
      seen.push(...result.events.map((x) => x.id));
      cursor = result.nextCursor;
    } while (cursor);
    expect(seen).toEqual(expected);
  });
  it('读取后插入较新事件不会推动后页位置', async () => {
    for (let i = 0; i < 3; i++)
      await insertEvent(eventIds[i] as string, `2026-12-01T00:00:0${i}Z`);
    const first = await page({ limit: '1' });
    await insertEvent(eventIds[3] as string, '2026-12-01T00:00:10Z');
    const second = await page({
      limit: '2',
      cursor: first.nextCursor as string,
    });
    expect(second.events.map((x) => x.id)).toEqual([eventIds[1], eventIds[0]]);
    expect((await page({ limit: '1' })).events[0]?.id).toBe(eventIds[3]);
  });
  it('超过 100 条以最大分页读完，末页为空游标', async () => {
    await db.insert(auditEvent).values(
      Array.from({ length: 101 }, (_, i) => ({
        actorUserId: actorId,
        eventType: 'test.event',
        target: String(i),
        createdAt: new Date('2026-12-01T00:00:00Z'),
      })),
    );
    const first = await page({ limit: '100' });
    expect(first.events).toHaveLength(100);
    expect(first.nextCursor).not.toBeNull();
    const last = await page({
      limit: '100',
      cursor: first.nextCursor as string,
    });
    expect(last.events).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
    expect(
      new Set([...first.events, ...last.events].map((x) => x.id)).size,
    ).toBe(101);
  });
  it.each([
    { createdFrom: '2026-12-02T00:00:00Z', createdTo: '2026-12-01T00:00:00Z' },
    { createdFrom: '2026-12-01T00:00:00.1234Z' },
    { createdFrom: '2026-02-30T00:00:00Z' },
    { cursor: 'bad!' },
    { cursor: Buffer.from('not json').toString('base64url') },
    {
      cursor: Buffer.from(
        JSON.stringify({
          createdAt: '2026-12-01T00:00:00.123456Z',
          id: 'not-a-uuid',
        }),
      ).toString('base64url'),
    },
    {
      cursor: Buffer.from(
        JSON.stringify({
          createdAt: '2026-12-01T00:00:00.123456Z',
          id: eventIds[0],
          role: 'super_admin',
        }),
      ).toString('base64url'),
    },
  ])('服务验证无效时间或游标 %#', async (filters) => {
    expect((await call(filters)).status).toBe(422);
  });
  it('索引已生成且既有客户端表权限仍被撤销', async () => {
    const indexes = await db.execute(
      sql`select indexname from pg_indexes where tablename='audit_event'`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual(
      expect.arrayContaining([
        'audit_event_created_id_idx',
        'audit_event_actor_created_id_idx',
        'audit_event_type_created_id_idx',
      ]),
    );
    const flags = await db.execute(
      sql`select relrowsecurity from pg_class where oid='audit_event'::regclass`,
    );
    expect(flags.rows[0]?.relrowsecurity).toBe(true);
    const privileges = await db.execute(
      sql`select rolname, has_table_privilege(rolname, 'audit_event', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') as allowed from pg_roles where rolname in ('anon', 'authenticated', 'service_role')`,
    );
    expect(privileges.rows.every((row) => row.allowed === false)).toBe(true);
  });
  it('查询事务使用只读可重复读快照', async () => {
    const original = authConfig.createTransactionAuth;
    vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
      (database, options) => {
        const scoped = original(database, options);
        if (options?.disableVerificationCleanup) {
          const get = scoped.api.getSession;
          scoped.api.getSession = (async (input: Parameters<typeof get>[0]) => {
            const mode = await database.execute(
              sql`select current_setting('transaction_read_only') as readonly, current_setting('transaction_isolation') as isolation`,
            );
            expect(mode.rows[0]).toEqual({
              readonly: 'on',
              isolation: 'repeatable read',
            });
            return get(input);
          }) as typeof get;
        }
        return scoped;
      },
    );
    expect((await call()).status).toBe(200);
    expect(authConfig.createTransactionAuth).toHaveBeenCalledWith(
      expect.anything(),
      { readOnlySession: true, disableVerificationCleanup: true },
    );
  });
  it('仅本次隔离连接失败被脱敏，不披露数据库错误', async () => {
    const connect = postgresPool.connect.bind(postgresPool);
    vi.spyOn(postgresPool, 'connect').mockImplementation(((
      ...args: unknown[]
    ) => {
      if (args.length)
        return (connect as (...args: unknown[]) => unknown)(...args);
      return Promise.reject(new Error('SENSITIVE_DATABASE_TEST_INPUT'));
    }) as never);
    const response = await call();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
  });
});
