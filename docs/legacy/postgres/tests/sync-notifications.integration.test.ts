import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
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
import * as authConfig from '../src/auth/config';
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
  syncNotificationState,
  user,
  verification,
} from '../src/db/postgres/schema';
import {
  publishOwnSyncNotification,
  queryOwnSyncNotifications,
  syncNotificationLimiters,
} from '../src/routes/sync-notifications/service';

// 保留真实 Better Auth、设备策略和 SQL，SMTP 替身禁止真实发信。
const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));

const { auth, authHandler, createTransactionAuth } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.SYNC_NOTIFICATION_TEST_DATABASE_URL;
const endpoint = '/api/v1/account/sync-notifications';
const password = 'IsolatedSyncNotification123!';
let validated = false;
let number = 0;
const usedUsers = new Set<string>();
const usedDevices = new Set<string>();
type Signed = {
  bearer: string;
  deviceToken: string;
  userId: string;
  deviceId: string;
  sessionId: string;
};
type Latest = { version: string; changedAt: string | null };
type Queried = Latest & { hasChanges: boolean };

function call(
  bearer = '',
  method = 'GET',
  path = endpoint,
  headers: Record<string, string> = {},
  body?: string,
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body }),
    }),
  );
}
async function read(response: Response, status = 200) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  return response.json();
}
async function publish(bearer: string): Promise<Latest> {
  return ((await read(await call(bearer, 'POST'))) as { data: Latest }).data;
}
async function query(bearer: string, afterVersion?: string): Promise<Queried> {
  const params =
    afterVersion === undefined
      ? ''
      : `?${new URLSearchParams({ afterVersion })}`;
  return (
    (await read(await call(bearer, 'GET', `${endpoint}${params}`))) as {
      data: Queried;
    }
  ).data;
}
async function fixture(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  plan?: 'pro' | 'max' | 'lifetime',
) {
  const created = (
    await auth.api.createUser({
      body: {
        email: `sync-notification-${++number}@example.com`,
        name: '隔离同步通知测试',
        role,
        password,
        data: { emailVerified: true },
      },
    })
  ).user;
  usedUsers.add(created.id);
  if (plan)
    await db.insert(membership).values({
      userId: created.id,
      plan,
      expiresAt: plan === 'lifetime' ? null : new Date(Date.now() + 3_600_000),
    });
  return created;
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
async function signed(response: Response): Promise<Signed> {
  expect(response.status).toBe(200);
  const bearer = response.headers.get('set-auth-token');
  const deviceToken = response.headers.get('set-device-token');
  expect(Boolean(bearer) && /^DEV-[a-f0-9]{64}$/.test(deviceToken ?? '')).toBe(
    true,
  );
  const current = await createTransactionAuth(db, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  }).api.getSession({
    headers: new Headers({ authorization: `Bearer ${bearer}` }),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  if (!current?.session.deviceId || !bearer || !deviceToken)
    throw new Error('隔离通知会话未绑定设备。');
  usedDevices.add(`${current.user.id}:${current.session.deviceId}`);
  return {
    bearer,
    deviceToken,
    userId: current.user.id,
    deviceId: current.session.deviceId,
    sessionId: current.session.id,
  };
}
async function snapshot(includeState = true) {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    devices: await db.select().from(loginDevice).orderBy(loginDevice.id),
    memberships: await db
      .select()
      .from(membership)
      .orderBy(membership.userId, membership.plan),
    grants: await db
      .select()
      .from(membershipPointGrant)
      .orderBy(membershipPointGrant.id),
    codes: await db.select().from(redemptionCode).orderBy(redemptionCode.id),
    verification: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
    ...(includeState
      ? {
          notifications: (
            await db
              .select()
              .from(syncNotificationState)
              .orderBy(syncNotificationState.userId)
          ).map((record) => ({
            ...record,
            version: record.version.toString(),
          })),
        }
      : {}),
  });
}
async function unchanged(before: string, includeState = true) {
  // 比较布尔值，断言失败也不发布密码、验证码、token 或设备哈希。
  expect((await snapshot(includeState)) === before).toBe(true);
}
async function seedState(userId: string, version: bigint) {
  await db
    .insert(syncNotificationState)
    .values({ userId, version, changedAt: new Date(Date.now() - 1_000) });
}
function sqlCode(error: unknown) {
  let current = error;
  for (
    let depth = 0;
    depth < 5 && current && typeof current === 'object';
    depth += 1
  ) {
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      /^[A-Z0-9]{5}$/.test(current.code)
    )
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}
async function assertUserLocked(userId: string) {
  let locked = false;
  try {
    await db.transaction((transaction) =>
      transaction
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, userId))
        .for('update', { noWait: true }),
    );
  } catch (error) {
    if (sqlCode(error) !== '55P03') throw new Error('通知用户锁核验失败。');
    locked = true;
  }
  expect(locked).toBe(true);
}
function afterServiceSession(
  change: (
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const original = authConfig.createTransactionAuth;
  let changed = false;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const scoped = original(transaction, options);
      // 不干预 app 前置设备认证，只在本功能显式禁用清理的事务实例中注入故障。
      if (options?.disableVerificationCleanup) {
        const get = scoped.api.getSession;
        vi.spyOn(scoped.api, 'getSession').mockImplementation((async (
          input: Parameters<typeof get>[0],
        ) => {
          const result = await get(input);
          if (!changed) {
            changed = true;
            await change(transaction);
          }
          return result;
        }) as never);
      }
      return scoped;
    },
  );
}
async function failWrites(deferred = false, silent = false) {
  await db.execute(
    sql.raw(
      `CREATE FUNCTION folinel_sync_notification_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${silent ? 'RETURN NULL;' : "RAISE EXCEPTION '隔离同步通知测试写入失败';"} END; $$`,
    ),
  );
  await db.execute(
    sql.raw(
      deferred
        ? 'CREATE CONSTRAINT TRIGGER folinel_sync_notification_test_fault AFTER INSERT OR UPDATE ON sync_notification_state DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION folinel_sync_notification_test_fault()'
        : 'CREATE TRIGGER folinel_sync_notification_test_fault BEFORE INSERT OR UPDATE ON sync_notification_state FOR EACH ROW EXECUTE FUNCTION folinel_sync_notification_test_fault()',
    ),
  );
}
async function independentServer(signal: AbortSignal) {
  const child = spawn(
    'bun',
    ['--no-env-file', 'tests/fixtures/sync-notification-server.ts'],
    {
      env: {
        ...process.env,
        DATABASE_URL: testUrl,
        SMTP_FROM: 'invalid@example.test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    },
  );
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立同步通知服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立同步通知服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('独立同步通知端口无效。'));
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
  '同步通知版本（明确隔离 PostgreSQL／真实认证／SMTP 替身）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请显式配置同步通知独立测试库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_sync_notification_test_[a-z0-9_]+$/.test(
          target.pathname,
        ) ||
        target.search
      )
        throw new Error(
          '只允许本机 folinel_sync_notification_test_ 独立空库。',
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
        syncNotificationState,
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
      vi.useRealTimers();
      mail.send.mockClear();
      if (!validated) return;
      for (const limits of Object.values(syncNotificationLimiters)) {
        for (const id of usedUsers) await limits.account.delete(id);
        for (const key of usedDevices) await limits.device.delete(key);
      }
      usedUsers.clear();
      usedDevices.clear();
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_sync_notification_test_fault ON sync_notification_state`,
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS folinel_sync_notification_test_fault()`,
      );
      for (const table of [
        syncNotificationState,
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
      '%s 原有效绑定 Bearer 可上报／查询本人，不要求近期登录或额外秘密',
      async (role) => {
        const owner = await fixture(role);
        const actor = await signed(await login(owner));
        const old = new Date(Date.now() - 172_800_000);
        await db
          .update(session)
          .set({ createdAt: old, updatedAt: old })
          .where(eq(session.id, actor.sessionId));
        const before = await snapshot(false);
        const result = await publish(actor.bearer);
        expect(result.version).toBe('1');
        expect(Object.keys(result).toSorted()).toEqual([
          'changedAt',
          'version',
        ]);
        expect(Number.isFinite(Date.parse(result.changedAt ?? ''))).toBe(true);
        expect(await query(actor.bearer)).toEqual({
          ...result,
          hasChanges: true,
        });
        expect(await query(actor.bearer, '1')).toEqual({
          ...result,
          hasChanges: false,
        });
        await unchanged(before, false);
        expect(mail.send).not.toHaveBeenCalled();
      },
    );
    it('初始查询为零／空时间／false，不创建状态或清理过期验证码', async () => {
      const actor = await signed(await login(await fixture()));
      await db.insert(verification).values({
        id: 'sync-isolated-expired-proof',
        identifier: 'unrelated-proof',
        value: 'fixed-test-value',
        expiresAt: new Date(Date.now() - 1_000),
      });
      const before = await snapshot();
      expect(await query(actor.bearer)).toEqual({
        version: '0',
        changedAt: null,
        hasChanges: false,
      });
      expect(await query(actor.bearer, '0')).toEqual({
        version: '0',
        changedAt: null,
        hasChanges: false,
      });
      await unchanged(before);
    });
    it('同账号两台设备共享一行最新通知状态，不保存逐设备进度或事件历史', async () => {
      const owner = await fixture('user', 'pro');
      const first = await signed(await login(owner));
      const second = await signed(await login(owner));
      const before = await snapshot(false);
      const one = await publish(first.bearer);
      expect(await query(second.bearer, '0')).toEqual({
        ...one,
        hasChanges: true,
      });
      const two = await publish(second.bearer);
      expect(two.version).toBe('2');
      expect(await query(first.bearer, '1')).toEqual({
        ...two,
        hasChanges: true,
      });
      expect(await query(second.bearer, '2')).toEqual({
        ...two,
        hasChanges: false,
      });
      const records = await db.select().from(syncNotificationState);
      expect(records.length).toBe(1);
      expect(records[0]?.userId).toBe(owner.id);
      expect(records[0]?.version.toString()).toBe('2');
      expect(records[0]?.changedAt.toISOString()).toBe(two.changedAt);
      await unchanged(before, false);
    });
    it('不同账号各自从 1 开始，另一个账号没有可见变更或可选择的目标', async () => {
      const first = await signed(await login(await fixture()));
      const second = await signed(await login(await fixture()));
      await publish(first.bearer);
      expect(await query(second.bearer)).toEqual({
        version: '0',
        changedAt: null,
        hasChanges: false,
      });
      expect((await publish(second.bearer)).version).toBe('1');
      expect((await query(first.bearer, '1')).hasChanges).toBe(false);
      expect((await db.select().from(syncNotificationState)).length).toBe(2);
    });
    it('同次上传的重试允许产生新信号，合并为最新版本而非 exactly-once', async () => {
      const actor = await signed(await login(await fixture()));
      const first = await publish(actor.bearer);
      const second = await publish(actor.bearer);
      expect([first.version, second.version]).toEqual(['1', '2']);
      expect(await query(actor.bearer, '0')).toEqual({
        ...second,
        hasChanges: true,
      });
      expect((await db.select().from(syncNotificationState)).length).toBe(1);
    });
    it('同账号多设备并发发布串行递增，十二次成功没有重复或丢失版本', async () => {
      const owner = await fixture('user', 'pro');
      const first = await signed(await login(owner));
      const second = await signed(await login(owner));
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          publish(index % 2 ? first.bearer : second.bearer),
        ),
      );
      expect(
        results
          .map((result) => BigInt(result.version))
          .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      ).toEqual(Array.from({ length: 12 }, (_, index) => BigInt(index + 1)));
      expect((await query(second.bearer, '11')).version).toBe('12');
      expect((await db.select().from(syncNotificationState)).length).toBe(1);
    });
    it('两个账号并发发布互不共享计数器或锁定主体', async () => {
      const first = await signed(await login(await fixture()));
      const second = await signed(await login(await fixture()));
      await Promise.all(
        [first, second].flatMap((actor) =>
          Array.from({ length: 5 }, () => publish(actor.bearer)),
        ),
      );
      for (const actor of [first, second])
        expect((await query(actor.bearer, '4')).version).toBe('5');
    });
    it('通知版本越过 2^53 后查询、比较和递增均保持精确十进制字符串', async () => {
      const actor = await signed(await login(await fixture()));
      await seedState(actor.userId, 9_007_199_254_740_993n);
      const before = await snapshot();
      expect((await query(actor.bearer, '9007199254740992')).hasChanges).toBe(
        true,
      );
      expect((await query(actor.bearer, '9007199254740993')).hasChanges).toBe(
        false,
      );
      await unchanged(before);
      expect((await publish(actor.bearer)).version).toBe('9007199254740994');
    });
    it('最后一个 bigint 版本可成功发布，耗尽后脱敏 500 且不回绕／重置', async () => {
      const actor = await signed(await login(await fixture()));
      await seedState(actor.userId, 9_223_372_036_854_775_806n);
      const last = await publish(actor.bearer);
      expect(last.version).toBe('9223372036854775807');
      expect(await query(actor.bearer, last.version)).toEqual({
        ...last,
        hasChanges: false,
      });
      const before = await snapshot();
      expect(await read(await call(actor.bearer, 'POST'), 500)).toMatchObject({
        error: { code: 'INTERNAL_SERVER_ERROR' },
      });
      await unchanged(before);
    });
    it.each([false, true])(
      '合法但超前的位置为 409，存在状态 %s 也不静默忽略',
      async (existing) => {
        const actor = await signed(await login(await fixture()));
        if (existing) await publish(actor.bearer);
        const before = await snapshot();
        expect(
          await read(
            await call(actor.bearer, 'GET', `${endpoint}?afterVersion=2`),
            409,
          ),
        ).toMatchObject({ error: { code: 'SYNC_NOTIFICATION_VERSION_AHEAD' } });
        await unchanged(before);
      },
    );
    it.each(['01', '-1', '9223372036854775808'])(
      '非法位置 %s 不触发状态写入或返回当前云端状态',
      async (position) => {
        const actor = await signed(await login(await fixture()));
        const before = await snapshot();
        expect(
          await read(
            await call(
              actor.bearer,
              'GET',
              `${endpoint}?${new URLSearchParams({ afterVersion: position })}`,
            ),
            422,
          ),
        ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        await unchanged(before);
      },
    );
    it('其它账号 Cookie、查询目标、角色、设备秘密不能覆盖原 Bearer', async () => {
      const first = await signed(await login(await fixture()));
      const otherLogin = await login(await fixture());
      const cookie = otherLogin.headers.get('set-cookie')?.split(';')[0];
      const second = await signed(otherLogin);
      if (!cookie) throw new Error('隔离登录未返回 Cookie。');
      const forged = `${endpoint}?userId=${second.userId}&deviceId=${second.deviceId}&role=super_admin&version=999`;
      const before = await snapshot(false);
      expect(
        await read(
          await call(first.bearer, 'POST', forged, {
            cookie,
            'x-device-token': second.deviceToken,
          }),
        ),
      ).toMatchObject({ data: { version: '1' } });
      expect(
        await read(
          await call(first.bearer, 'GET', forged, {
            cookie,
            'x-device-token': second.deviceToken,
          }),
        ),
      ).toMatchObject({ data: { version: '1', hasChanges: true } });
      expect(await query(second.bearer)).toEqual({
        version: '0',
        changedAt: null,
        hasChanges: false,
      });
      await unchanged(before, false);
    });
    it.each([
      {},
      { cookie: 'ignored=session' },
      { authorization: 'Basic ignored' },
    ])('无有效 Bearer 时两个通知接口拒绝 %j，全部状态保持', async (headers) => {
      await signed(await login(await fixture()));
      const before = await snapshot();
      for (const method of ['GET', 'POST'])
        expect(
          await read(await call('', method, endpoint, headers), 401),
        ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      await unchanged(before);
    });
    it('未知和已过期 Bearer 不能上报或查询通知', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.id, actor.sessionId));
      const before = await snapshot();
      for (const token of ['invalid-isolated-bearer', actor.bearer])
        for (const method of ['GET', 'POST'])
          expect(await read(await call(token, method), 401)).toMatchObject({
            error: { code: 'UNAUTHORIZED' },
          });
      await unchanged(before);
    });
    it.each(['banned', 'impersonated'] as const)(
      '停用／代登录 %s 无本人通知资格，不写状态',
      async (state) => {
        const actor = await signed(await login(await fixture()));
        if (state === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, actor.userId));
        else
          await db
            .update(session)
            .set({ impersonatedBy: actor.userId })
            .where(eq(session.id, actor.sessionId));
        const before = await snapshot();
        for (const method of ['GET', 'POST']) {
          const response = await call(actor.bearer, method);
          expect([401, 403].includes(response.status)).toBe(true);
          await read(response, response.status);
        }
        await unchanged(before);
      },
    );
    it('未绑定旧会话在设备前置认证失效，两个接口都不能绕过', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(session)
        .set({ deviceId: null })
        .where(eq(session.id, actor.sessionId));
      for (const method of ['GET', 'POST'])
        expect(await read(await call(actor.bearer, method), 401)).toMatchObject(
          { error: { code: 'UNAUTHORIZED' } },
        );
      expect((await db.select().from(syncNotificationState)).length).toBe(0);
      expect((await db.select().from(session)).length).toBe(0);
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it('服务直接调用也拒绝未绑定会话，不依赖前置插件代写主体', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(session)
        .set({ deviceId: null })
        .where(eq(session.id, actor.sessionId));
      const before = await snapshot();
      expect(
        await publishOwnSyncNotification({
          authorization: `Bearer ${actor.bearer}`,
        }),
      ).toEqual({ status: 'unauthorized' });
      expect(
        await queryOwnSyncNotifications({
          authorization: `Bearer ${actor.bearer}`,
          afterVersion: '0',
        }),
      ).toEqual({ status: 'unauthorized' });
      await unchanged(before);
    });
    it('存量未验证的有效绑定会话沿用本人资格，不顺带验证邮箱', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, actor.userId));
      const before = await snapshot(false);
      expect((await publish(actor.bearer)).version).toBe('1');
      expect((await query(actor.bearer)).hasChanges).toBe(true);
      await unchanged(before, false);
    });
    it('Pro 到期认证缩减后旧设备被拒绝，最近设备仍查询原共享状态', async () => {
      const owner = await fixture('user', 'pro');
      const old = await signed(await login(owner));
      const latest = await signed(await login(owner));
      await publish(old.bearer);
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(membership.userId, owner.id));
      expect((await query(latest.bearer)).version).toBe('1');
      expect(await read(await call(old.bearer, 'POST'), 401)).toMatchObject({
        error: { code: 'UNAUTHORIZED' },
      });
      expect((await query(latest.bearer, '1')).hasChanges).toBe(false);
      expect((await publish(latest.bearer)).version).toBe('2');
    });
    it.each(['max', 'lifetime'] as const)(
      '%s 只沿用已有设备规则，通知不新增会员权益判定',
      async (plan) => {
        const owner = await fixture('user', plan);
        const first = await signed(await login(owner));
        if (plan === 'max') expect((await login(owner)).status).toBe(409);
        else await signed(await login(owner));
        const before = await snapshot(false);
        expect((await publish(first.bearer)).version).toBe('1');
        expect((await query(first.bearer)).hasChanges).toBe(true);
        await unchanged(before, false);
      },
    );
    it('按设备退出后旧 Bearer 失效，但通知状态和设备凭据不被删除／重置', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      const latest = await publish(actor.bearer);
      await read(
        await call(
          actor.bearer,
          'DELETE',
          `/api/v1/account/devices/${actor.deviceId}`,
        ),
      );
      for (const method of ['GET', 'POST'])
        await read(await call(actor.bearer, method), 401);
      const renewed = await signed(await login(owner, actor.deviceToken));
      expect(await query(renewed.bearer)).toEqual({
        ...latest,
        hasChanges: true,
      });
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it.each([
      { action: 'publish', scope: 'device', method: 'POST', points: 30 },
      { action: 'publish', scope: 'account', method: 'POST', points: 60 },
      { action: 'query', scope: 'device', method: 'GET', points: 120 },
      { action: 'query', scope: 'account', method: 'GET', points: 600 },
    ] as const)(
      '$action／$scope 到达独立配额后为 429，未写入状态且有整数重试秒数',
      async ({ action, scope, method, points }) => {
        const actor = await signed(await login(await fixture()));
        const limiter = syncNotificationLimiters[action][scope];
        expect(limiter.points).toBe(points);
        const key =
          scope === 'account'
            ? actor.userId
            : `${actor.userId}:${actor.deviceId}`;
        await limiter.set(key, points - 1, 60);
        await read(await call(actor.bearer, method));
        const before = await snapshot();
        const response = await call(actor.bearer, method);
        expect(await read(response, 429)).toMatchObject({
          error: { code: 'RATE_LIMITED' },
        });
        expect(
          /^[1-9][0-9]*$/.test(response.headers.get('retry-after') ?? ''),
        ).toBe(true);
        expect(Number(response.headers.get('retry-after')) <= 60).toBe(true);
        await unchanged(before);
        const unrelated = await signed(await login(await fixture()));
        await read(await call(unrelated.bearer, method));
      },
    );
    it('同安装重登／伪造设备查询不能绕过 30 次发布限流，查询额度保持独立', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      for (let index = 0; index < 30; index += 1)
        expect((await publish(actor.bearer)).version).toBe(String(index + 1));
      const renewed = await signed(await login(owner, actor.deviceToken));
      expect(renewed.deviceId).toBe(actor.deviceId);
      const before = await snapshot();
      expect(
        await read(
          await call(
            renewed.bearer,
            'POST',
            `${endpoint}?deviceId=forged&userId=forged`,
          ),
          429,
        ),
      ).toMatchObject({ error: { code: 'RATE_LIMITED' } });
      expect((await query(renewed.bearer)).version).toBe('30');
      await unchanged(before);
    });
    it('同账号三台设备合计 60 次发布，新设备也不能绕过账号配额', async () => {
      const owner = await fixture('user', 'pro');
      for (let device = 0; device < 3; device += 1) {
        const actor = await signed(await login(owner));
        for (let index = 0; index < 20; index += 1) await publish(actor.bearer);
      }
      const fourth = await signed(await login(owner));
      const before = await snapshot();
      expect(await read(await call(fourth.bearer, 'POST'), 429)).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect((await query(fourth.bearer)).version).toBe('60');
      await unchanged(before);
    });
    it.each(['GET', 'POST'])(
      '%s 并发争用最后一次设备额度时仅一条成功，不超发或漏写版本',
      async (method) => {
        const actor = await signed(await login(await fixture()));
        const limiter =
          syncNotificationLimiters[method === 'GET' ? 'query' : 'publish']
            .device;
        await limiter.set(
          `${actor.userId}:${actor.deviceId}`,
          limiter.points - 1,
          60,
        );
        const before = await snapshot(false);
        const results = await Promise.all([
          call(actor.bearer, method),
          call(actor.bearer, method),
        ]);
        expect(results.map((result) => result.status).toSorted()).toEqual([
          200, 429,
        ]);
        for (const result of results) await read(result, result.status);
        const rows = await db.select().from(syncNotificationState);
        expect(rows.length).toBe(method === 'GET' ? 0 : 1);
        if (method === 'POST') expect(rows[0]?.version.toString()).toBe('1');
        await unchanged(before, false);
      },
    );
    it('已进入限流的 SQL 失败也消耗尝试额度，但失败的通知版本完整回滚', async () => {
      const actor = await signed(await login(await fixture()));
      const key = `${actor.userId}:${actor.deviceId}`;
      await syncNotificationLimiters.publish.device.set(key, 29, 60);
      await failWrites();
      const before = await snapshot();
      await read(await call(actor.bearer, 'POST'), 500);
      await read(await call(actor.bearer, 'POST'), 429);
      await unchanged(before);
    });
    it.each(['GET', 'POST'])(
      '%s 通用限流库未知错误不能冒充成功或放行，不发布日志',
      async (method) => {
        const actor = await signed(await login(await fixture()));
        const before = await snapshot();
        vi.spyOn(
          syncNotificationLimiters[method === 'GET' ? 'query' : 'publish']
            .device,
          'consume',
        ).mockRejectedValue(new Error('不应回显的限流存储异常'));
        expect(await read(await call(actor.bearer, method), 500)).toMatchObject(
          { error: { code: 'INTERNAL_SERVER_ERROR' } },
        );
        await unchanged(before);
      },
    );
    it.each([
      { existing: false, deferred: false, silent: false },
      { existing: true, deferred: false, silent: false },
      { existing: false, deferred: true, silent: false },
      { existing: true, deferred: true, silent: false },
      { existing: false, deferred: false, silent: true },
      { existing: true, deferred: false, silent: true },
    ])(
      '状态存在 $existing／延迟提交 $deferred／静默漏写 $silent 必须回滚且不泄露错误',
      async ({ existing, deferred, silent }) => {
        const actor = await signed(await login(await fixture()));
        if (existing) await seedState(actor.userId, 7n);
        const before = await snapshot();
        await failWrites(deferred, silent);
        const logs = [
          vi.spyOn(console, 'error').mockImplementation(() => {}),
          vi.spyOn(console, 'warn').mockImplementation(() => {}),
          vi.spyOn(console, 'log').mockImplementation(() => {}),
          vi.spyOn(console, 'info').mockImplementation(() => {}),
        ];
        expect(await read(await call(actor.bearer, 'POST'), 500)).toEqual({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: '服务暂时不可用，请稍后重试。',
          },
        });
        await unchanged(before);
        expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
      },
    );
    it('明确提交失败不留版本空洞，同一会话重试从原最新值继续', async () => {
      const actor = await signed(await login(await fixture()));
      await seedState(actor.userId, 7n);
      await failWrites(true);
      await read(await call(actor.bearer, 'POST'), 500);
      await db.execute(
        sql`DROP TRIGGER folinel_sync_notification_test_fault ON sync_notification_state`,
      );
      await db.execute(
        sql`DROP FUNCTION folinel_sync_notification_test_fault()`,
      );
      expect((await publish(actor.bearer)).version).toBe('8');
    });
    it.each(['before', 'after'] as const)(
      '真实 %s 触发器篡改计数不能发布假成功，保存核验回滚',
      async (when) => {
        const actor = await signed(await login(await fixture()));
        await seedState(actor.userId, 7n);
        const before = await snapshot();
        await db.execute(
          sql.raw(
            `CREATE FUNCTION folinel_sync_notification_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${
              when === 'before'
                ? 'NEW.version := NEW.version + 1;'
                : 'IF pg_trigger_depth() = 1 THEN UPDATE sync_notification_state SET version = NEW.version + 1 WHERE user_id = NEW.user_id; END IF;'
            } RETURN NEW; END; $$`,
          ),
        );
        await db.execute(
          sql.raw(
            `CREATE TRIGGER folinel_sync_notification_test_fault ${when.toUpperCase()} INSERT OR UPDATE ON sync_notification_state FOR EACH ROW EXECUTE FUNCTION folinel_sync_notification_test_fault()`,
          ),
        );
        await read(await call(actor.bearer, 'POST'), 500);
        await unchanged(before);
      },
    );
    it.each(['owner', 'session'] as const)(
      '发布期间改变 %s 必须回滚账号／会话和通知，不扩张本步副作用',
      async (target) => {
        const actor = await signed(await login(await fixture()));
        const before = await snapshot();
        await db.execute(
          sql.raw(
            `CREATE FUNCTION folinel_sync_notification_test_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${
              target === 'owner'
                ? `UPDATE public."user" SET name = name || '异常测试修改' WHERE id = NEW.user_id;`
                : 'UPDATE public.session SET device_id = NULL WHERE user_id = NEW.user_id;'
            } RETURN NEW; END; $$`,
          ),
        );
        await db.execute(
          sql`CREATE TRIGGER folinel_sync_notification_test_fault AFTER INSERT OR UPDATE ON sync_notification_state FOR EACH ROW EXECUTE FUNCTION folinel_sync_notification_test_fault()`,
        );
        await read(await call(actor.bearer, 'POST'), 500);
        await unchanged(before);
      },
    );
    it('发布持同序用户锁，锁后认证和当前会话锁不能省略', async () => {
      const actor = await signed(await login(await fixture()));
      const original = policy.lockCurrentSession;
      vi.spyOn(policy, 'lockCurrentSession').mockImplementation(
        async (...args) => {
          const result = await original(...args);
          await assertUserLocked(actor.userId);
          return result;
        },
      );
      expect((await publish(actor.bearer)).version).toBe('1');
    });
    it('等待用户锁前同设备重登，锁后重新认证拒绝旧 Bearer，不补发通知', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      await seedState(actor.userId, 7n);
      const original = policy.lockManagementUsers;
      let renewed: Signed | undefined;
      vi.spyOn(policy, 'lockManagementUsers').mockImplementation(
        async (...args) => {
          renewed = await signed(await login(owner, actor.deviceToken));
          return original(...args);
        },
      );
      await read(await call(actor.bearer, 'POST'), 401);
      expect(renewed !== undefined).toBe(true);
      expect(
        (await db.select().from(syncNotificationState))[0]?.version.toString(),
      ).toBe('7');
    });
    it('等待用户锁前账号停用，重新认证拒绝旧资格，不递增版本', async () => {
      const actor = await signed(await login(await fixture()));
      await seedState(actor.userId, 7n);
      const original = policy.lockManagementUsers;
      vi.spyOn(policy, 'lockManagementUsers').mockImplementation(
        async (...args) => {
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, actor.userId));
          return original(...args);
        },
      );
      const response = await call(actor.bearer, 'POST');
      expect([401, 403].includes(response.status)).toBe(true);
      await read(response, response.status);
      expect(
        (await db.select().from(syncNotificationState))[0]?.version.toString(),
      ).toBe('7');
    });
    it('发布已保存但原会话在途过期，返回 401 并回滚本次通知', async () => {
      const actor = await signed(await login(await fixture()));
      const [current] = await db
        .select()
        .from(session)
        .where(eq(session.id, actor.sessionId));
      if (!current) throw new Error('隔离通知会话不存在。');
      const before = await snapshot();
      const original = policy.lockCurrentSession;
      vi.spyOn(policy, 'lockCurrentSession').mockImplementation(
        async (...args) => {
          const result = await original(...args);
          vi.spyOn(Date, 'now').mockReturnValue(current.expiresAt.getTime());
          return result;
        },
      );
      await read(await call(actor.bearer, 'POST'), 401);
      await unchanged(before);
    });
    it('只读查询的原会话在途过期，不返回迟到状态也不修改行', async () => {
      const actor = await signed(await login(await fixture()));
      await seedState(actor.userId, 7n);
      const [current] = await db
        .select()
        .from(session)
        .where(eq(session.id, actor.sessionId));
      if (!current) throw new Error('隔离通知会话不存在。');
      const before = await snapshot();
      afterServiceSession(async () => {
        vi.spyOn(Date, 'now').mockReturnValue(current.expiresAt.getTime());
      });
      await read(await call(actor.bearer), 401);
      await unchanged(before);
    });
    it('查询与认证共用只读快照，并发发布后下一次查询仍能发现新信号', async () => {
      const actor = await signed(await login(await fixture()));
      const first = await publish(actor.bearer);
      afterServiceSession(async () => {
        expect((await publish(actor.bearer)).version).toBe('2');
      });
      expect(await query(actor.bearer, '1')).toEqual({
        ...first,
        hasChanges: false,
      });
      expect((await query(actor.bearer, '1')).hasChanges).toBe(true);
    });
    it('通知查询真实 SQL 失败脱敏，不伪装无变化或刷新会话', async () => {
      const actor = await signed(await login(await fixture()));
      const before = await snapshot();
      await db.execute(
        sql`ALTER TABLE sync_notification_state RENAME TO folinel_sync_notification_test_unavailable`,
      );
      try {
        expect(await read(await call(actor.bearer), 500)).toEqual({
          error: {
            code: 'INTERNAL_SERVER_ERROR',
            message: '服务暂时不可用，请稍后重试。',
          },
        });
      } finally {
        await db.execute(
          sql`ALTER TABLE folinel_sync_notification_test_unavailable RENAME TO sync_notification_state`,
        );
      }
      await unchanged(before);
    });
    it.each([
      { value: '0', code: '23514' },
      { value: '-1', code: '23514' },
      { value: '9223372036854775808', code: '22003' },
    ])('数据库拒绝非法版本 $value，不留下坏状态', async ({ value, code }) => {
      const actor = await signed(await login(await fixture()));
      const before = await snapshot();
      let caught: unknown;
      try {
        await db.execute(
          sql`INSERT INTO sync_notification_state (user_id, version) VALUES (${actor.userId}, ${value}::bigint)`,
        );
      } catch (error) {
        caught = error;
      }
      expect(sqlCode(caught)).toBe(code);
      await unchanged(before);
    });
    it('通知表拒绝无限时间、外部账号和重复账号，每账号只保留一行', async () => {
      const actor = await signed(await login(await fixture()));
      for (const [statement, code] of [
        [
          sql`INSERT INTO sync_notification_state (user_id, version, changed_at) VALUES (${actor.userId}, 1, 'infinity'::timestamptz)`,
          '23514',
        ],
        [
          sql`INSERT INTO sync_notification_state (user_id, version) VALUES ('unknown-isolated-account', 1)`,
          '23503',
        ],
      ] as const) {
        let caught: unknown;
        try {
          await db.execute(statement);
        } catch (error) {
          caught = error;
        }
        expect(sqlCode(caught)).toBe(code);
      }
      await publish(actor.bearer);
      let caught: unknown;
      try {
        await seedState(actor.userId, 2n);
      } catch (error) {
        caught = error;
      }
      expect(sqlCode(caught)).toBe('23505');
      expect((await query(actor.bearer)).version).toBe('1');
    });
    it.each(['10000-01-01 00:00:00+00', '294200-01-01 00:00:00+00'])(
      '数据库有限但超出标准 JSON 时间范围 %s 时拒绝读取／发布，不先提交坏响应',
      async (date) => {
        const actor = await signed(await login(await fixture()));
        await db.execute(
          sql`INSERT INTO sync_notification_state (user_id, version, changed_at) VALUES (${actor.userId}, 7, ${date}::timestamptz)`,
        );
        const before = await snapshot();
        for (const method of ['GET', 'POST'])
          await read(await call(actor.bearer, method), 500);
        await unchanged(before);
      },
    );
    it('通知表启用 RLS、无公开策略或客户端权限，不提供直接造版本入口', async () => {
      const { rows } = await db.execute(
        sql`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sync_notification_state'::regclass`,
      );
      expect(rows[0]?.relrowsecurity).toBe(true);
      const policies = await db.execute(
        sql`SELECT count(*)::int AS count FROM pg_policies WHERE schemaname = 'public' AND tablename = 'sync_notification_state'`,
      );
      expect(policies.rows[0]?.count).toBe(0);
      const grants = await db.execute(
        sql`SELECT count(*)::int AS count FROM information_schema.table_privileges WHERE table_schema = 'public' AND table_name = 'sync_notification_state' AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role')`,
      );
      expect(grants.rows[0]?.count).toBe(0);
    });
    it('独立 Bun HTTP 接受省略／普通空正文，拒绝正文；重启后原 Bearer 仍查到持久版本', async () => {
      const owner = await fixture();
      const signal = AbortSignal.timeout(30_000);
      const server = await independentServer(signal);
      let actor: Signed | undefined;
      let latest: Latest | undefined;
      try {
        actor = await signed(
          await fetch(`${server.origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: owner.email, password }),
            signal,
          }),
        );
        const headers = { authorization: `Bearer ${actor.bearer}` };
        latest = (
          (await read(
            await fetch(`${server.origin}${endpoint}`, {
              method: 'POST',
              headers,
              signal,
            }),
          )) as { data: Latest }
        ).data;
        expect(latest.version).toBe('1');
        expect(
          await read(
            await fetch(`${server.origin}${endpoint}`, {
              method: 'POST',
              headers,
              body: '',
              signal,
            }),
          ),
        ).toMatchObject({ data: { version: '2' } });
        for (const body of ['{}', 'null', 'not-a-sync-payload'])
          expect(
            await read(
              await fetch(`${server.origin}${endpoint}`, {
                method: 'POST',
                headers: { ...headers, 'content-type': 'application/json' },
                body,
                signal,
              }),
              422,
            ),
          ).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
        const response = await fetch(
          `${server.origin}${endpoint}?afterVersion=0`,
          { headers, signal },
        );
        latest = ((await read(response)) as { data: Queried }).data;
        expect(latest.version).toBe('2');
      } finally {
        await server.stop();
      }
      if (!actor || !latest) throw new Error('独立 HTTP 未建立通知状态。');
      const restarted = await independentServer(signal);
      try {
        const response = await fetch(
          `${restarted.origin}${endpoint}?afterVersion=1`,
          { headers: { authorization: `Bearer ${actor.bearer}` }, signal },
        );
        expect(await read(response)).toMatchObject({
          data: { version: '2', changedAt: latest.changedAt, hasChanges: true },
        });
      } finally {
        await restarted.stop();
      }
      expect(mail.send).not.toHaveBeenCalled();
    }, 30_000);
    it.each([
      { path: endpoint, method: 'DELETE' },
      { path: endpoint, method: 'PATCH' },
      { path: `${endpoint}/stream`, method: 'POST' },
      { path: `${endpoint}/confirm`, method: 'POST' },
      { path: '/api/admin/v1/users/ignored/sync-notifications', method: 'GET' },
    ])(
      '未授权 $method $path 不添加后台、逐条确认、删除或 SSE',
      async ({ path, method }) => {
        const actor = await signed(await login(await fixture('super_admin')));
        const before = await snapshot();
        expect((await call(actor.bearer, method, path)).status).toBe(404);
        await unchanged(before);
      },
    );
  },
);
