import { eq, notInArray, sql } from 'drizzle-orm';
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
import { auth, authHandler } from '../src/auth/config';
import { isEmailDomainBlocked } from '../src/auth/email-domain-policy';
import {
  registrationCodeLimiter,
  registrationConfirmLimiter,
} from '../src/auth/registration';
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

const testUrl = process.env.EMAIL_DOMAIN_TEST_DATABASE_URL;
const seedDomains = ['outlook.com', 'hotmail.com', 'live.com'];
const credentials = {
  email: 'domain-admin@example.com',
  password: 'TestDomainPassword123!',
};
const app = createApp(authHandler, { docsEnabled: false });
let databaseValidated = false;
let actorId: string;
let token: string;
const registrationEmails = new Set<string>();

function createRule(domain: string, bearerToken = token) {
  return app.handle(
    new Request('http://localhost/api/admin/v1/blocked-email-domains', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearerToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ domain }),
    }),
  );
}

function deleteRule(domain: string, bearerToken = token) {
  return app.handle(
    new Request(
      `http://localhost/api/admin/v1/blocked-email-domains/${encodeURIComponent(domain)}`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${bearerToken}` },
      },
    ),
  );
}

function register(email: string) {
  registrationEmails.add(email.trim().toLowerCase());
  return app.handle(
    new Request('http://localhost/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: credentials.password }),
    }),
  );
}

async function createSecondToken() {
  const secondCredentials = {
    ...credentials,
    email: 'second-domain-admin@example.com',
  };
  await auth.api.createUser({
    body: {
      ...secondCredentials,
      name: '第二位域名配置测试账号',
      role: 'super_admin',
      data: { emailVerified: true },
    },
  });
  const login = await isolatedSignInEmail({
    body: secondCredentials,
    asResponse: true,
  });
  expect(login.status).toBe(200);
  const secondToken = login.headers.get('set-auth-token');
  expect(secondToken).toBeTruthy();
  return secondToken as string;
}

async function configurationCounts(domain: string) {
  const rules = await db
    .select({ domain: blockedEmailDomain.domain })
    .from(blockedEmailDomain)
    .where(eq(blockedEmailDomain.domain, domain));
  const events = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(eq(auditEvent.target, domain));
  return { rules: rules.length, events: events.length };
}

describe.skipIf(!testUrl)('域名规则与配置审计（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置域名接口的独立测试数据库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !target.pathname.startsWith('/folinel_email_domain_test_')
    ) {
      throw new Error(
        '此测试仅允许显式指定本机 folinel_email_domain_test_ 开头的独立数据库。',
      );
    }
    expect(await db.select({ id: user.id }).from(user).limit(1)).toEqual([]);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent).limit(1),
    ).toEqual([]);
    for (const table of [account, session, verification])
      expect((await db.select().from(table).limit(1)).length).toBe(0);
    const initialRules = await db.select().from(blockedEmailDomain);
    expect(initialRules.map(({ domain }) => domain).toSorted()).toEqual(
      seedDomains.toSorted(),
    );
    databaseValidated = true;
  });

  beforeEach(async () => {
    const created = await auth.api.createUser({
      body: {
        ...credentials,
        name: '域名配置测试账号',
        role: 'super_admin',
        data: { emailVerified: true },
      },
    });
    actorId = created.user.id;
    const login = await isolatedSignInEmail({
      body: credentials,
      asResponse: true,
    });
    expect(login.status).toBe(200);
    const loginToken = login.headers.get('set-auth-token');
    expect(loginToken).toBeTruthy();
    token = loginToken as string;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (databaseValidated) {
      for (const email of registrationEmails) {
        await registrationCodeLimiter.delete(email);
        await registrationConfirmLimiter.delete(email);
      }
      registrationEmails.clear();
      // 审计外键禁止级联删除；只在已确认的独立测试库内显式清理测试记录。
      await db.delete(auditEvent);
      await db.delete(verification);
      await db.delete(user);
      await db
        .delete(blockedEmailDomain)
        .where(notInArray(blockedEmailDomain.domain, seedDomains));
      // 删除初始规则也是测试行为；只在已确认的隔离库内恢复基线。
      await db
        .insert(blockedEmailDomain)
        .values(seedDomains.map((domain) => ({ domain })))
        .onConflictDoNothing();
    }
  });

  afterAll(async () => {
    await postgresPool.end();
  });

  it('真实会话新增规则，规则与审计提交后可通过 GET 查询', async () => {
    const response = await createRule(' Example.COM ');
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ data: { domain: 'example.com' } });
    expect(await configurationCounts('example.com')).toEqual({
      rules: 1,
      events: 1,
    });
    const [event] = await db.select().from(auditEvent);
    expect(event).toMatchObject({
      actorUserId: actorId,
      eventType: 'blocked_email_domain.created',
      target: 'example.com',
      outcome: 'success',
    });
    expect(event?.createdAt).toBeInstanceOf(Date);
    const list = await app.handle(
      new Request('http://localhost/api/admin/v1/blocked-email-domains', {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      data: [
        { domain: 'example.com' },
        { domain: 'hotmail.com' },
        { domain: 'live.com' },
        { domain: 'outlook.com' },
      ],
    });
  });

  it('新增规则同时限制子域名注册，但已有账号仍可登录', async () => {
    expect((await createRule('example.com')).status).toBe(201);
    const signup = vi
      .spyOn(auth.api, 'signUpEmail')
      .mockResolvedValue(Response.json({ token: null }) as never);
    const sendEmail = vi
      .spyOn(smtp, 'sendRegistrationCode')
      .mockResolvedValue();
    const registration = await register('guest@sub.example.com');
    expect(registration.status).toBe(403);
    expect(signup).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(
      (await isolatedSignInEmail({ body: credentials, asResponse: true }))
        .status,
    ).toBe(200);
  });

  it('Unicode 和 Punycode 表示命中同一个唯一规则，不重复记审计', async () => {
    expect((await createRule('例子.com')).status).toBe(201);
    expect((await createRule('xn--fsqu00a.com')).status).toBe(409);
    expect(await configurationCounts('xn--fsqu00a.com')).toEqual({
      rules: 1,
      events: 1,
    });
  });

  it('不同操作者的并发请求只产生一条规则和一条成功审计', async () => {
    const secondToken = await createSecondToken();
    // 不共享用户行锁，真实验证域名唯一约束处理并发竞争。
    const responses = await Promise.all([
      createRule('example.com'),
      createRule(' EXAMPLE.COM ', secondToken),
    ]);
    expect(responses.map((response) => response.status).toSorted()).toEqual([
      201, 409,
    ]);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 1,
      events: 1,
    });
  });

  it('审计写入失败时真实回滚规则，修复后可重新新增', async () => {
    await db.execute(
      sql`alter table audit_event add constraint email_domain_test_reject_audit check (event_type <> 'blocked_email_domain.created')`,
    );
    try {
      const response = await createRule('example.com');
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(await configurationCounts('example.com')).toEqual({
        rules: 0,
        events: 0,
      });
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint email_domain_test_reject_audit`,
      );
    }
    expect((await createRule('example.com')).status).toBe(201);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 1,
      events: 1,
    });
  });

  it('角色在鉴权后改变时，事务锁定的当前记录会阻止写入', async () => {
    const originalCheck = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await originalCheck(input);
      if (
        !changed &&
        input?.body.permissions?.blockedEmailDomain?.includes('create')
      ) {
        changed = true;
        await db
          .update(user)
          .set({ role: 'admin' })
          .where(eq(user.id, actorId));
      }
      return result;
    }) as never);

    expect((await createRule('example.com')).status).toBe(403);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 0,
      events: 0,
    });
  });

  it('删除规则与成功审计原子提交，已有新增审计仍保留', async () => {
    expect((await createRule('example.com')).status).toBe(201);
    const [createdEvent] = await db.select().from(auditEvent);

    const response = await deleteRule(' EXAMPLE.COM. ');

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { domain: 'example.com' } });
    expect(await configurationCounts('example.com')).toEqual({
      rules: 0,
      events: 2,
    });
    const events = await db.select().from(auditEvent);
    expect(events).toContainEqual(createdEvent);
    expect(
      events.find(
        (event) => event.eventType === 'blocked_email_domain.deleted',
      ),
    ).toMatchObject({
      actorUserId: actorId,
      eventType: 'blocked_email_domain.deleted',
      target: 'example.com',
      outcome: 'success',
      createdAt: expect.any(Date),
    });
    const list = await app.handle(
      new Request('http://localhost/api/admin/v1/blocked-email-domains', {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      data: [
        { domain: 'hotmail.com' },
        { domain: 'live.com' },
        { domain: 'outlook.com' },
      ],
    });
  });

  it('删除只精确匹配规则，独立子域名规则继续限制注册', async () => {
    expect((await createRule('example.com')).status).toBe(201);
    expect((await createRule('sub.example.com')).status).toBe(201);
    expect((await deleteRule('other.example.com')).status).toBe(404);
    expect(await configurationCounts('other.example.com')).toEqual({
      rules: 0,
      events: 0,
    });
    expect(await isEmailDomainBlocked('guest@other.example.com')).toBe(true);

    expect((await deleteRule('example.com')).status).toBe(200);
    expect(await configurationCounts('sub.example.com')).toEqual({
      rules: 1,
      events: 1,
    });
    const signup = vi
      .spyOn(auth.api, 'signUpEmail')
      .mockResolvedValue(Response.json({ token: null }) as never);
    const sendEmail = vi
      .spyOn(smtp, 'sendRegistrationCode')
      .mockResolvedValue();
    expect((await register('guest@other.example.com')).status).toBe(200);
    expect((await register('guest@deep.sub.example.com')).status).toBe(403);
    expect(signup).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledOnce();
    expect(
      (await isolatedSignInEmail({ body: credentials, asResponse: true }))
        .status,
    ).toBe(200);
  });

  it('初始禁用域名可以逐条删除，服务构造不会重新补回', async () => {
    expect((await deleteRule('outlook.com')).status).toBe(200);
    expect(await configurationCounts('outlook.com')).toEqual({
      rules: 0,
      events: 1,
    });
    expect(await isEmailDomainBlocked('guest@team.outlook.com')).toBe(false);

    const freshApp = createApp(authHandler, { docsEnabled: false });
    const list = await freshApp.handle(
      new Request('http://localhost/api/admin/v1/blocked-email-domains', {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      data: [{ domain: 'hotmail.com' }, { domain: 'live.com' }],
    });
  });

  it('Unicode 与 Punycode 指向同一删除目标，重复删除不增加审计', async () => {
    expect((await createRule('例子.com')).status).toBe(201);
    expect((await deleteRule('例子.com.')).status).toBe(200);
    const repeated = await deleteRule('xn--fsqu00a.com');

    expect(repeated.status).toBe(404);
    expect(await repeated.json()).toMatchObject({
      error: { code: 'EMAIL_DOMAIN_NOT_BLOCKED' },
    });
    expect(await configurationCounts('xn--fsqu00a.com')).toEqual({
      rules: 0,
      events: 2,
    });
  });

  it('不同操作者并发删除同一规则只提交一条删除审计', async () => {
    expect((await createRule('example.com')).status).toBe(201);
    const secondToken = await createSecondToken();

    const responses = await Promise.all([
      deleteRule('example.com'),
      deleteRule(' EXAMPLE.COM ', secondToken),
    ]);

    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 404,
    ]);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 0,
      events: 2,
    });
    const deletedEvents = await db
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.eventType, 'blocked_email_domain.deleted'));
    expect(deletedEvents).toHaveLength(1);
  });

  it('删除审计失败时恢复规则，修复后重试可成功删除', async () => {
    expect((await createRule('example.com')).status).toBe(201);
    await db.execute(
      sql`alter table audit_event add constraint email_domain_test_reject_delete_audit check (event_type <> 'blocked_email_domain.deleted')`,
    );
    try {
      const response = await deleteRule('example.com');
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(await configurationCounts('example.com')).toEqual({
        rules: 1,
        events: 1,
      });
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint email_domain_test_reject_delete_audit`,
      );
    }
    expect((await deleteRule('example.com')).status).toBe(200);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 0,
      events: 2,
    });
  });

  it.each([
    { description: '角色降级', values: { role: 'admin' } },
    { description: '账号停用', values: { banned: true } },
  ] as const)('鉴权后$description仍阻止事务删除', async (state) => {
    expect((await createRule('example.com')).status).toBe(201);
    const originalCheck = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await originalCheck(input);
      if (
        !changed &&
        input?.body.permissions?.blockedEmailDomain?.includes('delete')
      ) {
        changed = true;
        await db.update(user).set(state.values).where(eq(user.id, actorId));
      }
      return result;
    }) as never);

    expect((await deleteRule('example.com')).status).toBe(403);
    expect(await configurationCounts('example.com')).toEqual({
      rules: 1,
      events: 1,
    });
  });

  it('迁移启用审计 RLS，存在的 Supabase 客户端角色没有项目表权限', async () => {
    const rls = await db.execute<{ enabled: boolean }>(sql`
      select c.relrowsecurity as enabled from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = 'audit_event'
    `);
    expect(rls.rows[0]?.enabled).toBe(true);
    const access = await db.execute(sql`
      select r.rolname, c.relname from pg_roles r cross join pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(privilege)
      where r.rolname in ('anon', 'authenticated', 'service_role') and n.nspname = 'public'
        and c.relname in ('account', 'audit_event', 'blocked_email_domain', 'session', 'user', 'verification')
        and has_table_privilege(r.oid, c.oid, p.privilege)
    `);
    expect(access.rows).toEqual([]);
  });
});
