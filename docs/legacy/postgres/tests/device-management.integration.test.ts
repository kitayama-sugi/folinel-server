import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { and, asc, eq, sql } from 'drizzle-orm';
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
import * as authConfig from '../src/auth/config';
import * as deviceProjection from '../src/auth/login-devices';
import {
  generateDeviceToken,
  hashDeviceToken,
} from '../src/auth/login-devices';
import * as policy from '../src/auth/management-policy';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  loginDevice,
  membership,
  membershipPointGrant,
  redemptionCode,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';

// 不 mock 鉴权或设备策略；SMTP 替身保证测试不会真实发信。
const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));

const { auth, authHandler, createTransactionAuth } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.DEVICE_MANAGEMENT_TEST_DATABASE_URL;
const password = 'IsolatedDeviceManagement123!';
const endpoint = '/api/v1/account/devices';
let validated = false;
let number = 0;
type Signed = {
  bearer: string;
  deviceToken: string;
  userId: string;
  deviceId: string;
  sessionId: string;
};
type DeviceItem = {
  id: string;
  createdAt: string;
  lastLoggedInAt: string;
  isCurrent: boolean;
};

function call(
  path = endpoint,
  method = 'GET',
  bearer = '',
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...headers,
      },
    }),
  );
}
async function read(response: Response, expectedStatus = 200) {
  expect(response.status).toBe(expectedStatus);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  return response.json();
}
async function listed(bearer: string) {
  return (
    (await read(await call(endpoint, 'GET', bearer))) as {
      data: { devices: DeviceItem[] };
    }
  ).data.devices;
}
async function fixture(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  pro = false,
) {
  const created = (
    await auth.api.createUser({
      body: {
        email: `device-management-${++number}@example.com`,
        name: '隔离设备管理测试',
        role,
        password,
        data: { emailVerified: true },
      },
    })
  ).user;
  if (pro)
    await db.insert(membership).values({
      userId: created.id,
      plan: 'pro',
      expiresAt: new Date(Date.now() + 3_600_000),
    });
  return created;
}
async function signed(response: Response): Promise<Signed> {
  expect(response.status).toBe(200);
  const bearer = response.headers.get('set-auth-token');
  const deviceToken = response.headers.get('set-device-token');
  expect(Boolean(bearer) && /^DEV-[a-f0-9]{64}$/.test(deviceToken ?? '')).toBe(
    true,
  );
  const current = await createTransactionAuth(db, {
    readOnlySession: true,
  }).api.getSession({
    headers: new Headers({ authorization: `Bearer ${bearer}` }),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  expect(Boolean(current?.session.deviceId)).toBe(true);
  if (!current?.session.deviceId || !bearer || !deviceToken)
    throw new Error('隔离登录未绑定设备。');
  return {
    bearer,
    deviceToken,
    userId: current.user.id,
    deviceId: current.session.deviceId,
    sessionId: current.session.id,
  };
}
function login(owner: { email: string }, deviceToken?: string) {
  return app.handle(
    new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(deviceToken ? { 'x-device-token': deviceToken } : {}),
      },
      body: JSON.stringify({ email: owner.email, password }),
    }),
  );
}
async function addDevice(userId: string) {
  const [created] = await db
    .insert(loginDevice)
    .values({ userId, credentialHash: hashDeviceToken(generateDeviceToken()) })
    .returning({ id: loginDevice.id });
  if (!created) throw new Error('隔离设备夹具未创建。');
  return created.id;
}
async function addSession(
  userId: string,
  deviceId: string,
  expired = false,
  impersonated = false,
) {
  const [created] = await db
    .insert(session)
    .values({
      id: randomUUID(),
      token: randomUUID(),
      userId,
      deviceId,
      updatedAt: new Date(),
      expiresAt: new Date(Date.now() + (expired ? -1_000 : 3_600_000)),
      ...(impersonated ? { impersonatedBy: userId } : {}),
    })
    .returning({ id: session.id });
  return created;
}
async function snapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    credentials: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    devices: await db.select().from(loginDevice).orderBy(loginDevice.id),
    memberships: await db
      .select()
      .from(membership)
      .orderBy(membership.userId, membership.plan),
    codes: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}
async function unchanged(before: string) {
  // 断言失败也不输出密码、OTP、Bearer 或设备哈希。
  expect((await snapshot()) === before).toBe(true);
}
async function sessionsFor(deviceId: string) {
  return db
    .select()
    .from(session)
    .where(eq(session.deviceId, deviceId))
    .orderBy(asc(session.id));
}
async function current(bearer: string) {
  const response = await call('/api/auth/get-session', 'GET', bearer);
  expect(response.status).toBe(200);
  return response.json();
}
async function failWrites(table: 'session' | 'audit_event', deferred = false) {
  await db.execute(
    sql`CREATE FUNCTION folinel_device_management_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '隔离设备管理测试写入失败'; END; $$`,
  );
  const event = table === 'session' ? 'DELETE' : 'INSERT';
  await db.execute(
    sql.raw(
      deferred
        ? `CREATE CONSTRAINT TRIGGER folinel_device_management_test_failure AFTER ${event} ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION folinel_device_management_test_failure()`
        : `CREATE TRIGGER folinel_device_management_test_failure BEFORE ${event} ON ${table} FOR EACH ROW EXECUTE FUNCTION folinel_device_management_test_failure()`,
    ),
  );
}
function afterInitialSession(
  change: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const scoped = factory(transaction, options);
      const get = scoped.api.getSession;
      let changed = false;
      vi.spyOn(scoped.api, 'getSession').mockImplementation((async (
        input: Parameters<typeof get>[0],
      ) => {
        const result = await get(input);
        if (!changed) {
          changed = true;
          await change(scoped, transaction);
        }
        return result;
      }) as never);
      return scoped;
    },
  );
}
async function independentServer(signal: AbortSignal) {
  const child = spawn('bun', ['tests/fixtures/device-server.ts'], {
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      SMTP_FROM: 'invalid@example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    signal,
  });
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立设备管理服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立设备管理服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('独立设备管理端口无效。'));
        }
      });
    });
    return {
      origin: `http://127.0.0.1:${port}`,
      stop: async () => {
        child.kill('SIGTERM');
        await closed;
      },
    };
  } catch (error) {
    child.kill('SIGTERM');
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

describe.skipIf(!testUrl)(
  '本人设备列表／退出（明确隔离 PostgreSQL／SMTP 替身）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请显式配置设备管理独立测试库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_device_management_test_[a-z0-9_]+$/.test(
          target.pathname,
        ) ||
        target.search
      )
        throw new Error(
          '只允许本机 folinel_device_management_test_ 独立空库。',
        );
      for (const table of [
        user,
        account,
        session,
        verification,
        auditEvent,
        loginDevice,
        membership,
        redemptionCode,
        membershipPointGrant,
      ])
        expect((await db.select().from(table).limit(1)).length).toBe(0);
      expect(
        (await db.select().from(blockedEmailDomain))
          .map((row) => row.domain)
          .toSorted(),
      ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
      validated = true;
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      mail.send.mockClear();
      if (!validated) return;
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_device_management_test_failure ON session`,
      );
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_device_management_test_failure ON audit_event`,
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS folinel_device_management_test_failure()`,
      );
      for (const table of [
        auditEvent,
        membershipPointGrant,
        redemptionCode,
        membership,
        verification,
        session,
        account,
        loginDevice,
        user,
      ])
        await db.delete(table);
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it.each(['user', 'admin', 'super_admin'] as const)(
      '%s 以旧有效 Bearer 只读列出自己的四字段设备，不要求近期登录',
      async (role) => {
        const owner = await fixture(role);
        const active = await signed(await login(owner));
        const old = new Date(Date.now() - 172_800_000);
        await db
          .update(session)
          .set({ createdAt: old, updatedAt: old })
          .where(eq(session.id, active.sessionId));
        const before = await snapshot();
        const records = await listed(active.bearer);
        expect(records).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: active.deviceId, isCurrent: true }),
          ]),
        );
        expect(records.length).toBe(1);
        expect(Object.keys(records[0] ?? {}).toSorted()).toEqual([
          'createdAt',
          'id',
          'isCurrent',
          'lastLoggedInAt',
        ]);
        await unchanged(before);
      },
    );
    it.each(['user', 'admin', 'super_admin'] as const)(
      '%s 按其他设备退出保留原当前会话、设备和账号／会员',
      async (role) => {
        const owner = await fixture(role, true);
        const actor = await signed(await login(owner));
        const target = await signed(await login(owner));
        const preserved = JSON.stringify(await sessionsFor(actor.deviceId));
        const devices = JSON.stringify(
          await db.select().from(loginDevice).orderBy(loginDevice.id),
        );
        const memberships = JSON.stringify(await db.select().from(membership));
        expect(
          await read(
            await call(
              `${endpoint}/${target.deviceId}`,
              'DELETE',
              actor.bearer,
            ),
          ),
        ).toEqual({ data: { revokedCount: 1 } });
        expect((await sessionsFor(target.deviceId)).length).toBe(0);
        expect(
          JSON.stringify(await sessionsFor(actor.deviceId)) === preserved,
        ).toBe(true);
        expect(
          JSON.stringify(
            await db.select().from(loginDevice).orderBy(loginDevice.id),
          ) === devices,
        ).toBe(true);
        expect(
          JSON.stringify(await db.select().from(membership)) === memberships,
        ).toBe(true);
        expect(await current(target.bearer)).toBeNull();
        expect((await current(actor.bearer)) !== null).toBe(true);
        expect(
          await db
            .select({ type: auditEvent.eventType, target: auditEvent.target })
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'session.device_revoked')),
        ).toEqual([
          { type: 'session.device_revoked', target: target.deviceId },
        ]);
      },
    );
    it('同设备多会话只列一条，历史／过期／代登录残留和他人设备不进入列表', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const other = await signed(await login(owner));
      await addSession(owner.id, actor.deviceId);
      await addSession(owner.id, other.deviceId, true);
      const history = await addDevice(owner.id);
      const expired = await addDevice(owner.id);
      const impersonated = await addDevice(owner.id);
      await addSession(owner.id, expired, true);
      await addSession(owner.id, impersonated, false, true);
      await signed(await login(await fixture()));
      const before = await snapshot();
      const records = await listed(actor.bearer);
      expect(records.map(({ id }) => id).toSorted()).toEqual(
        [actor.deviceId, other.deviceId].toSorted(),
      );
      expect(
        records.filter(({ isCurrent }) => isCurrent).map(({ id }) => id),
      ).toEqual([actor.deviceId]);
      expect(
        records.some(({ id }) => [history, expired, impersonated].includes(id)),
      ).toBe(false);
      await unchanged(before);
    });
    it('设备列表最近成功登录降序，同毫秒按 UUID 升序稳定排序', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const second = await signed(await login(owner));
      const third = await signed(await login(owner));
      const base = new Date(Date.now() - 1_000);
      await db
        .update(loginDevice)
        .set({ createdAt: base, lastLoggedInAt: base })
        .where(eq(loginDevice.userId, owner.id));
      await db
        .update(loginDevice)
        .set({ lastLoggedInAt: new Date(base.getTime() + 1) })
        .where(eq(loginDevice.id, third.deviceId));
      expect((await listed(actor.bearer)).map(({ id }) => id)).toEqual([
        third.deviceId,
        ...[actor.deviceId, second.deviceId].toSorted(),
      ]);
    });
    it('超过 100 个有效设备全部列出，不使用库的默认枚举上限', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const rows = await db
        .insert(loginDevice)
        .values(
          Array.from({ length: 109 }, () => ({
            userId: owner.id,
            credentialHash: hashDeviceToken(generateDeviceToken()),
          })),
        )
        .returning({ id: loginDevice.id });
      await db.insert(session).values(
        rows.map(({ id }) => ({
          id: randomUUID(),
          token: randomUUID(),
          userId: owner.id,
          deviceId: id,
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 3_600_000),
        })),
      );
      const records = await listed(actor.bearer);
      expect(records.length).toBe(110);
      expect(new Set(records.map(({ id }) => id)).size).toBe(110);
      expect(records.filter(({ isCurrent }) => isCurrent).length).toBe(1);
    });
    it.each([
      {},
      { cookie: 'ignored=session' },
      { authorization: 'Basic ignored' },
    ])(
      '缺少有效 Bearer 时两个设备接口均为 401，不查询或更改目标 %j',
      async (headers) => {
        const owner = await fixture();
        const actor = await signed(await login(owner));
        const before = await snapshot();
        for (const response of [
          await call(endpoint, 'GET', '', headers),
          await call(`${endpoint}/${actor.deviceId}`, 'DELETE', '', headers),
        ])
          expect(await read(response, 401)).toMatchObject({
            error: { code: 'UNAUTHORIZED' },
          });
        await unchanged(before);
      },
    );
    it.each(['banned', 'impersonated'] as const)(
      '停用／代登录 %s 无本人设备管理资格',
      async (state) => {
        const owner = await fixture();
        const actor = await signed(await login(owner));
        if (state === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, owner.id));
        else
          await db
            .update(session)
            .set({ impersonatedBy: owner.id })
            .where(eq(session.id, actor.sessionId));
        const before = await snapshot();
        for (const response of [
          await call(endpoint, 'GET', actor.bearer),
          await call(`${endpoint}/${actor.deviceId}`, 'DELETE', actor.bearer),
        ]) {
          expect([401, 403].includes(response.status)).toBe(true);
          expect(await read(response, response.status)).toMatchObject({
            error: {
              code: response.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN',
            },
          });
        }
        await unchanged(before);
      },
    );
    it('未绑定旧会话在前置认证失效，不能列出或退出设备', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      await db
        .update(session)
        .set({ deviceId: null })
        .where(eq(session.id, actor.sessionId));
      expect(
        await read(await call(endpoint, 'GET', actor.bearer), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect(
        await read(
          await call(`${endpoint}/${actor.deviceId}`, 'DELETE', actor.bearer),
          401,
        ),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect((await sessionsFor(actor.deviceId)).length).toBe(0);
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it('Pro 到期认证先缩减，保留设备的列表只返回一台，旧设备 Bearer 失效', async () => {
      const owner = await fixture('user', true);
      const first = await signed(await login(owner));
      const latest = await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      expect((await listed(latest.bearer)).map(({ id }) => id)).toEqual([
        latest.deviceId,
      ]);
      expect(
        await read(await call(endpoint, 'GET', first.bearer), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect((await sessionsFor(first.deviceId)).length).toBe(0);
    });
    it.each([
      'unknown',
      'foreign',
      'inactive',
      'expired',
      'impersonated-only',
    ] as const)(
      '未知／外部／无有效设备 %s 统一 404，所有状态不变',
      async (kind) => {
        const owner = await fixture();
        const actor = await signed(await login(owner));
        let targetId: string = randomUUID();
        if (kind === 'foreign')
          targetId = (await signed(await login(await fixture()))).deviceId;
        else if (kind !== 'unknown') {
          targetId = await addDevice(owner.id);
          if (kind !== 'inactive')
            await addSession(
              owner.id,
              targetId,
              kind === 'expired',
              kind === 'impersonated-only',
            );
        }
        const before = await snapshot();
        expect(
          await read(
            await call(`${endpoint}/${targetId}`, 'DELETE', actor.bearer),
            404,
          ),
        ).toMatchObject({ error: { code: 'DEVICE_NOT_FOUND' } });
        await unchanged(before);
      },
    );
    it.each(['not-a-uuid', `DEV-${'0'.repeat(64)}`, 'a'.repeat(129)])(
      '非 UUID %s 不当作设备或秘密查询',
      async (id) => {
        const actor = await signed(await login(await fixture()));
        const before = await snapshot();
        expect(
          await read(
            await call(`${endpoint}/${id}`, 'DELETE', actor.bearer),
            422,
          ),
        ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        await unchanged(before);
      },
    );
    it('标准 UUID 大写退出当前设备，审计使用服务端规范化 ID', async () => {
      const actor = await signed(await login(await fixture()));
      expect(
        await read(
          await call(
            `${endpoint}/${actor.deviceId.toUpperCase()}`,
            'DELETE',
            actor.bearer,
          ),
        ),
      ).toEqual({ data: { revokedCount: 1 } });
      expect(
        await db
          .select({ target: auditEvent.target })
          .from(auditEvent)
          .where(eq(auditEvent.eventType, 'session.device_revoked')),
      ).toEqual([{ target: actor.deviceId }]);
      expect(await current(actor.bearer)).toBeNull();
    });
    it('按设备完整撤销超过 100 条和过期残留，不删除其他设备或设备记录', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const third = await signed(await login(owner));
      await db.insert(session).values(
        Array.from({ length: 109 }, (_, index) => ({
          id: randomUUID(),
          token: randomUUID(),
          userId: owner.id,
          deviceId: target.deviceId,
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + (index < 55 ? -1_000 : 3_600_000)),
        })),
      );
      await addSession(owner.id, target.deviceId, false, true);
      const preserved = JSON.stringify(await sessionsFor(third.deviceId));
      expect(
        await read(
          await call(`${endpoint}/${target.deviceId}`, 'DELETE', actor.bearer),
        ),
      ).toEqual({ data: { revokedCount: 111 } });
      expect((await sessionsFor(target.deviceId)).length).toBe(0);
      expect(
        JSON.stringify(await sessionsFor(third.deviceId)) === preserved,
      ).toBe(true);
      expect((await db.select().from(loginDevice)).length).toBe(3);
      expect((await listed(actor.bearer)).length).toBe(2);
    });
    it('退出当前设备删除其全部会话，旧 Bearer 后续 401，无额外凭据', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      await addSession(owner.id, actor.deviceId);
      await addSession(owner.id, actor.deviceId, true);
      const device = JSON.stringify(await db.select().from(loginDevice));
      expect(
        await read(
          await call(`${endpoint}/${actor.deviceId}`, 'DELETE', actor.bearer),
        ),
      ).toEqual({ data: { revokedCount: 3 } });
      expect(
        await read(await call(endpoint, 'GET', actor.bearer), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect(await current(actor.bearer)).toBeNull();
      expect(
        JSON.stringify(await db.select().from(loginDevice)) === device,
      ).toBe(true);
    });
    it('退出释放免费新设备名额，保留凭据可重登但旧会话不复活', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      expect((await login(owner)).status).toBe(409);
      await read(
        await call(`${endpoint}/${first.deviceId}`, 'DELETE', first.bearer),
      );
      const second = await signed(await login(owner));
      expect(second.deviceId !== first.deviceId).toBe(true);
      expect((await login(owner, first.deviceToken)).status).toBe(409);
      await read(
        await call(`${endpoint}/${second.deviceId}`, 'DELETE', second.bearer),
      );
      const returned = await signed(await login(owner, first.deviceToken));
      expect(
        returned.deviceId === first.deviceId &&
          returned.deviceToken === first.deviceToken,
      ).toBe(true);
      expect(await current(first.bearer)).toBeNull();
      expect((await db.select().from(loginDevice)).length).toBe(2);
    });
    it('并发退出同一其他设备仅一次成功，另一次 404，成功审计仅一条', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const results = await Promise.all([
        call(`${endpoint}/${target.deviceId}`, 'DELETE', actor.bearer),
        call(`${endpoint}/${target.deviceId}`, 'DELETE', actor.bearer),
      ]);
      expect(results.map(({ status }) => status).toSorted()).toEqual([
        200, 404,
      ]);
      for (const response of results) await read(response, response.status);
      expect(
        (
          await db
            .select()
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'session.device_revoked'))
        ).length,
      ).toBe(1);
    });
    it.each([
      { table: 'session', deferred: false },
      { table: 'audit_event', deferred: false },
      { table: 'audit_event', deferred: true },
    ] as const)(
      '$table 真实 SQL／审计／COMMIT 失败完整恢复设备与会话，不泄露日志或响应',
      async ({ table, deferred }) => {
        const owner = await fixture('user', true);
        const actor = await signed(await login(owner));
        const target = await signed(await login(owner));
        const before = await snapshot();
        await failWrites(table, deferred);
        const logs = [
          vi.spyOn(console, 'error').mockImplementation(() => {}),
          vi.spyOn(console, 'warn').mockImplementation(() => {}),
          vi.spyOn(console, 'log').mockImplementation(() => {}),
          vi.spyOn(console, 'info').mockImplementation(() => {}),
        ];
        expect(
          await read(
            await call(
              `${endpoint}/${target.deviceId}`,
              'DELETE',
              actor.bearer,
            ),
            500,
          ),
        ).toEqual({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: '服务暂时不可用，请稍后重试。',
          },
        });
        await unchanged(before);
        expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
      },
    );
    it.each([0, 1])(
      '官方 adapter 漏删／错误计数 %s 不能返回假成功，全部状态可回滚',
      async (count) => {
        const owner = await fixture('user', true);
        const actor = await signed(await login(owner));
        const target = await signed(await login(owner));
        const before = await snapshot();
        afterInitialSession(async (scoped) => {
          vi.spyOn(
            (await scoped.$context).adapter,
            'deleteMany',
          ).mockResolvedValue(count);
        });
        expect(
          await read(
            await call(
              `${endpoint}/${target.deviceId}`,
              'DELETE',
              actor.bearer,
            ),
            500,
          ),
        ).toMatchObject({ error: { code: 'INTERNAL_SERVER_ERROR' } });
        await unchanged(before);
      },
    );
    it('即使 adapter 谎报数量，过期残留也不能被当作撤销完成', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      await addSession(owner.id, target.deviceId, true);
      const before = await snapshot();
      afterInitialSession(async (scoped, transaction) => {
        vi.spyOn(
          (await scoped.$context).adapter,
          'deleteMany',
        ).mockImplementation(async () => {
          await transaction
            .delete(session)
            .where(
              and(
                eq(session.userId, owner.id),
                eq(session.deviceId, target.deviceId),
                eq(session.id, target.sessionId),
              ),
            );
          return 2;
        });
      });
      expect(
        await read(
          await call(`${endpoint}/${target.deviceId}`, 'DELETE', actor.bearer),
          500,
        ),
      ).toMatchObject({ error: { code: 'INTERNAL_SERVER_ERROR' } });
      await unchanged(before);
    });
    it.each(['current-session', 'device-record'] as const)(
      '删除期间改变 %s 必须回滚，不能扩大设备退出范围',
      async (change) => {
        const owner = await fixture('user', true);
        const actor = await signed(await login(owner));
        const target = await signed(await login(owner));
        const before = await snapshot();
        afterInitialSession(async (scoped, transaction) => {
          const adapter = (await scoped.$context).adapter;
          const original = adapter.deleteMany.bind(adapter);
          vi.spyOn(adapter, 'deleteMany').mockImplementation(async (input) => {
            const removed = await original(input);
            if (change === 'current-session')
              await transaction
                .update(session)
                .set({ updatedAt: new Date(Date.now() + 1_000) })
                .where(eq(session.id, actor.sessionId));
            else
              await transaction
                .update(loginDevice)
                .set({ lastLoggedInAt: new Date(Date.now() + 1_000) })
                .where(eq(loginDevice.id, target.deviceId));
            return removed;
          });
        });
        expect(
          await read(
            await call(
              `${endpoint}/${target.deviceId}`,
              'DELETE',
              actor.bearer,
            ),
            500,
          ),
        ).toMatchObject({ error: { code: 'INTERNAL_SERVER_ERROR' } });
        await unchanged(before);
      },
    );
    it('退出当前设备时原会话在途过期，不能提交已迟到的删除和成功审计', async () => {
      const actor = await signed(await login(await fixture()));
      const expiresAt = (
        await sessionsFor(actor.deviceId)
      )[0]?.expiresAt.getTime();
      if (!expiresAt) throw new Error('隔离会话期限不存在。');
      const before = await snapshot();
      afterInitialSession(async (scoped) => {
        const adapter = (await scoped.$context).adapter;
        const original = adapter.deleteMany.bind(adapter);
        vi.spyOn(adapter, 'deleteMany').mockImplementation(async (input) => {
          const removed = await original(input);
          vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
          return removed;
        });
      });
      expect(
        await read(
          await call(`${endpoint}/${actor.deviceId}`, 'DELETE', actor.bearer),
          401,
        ),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      await unchanged(before);
    });
    it('设备投影读取后当前会话在途过期，不发布迟到列表且保持只读', async () => {
      const actor = await signed(await login(await fixture()));
      const expiresAt = (
        await sessionsFor(actor.deviceId)
      )[0]?.expiresAt.getTime();
      if (!expiresAt) throw new Error('隔离会话期限不存在。');
      const before = await snapshot();
      const original = deviceProjection.readActiveLoginDevices;
      vi.spyOn(deviceProjection, 'readActiveLoginDevices').mockImplementation(
        async (...args) => {
          const result = await original(...args);
          vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
          return result;
        },
      );
      expect(
        await read(await call(endpoint, 'GET', actor.bearer), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      await unchanged(before);
    });
    it('当前绑定没有出现在本人有效设备投影时拒绝列表，不发布矛盾主体', async () => {
      const actor = await signed(await login(await fixture()));
      const before = await snapshot();
      vi.spyOn(deviceProjection, 'readActiveLoginDevices').mockResolvedValue(
        [],
      );
      expect(
        await read(await call(endpoint, 'GET', actor.bearer), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      await unchanged(before);
    });
    it('用户锁之前同设备重登撤销原 Bearer，退出服务锁后重鉴权拒绝旧主体', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const preserved = JSON.stringify(await sessionsFor(target.deviceId));
      const original = policy.lockManagementUsers;
      let renewed: Signed | undefined;
      vi.spyOn(policy, 'lockManagementUsers').mockImplementation(
        async (...args) => {
          renewed = await signed(await login(owner, actor.deviceToken));
          return original(...args);
        },
      );
      expect(
        await read(
          await call(`${endpoint}/${target.deviceId}`, 'DELETE', actor.bearer),
          401,
        ),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect(
        JSON.stringify(await sessionsFor(target.deviceId)) === preserved,
      ).toBe(true);
      expect(renewed !== undefined).toBe(true);
      expect(
        (
          await db
            .select()
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'session.device_revoked'))
        ).length,
      ).toBe(0);
    });
    it('用户锁之前账号停用，锁后资格复核不能继续退出其他设备', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const preserved = JSON.stringify(await sessionsFor(target.deviceId));
      const original = policy.lockManagementUsers;
      vi.spyOn(policy, 'lockManagementUsers').mockImplementation(
        async (...args) => {
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, owner.id));
          return original(...args);
        },
      );
      const response = await call(
        `${endpoint}/${target.deviceId}`,
        'DELETE',
        actor.bearer,
      );
      expect([401, 403].includes(response.status)).toBe(true);
      await read(response, response.status);
      expect(
        JSON.stringify(await sessionsFor(target.deviceId)) === preserved,
      ).toBe(true);
      expect(
        (
          await db
            .select()
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'session.device_revoked'))
        ).length,
      ).toBe(0);
    });
    it('同设备在途登录先持用户锁，后续设备退出会撤销新建会话', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const hooks = auth.options.databaseHooks?.session?.create;
      if (!hooks?.before) throw new Error('官方创建前设备 hook 未配置。');
      const original = hooks.before;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const signal = AbortSignal.timeout(10_000);
      signal.addEventListener(
        'abort',
        () => entered.reject(new Error('在途登录未获得用户锁。')),
        { once: true },
      );
      vi.spyOn(hooks, 'before').mockImplementation(async (...args) => {
        const result = await original(...args);
        entered.resolve();
        await resume.promise;
        return result;
      });
      const incoming = login(owner, target.deviceToken);
      try {
        await entered.promise;
        const outgoing = call(
          `${endpoint}/${target.deviceId}`,
          'DELETE',
          actor.bearer,
        );
        resume.resolve();
        const renewed = await signed(await incoming);
        expect(await read(await outgoing)).toEqual({
          data: { revokedCount: 1 },
        });
        expect(await current(renewed.bearer)).toBeNull();
        expect((await current(actor.bearer)) !== null).toBe(true);
      } finally {
        resume.resolve();
        await incoming.catch(() => undefined);
      }
    });
    it('设备退出先持用户锁，随后正确密码重登仍允许但不复活旧 Bearer', async () => {
      const owner = await fixture('user', true);
      const actor = await signed(await login(owner));
      const target = await signed(await login(owner));
      const original = policy.lockCurrentSession;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const signal = AbortSignal.timeout(10_000);
      signal.addEventListener(
        'abort',
        () => entered.reject(new Error('在途退出未获得用户锁。')),
        { once: true },
      );
      vi.spyOn(policy, 'lockCurrentSession').mockImplementation(
        async (...args) => {
          const result = await original(...args);
          entered.resolve();
          await resume.promise;
          return result;
        },
      );
      const outgoing = call(
        `${endpoint}/${target.deviceId}`,
        'DELETE',
        actor.bearer,
      );
      try {
        await entered.promise;
        const incoming = login(owner, target.deviceToken);
        resume.resolve();
        expect(await read(await outgoing)).toEqual({
          data: { revokedCount: 1 },
        });
        const renewed = await signed(await incoming);
        expect(renewed.deviceId === target.deviceId).toBe(true);
        expect(await current(target.bearer)).toBeNull();
        expect((await current(renewed.bearer)) !== null).toBe(true);
      } finally {
        resume.resolve();
        await outgoing.catch(() => undefined);
      }
    });
    it('存量未验证但有效绑定会话沿用本人会话资格，不顺带验证邮箱', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, owner.id));
      const preserved = JSON.stringify(await db.select().from(user));
      expect((await listed(actor.bearer)).map(({ id }) => id)).toEqual([
        actor.deviceId,
      ]);
      await read(
        await call(`${endpoint}/${actor.deviceId}`, 'DELETE', actor.bearer),
      );
      expect(JSON.stringify(await db.select().from(user)) === preserved).toBe(
        true,
      );
    });
    it('另一个账号 Cookie 和伪造查询不能覆盖当前 Bearer 的设备归属', async () => {
      const actor = await signed(await login(await fixture()));
      const incoming = await login(await fixture());
      const cookie = incoming.headers.get('set-cookie')?.split(';')[0];
      const other = await signed(incoming);
      if (!cookie) throw new Error('隔离登录缺少原生 Cookie。');
      const before = await snapshot();
      const response = await call(
        `${endpoint}?userId=${other.userId}&deviceId=${other.deviceId}&role=super_admin`,
        'GET',
        actor.bearer,
        { cookie },
      );
      expect(
        (
          (await read(response)) as { data: { devices: DeviceItem[] } }
        ).data.devices.map(({ id }) => id),
      ).toEqual([actor.deviceId]);
      expect(
        await read(
          await call(
            `${endpoint}/${other.deviceId}?userId=${other.userId}`,
            'DELETE',
            actor.bearer,
            { cookie },
          ),
          404,
        ),
      ).toMatchObject({ error: { code: 'DEVICE_NOT_FOUND' } });
      await unchanged(before);
    });
    it('设备列表真实 SQL 失败返回脱敏 500，不刷新或更改原状态', async () => {
      const actor = await signed(await login(await fixture()));
      const before = await snapshot();
      vi.spyOn(deviceProjection, 'readActiveLoginDevices').mockImplementation(
        async (transaction) => {
          await transaction.execute(
            sql`SELECT * FROM folinel_device_management_test_missing_table`,
          );
          return [];
        },
      );
      expect(
        await read(await call(endpoint, 'GET', actor.bearer), 500),
      ).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      await unchanged(before);
    });
    it('独立 Bun HTTP 完成设备列表／当前退出／免费新设备登录，原 Bearer 失效', async () => {
      const owner = await fixture();
      const signal = AbortSignal.timeout(30_000);
      const server = await independentServer(signal);
      try {
        const signIn = () =>
          fetch(`${server.origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: owner.email, password }),
            signal,
          });
        const first = await signed(await signIn());
        const response = await fetch(`${server.origin}${endpoint}`, {
          headers: { authorization: `Bearer ${first.bearer}` },
          signal,
        });
        expect(
          (
            (await read(response)) as { data: { devices: DeviceItem[] } }
          ).data.devices.map(({ id }) => id),
        ).toEqual([first.deviceId]);
        expect(
          await read(
            await fetch(`${server.origin}${endpoint}/${first.deviceId}`, {
              method: 'DELETE',
              headers: { authorization: `Bearer ${first.bearer}` },
              signal,
            }),
          ),
        ).toEqual({ data: { revokedCount: 1 } });
        await read(
          await fetch(`${server.origin}${endpoint}`, {
            headers: { authorization: `Bearer ${first.bearer}` },
            signal,
          }),
          401,
        );
        const second = await signed(await signIn());
        expect(second.deviceId !== first.deviceId).toBe(true);
      } finally {
        await server.stop();
      }
      expect(mail.send).not.toHaveBeenCalled();
    });
    it.each([
      { path: endpoint, method: 'POST' },
      { path: endpoint, method: 'DELETE' },
      { path: `${endpoint}/ignored`, method: 'PATCH' },
      { path: '/api/admin/v1/users/ignored/devices', method: 'GET' },
      { path: '/api/admin/v1/users/ignored/devices/ignored', method: 'DELETE' },
      { path: '/api/auth/revoke-session', method: 'POST' },
    ])(
      '未授权 $method $path 保持关闭，不增加后台或原生绕过',
      async ({ path, method }) => {
        const actor = await signed(await login(await fixture('super_admin')));
        const before = await snapshot();
        expect((await call(path, method, actor.bearer)).status).toBe(404);
        await unchanged(before);
      },
    );
  },
);
