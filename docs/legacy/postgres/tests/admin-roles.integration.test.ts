import { APIError } from 'better-auth/api';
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
import { auditEvent, session, user } from '../src/db/postgres/schema';
import * as smtp from '../src/email/smtp';
import { isolatedSignInEmail } from './fixtures/login-device';

const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.ADMIN_ROLE_TEST_DATABASE_URL;
const password = 'TestAdminRolePassword123!';
let databaseValidated = false;
let actorId: string;
let actorToken: string;

async function createFixtureUser(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
  emailVerified = true,
) {
  const created = await auth.api.createUser({
    body: {
      email,
      password,
      name: '角色接口测试账号',
      role,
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

function changeRole(
  targetId: string,
  role: 'admin' | 'user',
  token = actorToken,
) {
  return app.handle(
    new Request(
      `http://localhost/api/admin/v1/users/${encodeURIComponent(targetId)}/role`,
      {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ role }),
      },
    ),
  );
}

function grantRole(targetId: string, token = actorToken) {
  return changeRole(targetId, 'admin', token);
}

function revokeRole(targetId: string, token = actorToken) {
  return changeRole(targetId, 'user', token);
}

async function roleState(targetId: string) {
  const [target] = await db
    .select({ role: user.role })
    .from(user)
    .where(eq(user.id, targetId));
  const events = await db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(eq(auditEvent.target, targetId));
  return { role: target?.role, events: events.length };
}

describe.skipIf(!testUrl)('管理员任免与关键审计（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置管理员角色的独立测试数据库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !target.pathname.startsWith('/folinel_admin_role_test_')
    ) {
      throw new Error(
        '此测试仅允许显式指定本机 folinel_admin_role_test_ 开头的独立数据库。',
      );
    }
    expect(await db.select({ id: user.id }).from(user).limit(1)).toEqual([]);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent).limit(1),
    ).toEqual([]);
    databaseValidated = true;
  });

  beforeEach(async () => {
    const actor = await createFixtureUser(
      'role-actor@example.com',
      'super_admin',
    );
    actorId = actor.id;
    actorToken = await signIn(actor.credentials);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (databaseValidated) {
      // 仅在已验证的隔离库内清理；业务 API 不删除审计。
      await db.delete(auditEvent);
      await db.delete(user);
    }
  });

  afterAll(async () => {
    await postgresPool.end();
  });

  it('真实任命与审计提交，目标已有会话获得有限管理权限，账号资料保持不变', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const targetToken = await signIn(target.credentials);
    const sendEmail = vi
      .spyOn(smtp, 'sendRegistrationCode')
      .mockResolvedValue();
    const before = await app.handle(
      new Request('http://localhost/api/admin/v1/me', {
        headers: { authorization: `Bearer ${targetToken}` },
      }),
    );
    expect(before.status).toBe(403);

    const response = await grantRole(target.id);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      data: { id: target.id, role: 'admin' },
    });
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 1 });
    const [event] = await db.select().from(auditEvent);
    expect(event).toMatchObject({
      actorUserId: actorId,
      eventType: 'user.admin_granted',
      target: target.id,
      outcome: 'success',
    });
    expect(event?.createdAt).toBeInstanceOf(Date);
    const [profile] = await db
      .select({
        email: user.email,
        emailVerified: user.emailVerified,
        banned: user.banned,
      })
      .from(user)
      .where(eq(user.id, target.id));
    expect(profile).toEqual({
      email: target.credentials.email,
      emailVerified: true,
      banned: false,
    });
    const after = await app.handle(
      new Request('http://localhost/api/admin/v1/me', {
        headers: { authorization: `Bearer ${targetToken}` },
      }),
    );
    expect(after.status).toBe(200);
    expect(await after.json()).toEqual({
      data: { id: target.id, role: 'admin' },
    });
    const domains = await app.handle(
      new Request('http://localhost/api/admin/v1/blocked-email-domains', {
        headers: { authorization: `Bearer ${targetToken}` },
      }),
    );
    expect(domains.status).toBe(403);
    const peer = await createFixtureUser('role-peer@example.com');
    expect((await grantRole(peer.id, targetToken)).status).toBe(403);
    expect(await roleState(peer.id)).toEqual({ role: 'user', events: 0 });
    expect(
      (
        await isolatedSignInEmail({
          body: target.credentials,
          asResponse: true,
        })
      ).status,
    ).toBe(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('重复任命只保留一条成功审计', async () => {
    const target = await createFixtureUser('role-target@example.com');
    expect((await grantRole(target.id)).status).toBe(200);
    const repeated = await grantRole(target.id);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({
      error: { code: 'USER_ALREADY_ADMIN' },
    });
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 1 });
  });

  it('有效超级管理员也不能通过原生路由绕过目标和角色限制', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const response = await app.handle(
      new Request('http://localhost/api/auth/admin/set-role', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${actorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ userId: target.id, role: 'super_admin' }),
      }),
    );
    expect(response.status).toBe(404);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
  });

  it.each([
    {
      label: '已有管理员',
      role: 'admin',
      verified: true,
      banned: false,
      status: 409,
      code: 'USER_ALREADY_ADMIN',
    },
    {
      label: '超级管理员',
      role: 'super_admin',
      verified: true,
      banned: false,
      status: 403,
      code: 'FORBIDDEN',
    },
    {
      label: '停用普通用户',
      role: 'user',
      verified: true,
      banned: true,
      status: 409,
      code: 'TARGET_USER_BANNED',
    },
    {
      label: '未验证普通用户',
      role: 'user',
      verified: false,
      banned: false,
      status: 409,
      code: 'TARGET_EMAIL_NOT_VERIFIED',
    },
  ] as const)('拒绝任命$label，不改变目标角色或写审计', async (state) => {
    const target = await createFixtureUser(
      'role-target@example.com',
      state.role,
      state.verified,
    );
    if (state.banned)
      await db.update(user).set({ banned: true }).where(eq(user.id, target.id));
    const response = await grantRole(target.id);
    expect(response.status).toBe(state.status);
    expect(await response.json()).toMatchObject({
      error: { code: state.code },
    });
    expect(await roleState(target.id)).toEqual({ role: state.role, events: 0 });
  });

  it('目标不存在时只返回 404，不创建账号或成功审计', async () => {
    const response = await grantRole('missing-user');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'USER_NOT_FOUND' },
    });
    expect((await db.select({ id: user.id }).from(user)).length).toBe(1);
    expect(await db.select().from(auditEvent)).toEqual([]);
  });

  it.each([
    { label: '角色降级', values: { role: 'admin' } },
    { label: '账号停用', values: { banned: true } },
  ] as const)('HTTP 鉴权后操作者$label时，事务内重新拒绝', async (state) => {
    const target = await createFixtureUser('role-target@example.com');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db.update(user).set(state.values).where(eq(user.id, actorId));
      }
      return result;
    }) as never);
    expect((await grantRole(target.id)).status).toBe(403);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
  });

  it('HTTP 鉴权后目标成为超级管理员时，不能将其降为管理员', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db
          .update(user)
          .set({ role: 'super_admin' })
          .where(eq(user.id, target.id));
      }
      return result;
    }) as never);
    expect((await grantRole(target.id)).status).toBe(403);
    expect(await roleState(target.id)).toEqual({
      role: 'super_admin',
      events: 0,
    });
  });

  it('HTTP 鉴权后会话撤销时，事务认证拒绝角色更新', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db.delete(session).where(eq(session.userId, actorId));
      }
      return result;
    }) as never);
    expect((await grantRole(target.id)).status).toBe(401);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
  });

  it('两个不同超级管理员并发任命同一用户，只提交一次变更与审计', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const second = await createFixtureUser(
      'role-second@example.com',
      'super_admin',
    );
    const secondToken = await signIn(second.credentials);
    const results = await Promise.all([
      grantRole(target.id),
      grantRole(target.id, secondToken),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      200, 409,
    ]);
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 1 });
  });

  it('审计写入失败会回滚官方库角色更新，修复后可重试', async () => {
    const target = await createFixtureUser('role-target@example.com');
    await db.execute(
      sql`alter table audit_event add constraint role_test_reject_audit check (event_type <> 'user.admin_granted')`,
    );
    try {
      const response = await grantRole(target.id);
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        error: { code: 'INTERNAL_SERVER_ERROR' },
      });
      expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint role_test_reject_audit`,
      );
    }
    expect((await grantRole(target.id)).status).toBe(200);
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 1 });
  });

  it('官方库角色写入失败不会提交审计，修复后可重试', async () => {
    const target = await createFixtureUser('role-target@example.com');
    await db.execute(
      sql`alter table "user" add constraint role_test_reject_admin check (role <> 'admin')`,
    );
    try {
      expect((await grantRole(target.id)).status).toBe(500);
      expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
    } finally {
      await db.execute(
        sql`alter table "user" drop constraint role_test_reject_admin`,
      );
    }
    expect((await grantRole(target.id)).status).toBe(200);
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 1 });
  });

  it('官方角色 API 更新后抛出 403 也先真实回滚，不提交部分角色变更', async () => {
    const target = await createFixtureUser('role-target@example.com');
    const original = authConfig.createTransactionAuth;
    vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
      (transaction) => {
        const scoped = original(transaction);
        const setRole = scoped.api.setRole;
        vi.spyOn(scoped.api, 'setRole').mockImplementation((async (
          input: Parameters<typeof setRole>[0],
        ) => {
          await setRole(input);
          throw new APIError('FORBIDDEN', { message: '角色更新后的失败测试' });
        }) as never);
        return scoped;
      },
    );
    expect((await grantRole(target.id)).status).toBe(403);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
  });

  it('反向操作两个超级管理员都返回 403，不因双行锁顺序发生死锁', async () => {
    const second = await createFixtureUser(
      'role-second@example.com',
      'super_admin',
    );
    const secondToken = await signIn(second.credentials);
    const results = await Promise.all([
      grantRole(second.id),
      grantRole(actorId, secondToken),
    ]);
    expect(results.map((result) => result.status)).toEqual([403, 403]);
    expect(await roleState(actorId)).toEqual({
      role: 'super_admin',
      events: 0,
    });
    expect(await roleState(second.id)).toEqual({
      role: 'super_admin',
      events: 0,
    });
  });

  it('真实撤销及审计提交后，目标旧会话失去管理权限但保留普通登录', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const targetToken = await signIn(target.credentials);
    const sendEmail = vi
      .spyOn(smtp, 'sendRegistrationCode')
      .mockResolvedValue();
    const [profileBefore] = await db
      .select({
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        banned: user.banned,
        banReason: user.banReason,
        banExpires: user.banExpires,
        createdAt: user.createdAt,
      })
      .from(user)
      .where(eq(user.id, target.id));
    const sessionsBefore = await db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, target.id));
    const managedBefore = await app.handle(
      new Request('http://localhost/api/admin/v1/me', {
        headers: { authorization: `Bearer ${targetToken}` },
      }),
    );
    expect(managedBefore.status).toBe(200);

    const response = await revokeRole(target.id);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      data: { id: target.id, role: 'user' },
    });
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
    const [event] = await db.select().from(auditEvent);
    expect(event).toMatchObject({
      actorUserId: actorId,
      eventType: 'user.admin_revoked',
      target: target.id,
      outcome: 'success',
    });
    expect(event?.createdAt).toBeInstanceOf(Date);
    const [profileAfter] = await db
      .select({
        name: user.name,
        email: user.email,
        emailVerified: user.emailVerified,
        banned: user.banned,
        banReason: user.banReason,
        banExpires: user.banExpires,
        createdAt: user.createdAt,
      })
      .from(user)
      .where(eq(user.id, target.id));
    expect(profileAfter).toEqual(profileBefore);
    expect(
      await db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, target.id)),
    ).toEqual(sessionsBefore);
    const currentSession = await auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${targetToken}` }),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    expect(currentSession?.user.id).toBe(target.id);
    expect(currentSession?.user.role).toBe('user');
    for (const path of [
      '/api/admin/v1/me',
      '/api/admin/v1/blocked-email-domains',
    ]) {
      const managedAfter = await app.handle(
        new Request(`http://localhost${path}`, {
          headers: { authorization: `Bearer ${targetToken}` },
        }),
      );
      expect(managedAfter.status).toBe(403);
    }
    const peer = await createFixtureUser('role-peer@example.com', 'admin');
    expect((await revokeRole(peer.id, targetToken)).status).toBe(403);
    expect((await grantRole(peer.id, targetToken)).status).toBe(403);
    expect(await roleState(peer.id)).toEqual({ role: 'admin', events: 0 });
    expect(
      (
        await isolatedSignInEmail({
          body: target.credentials,
          asResponse: true,
        })
      ).status,
    ).toBe(200);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('重复撤销返回 USER_NOT_ADMIN，只保留一条成功审计', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    expect((await revokeRole(target.id)).status).toBe(200);
    const repeated = await revokeRole(target.id);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({
      error: { code: 'USER_NOT_ADMIN' },
    });
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
  });

  it.each([
    { label: '停用', banned: true, verified: true },
    { label: '未验证', banned: false, verified: false },
    { label: '停用且未验证', banned: true, verified: false },
  ])('允许撤销$label管理员，不恢复登录状态或修改停用资料', async (state) => {
    vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
    const target = await createFixtureUser(
      'role-target@example.com',
      'admin',
      state.verified,
    );
    const accountState = {
      banned: state.banned,
      banReason: state.banned ? '隔离测试停用理由' : null,
      banExpires: state.banned ? new Date('2030-01-01T00:00:00Z') : null,
    };
    await db.update(user).set(accountState).where(eq(user.id, target.id));
    const response = await revokeRole(target.id);
    expect(response.status).toBe(200);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
    const [profile] = await db
      .select({
        banned: user.banned,
        banReason: user.banReason,
        banExpires: user.banExpires,
        emailVerified: user.emailVerified,
      })
      .from(user)
      .where(eq(user.id, target.id));
    expect(profile).toEqual({ ...accountState, emailVerified: state.verified });
    expect(
      (
        await isolatedSignInEmail({
          body: target.credentials,
          asResponse: true,
        })
      ).status,
    ).toBe(403);
  });

  it.each([
    { banned: false, verified: true },
    { banned: true, verified: true },
    { banned: false, verified: false },
    { banned: true, verified: false },
  ])('普通目标无需撤销，不因停用或验证状态改变冲突结果 %j', async (state) => {
    const target = await createFixtureUser(
      'role-target@example.com',
      'user',
      state.verified,
    );
    await db
      .update(user)
      .set({ banned: state.banned })
      .where(eq(user.id, target.id));
    const response = await revokeRole(target.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'USER_NOT_ADMIN' },
    });
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 0 });
  });

  it('超级管理员不能撤销自己或停用且未验证的其他超级管理员', async () => {
    const other = await createFixtureUser(
      'role-other@example.com',
      'super_admin',
      false,
    );
    await db.update(user).set({ banned: true }).where(eq(user.id, other.id));
    expect((await revokeRole(actorId)).status).toBe(403);
    expect((await revokeRole(other.id)).status).toBe(403);
    expect(await roleState(actorId)).toEqual({
      role: 'super_admin',
      events: 0,
    });
    expect(await roleState(other.id)).toEqual({
      role: 'super_admin',
      events: 0,
    });
  });

  it('撤销不存在的目标只返回 404，不创建用户或审计', async () => {
    const response = await revokeRole('missing-user');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({
      error: { code: 'USER_NOT_FOUND' },
    });
    expect((await db.select({ id: user.id }).from(user)).length).toBe(1);
    expect(await db.select().from(auditEvent)).toEqual([]);
  });

  it('普通管理员不能撤销自己或他人，原生路由也不能绕过', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const targetToken = await signIn(target.credentials);
    const peer = await createFixtureUser('role-peer@example.com', 'admin');
    expect((await revokeRole(target.id, targetToken)).status).toBe(403);
    expect((await revokeRole(peer.id, targetToken)).status).toBe(403);
    const native = await app.handle(
      new Request('http://localhost/api/auth/admin/set-role', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${actorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ userId: actorId, role: 'user' }),
      }),
    );
    expect(native.status).toBe(404);
    expect(await roleState(actorId)).toEqual({
      role: 'super_admin',
      events: 0,
    });
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
    expect(await roleState(peer.id)).toEqual({ role: 'admin', events: 0 });
  });

  it.each([
    { label: '角色降级', values: { role: 'admin' } },
    { label: '账号停用', values: { banned: true } },
  ] as const)('HTTP 鉴权后操作者$label，事务内拒绝撤销', async (state) => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db.update(user).set(state.values).where(eq(user.id, actorId));
      }
      return result;
    }) as never);
    expect((await revokeRole(target.id)).status).toBe(403);
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
  });

  it('HTTP 鉴权后目标成为超级管理员，不能撤销其角色', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db
          .update(user)
          .set({ role: 'super_admin' })
          .where(eq(user.id, target.id));
      }
      return result;
    }) as never);
    expect((await revokeRole(target.id)).status).toBe(403);
    expect(await roleState(target.id)).toEqual({
      role: 'super_admin',
      events: 0,
    });
  });

  it('HTTP 鉴权后会话撤销，事务内拒绝收回目标角色', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const original = auth.api.userHasPermission;
    let changed = false;
    vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
      input: Parameters<typeof auth.api.userHasPermission>[0],
    ) => {
      const result = await original(input);
      if (!changed && input?.body.permissions?.user?.includes('set-role')) {
        changed = true;
        await db.delete(session).where(eq(session.userId, actorId));
      }
      return result;
    }) as never);
    expect((await revokeRole(target.id)).status).toBe(401);
    expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
  });

  it('两位超级管理员并发撤销同一管理员，只提交一次角色变更与审计', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const second = await createFixtureUser(
      'role-second@example.com',
      'super_admin',
    );
    const secondToken = await signIn(second.credentials);
    const results = await Promise.all([
      revokeRole(target.id),
      revokeRole(target.id, secondToken),
    ]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      200, 409,
    ]);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
    const [event] = await db
      .select({ type: auditEvent.eventType, actor: auditEvent.actorUserId })
      .from(auditEvent);
    expect(event?.type).toBe('user.admin_revoked');
    expect([actorId, second.id]).toContain(event?.actor);
  });

  it('任命与撤销并发时按锁定后的当前角色执行，审计与实际变化一致', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const second = await createFixtureUser(
      'role-second@example.com',
      'super_admin',
    );
    const secondToken = await signIn(second.credentials);
    const [grant, revoke] = await Promise.all([
      grantRole(target.id),
      revokeRole(target.id, secondToken),
    ]);
    expect(revoke.status).toBe(200);
    expect([200, 409]).toContain(grant.status);
    const grantSucceeded = grant.status === 200;
    expect(await roleState(target.id)).toEqual({
      role: grantSucceeded ? 'admin' : 'user',
      events: grantSucceeded ? 2 : 1,
    });
    const events = await db
      .select({ type: auditEvent.eventType })
      .from(auditEvent);
    expect(events.map((event) => event.type).toSorted()).toEqual(
      grantSucceeded
        ? ['user.admin_granted', 'user.admin_revoked']
        : ['user.admin_revoked'],
    );
  });

  it('撤销后重新任命再撤销，保留每一次真实变化的历史审计', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    expect((await revokeRole(target.id)).status).toBe(200);
    expect((await grantRole(target.id)).status).toBe(200);
    expect((await revokeRole(target.id)).status).toBe(200);
    expect((await revokeRole(target.id)).status).toBe(409);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 3 });
    const events = await db
      .select({ type: auditEvent.eventType })
      .from(auditEvent);
    expect(events.map((event) => event.type).toSorted()).toEqual([
      'user.admin_granted',
      'user.admin_revoked',
      'user.admin_revoked',
    ]);
  });

  it('撤销审计失败保留原角色及旧会话管理权限，修复后可以重试', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    const targetToken = await signIn(target.credentials);
    await db.execute(
      sql`alter table audit_event add constraint role_test_reject_revocation check (event_type <> 'user.admin_revoked')`,
    );
    try {
      const response = await revokeRole(target.id);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
      const managed = await app.handle(
        new Request('http://localhost/api/admin/v1/me', {
          headers: { authorization: `Bearer ${targetToken}` },
        }),
      );
      expect(managed.status).toBe(200);
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint role_test_reject_revocation`,
      );
    }
    expect((await revokeRole(target.id)).status).toBe(200);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
  });

  it('官方库撤销角色写入失败不提交审计，修复后可重试', async () => {
    const target = await createFixtureUser('role-target@example.com', 'admin');
    await db.execute(
      sql`alter table "user" add constraint role_test_reject_user check (role <> 'user')`,
    );
    try {
      expect((await revokeRole(target.id)).status).toBe(500);
      expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
    } finally {
      await db.execute(
        sql`alter table "user" drop constraint role_test_reject_user`,
      );
    }
    expect((await revokeRole(target.id)).status).toBe(200);
    expect(await roleState(target.id)).toEqual({ role: 'user', events: 1 });
  });

  it.each([
    { apiError: 'UNAUTHORIZED', status: 401 },
    { apiError: 'FORBIDDEN', status: 403 },
  ] as const)(
    '官方角色 API 撤销后抛出 $apiError，也真实回滚后再映射状态',
    async ({ apiError, status }) => {
      const target = await createFixtureUser(
        'role-target@example.com',
        'admin',
      );
      const original = authConfig.createTransactionAuth;
      vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
        (transaction) => {
          const scoped = original(transaction);
          const setRole = scoped.api.setRole;
          vi.spyOn(scoped.api, 'setRole').mockImplementation((async (
            input: Parameters<typeof setRole>[0],
          ) => {
            await setRole(input);
            throw new APIError(apiError, { message: '角色撤销后的失败测试' });
          }) as never);
          return scoped;
        },
      );
      expect((await revokeRole(target.id)).status).toBe(status);
      expect(await roleState(target.id)).toEqual({ role: 'admin', events: 0 });
    },
  );
});
