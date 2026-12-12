import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSuperAdmin } from '../src/auth/bootstrap-super-admin';
import { authHandler, createTransactionAuth } from '../src/auth/config';
import { createDeviceLoginAttempt } from '../src/auth/device-policy';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import * as tables from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import * as smtp from '../src/email/smtp';
import { codeCreationLimiter } from '../src/routes/memberships/access';
import { SYNC_NOTIFICATION_MAX_VERSION } from '../src/routes/sync-notifications/service';
import { createSyncNotificationStreamHub } from '../src/routes/sync-notifications/stream-hub';
import * as streamRuntime from '../src/routes/sync-notifications/stream-runtime';

function required<T>(value: T): NonNullable<T> {
  assert.ok(value !== undefined && value !== null, '缺少预期的测试结果。');
  return value;
}
let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
let hub: ReturnType<typeof createSyncNotificationStreamHub>;
const password = 'SqliteFullMigration123!';
const nextPassword = 'SqliteNextPassword456!';
type Actor = {
  id: string;
  email: string;
  token: string;
  deviceToken: string;
  sessionId: string;
};
const actors: Actor[] = [];
async function seed(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  options: {
    banned?: boolean;
    verified?: boolean;
    plan?: 'pro' | 'max' | 'lifetime';
  } = {},
): Promise<Actor> {
  const email = `${randomUUID()}@example.test`;
  const result = await store.transaction(async (tx) => {
    const auth = createTransactionAuth(tx);
    const { user } = await auth.api.createUser({
      body: {
        email,
        password,
        name: email,
        role,
        data: { emailVerified: options.verified ?? true },
      },
    });
    if (options.plan)
      await tx.insert(tables.membership).values({
        userId: user.id,
        plan: options.plan,
        expiresAt:
          options.plan === 'lifetime' ? null : new Date(Date.now() + 86400000),
      });
    const attempt = createDeviceLoginAttempt();
    const scoped = createTransactionAuth(tx, { deviceLogin: attempt });
    const signed = await scoped.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    });
    const token = required(signed.headers.get('set-auth-token'));
    const current = await scoped.api.getSession({
      headers: new Headers({ authorization: `Bearer ${token}` }),
    });
    if (options.banned)
      await tx
        .update(tables.user)
        .set({ banned: true })
        .where(eq(tables.user.id, user.id));
    return {
      id: user.id,
      email,
      token,
      deviceToken: required(attempt.binding).token,
      sessionId: required(current).session.id,
    };
  });
  actors.push(result);
  return result;
}
function request(
  path: string,
  actor?: Actor,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
async function json(response: Response, status = 200) {
  const value = (await response.json()) as {
    token: string;
    user: { id: string; email: string };
    data: {
      memberships: {
        plan: 'pro' | 'pro_plus';
        active: boolean;
        expiresAt: string | null;
      }[];
      total: number;
      codes: { id: string; code: string }[];
      devices: { id: string; isCurrent: boolean }[];
      sessions: { id: string }[];
      users: { id: string }[];
      version: string;
      changedAt: string | null;
      hasChanges: boolean;
      events: { createdAt: string }[];
      nextCursor: string | null;
    };
  };
  expect(response.status).toBe(status);
  return value;
}
async function login(
  actor: Actor,
  supplied: string | undefined = actor.deviceToken,
  suppliedPassword = password,
) {
  return request(
    '/api/auth/sign-in/email',
    undefined,
    'POST',
    { email: actor.email, password: suppliedPassword },
    supplied ? { 'x-device-token': supplied } : {},
  );
}
async function code(superAdmin: Actor, plan: 'pro' = 'pro') {
  await codeCreationLimiter.delete(superAdmin.id);
  const created = await json(
    await request('/api/admin/v1/redemption-codes', superAdmin, 'POST', {
      plan,
      durationDays: 2,
    }),
    201,
  );
  return created.data.codes[0] as { id: string; code: string };
}
async function rows(
  table:
    | 'user'
    | 'account'
    | 'session'
    | 'verification'
    | 'membership'
    | 'audit_event'
    | 'redemption_code'
    | 'login_device'
    | 'sync_notification_state',
) {
  return store.transaction((tx) =>
    tx.all(sql.raw(`select * from "${table}" order by rowid`)),
  );
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-api-test-'));
  const path = join(directory, 'api.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path, { maxPending: 64 });
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
  vi.spyOn(smtp, 'sendPasswordResetCode').mockResolvedValue();
  vi.spyOn(smtp, 'sendEmailChangeCode').mockResolvedValue();
  hub = createSyncNotificationStreamHub();
  app = createApp(authHandler, {
    docsEnabled: false,
    syncNotificationStreamHub: hub,
  });
});
afterEach(async () => {
  await hub.stop();
  await store.close();
  vi.restoreAllMocks();
  actors.length = 0;
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 全量 HTTP：认证、账户与权限', () => {
  const tursoAccess = '/api/v1/account/library/turso-access';
  const ownerHeader = 'x-folinel-sync-owner';
  it('Turso 选库只返回当前绑定 Bearer 的账号，忽略外部选库头和 Cookie', async () => {
    const owner = await seed();
    const other = await seed('admin');
    for (const actor of [owner, other]) {
      const response = await request(tursoAccess, actor, 'GET', undefined, {
        [ownerHeader]: actor === owner ? other.id : owner.id,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get(ownerHeader)).toBe(actor.id);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({ data: { ownerId: actor.id } });
    }
    const signed = await login(other);
    const cookie = signed.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const activeOther = {
      ...other,
      token: required(signed.headers.get('set-auth-token')),
    };
    expect(
      (
        await json(
          await request('/api/auth/get-session', undefined, 'GET', undefined, {
            cookie,
          }),
        )
      ).user.id,
    ).toBe(other.id);
    const cookieOnly = await request(tursoAccess, undefined, 'GET', undefined, {
      cookie,
      [ownerHeader]: owner.id,
    });
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.headers.get(ownerHeader)).toBeNull();
    await json(await request('/api/auth/sign-out', owner, 'POST', {}));
    const revoked = await request(tursoAccess, owner);
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get(ownerHeader)).toBeNull();
    expect((await request(tursoAccess, activeOther)).status).toBe(200);
  });
  it('Turso 拒绝停用账号及未绑定会话，失败时不返回选库头', async () => {
    const banned = await seed('user', { banned: true });
    const unbound = await seed();
    await store.transaction((tx) =>
      tx
        .update(tables.session)
        .set({ deviceId: null })
        .where(eq(tables.session.id, unbound.sessionId)),
    );
    for (const [actor, status] of [
      [banned, 403],
      [unbound, 401],
    ] as const) {
      const response = await request(tursoAccess, actor);
      expect(response.status).toBe(status);
      expect(response.headers.get(ownerHeader)).toBeNull();
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 密码登录、会话查询和退出使用真实库',
    async (role) => {
      const actor = await seed(role);
      const signed = await login(actor);
      const payload = await json(signed);
      const token = required(signed.headers.get('set-auth-token'));
      expect(signed.headers.get('set-device-token')).toBe(actor.deviceToken);
      expect(payload.user.id).toBe(actor.id);
      const current = { ...actor, token };
      expect(
        (await json(await request('/api/auth/get-session', current))).user.id,
      ).toBe(actor.id);
      expect(
        await (await request('/api/auth/get-session', actor)).json(),
      ).toBeNull();
      await json(await request('/api/auth/sign-out', current, 'POST', {}));
      expect(
        await (await request('/api/auth/get-session', current)).json(),
      ).toBeNull();
    },
  );
  it('密码错误不建会话，秘密不进入错误响应', async () => {
    const actor = await seed();
    const before = await rows('session');
    const response = await login(actor, actor.deviceToken, 'wrong-secret');
    expect(response.status).toBe(401);
    expect(response.headers.get('set-auth-token')).toBeNull();
    expect(await rows('session')).toEqual(before);
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 免费允许第二台，拒绝第三台及他人设备秘密',
    async (role) => {
      const actor = await seed(role);
      const other = await seed();
      const second = await login(actor, '');
      await json(second);
      const secondToken = required(second.headers.get('set-auth-token'));
      const before = await rows('session');
      const rejected = await login(actor, '');
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual({
        code: 'DEVICE_LIMIT_REACHED',
        message: '当前账号最多同时登录 2 台设备，请先退出已有设备。',
      });
      for (const header of ['set-auth-token', 'set-device-token', 'set-cookie'])
        expect(rejected.headers.get(header)).toBeNull();
      expect((await login(actor, other.deviceToken)).status).toBe(403);
      expect(await rows('session')).toEqual(before);
      for (const current of [actor, { ...actor, token: secondToken }]) {
        expect(
          (await json(await request('/api/v1/account/devices', current))).data
            .devices,
        ).toHaveLength(2);
      }
    },
  );
  it('免费账号并发争取最后一个名额只成功一台，原设备继续有效', async () => {
    const actor = await seed();
    const results = await Promise.all([login(actor, ''), login(actor, '')]);
    expect(results.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    expect(await rows('session')).toHaveLength(2);
    expect(await rows('login_device')).toHaveLength(2);
    expect(
      (await json(await request('/api/v1/account/devices', actor))).data
        .devices,
    ).toHaveLength(2);
  });
  it('免费账号退出一台后可在新安装登录，剩余设备不受影响', async () => {
    const actor = await seed();
    const second = await login(actor, '');
    await json(second);
    const secondActor = {
      ...actor,
      token: required(second.headers.get('set-auth-token')),
    };
    const devices = (
      await json(await request('/api/v1/account/devices', actor))
    ).data.devices;
    const current = required(
      devices.find((device: { isCurrent: boolean }) => device.isCurrent),
    );
    await json(
      await request(`/api/v1/account/devices/${current.id}`, actor, 'DELETE'),
    );
    await json(await login(actor, ''));
    expect((await request('/api/v1/account/devices', actor)).status).toBe(401);
    expect(
      (await json(await request('/api/v1/account/devices', secondActor))).data
        .devices,
    ).toHaveLength(2);
  });
  it.each(['pro'] as const)(
    '%s 允许超过两台，本人会话和设备退出正常',
    async (plan) => {
      const actor = await seed('user', { plan });
      for (let index = 0; index < 2; index++) {
        const signed = await json(await login(actor, ''));
        expect(signed.token).toBeTruthy();
      }
      const deviceList = (
        await json(await request('/api/v1/account/devices', actor))
      ).data.devices;
      expect(deviceList).toHaveLength(3);
      const other = deviceList.find(
        (d: { isCurrent: boolean }) => !d.isCurrent,
      );
      await json(
        await request(`/api/v1/account/devices/${other?.id}`, actor, 'DELETE'),
      );
      expect(
        (await json(await request('/api/v1/account/devices', actor))).data
          .devices,
      ).toHaveLength(2);
      expect(
        (await json(await request('/api/v1/account/sessions', actor))).data
          .sessions,
      ).toHaveLength(2);
    },
  );
  it.each([tursoAccess])(
    '%s 独立复核到期设备，拒绝请求也提交清退和审计',
    async (path) => {
      const actor = await seed('user', { plan: 'pro' });
      let recent = actor;
      for (let i = 0; i < 2; i++) {
        const response = await login(actor, '');
        await json(response);
        recent = {
          ...actor,
          token: required(response.headers.get('set-auth-token')),
        };
      }
      await store.transaction((tx) =>
        tx
          .update(tables.membership)
          .set({ expiresAt: new Date(Date.now() - 1000) })
          .where(eq(tables.membership.userId, actor.id)),
      );
      expect((await request(path, actor)).status).toBe(401);
      expect(
        await store.transaction((tx) =>
          tx
            .select()
            .from(tables.session)
            .where(eq(tables.session.id, actor.sessionId)),
        ),
      ).toEqual([]);
      expect(
        (
          await store.transaction((tx) => tx.select().from(tables.auditEvent))
        ).some((event) => event.eventType === 'session.device_policy_enforced'),
      ).toBe(true);
      expect((await request(tursoAccess, recent)).status).toBe(200);
      expect((await request(tursoAccess, actor)).status).toBe(401);
    },
  );
  it('Max 保持两台，Pro 到期保留最近两台且续费不恢复已撤销会话', async () => {
    const max = await seed('user', { plan: 'max' });
    await json(await login(max, ''));
    expect((await login(max, '')).status).toBe(409);
    const pro = await seed('user', { plan: 'pro' });
    const recentDevices = [];
    for (let index = 0; index < 2; index++) {
      const response = await login(pro, '');
      await json(response);
      recentDevices.push({
        ...pro,
        token: required(response.headers.get('set-auth-token')),
        deviceToken: required(response.headers.get('set-device-token')),
      });
    }
    await store.transaction(async (tx) => {
      await tx
        .update(tables.membership)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(tables.membership.userId, pro.id));
    });
    expect((await request('/api/v1/account/devices', pro)).status).toBe(401);
    for (const recent of recentDevices) {
      expect(
        (await json(await request('/api/v1/account/devices', recent))).data
          .devices,
      ).toHaveLength(2);
      expect((await login(recent)).status).toBe(200);
    }
    expect((await login(pro)).status).toBe(409);
    await store.transaction((tx) =>
      tx
        .update(tables.membership)
        .set({ expiresAt: new Date(Date.now() + 86400000) })
        .where(eq(tables.membership.userId, pro.id)),
    );
    expect((await request('/api/v1/account/devices', pro)).status).toBe(401);
    expect((await login(pro)).status).toBe(200);
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 改密码保留当前原 Bearer、撤销其他设备会话',
    async (role) => {
      const actor = await seed(role, { plan: 'pro' });
      const other = await login(actor, '');
      await json(other);
      await json(
        await request('/api/v1/account/password', actor, 'PATCH', {
          currentPassword: password,
          newPassword: nextPassword,
        }),
      );
      expect(
        (await json(await request('/api/v1/account/sessions', actor))).data
          .sessions,
      ).toHaveLength(1);
      expect((await login(actor, actor.deviceToken, password)).status).toBe(
        401,
      );
      expect((await login(actor, actor.deviceToken, nextPassword)).status).toBe(
        200,
      );
    },
  );
  it('更换邮箱申请／确认保留当前会话并撤销其他会话', async () => {
    const actor = await seed('user', { plan: 'pro' });
    await json(await login(actor, ''));
    const newEmail = 'changed@example.test';
    await json(
      await request('/api/v1/account/email-change/request', actor, 'POST', {
        newEmail,
      }),
    );
    const otp = required(
      vi.mocked(smtp.sendEmailChangeCode).mock.calls.at(-1),
    )[1];
    await json(
      await request('/api/v1/account/email-change/confirm', actor, 'POST', {
        newEmail,
        otp,
      }),
    );
    const current = await json(await request('/api/auth/get-session', actor));
    expect(current.user.email).toBe(newEmail);
    expect(await rows('session')).toHaveLength(1);
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 找回密码确认全部退出且不自动登录',
    async (role) => {
      const actor = await seed(role);
      await json(
        await request(
          '/api/v1/auth/password-reset/request',
          undefined,
          'POST',
          { email: actor.email },
        ),
      );
      const otp = required(
        vi.mocked(smtp.sendPasswordResetCode).mock.calls.at(-1),
      )[1];
      const response = await request(
        '/api/v1/auth/password-reset/confirm',
        undefined,
        'POST',
        { email: actor.email, otp, password: nextPassword },
      );
      await json(response);
      expect(response.headers.get('set-auth-token')).toBeNull();
      expect(await rows('session')).toHaveLength(0);
      expect((await login(actor, actor.deviceToken, nextPassword)).status).toBe(
        200,
      );
    },
  );
  it('找回密码五次错误持久耗尽，正确码不能绕过', async () => {
    const actor = await seed();
    await json(
      await request('/api/v1/auth/password-reset/request', undefined, 'POST', {
        email: actor.email,
      }),
    );
    const otp = required(
      vi.mocked(smtp.sendPasswordResetCode).mock.calls.at(-1),
    )[1];
    for (let i = 0; i < 5; i++) {
      const r = await request(
        '/api/v1/auth/password-reset/confirm',
        undefined,
        'POST',
        {
          email: actor.email,
          otp: otp === '000000' ? '111111' : '000000',
          password: nextPassword,
        },
      );
      expect(r.status).toBe(i === 4 ? 403 : 400);
    }
    expect(
      (
        await request(
          '/api/v1/auth/password-reset/confirm',
          undefined,
          'POST',
          { email: actor.email, otp, password: nextPassword },
        )
      ).status,
    ).toBe(403);
    expect(await rows('session')).toHaveLength(1);
  });
  it('首个超管并发初始化只成功一次，失败不留普通账号', async () => {
    const results = await Promise.allSettled([
      initializeSuperAdmin(store, { email: 'first@example.test', password }),
      initializeSuperAdmin(store, { email: 'second@example.test', password }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await rows('user')).toHaveLength(1);
    expect(await rows('session')).toHaveLength(0);
  });
});

describe('SQLite 全量 HTTP：后台与会员', () => {
  it('超管域名增删、管理员只管理普通用户、角色变更即时生效', async () => {
    const root = await seed('super_admin'),
      admin = await seed('admin'),
      target = await seed();
    await json(
      await request('/api/admin/v1/blocked-email-domains', root, 'POST', {
        domain: ' Example.TEST ',
      }),
      201,
    );
    expect(
      (
        await request('/api/admin/v1/blocked-email-domains', admin, 'POST', {
          domain: 'x.test',
        })
      ).status,
    ).toBe(403);
    await json(
      await request(
        '/api/admin/v1/blocked-email-domains/example.test',
        root,
        'DELETE',
      ),
    );
    await json(
      await request(`/api/admin/v1/users/${target.id}/role`, root, 'PATCH', {
        role: 'admin',
      }),
    );
    expect(
      (await request(`/api/admin/v1/users/${target.id}`, admin)).status,
    ).toBe(403);
    await json(
      await request(`/api/admin/v1/users/${target.id}/role`, root, 'PATCH', {
        role: 'user',
      }),
    );
    expect(
      (await request(`/api/admin/v1/users/${target.id}`, admin)).status,
    ).toBe(200);
  });
  it('用户组合筛选和字面量通配符查询按权限限定', async () => {
    const root = await seed('super_admin'),
      admin = await seed('admin'),
      target = await seed();
    await store.transaction(async (tx) => {
      await tx
        .update(tables.user)
        .set({ name: 'literal_%name' })
        .where(eq(tables.user.id, target.id));
    });
    const result = await json(
      await request(
        `/api/admin/v1/users?keyword=${encodeURIComponent('_%')}`,
        root,
      ),
    );
    expect(result.data.users.map((u: { id: string }) => u.id)).toEqual([
      target.id,
    ]);
    const ordinary = await json(await request('/api/admin/v1/users', admin));
    expect(ordinary.data.users.map((u: { id: string }) => u.id)).toEqual([
      target.id,
    ]);
    expect(
      (await request(`/api/admin/v1/users/${root.id}`, admin)).status,
    ).toBe(403);
  });
  it('Unicode 关键词大小写和字面通配符筛选保持一致', async () => {
    const admin = await seed('admin'),
      actor = await seed();
    await store.transaction(async (tx) => {
      await tx
        .update(tables.user)
        .set({ name: 'ÉCOLE_测试%' })
        .where(eq(tables.user.id, actor.id));
    });
    for (const keyword of ['école', '_测试%']) {
      const result = await json(
        await request(
          `/api/admin/v1/users?keyword=${encodeURIComponent(keyword)}`,
          admin,
        ),
      );
      expect(result.data.users.map((u) => u.id)).toEqual([actor.id]);
    }
  });
  it('停用撤销会话、恢复不复活会话，管理员不能停用自己／超管', async () => {
    const root = await seed('super_admin'),
      admin = await seed('admin'),
      target = await seed();
    await json(
      await request(`/api/admin/v1/users/${target.id}/status`, admin, 'PATCH', {
        banned: true,
        reason: '测试停用',
      }),
    );
    expect((await request('/api/v1/account/sessions', target)).status).toBe(
      401,
    );
    expect((await login(target)).status).toBe(403);
    await json(
      await request(`/api/admin/v1/users/${target.id}/status`, admin, 'PATCH', {
        banned: false,
      }),
    );
    expect((await request('/api/v1/account/sessions', target)).status).toBe(
      401,
    );
    expect((await login(target)).status).toBe(200);
    for (const id of [admin.id, root.id])
      expect(
        (
          await request(`/api/admin/v1/users/${id}/status`, admin, 'PATCH', {
            banned: true,
            reason: '越权',
          })
        ).status,
      ).toBe(403);
  });
  it('后台会话列表、单条撤销及清空不能操作超管', async () => {
    const admin = await seed('admin'),
      target = await seed('user', { plan: 'pro' }),
      root = await seed('super_admin');
    await json(await login(target, ''));
    const sessions = (
      await json(
        await request(`/api/admin/v1/users/${target.id}/sessions`, admin),
      )
    ).data.sessions;
    expect(sessions).toHaveLength(2);
    await json(
      await request(
        `/api/admin/v1/users/${target.id}/sessions/${sessions[0]?.id}`,
        admin,
        'DELETE',
      ),
    );
    await json(
      await request(
        `/api/admin/v1/users/${target.id}/sessions`,
        admin,
        'DELETE',
      ),
    );
    expect(
      (
        await json(
          await request(`/api/admin/v1/users/${target.id}/sessions`, admin),
        )
      ).data.sessions,
    ).toHaveLength(0);
    expect(
      (await request(`/api/admin/v1/users/${root.id}/sessions`, admin)).status,
    ).toBe(403);
  });
  it.each(['pro'] as const)(
    '%s 造码、本人核销、重试幂等、权限隔离',
    async (plan) => {
      const root = await seed('super_admin'),
        target = await seed(),
        other = await seed(),
        admin = await seed('admin');
      const created = await code(root, plan);
      await json(
        await request('/api/v1/account/memberships/redeem', target, 'POST', {
          code: created.code,
        }),
      );
      const before = await rows('membership');
      await json(
        await request('/api/v1/account/memberships/redeem', target, 'POST', {
          code: created.code,
        }),
      );
      expect(await rows('membership')).toEqual(before);
      expect(
        (
          await request('/api/v1/account/memberships/redeem', other, 'POST', {
            code: created.code,
          })
        ).status,
      ).toBe(409);
      const list = await json(
        await request('/api/admin/v1/redemption-codes', root),
      );
      expect(JSON.stringify(list)).not.toContain(created.code);
      expect(
        (await request('/api/admin/v1/redemption-codes', admin)).status,
      ).toBe(403);
      expect(
        (await request(`/api/admin/v1/users/${target.id}/memberships`, admin))
          .status,
      ).toBe(200);
      expect(
        (await request(`/api/admin/v1/users/${root.id}/memberships`, admin))
          .status,
      ).toBe(403);
    },
  );
  it('Pro连续核销按原期限叠加，只保留一个会员方案', async () => {
    const root = await seed('super_admin'),
      target = await seed();
    for (const plan of ['pro', 'pro'] as const) {
      const c = await code(root, plan);
      await json(
        await request('/api/v1/account/memberships/redeem', target, 'POST', {
          code: c.code,
        }),
      );
    }
    const saved = await rows('membership');
    expect(saved).toHaveLength(1);
    const profile = (
      await json(await request('/api/v1/account/memberships', target))
    ).data;
    expect(profile.memberships).toHaveLength(2);
    expect(profile).not.toHaveProperty('giftedPoints');
    const pro = await store.transaction((tx) =>
      tx
        .select()
        .from(tables.membership)
        .where(eq(tables.membership.plan, 'pro')),
    );
    expect(
      required(required(pro[0]).expiresAt).getTime() - Date.now(),
    ).toBeGreaterThan(3.99 * 86400000);
  });
  it.each(['max', 'lifetime'] as const)(
    '历史%s不提供会员权益，旧码不可查询或核销',
    async (plan) => {
      const root = await seed('super_admin');
      const target = await seed('user', { plan });
      const generated = await code(root);
      await store.transaction(async (tx) => {
        await tx
          .update(tables.redemptionCode)
          .set({
            plan,
            durationDays: plan === 'max' ? 2 : null,
            giftPoints: plan === 'lifetime' ? 100 : null,
          })
          .where(eq(tables.redemptionCode.id, generated.id));
      });
      const profile = (
        await json(await request('/api/v1/account/memberships', target))
      ).data;
      expect(profile).toEqual({
        userId: target.id,
        memberships: [
          { plan: 'pro', active: false, expiresAt: null },
          { plan: 'pro_plus', active: false, expiresAt: null },
        ],
      });
      await json(await login(target, ''));
      expect((await login(target, '')).status).toBe(409);
      expect(
        (await json(await request('/api/admin/v1/redemption-codes', root))).data
          .total,
      ).toBe(0);
      expect(
        (await request(`/api/admin/v1/redemption-codes/${generated.id}`, root))
          .status,
      ).toBe(404);
      expect(
        (
          await request(
            `/api/admin/v1/redemption-codes/${generated.id}/status`,
            root,
            'PATCH',
            { disabled: true, reason: '旧方案' },
          )
        ).status,
      ).toBe(404);
      const before = await rows('redemption_code');
      expect(
        (
          await request('/api/v1/account/memberships/redeem', target, 'POST', {
            code: generated.code,
          })
        ).status,
      ).toBe(409);
      expect(await rows('redemption_code')).toEqual(before);
      expect(
        (
          await request('/api/admin/v1/redemption-codes', root, 'POST', {
            plan,
            ...(plan === 'max' ? { durationDays: 30 } : { giftPoints: 100 }),
          })
        ).status,
      ).toBe(422);
      expect(
        (await request(`/api/admin/v1/redemption-codes?plan=${plan}`, root))
          .status,
      ).toBe(422);
    },
  );
  it('到期Pro续期从当前时间计算，无赠点和旧方案响应', async () => {
    const root = await seed('super_admin');
    const target = await seed('user', { plan: 'pro' });
    await store.transaction(async (tx) => {
      await tx
        .update(tables.membership)
        .set({ expiresAt: new Date(Date.now() - 10 * 86400000) })
        .where(eq(tables.membership.userId, target.id));
    });
    const expired = (
      await json(await request('/api/v1/account/memberships', target))
    ).data;
    const expiredPro = required(expired.memberships[0]);
    expect(expiredPro.active).toBe(false);
    expect(expiredPro.expiresAt).not.toBeNull();
    const generated = await code(root);
    const start = Date.now();
    const renewed = (
      await json(
        await request('/api/v1/account/memberships/redeem', target, 'POST', {
          code: generated.code,
        }),
      )
    ).data;
    expect(renewed.memberships).toHaveLength(2);
    const renewedPro = required(renewed.memberships[0]);
    expect(renewedPro.active).toBe(true);
    expect(Date.parse(required(renewedPro.expiresAt))).toBeGreaterThanOrEqual(
      start + 2 * 86400000,
    );
    expect(Date.parse(required(renewedPro.expiresAt))).toBeLessThanOrEqual(
      Date.now() + 2 * 86400000,
    );
    expect(renewed).not.toHaveProperty('giftedPoints');
    const metadata = (
      await json(
        await request(`/api/admin/v1/redemption-codes/${generated.id}`, root),
      )
    ).data;
    expect(metadata).not.toHaveProperty('giftPoints');
  });
  it('停用和过期兑换码不能核销，两个账号竞争只一个成功', async () => {
    const root = await seed('super_admin'),
      a = await seed(),
      b = await seed();
    const disabled = await code(root);
    await json(
      await request(
        `/api/admin/v1/redemption-codes/${disabled.id}/status`,
        root,
        'PATCH',
        { disabled: true, reason: '测试' },
      ),
    );
    expect(
      (
        await request('/api/v1/account/memberships/redeem', a, 'POST', {
          code: disabled.code,
        })
      ).status,
    ).toBe(409);
    const racing = await code(root);
    const results = await Promise.all(
      [a, b].map((actor) =>
        request('/api/v1/account/memberships/redeem', actor, 'POST', {
          code: racing.code,
        }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
  it('兑换审计失败整笔回滚，可重试原码', async () => {
    const root = await seed('super_admin'),
      actor = await seed();
    const c = await code(root);
    const before = await rows('redemption_code');
    await store.transaction(async (tx) => {
      await tx.run(
        sql`create trigger fail_all_audit before insert on audit_event begin select raise(abort, 'private failure'); end`,
      );
    });
    const result = await request(
      '/api/v1/account/memberships/redeem',
      actor,
      'POST',
      { code: c.code },
    );
    expect(result.status).toBe(500);
    expect(await rows('membership')).toHaveLength(0);
    expect(await rows('redemption_code')).toEqual(before);
    await store.transaction(async (tx) => {
      await tx.run(sql`drop trigger fail_all_audit`);
    });
    await json(
      await request('/api/v1/account/memberships/redeem', actor, 'POST', {
        code: c.code,
      }),
    );
  });
});

describe('SQLite 全量 HTTP：同步与审计', () => {
  it('初始版本、并发发布、重开后的持久版本和超前比较', async () => {
    const actor = await seed();
    expect(
      (await json(await request('/api/v1/account/sync-notifications', actor)))
        .data,
    ).toEqual({ version: '0', changedAt: null, hasChanges: false });
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        request('/api/v1/account/sync-notifications', actor, 'POST'),
      ),
    );
    const versions = await Promise.all(
      results.map(async (r) => (await json(r)).data.version),
    );
    expect(new Set(versions).size).toBe(8);
    await store.close();
    store = await openSqliteStore(join(directory, 'api.sqlite'));
    vi.mocked(db.transaction).mockImplementation(store.transaction);
    expect(
      (
        await json(
          await request(
            '/api/v1/account/sync-notifications?afterVersion=8',
            actor,
          ),
        )
      ).data.hasChanges,
    ).toBe(false);
    expect(
      (
        await request(
          '/api/v1/account/sync-notifications?afterVersion=9',
          actor,
        )
      ).status,
    ).toBe(409);
  });
  it('版本跨过 JS 安全整数仍精确，int64 上限失败原子保留', async () => {
    const actor = await seed();
    await store.transaction(async (tx) => {
      await tx
        .insert(tables.syncNotificationState)
        .values({ userId: actor.id, version: 9007199254740991n });
    });
    expect(
      (
        await json(
          await request('/api/v1/account/sync-notifications', actor, 'POST'),
        )
      ).data.version,
    ).toBe('9007199254740992');
    await store.transaction(async (tx) => {
      await tx
        .update(tables.syncNotificationState)
        .set({ version: SYNC_NOTIFICATION_MAX_VERSION })
        .where(eq(tables.syncNotificationState.userId, actor.id));
    });
    expect(
      (await request('/api/v1/account/sync-notifications', actor, 'POST'))
        .status,
    ).toBe(500);
    expect(
      (await json(await request('/api/v1/account/sync-notifications', actor)))
        .data.version,
    ).toBe(SYNC_NOTIFICATION_MAX_VERSION.toString());
  });
  it.each(['0', '01', '-1', '1.5', '9223372036854775808', '1\0'])(
    '数据库拒绝非法通知版本 %s',
    async (version) => {
      const actor = await seed();
      await expect(
        store.transaction(async (tx) => {
          await tx.run(
            sql`insert into sync_notification_state(user_id,version) values(${actor.id},${version})`,
          );
        }),
      ).rejects.toBeDefined();
      expect(await rows('sync_notification_state')).toHaveLength(0);
    },
  );
  it('审计微秒游标无遗漏、时间过滤、普通管理员拒绝', async () => {
    const root = await seed('super_admin'),
      admin = await seed('admin');
    await store.transaction(async (tx) => {
      for (const time of [
        '2026-12-01T00:00:00.000001Z',
        '2026-12-01T00:00:00.000002Z',
        '2026-12-01T00:00:00.000003Z',
      ])
        await tx.insert(tables.auditEvent).values({
          actorUserId: root.id,
          eventType: 'test.cursor',
          target: root.id,
          outcome: 'success',
          createdAt: time,
        });
    });
    const first = (
      await json(
        await request(
          '/api/admin/v1/audit-events?eventType=test.cursor&limit=2',
          root,
        ),
      )
    ).data;
    expect(first.events.map((e: { createdAt: string }) => e.createdAt)).toEqual(
      ['2026-12-01T00:00:00.000003Z', '2026-12-01T00:00:00.000002Z'],
    );
    const second = (
      await json(
        await request(
          `/api/admin/v1/audit-events?eventType=test.cursor&limit=2&cursor=${first.nextCursor}`,
          root,
        ),
      )
    ).data;
    expect(second.events).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect((await request('/api/admin/v1/audit-events', admin)).status).toBe(
      403,
    );
    const filtered = await json(
      await request(
        '/api/admin/v1/audit-events?eventType=test.cursor&createdTo=2026-12-01T00:00:00.000Z',
        root,
      ),
    );
    expect(filtered.data.events).toHaveLength(0);
  });
  it('SSE 初始状态、提交后通知、另一账号隔离与撤销后拒绝重连', async () => {
    const actor = await seed(),
      other = await seed();
    const abort = new AbortController();
    const opened = await hub.open({
      authorization: `Bearer ${actor.token}`,
      signal: abort.signal,
    });
    expect(opened.status).toBe('opened');
    if (opened.status !== 'opened') throw new Error('连接失败');
    const reader = opened.stream.getReader();
    expect((await reader.read()).value).toMatchObject({
      event: 'sync-notification',
      data: { data: { version: '0' } },
    });
    await json(
      await request('/api/v1/account/sync-notifications', other, 'POST'),
    );
    await json(
      await request('/api/v1/account/sync-notifications', actor, 'POST'),
    );
    expect((await reader.read()).value).toMatchObject({
      event: 'sync-notification',
      data: { data: { version: '1' } },
    });
    abort.abort();
    await reader.cancel();
    await json(await request('/api/auth/sign-out', actor, 'POST', {}));
    expect(
      (
        await hub.open({
          authorization: `Bearer ${actor.token}`,
          signal: new AbortController().signal,
        })
      ).status,
    ).toBe('unauthorized');
  });
});

describe('SQLite 关键写入故障与提交失败原子性', () => {
  const operations = [
    'domain-create',
    'domain-delete',
    'role-grant',
    'role-revoke',
    'ban',
    'restore',
    'session-one',
    'session-others',
    'device',
    'password',
    'email-request',
    'email-confirm',
    'reset-confirm',
    'code-create',
    'code-disable',
    'redeem',
  ] as const;
  async function prepare(operation: (typeof operations)[number]) {
    const root = await seed('super_admin');
    const target = await seed(operation === 'role-revoke' ? 'admin' : 'user', {
      plan: 'pro',
    });
    await json(await login(target, ''));
    if (operation === 'domain-delete')
      await store.transaction(async (tx) => {
        await tx
          .insert(tables.blockedEmailDomain)
          .values({ domain: 'failure.test' });
      });
    if (operation === 'restore')
      await json(
        await request(
          `/api/admin/v1/users/${target.id}/status`,
          root,
          'PATCH',
          { banned: true, reason: '测试' },
        ),
      );
    const targetEmail = 'fault@example.test';
    let otp = '';
    if (operation === 'email-confirm') {
      await json(
        await request('/api/v1/account/email-change/request', target, 'POST', {
          newEmail: targetEmail,
        }),
      );
      otp = required(vi.mocked(smtp.sendEmailChangeCode).mock.calls.at(-1))[1];
    }
    if (operation === 'reset-confirm') {
      await json(
        await request(
          '/api/v1/auth/password-reset/request',
          undefined,
          'POST',
          { email: target.email },
        ),
      );
      otp = required(
        vi.mocked(smtp.sendPasswordResetCode).mock.calls.at(-1),
      )[1];
    }
    const generated =
      operation === 'code-disable' || operation === 'redeem'
        ? await code(root)
        : undefined;
    const device = required(
      (await json(await request('/api/v1/account/devices', root))).data
        .devices[0],
    );
    switch (operation) {
      case 'domain-create':
        return () =>
          request('/api/admin/v1/blocked-email-domains', root, 'POST', {
            domain: 'failure.test',
          });
      case 'domain-delete':
        return () =>
          request(
            '/api/admin/v1/blocked-email-domains/failure.test',
            root,
            'DELETE',
          );
      case 'role-grant':
        return () =>
          request(`/api/admin/v1/users/${target.id}/role`, root, 'PATCH', {
            role: 'admin',
          });
      case 'role-revoke':
        return () =>
          request(`/api/admin/v1/users/${target.id}/role`, root, 'PATCH', {
            role: 'user',
          });
      case 'ban':
        return () =>
          request(`/api/admin/v1/users/${target.id}/status`, root, 'PATCH', {
            banned: true,
            reason: '测试',
          });
      case 'restore':
        return () =>
          request(`/api/admin/v1/users/${target.id}/status`, root, 'PATCH', {
            banned: false,
          });
      case 'session-one':
        return () =>
          request(
            `/api/v1/account/sessions/${target.sessionId}`,
            target,
            'DELETE',
          );
      case 'session-others':
        return () =>
          request('/api/v1/account/sessions/revoke-others', target, 'POST');
      case 'device':
        return () =>
          request(`/api/v1/account/devices/${device.id}`, root, 'DELETE');
      case 'password':
        return () =>
          request('/api/v1/account/password', target, 'PATCH', {
            currentPassword: password,
            newPassword: nextPassword,
          });
      case 'email-request':
        return () =>
          request('/api/v1/account/email-change/request', target, 'POST', {
            newEmail: targetEmail,
          });
      case 'email-confirm':
        return () =>
          request('/api/v1/account/email-change/confirm', target, 'POST', {
            newEmail: targetEmail,
            otp,
          });
      case 'reset-confirm':
        return () =>
          request('/api/v1/auth/password-reset/confirm', undefined, 'POST', {
            email: target.email,
            otp,
            password: nextPassword,
          });
      case 'code-create':
        return () =>
          request('/api/admin/v1/redemption-codes', root, 'POST', {
            plan: 'pro',
            durationDays: 30,
          });
      case 'code-disable':
        return () =>
          request(
            `/api/admin/v1/redemption-codes/${generated?.id}/status`,
            root,
            'PATCH',
            { disabled: true, reason: '故障测试' },
          );
      case 'redeem':
        return () =>
          request('/api/v1/account/memberships/redeem', target, 'POST', {
            code: generated?.code,
          });
    }
  }
  async function snapshot() {
    return store.transaction(async (tx) => {
      const result: Record<string, unknown> = {};
      for (const table of [
        'user',
        'account',
        'session',
        'verification',
        'blocked_email_domain',
        'login_device',
        'membership',
        'membership_point_grant',
        'redemption_code',
        'audit_event',
      ])
        result[table] = await tx.all(
          sql.raw(`select * from "${table}" order by rowid`),
        );
      return result;
    });
  }
  it.each(operations)(
    '%s 审计失败不提交任何业务更改，清除故障后可重试',
    async (operation) => {
      const invoke = await prepare(operation);
      const before = await snapshot();
      await store.transaction(async (tx) => {
        await tx.run(
          sql`create trigger fail_all_audit before insert on audit_event begin select raise(abort, 'private audit failure'); end`,
        );
      });
      const response = await invoke();
      expect(response.status, await response.clone().text()).toBe(500);
      expect(await response.text()).not.toContain('private audit failure');
      expect(response.headers.get('set-auth-token')).toBeNull();
      expect(await snapshot()).toEqual(before);
      await store.transaction(async (tx) => {
        await tx.run(sql`drop trigger fail_all_audit`);
      });
      expect((await invoke()).status).toBe(
        operation === 'domain-create' || operation === 'code-create'
          ? 201
          : 200,
      );
    },
  );
  it.each([
    'password',
    'email-confirm',
    'reset-confirm',
    'redeem',
    'role-grant',
  ] as const)('%s COMMIT 失败回滚凭据／OTP／权益／审计', async (operation) => {
    const invoke = await prepare(operation);
    const before = await snapshot();
    await store.transaction(async (tx) => {
      await tx.run(sql`create table deferred_parent(id integer primary key)`);
      await tx.run(
        sql`create table deferred_child(id integer references deferred_parent(id) deferrable initially deferred)`,
      );
      await tx.run(
        sql`create trigger fail_commit after insert on audit_event begin insert into deferred_child values(1); end`,
      );
    });
    const response = await invoke();
    expect(response.status).toBe(500);
    expect(response.headers.get('set-auth-token')).toBeNull();
    expect(await snapshot()).toEqual(before);
    await store.transaction(async (tx) => {
      await tx.run(sql`drop trigger fail_commit`);
    });
    expect((await invoke()).status).toBe(200);
  });
  it('找回密码发信失败没有验证码／间隔残留，也不撤销会话', async () => {
    const actor = await seed();
    const before = await snapshot();
    vi.mocked(smtp.sendPasswordResetCode).mockRejectedValueOnce(
      new Error('private smtp failure'),
    );
    expect(
      (
        await request(
          '/api/v1/auth/password-reset/request',
          undefined,
          'POST',
          { email: actor.email },
        )
      ).status,
    ).toBe(503);
    expect(await snapshot()).toEqual(before);
  });
  it('本人单条会话和设备不能删除他人目标', async () => {
    const actor = await seed(),
      other = await seed();
    const device = required(
      (await json(await request('/api/v1/account/devices', other))).data
        .devices[0],
    );
    expect(
      (
        await request(
          `/api/v1/account/sessions/${other.sessionId}`,
          actor,
          'DELETE',
        )
      ).status,
    ).toBe(404);
    expect(
      (await request(`/api/v1/account/devices/${device.id}`, actor, 'DELETE'))
        .status,
    ).toBe(404);
    expect(await rows('session')).toHaveLength(2);
  });
  it('停用／未验证账号与未知邮箱找回密码失败，不发信', async () => {
    const banned = await seed('user', { banned: true }),
      unverified = await seed();
    await store.transaction(async (tx) => {
      await tx
        .update(tables.user)
        .set({ emailVerified: false })
        .where(eq(tables.user.id, unverified.id));
    });
    for (const actor of [banned, unverified])
      expect(
        (
          await request(
            '/api/v1/auth/password-reset/request',
            undefined,
            'POST',
            { email: actor.email },
          )
        ).status,
      ).toBe(403);
    expect(
      (
        await request(
          '/api/v1/auth/password-reset/request',
          undefined,
          'POST',
          { email: 'missing@example.test' },
        )
      ).status,
    ).toBe(404);
    expect(smtp.sendPasswordResetCode).not.toHaveBeenCalled();
  });
});

describe('SQLite 并发与通知提交边界', () => {
  it('两个用户确认相同目标邮箱只允许一个成功，不覆盖另一账号', async () => {
    const a = await seed(),
      b = await seed();
    const target = 'racing-email@example.test';
    const proofs: string[] = [];
    for (const actor of [a, b]) {
      await json(
        await request('/api/v1/account/email-change/request', actor, 'POST', {
          newEmail: target,
        }),
      );
      proofs.push(
        required(vi.mocked(smtp.sendEmailChangeCode).mock.calls.at(-1))[1],
      );
    }
    const results = await Promise.all(
      [a, b].map((actor, index) =>
        request('/api/v1/account/email-change/confirm', actor, 'POST', {
          newEmail: target,
          otp: proofs[index],
        }),
      ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const owners = await store.transaction((tx) =>
      tx.select().from(tables.user).where(eq(tables.user.email, target)),
    );
    expect(owners).toHaveLength(1);
  });
  it('通知提交失败不发信号、不递增持久版本，清除故障后恢复', async () => {
    const actor = await seed();
    await json(
      await request('/api/v1/account/sync-notifications', actor, 'POST'),
    );
    const signal = vi.spyOn(streamRuntime, 'publishSyncSignal');
    await store.transaction(async (tx) => {
      await tx.run(sql`create table signal_parent(id integer primary key)`);
      await tx.run(
        sql`create table signal_child(id integer references signal_parent(id) deferrable initially deferred)`,
      );
      await tx.run(
        sql`create trigger fail_signal_commit after update on sync_notification_state begin insert into signal_child values(1); end`,
      );
    });
    expect(
      (await request('/api/v1/account/sync-notifications', actor, 'POST'))
        .status,
    ).toBe(500);
    expect(signal).not.toHaveBeenCalled();
    expect(
      (await json(await request('/api/v1/account/sync-notifications', actor)))
        .data.version,
    ).toBe('1');
    await store.transaction(async (tx) => {
      await tx.run(sql`drop trigger fail_signal_commit`);
    });
    expect(
      (
        await json(
          await request('/api/v1/account/sync-notifications', actor, 'POST'),
        )
      ).data.version,
    ).toBe('2');
    expect(signal).toHaveBeenCalledOnce();
  });
  it('真实 SSE 持续复核原 Bearer，撤销后发送终止事件', async () => {
    const actor = await seed();
    const result = await hub.open({
      authorization: `Bearer ${actor.token}`,
      signal: new AbortController().signal,
    });
    if (result.status !== 'opened') throw new Error('流未打开');
    const reader = result.stream.getReader();
    await reader.read();
    await json(await request('/api/auth/sign-out', actor, 'POST', {}));
    await hub.refresh();
    expect((await reader.read()).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    await reader.cancel();
  });
  it('关键词跨批次查询保持总数和分页，普通管理员仍看不到管理角色', async () => {
    const admin = await seed('admin');
    await store.transaction(async (tx) => {
      for (let index = 0; index < 280; index++)
        await tx.insert(tables.user).values({
          id: `keyword-${String(index).padStart(4, '0')}`,
          name: 'École',
          email: `keyword-${index}@example.test`,
          role: index === 279 ? 'super_admin' : 'user',
        });
    });
    const result = await json(
      await request(
        '/api/admin/v1/users?keyword=%C3%A9cole&limit=10&offset=275',
        admin,
      ),
    );
    expect(result.data.total).toBe(279);
    expect(result.data.users.map((u) => u.id)).toEqual([
      'keyword-0275',
      'keyword-0276',
      'keyword-0277',
      'keyword-0278',
    ]);
  });
});

describe('旧内容接口已退役', () => {
  it('有会话也不能通过旧接口读写内容', async () => {
    const actor = await seed('user');
    for (const [method, path] of [
      ['GET', 'snapshot'],
      ['GET', 'changes?afterVersion=0'],
      ['GET', 'folders'],
      ['GET', 'entries'],
      ['POST', 'mutations'],
    ] as const) {
      expect(
        (await request(`/api/v1/account/library/${path}`, actor, method))
          .status,
      ).toBe(404);
    }
  });
});
