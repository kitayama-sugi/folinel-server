import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import { clearSyncHistory } from '../src/maintenance/clear-sync-history';
import { cleanLibraryOwner } from '../src/maintenance/storage';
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
  it.each(['/api/v1/account/library/changes?afterVersion=0', tursoAccess])(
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
      expect(
        (
          await request(
            '/api/v1/account/library/changes?afterVersion=0',
            recent,
          )
        ).status,
      ).toBe(200);
      expect(
        (await request('/api/v1/account/library/folders', actor)).status,
      ).toBe(401);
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

describe('本人内容库文件夹', () => {
  const path = '/api/v1/account/library/folders';
  it('免费两台设备共享创建、在线通知及断线改名后的快照', async () => {
    const phone = await seed();
    const signed = await login(phone, '');
    expect(signed.status).toBe(200);
    const desktop = {
      ...phone,
      token: required(signed.headers.get('set-auth-token')),
    };
    const connect = async () => {
      const connected = await hub.open({
        authorization: `Bearer ${desktop.token}`,
        signal: new AbortController().signal,
      });
      if (connected.status !== 'opened') throw new Error('测试设备未连接');
      return connected.stream.getReader();
    };
    const reader = await connect();
    expect((await reader.read()).value).toMatchObject({
      data: { data: { version: '0' } },
    });
    const id = randomUUID();
    const created = await request(path, phone, 'POST', { id, name: ' 待读 ' });
    expect(created.status).toBe(200);
    expect((await reader.read()).value).toMatchObject({
      data: { data: { version: '1' } },
    });
    await reader.cancel();
    const snapshot = () => request(path, desktop).then((r) => r.json());
    expect(await snapshot()).toMatchObject({
      data: {
        version: '1',
        folders: [{ id, parentId: null, name: '待读', version: '1' }],
      },
    });
    const rename = (name: string) =>
      request(`${path}/${id}`, phone, 'PATCH', { name, baseVersion: '1' });
    expect((await rename('本周')).status).toBe(200);
    expect((await rename('本周')).status).toBe(200);
    expect((await rename('过时')).status).toBe(409);
    const again = await connect();
    expect((await again.read()).value).toMatchObject({
      data: { data: { version: '2' } },
    });
    await again.cancel();
    expect(await snapshot()).toMatchObject({
      data: { version: '2', folders: [{ id, name: '本周', version: '2' }] },
    });
  });
  it('归属、父级、规范名称、重试和写入验证', async () => {
    const owner = await seed(),
      other = await seed();
    const id = randomUUID();
    const create = (
      actor: Actor,
      name: string,
      key: string = randomUUID(),
      parentId?: string,
    ) => request(path, actor, 'POST', { id: key, name, parentId });
    expect((await request(path)).status).toBe(401);
    expect((await create(owner, ' Äpfel ', id)).status).toBe(200);
    expect((await create(owner, 'Äpfel', id)).status).toBe(200);
    expect((await create(owner, 'äpfel')).status).toBe(409);
    expect((await create(owner, '其它', id)).status).toBe(409);
    expect((await create(owner, 'Äpfel', randomUUID(), id)).status).toBe(200);
    expect((await create(owner, 'Äpfel', randomUUID(), id)).status).toBe(409);
    expect((await create(other, '子级', randomUUID(), id)).status).toBe(404);
    expect(
      (
        await request(`${path}/${id}`, other, 'PATCH', {
          name: '改名',
          baseVersion: '1',
        })
      ).status,
    ).toBe(404);
    expect(await (await request(path, other)).json()).toEqual({
      data: { version: '0', folders: [] },
    });
    expect((await create(other, 'Äpfel', id)).status).toBe(200);
    expect((await create(owner, '   ')).status).toBe(422);
    expect((await create(owner, '含\u0000字符')).status).toBe(422);
    expect((await create(owner, '无效', 'invalid')).status).toBe(422);
    expect(
      (
        await request(`${path}/${id}`, owner, 'PATCH', {
          name: '覆盖',
          baseVersion: '01',
        })
      ).status,
    ).toBe(422);
    expect(await (await request(path, owner)).json()).toMatchObject({
      data: { version: '2' },
    });
  });
  it('通知状态写入失败时文件夹与版本一起回滚，重试成功', async () => {
    const owner = await seed();
    await store.transaction((tx) =>
      tx.run(
        sql`create trigger fail_folder before insert on sync_notification_state begin select raise(abort,'test'); end`,
      ),
    );
    const signal = vi.spyOn(streamRuntime, 'publishSyncSignal');
    const body = { id: randomUUID(), name: '隔离测试' };
    expect((await request(path, owner, 'POST', body)).status).toBe(500);
    expect(signal).not.toHaveBeenCalled();
    expect(await (await request(path, owner)).json()).toEqual({
      data: { version: '0', folders: [] },
    });
    await store.transaction((tx) => tx.run(sql`drop trigger fail_folder`));
    expect((await request(path, owner, 'POST', body)).status).toBe(200);
    expect(signal).toHaveBeenCalledTimes(1);
  });
});

describe('内容库增量同步', () => {
  const root = '/api/v1/account/library';
  const sample = (id: string) => ({
    type: 'entry.save',
    id,
    title: '阅读',
    summary: '测试',
    author: '作者',
    coverUrl: null,
    markdown: '正文',
    plainText: '正文',
    result: {
      schemaVersion: 1,
      platformId: 'web',
      sourceVersion: '1',
      canonicalUrl: 'https://example.test/a',
      resolvedUrl: 'https://example.test/a',
      inputUrl: 'https://example.test/a',
      kind: 'article',
      title: '阅读',
      text: '正文',
    },
  });
  const clients = new Map<
    string,
    { id: string; sequence: number; operations: Map<string, string> }
  >();
  const send = (
    actor: Actor,
    change: unknown,
    operationId: string = randomUUID(),
  ) => {
    let client = clients.get(actor.token);
    if (!client) {
      client = { id: randomUUID(), sequence: 0, operations: new Map() };
      clients.set(actor.token, client);
    }
    const sequence =
      client.operations.get(operationId) ?? String(++client.sequence);
    client.operations.set(operationId, sequence);
    return request(`${root}/mutations`, actor, 'POST', {
      operationId,
      client: { id: client.id, sequence },
      change,
    });
  };
  it('串行客户端只保留一条回执，最后重试幂等，迟到旧操作不能复活删除对象', async () => {
    const actor = await seed(),
      id = randomUUID(),
      clientId = randomUUID();
    const first = {
      operationId: randomUUID(),
      client: { id: clientId, sequence: '1' },
      change: { type: 'tag.create', id, name: '最初' },
    };
    expect(
      (await request(`${root}/mutations`, actor, 'POST', first)).status,
    ).toBe(200);
    const last = {
      operationId: randomUUID(),
      client: { id: clientId, sequence: '9007199254740993' },
      change: { type: 'tag.delete', id, baseVersion: '1' },
    };
    const response = await request(`${root}/mutations`, actor, 'POST', last);
    expect(response.status).toBe(200);
    expect(
      await (await request(`${root}/mutations`, actor, 'POST', last)).json(),
    ).toEqual(await response.json());
    expect(
      await (await request(`${root}/mutations`, actor, 'POST', first)).json(),
    ).toMatchObject({ error: { code: 'LIBRARY_OPERATION_EXPIRED' } });
    expect((await request(`${root}/tags/${id}`, actor)).status).toBe(404);
    expect(
      await store.transaction((tx) =>
        tx.select().from(tables.libraryUploadState),
      ),
    ).toHaveLength(1);
    expect(
      await store.transaction((tx) => tx.select().from(tables.libraryReceipt)),
    ).toHaveLength(0);
    expect(
      (
        await request(`${root}/mutations`, actor, 'POST', {
          ...last,
          change: first.change,
        })
      ).status,
    ).toBe(409);
    const other = await seed();
    expect(
      (await request(`${root}/mutations`, other, 'POST', first)).status,
    ).toBe(200);
  });
  it('清理推进游标下界，过期客户端明确要求快照，删除仍体现在快照中', async () => {
    const actor = await seed(),
      id = randomUUID();
    await send(actor, { type: 'tag.create', id, name: 'a' });
    for (let i = 1; i <= 4; i++)
      await send(actor, {
        type: 'tag.rename',
        id,
        name: `a${i}`,
        baseVersion: String(i),
      });
    await send(actor, { type: 'tag.delete', id, baseVersion: '5' });
    expect(await cleanLibraryOwner(store, actor.id, 2)).toEqual({
      changes: 4,
      receipts: 0,
    });
    expect(
      (await request(`${root}/changes?afterVersion=0`, actor)).status,
    ).toBe(410);
    expect(
      await (await request(`${root}/changes?afterVersion=4`, actor)).json(),
    ).toMatchObject({
      data: {
        nextVersion: '6',
        changes: [{ version: '5' }, { version: '6', deleted: true }],
      },
    });
    expect(
      await (await request(`${root}/snapshot`, actor)).json(),
    ).toMatchObject({ data: { version: '6', items: [] } });
    expect(await cleanLibraryOwner(store, actor.id, 2)).toEqual({
      changes: 0,
      receipts: 0,
    });
  });
  it('立即拒绝旧协议，清理前后都不会重新执行旧请求', async () => {
    const actor = await seed(),
      id = randomUUID(),
      operationId = randomUUID();
    const change = { type: 'tag.create', id, name: '旧请求' };
    const digest = createHash('sha256')
      .update(JSON.stringify({ id, name: '旧请求', type: 'tag.create' }))
      .digest('hex');
    await store.transaction((tx) =>
      tx
        .insert(tables.libraryReceipt)
        .values({ userId: actor.id, operationId, digest, id, version: 1n }),
    );
    const requestBody = { operationId, change };
    const rejectedBefore = await request(
      `${root}/mutations`,
      actor,
      'POST',
      requestBody,
    );
    expect(rejectedBefore.status).toBe(409);
    expect(await rejectedBefore.json()).toMatchObject({
      error: { code: 'LIBRARY_PROTOCOL_REQUIRED' },
    });
    expect((await cleanLibraryOwner(store, actor.id)).receipts).toBe(1);
    const rejectedAfter = await request(
      `${root}/mutations`,
      actor,
      'POST',
      requestBody,
    );
    expect(rejectedAfter.status).toBe(409);
    expect(await rejectedAfter.json()).toMatchObject({
      error: { code: 'LIBRARY_PROTOCOL_REQUIRED' },
    });
    expect((await request(`${root}/tags/${id}`, actor)).status).toBe(404);
  });

  it('显式清空全部历史保留内容和新回执，旧游标失效且后续写入继续递增', async () => {
    const actor = await seed(),
      other = await seed(),
      id = randomUUID();
    await send(actor, { type: 'tag.create', id, name: '保留内容' });
    await send(other, {
      type: 'tag.create',
      id: randomUUID(),
      name: '另一个账号',
    });
    const before = await store.transaction((tx) =>
      tx.select().from(tables.libraryUploadState),
    );
    expect(await clearSyncHistory(store)).toMatchObject({
      applied: false,
      changes: 2,
    });
    expect(
      (await request(`${root}/changes?afterVersion=0`, actor)).status,
    ).toBe(200);
    await store.transaction((tx) =>
      tx.run(
        sql`create trigger fail_history_delete before delete on library_receipt begin select raise(abort,'test'); end`,
      ),
    );
    await store.transaction((tx) =>
      tx.insert(tables.libraryReceipt).values({
        userId: actor.id,
        operationId: randomUUID(),
        digest: 'a'.repeat(64),
        id,
        version: 1n,
      }),
    );
    await expect(clearSyncHistory(store, true)).rejects.toThrow();
    expect(
      (await request(`${root}/changes?afterVersion=0`, actor)).status,
    ).toBe(200);
    expect(
      await store.transaction((tx) => tx.select().from(tables.libraryChange)),
    ).toHaveLength(2);
    await store.transaction((tx) =>
      tx.run(sql`drop trigger fail_history_delete`),
    );
    expect(await clearSyncHistory(store, true)).toMatchObject({
      applied: true,
      changes: 2,
      receipts: 1,
    });
    for (const owner of [actor, other]) {
      const expired = await request(`${root}/changes?afterVersion=0`, owner);
      expect(expired.status).toBe(410);
      expect(await expired.json()).toMatchObject({
        error: { code: 'LIBRARY_CURSOR_EXPIRED' },
      });
      expect(
        await (await request(`${root}/snapshot`, owner)).json(),
      ).toMatchObject({ data: { version: '1', items: [{ resource: 'tag' }] } });
    }
    expect(
      await store.transaction((tx) =>
        tx.select().from(tables.libraryUploadState),
      ),
    ).toEqual(before);
    expect((await request(`${root}/tags/${id}`, actor)).status).toBe(200);
    expect(await clearSyncHistory(store, true)).toMatchObject({
      changes: 0,
      receipts: 0,
    });
    expect(
      (
        await send(actor, {
          type: 'tag.rename',
          id,
          baseVersion: '1',
          name: '继续同步',
        })
      ).status,
    ).toBe(200);
    expect(
      await (await request(`${root}/changes?afterVersion=1`, actor)).json(),
    ).toMatchObject({
      data: { nextVersion: '2', changes: [{ version: '2' }] },
    });
  });

  it('新设备从空快照开始，跨资源翻页读取本人详情并从快照版本追赶', async () => {
    const owner = await seed();
    const other = await seed('super_admin');
    const entry = randomUUID(),
      folder = randomUUID(),
      tag = randomUUID(),
      note = randomUUID();
    expect(await (await request(`${root}/snapshot`, owner)).json()).toEqual({
      data: { version: '0', items: [], nextCursor: null },
    });
    await json(
      await send(owner, {
        type: 'folder.create',
        id: folder,
        parentId: null,
        name: '待读',
      }),
    );
    await json(
      await send(owner, { type: 'tag.create', id: tag, name: '设备' }),
    );
    await json(await send(owner, sample(entry)));
    await json(
      await send(owner, {
        type: 'annotation.create',
        id: note,
        entryId: entry,
        quote: '文',
        anchors: [{ block: 0, start: 1, end: 2, text: '正文' }],
        hasHighlight: false,
        note: '想法',
        color: 'pink',
        style: 'underline',
      }),
    );
    await json(
      await send(owner, {
        type: 'position.save',
        id: entry,
        baseVersion: '0',
        position: {
          version: 1,
          block: 0,
          text: '正文',
          offset: 1,
          fraction: 0,
          viewportOffset: 0,
          progress: 1,
          atEnd: true,
        },
      }),
    );
    const first = await json(await request(`${root}/snapshot?limit=2`, owner));
    expect(first.data).toEqual({
      version: '5',
      items: [
        { resource: 'annotation', id: note, entryId: entry },
        { resource: 'entry', id: entry, entryId: null },
      ],
      nextCursor: `entry:${entry}`,
    });
    // 其他账号写入不影响本人翻页。
    await json(
      await send(other, { type: 'tag.create', id: randomUUID(), name: '其他' }),
    );
    const nextPage = (after: string) =>
      request(
        `${root}/snapshot?limit=2&version=${first.data.version}&after=${encodeURIComponent(after)}`,
        owner,
      );
    const second = await json(await nextPage(required(first.data.nextCursor)));
    expect(second.data).toEqual({
      version: '5',
      items: [
        { resource: 'folder', id: folder, entryId: null },
        { resource: 'position', id: entry, entryId: entry },
      ],
      nextCursor: `position:${entry}`,
    });
    expect(
      await (await nextPage(required(second.data.nextCursor))).json(),
    ).toEqual({
      data: {
        version: '5',
        items: [{ resource: 'tag', id: tag, entryId: null }],
        nextCursor: null,
      },
    });
    for (const [path, id, name] of [
      ['folders', folder, '待读'],
      ['tags', tag, '设备'],
    ]) {
      expect(
        await (await request(`${root}/${path}/${id}`, owner)).json(),
      ).toMatchObject({ data: { id, name } });
      expect((await request(`${root}/${path}/${id}`, other)).status).toBe(404);
    }
    await json(
      await send(owner, {
        type: 'entry.flags',
        id: entry,
        baseVersion: '3',
        isStarred: true,
      }),
    );
    expect(
      await (
        await request(
          `${root}/changes?afterVersion=${first.data.version}`,
          owner,
        )
      ).json(),
    ).toMatchObject({
      data: {
        changes: [
          { resource: 'entry', id: entry, deleted: false, version: '6' },
        ],
        nextVersion: '6',
        hasMore: false,
      },
    });
    expect((await nextPage(required(first.data.nextCursor))).status).toBe(409);
    expect(
      await (await request(`${root}/snapshot?limit=1`, owner)).json(),
    ).toMatchObject({ data: { version: '6' } });
  });
  it('快照续页要求完整游标和同一版本', async () => {
    const owner = await seed();
    for (const query of [
      `after=folder:${randomUUID()}`,
      `version=0&after=tag:${'-'.repeat(36)}`,
      `version=0&after=unknown:${randomUUID()}`,
      'limit=201',
    ]) {
      expect((await request(`${root}/snapshot?${query}`, owner)).status).toBe(
        422,
      );
    }
  });
  it('跨设备独立字段合并，响应丢失重试与分页重连续读', async () => {
    const phone = await seed('user', { plan: 'pro' });
    const signed = await login(phone, '');
    const desktop = {
      ...phone,
      token: required(signed.headers.get('set-auth-token')),
    };
    const id = randomUUID(),
      tag = randomUUID();
    const entry = await json(await send(phone, sample(id)));
    const baseVersion = entry.data.version;
    await json(
      await send(desktop, { type: 'tag.create', id: tag, name: '工作' }),
    );
    const flags = { type: 'entry.flags', id, isStarred: true, baseVersion };
    const key = randomUUID();
    const [a, b] = await Promise.all([
      send(phone, flags, key),
      send(desktop, {
        type: 'entry.tag',
        id,
        tagId: tag,
        enabled: true,
        baseVersion,
      }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await (await send(phone, flags, key)).json()).toEqual(
      await a.json(),
    );
    expect(
      (await send(phone, { ...flags, isStarred: false }, key)).status,
    ).toBe(409);
    expect(
      await (await request(`${root}/entries/${id}`, desktop)).json(),
    ).toMatchObject({
      data: { id, isStarred: true, tagIds: [tag], body: { markdown: '正文' } },
    });
    const first = await (
      await request(`${root}/changes?afterVersion=0&limit=2`, desktop)
    ).json();
    expect(first).toMatchObject({
      data: {
        nextVersion: '2',
        untilVersion: '4',
        hasMore: true,
      },
    });
    await json(
      await send(phone, { type: 'tag.delete', id: tag, baseVersion: '2' }),
    );
    const page = await (
      await request(`${root}/changes?afterVersion=2&untilVersion=4`, desktop)
    ).json();
    expect(page).toMatchObject({ data: { nextVersion: '4', hasMore: false } });
    expect(
      await (await request(`${root}/changes?afterVersion=4`, desktop)).json(),
    ).toMatchObject({
      data: { changes: [{ resource: 'tag', id: tag, deleted: true }] },
    });
    expect(
      await (await request(`${root}/entries/${id}`, desktop)).json(),
    ).toMatchObject({ data: { tagIds: [] } });
  });
  it('想法文字与划线颜色独立编辑，取消后保留定位，最后一项清空时同步删除', async () => {
    const owner = await seed(),
      id = randomUUID(),
      entryId = randomUUID();
    await json(await send(owner, sample(entryId)));
    const anchors = [{ block: 0, text: '一🍎二', start: 1, end: 3 }];
    const base = {
      type: 'annotation.create',
      id,
      entryId,
      quote: '🍎',
      anchors,
      style: 'underline',
      color: 'pink',
      hasHighlight: true,
      note: '',
    };
    expect(
      (await send(owner, { ...base, anchors: [{ ...anchors[0], end: 9 }] }))
        .status,
    ).toBe(422);
    await json(await send(owner, base));
    await json(
      await send(owner, {
        type: 'annotation.edit',
        id,
        baseVersion: '2',
        note: '想法',
      }),
    );
    await json(
      await send(owner, {
        type: 'annotation.edit',
        id,
        baseVersion: '2',
        color: 'blue',
      }),
    );
    expect(
      (
        await send(owner, {
          type: 'annotation.edit',
          id,
          baseVersion: '2',
          note: '旧草稿',
        })
      ).status,
    ).toBe(409);
    await json(
      await send(owner, {
        type: 'annotation.edit',
        id,
        baseVersion: '2',
        hasHighlight: false,
      }),
    );
    expect(
      await (await request(`${root}/annotations/${id}`, owner)).json(),
    ).toMatchObject({
      data: { anchors, color: 'blue', note: '想法', hasHighlight: false },
    });
    expect(
      await (
        await request(`${root}/entries/${entryId}/annotations`, owner)
      ).json(),
    ).toMatchObject({ data: { items: [{ id }], nextId: null } });
    await json(
      await send(owner, {
        type: 'annotation.edit',
        id,
        baseVersion: '5',
        note: '',
      }),
    );
    expect((await request(`${root}/annotations/${id}`, owner)).status).toBe(
      404,
    );
    expect(
      await (await request(`${root}/changes?afterVersion=5`, owner)).json(),
    ).toMatchObject({
      data: {
        changes: [{ resource: 'annotation', deleted: true, id, entryId }],
      },
    });
  });
  it('正文重抓、同来源重映射、位置范围与文章级联删除', async () => {
    const owner = await seed(),
      id = randomUUID(),
      a = sample(id);
    await json(await send(owner, a));
    expect(await (await send(owner, sample(randomUUID()))).json()).toEqual({
      data: { id, version: '1' },
    });
    await json(
      await send(owner, {
        type: 'entry.flags',
        id,
        isRead: true,
        baseVersion: '1',
      }),
    );
    await json(
      await send(owner, { ...a, title: '重抓正文', baseVersion: '1' }),
    );
    expect(
      await (await request(`${root}/entries`, owner)).json(),
    ).toMatchObject({
      data: { items: [{ id, isRead: true, title: '重抓正文' }] },
    });
    const pos = {
      type: 'position.save',
      id,
      baseVersion: '0',
      position: {
        version: 1,
        block: 0,
        text: '一二',
        offset: 1,
        fraction: 0,
        viewportOffset: 0,
        progress: 0.5,
        atEnd: false,
      },
    };
    expect(
      (
        await send(owner, {
          ...pos,
          position: { ...pos.position, progress: 3 },
        })
      ).status,
    ).toBe(422);
    await json(await send(owner, pos));
    expect(
      await (await request(`${root}/entries/${id}/position`, owner)).json(),
    ).toMatchObject({
      data: { entryId: id, progress: 0.5, position: pos.position },
    });
    await json(
      await send(owner, { type: 'position.delete', id, baseVersion: '4' }),
    );
    expect(
      await (await request(`${root}/entries/${id}/position`, owner)).json(),
    ).toEqual({ data: null });
    const privateResult = {
      ...a.result,
      media: [
        {
          kind: 'image',
          variants: [
            {
              url: 'https://example.test/image',
              headers: { Cookie: 'private-test-value' },
            },
          ],
        },
      ],
    };
    const invalid = await send(owner, {
      ...a,
      result: privateResult,
      baseVersion: '3',
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.text()).not.toContain('private-test-value');
    await json(
      await send(owner, { type: 'entry.delete', id, baseVersion: '3' }),
    );
    expect((await request(`${root}/entries/${id}`, owner)).status).toBe(404);
    expect(
      await (await request(`${root}/changes?afterVersion=5`, owner)).json(),
    ).toMatchObject({
      data: { changes: [{ resource: 'entry', id, deleted: true }] },
    });
  });
  it('文件夹移动防环，删除子树传递所有归属变化', async () => {
    const owner = await seed(),
      id = randomUUID(),
      child = randomUUID(),
      entry = randomUUID(),
      other = randomUUID();
    for (const folder of [
      { id, name: '项目' },
      { id: child, name: '本周', parentId: id },
      { id: other, name: '归档' },
    ])
      await json(await request(`${root}/folders`, owner, 'POST', folder));
    expect(
      (
        await send(owner, {
          type: 'folder.move',
          id,
          parentId: child,
          baseVersion: '1',
        })
      ).status,
    ).toBe(409);
    await json(
      await send(owner, {
        type: 'folder.move',
        id,
        parentId: other,
        baseVersion: '1',
      }),
    );
    await json(await send(owner, sample(entry)));
    await json(
      await send(owner, {
        type: 'entry.folder',
        id: entry,
        folderId: child,
        baseVersion: '5',
      }),
    );
    await json(
      await send(owner, { type: 'folder.delete', id, baseVersion: '4' }),
    );
    expect(
      await (await request(`${root}/folders`, owner)).json(),
    ).toMatchObject({ data: { folders: [{ id: other }] } });
    expect(
      await (await request(`${root}/entries/${entry}`, owner)).json(),
    ).toMatchObject({ data: { id: entry, folderId: null } });
    expect(
      await (await request(`${root}/changes?afterVersion=6`, owner)).json(),
    ).toMatchObject({
      data: {
        changes: [
          { id, deleted: true },
          { id: child, deleted: true },
        ],
      },
    });
  });
  it('跨账号访问、错误游标与重试均保留归属边界', async () => {
    const owner = await seed(),
      observer = await seed('super_admin'),
      id = randomUUID(),
      tag = randomUUID();
    await json(await send(owner, sample(id)));
    await json(
      await send(observer, { type: 'tag.create', id: tag, name: '本人' }),
    );
    expect((await request(`${root}/entries/${id}`, observer)).status).toBe(404);
    expect(
      (
        await send(owner, {
          type: 'entry.tag',
          id,
          tagId: tag,
          enabled: true,
          baseVersion: '1',
        })
      ).status,
    ).toBe(404);
    expect(
      (await send(observer, { type: 'entry.delete', id, baseVersion: '1' }))
        .status,
    ).toBe(404);
    expect(
      (await request(`${root}/changes?afterVersion=20`, observer)).status,
    ).toBe(409);
    expect((await request(`${root}/entries`)).status).toBe(401);
    expect(
      (await request(`${root}/changes?afterVersion=03`, owner)).status,
    ).toBe(422);
    await json(
      await send(observer, {
        type: 'tag.rename',
        id: tag,
        name: '更名',
        baseVersion: '1',
      }),
    );
    expect(
      await (await request(`${root}/tags`, observer)).json(),
    ).toMatchObject({ data: { items: [{ name: '更名', id: tag }] } });
    expect(await (await request(`${root}/tags`, owner)).json()).toEqual({
      data: { items: [], nextId: null },
    });
  });
  it('保存事务末尾失败时回滚数据、版本、记录与回执，重试只唤醒一次', async () => {
    const owner = await seed(),
      id = randomUUID(),
      key = randomUUID();
    const signal = vi.spyOn(streamRuntime, 'publishSyncSignal');
    await store.transaction((tx) =>
      tx.run(
        sql`create trigger fail_library_receipt before insert on library_upload_state begin select raise(abort,'test'); end`,
      ),
    );
    expect((await send(owner, sample(id), key)).status).toBe(500);
    expect(signal).not.toHaveBeenCalled();
    expect((await request(`${root}/entries/${id}`, owner)).status).toBe(404);
    expect(
      await (await request(`${root}/changes`, owner)).json(),
    ).toMatchObject({ data: { changes: [], untilVersion: '0' } });
    await store.transaction((tx) =>
      tx.run(sql`drop trigger fail_library_receipt`),
    );
    await json(await send(owner, sample(id), key));
    await json(await send(owner, sample(id), key));
    expect(signal).toHaveBeenCalledTimes(1);
  });
});
