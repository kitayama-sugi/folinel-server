import { eq, sql } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../src/app';
import { initializeSuperAdmin } from '../src/auth/bootstrap-super-admin';
import { auth, authHandler } from '../src/auth/config';
import { db, postgresPool } from '../src/db/postgres/client';
import { user } from '../src/db/postgres/schema';
import * as smtp from '../src/email/smtp';
import { isolatedSignInEmail } from './fixtures/login-device';

const testUrl = process.env.ADMIN_BOOTSTRAP_TEST_DATABASE_URL;
let testDatabaseValidated = false;
const credentials = {
  email: 'bootstrap@example.com',
  password: 'TestBootstrapPassword123!',
};

describe.skipIf(!testUrl)('首个超级管理员（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    // 必须显式指定隔离库，不能回退到应用配置中的开发库。
    if (!testUrl) throw new Error('请显式配置初始化测试数据库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !target.pathname.startsWith('/folinel_bootstrap_test_')
    ) {
      throw new Error(
        '此测试仅允许显式指定本机 folinel_bootstrap_test_ 开头的独立数据库。',
      );
    }
    const existing = await db.select({ id: user.id }).from(user).limit(1);
    expect(existing).toEqual([]);
    testDatabaseValidated = true;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (testDatabaseValidated) await db.delete(user);
  });

  afterAll(async () => {
    await postgresPool.end();
  });

  it('建立已验证的超级管理员和密码凭据，不发信也不建立会话', async () => {
    const sendEmail = vi
      .spyOn(smtp, 'sendRegistrationCode')
      .mockResolvedValue();
    const result = await initializeSuperAdmin(db, {
      ...credentials,
      email: ' Bootstrap@Example.com ',
    });

    const [created] = await db
      .select()
      .from(user)
      .where(eq(user.id, result.id));
    expect(created).toMatchObject({
      email: credentials.email,
      role: 'super_admin',
      emailVerified: true,
    });
    const counts = await db.execute<{
      accounts: number;
      sessions: number;
      codes: number;
    }>(sql`
      select (select count(*)::int from account) as accounts,
        (select count(*)::int from session) as sessions,
        (select count(*)::int from verification) as codes
    `);
    expect(counts.rows[0]).toEqual({ accounts: 1, sessions: 0, codes: 0 });
    expect(sendEmail).not.toHaveBeenCalled();

    const login = await isolatedSignInEmail({
      body: credentials,
      asResponse: true,
    });
    expect(login.status).toBe(200);
    const token = login.headers.get('set-auth-token');
    expect(token).toBeTruthy();
    const admin = await createApp(authHandler, { docsEnabled: false }).handle(
      new Request('http://localhost/api/admin/v1/me', {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(admin.status).toBe(200);
    expect(await admin.json()).toEqual({
      data: { id: result.id, role: 'super_admin' },
    });
  });

  it('已有超级管理员时拒绝第二次初始化', async () => {
    await initializeSuperAdmin(db, credentials);
    await expect(
      initializeSuperAdmin(db, { ...credentials, email: 'second@example.com' }),
    ).rejects.toMatchObject({ code: 'SUPER_ADMIN_EXISTS' });
    expect((await db.select().from(user)).length).toBe(1);
  });

  it('拒绝使用已有账号的邮箱，不提升其角色或覆盖密码', async () => {
    const existing = await auth.api.createUser({
      body: {
        ...credentials,
        name: 'Existing',
        role: 'user',
        data: { emailVerified: true },
      },
    });
    await expect(
      initializeSuperAdmin(db, {
        ...credentials,
        password: 'DifferentTestPassword123!',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_ALREADY_USED' });
    const [unchanged] = await db
      .select()
      .from(user)
      .where(eq(user.id, existing.user.id));
    expect(unchanged?.role).toBe('user');
    expect(
      (await isolatedSignInEmail({ body: credentials, asResponse: true }))
        .status,
    ).toBe(200);
  });

  it('禁用域名和子域名不能用于初始化', async () => {
    await expect(
      initializeSuperAdmin(db, {
        ...credentials,
        email: 'bootstrap@team.outlook.com',
      }),
    ).rejects.toMatchObject({ code: 'EMAIL_DOMAIN_BLOCKED' });
    expect(await db.select().from(user)).toEqual([]);
  });

  it('已有其他管理员时可以初始化，且不修改原账号角色', async () => {
    const existing = await auth.api.createUser({
      body: { ...credentials, name: 'Existing admin', role: 'admin' },
    });
    await initializeSuperAdmin(db, {
      ...credentials,
      email: 'first-super@example.com',
    });
    const [unchanged] = await db
      .select()
      .from(user)
      .where(eq(user.id, existing.user.id));
    expect(unchanged?.role).toBe('admin');
    expect(await db.select().from(user)).toHaveLength(2);
  });

  it('两个并发初始化请求只创建一个超级管理员', async () => {
    const outcomes = await Promise.allSettled([
      initializeSuperAdmin(db, credentials),
      initializeSuperAdmin(db, {
        ...credentials,
        email: 'concurrent@example.com',
      }),
    ]);
    expect(
      outcomes.filter((result) => result.status === 'fulfilled'),
    ).toHaveLength(1);
    expect(
      outcomes.find((result) => result.status === 'rejected'),
    ).toMatchObject({ reason: { code: 'SUPER_ADMIN_EXISTS' } });
    expect(await db.select().from(user)).toHaveLength(1);
  });

  it('密码凭据写入失败时回滚用户和角色，修复后可以重新初始化', async () => {
    // 测试库中临时加入约束，真实触发第二次写入失败。
    await db.execute(
      sql`alter table account add constraint bootstrap_test_reject check (provider_id <> 'credential')`,
    );
    try {
      await expect(initializeSuperAdmin(db, credentials)).rejects.toThrow();
      expect(await db.select().from(user)).toEqual([]);
    } finally {
      await db.execute(
        sql`alter table account drop constraint bootstrap_test_reject`,
      );
    }
    await expect(initializeSuperAdmin(db, credentials)).resolves.toMatchObject({
      role: 'super_admin',
    });
  });
});
