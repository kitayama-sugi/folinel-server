import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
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
  SYNC_NOTIFICATION_CHANNEL,
  syncNotificationSignalKey,
} from '../src/routes/sync-notifications/channel';
import { createSyncNotificationStreamHub } from '../src/routes/sync-notifications/stream-hub';
import * as runtimeFactory from '../src/routes/sync-notifications/stream-runtime';

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));
const { auth, authHandler, createTransactionAuth } = authConfig;
const testUrl = process.env.SYNC_STREAM_TEST_DATABASE_URL;
const endpoint = '/api/v1/account/sync-notifications';
const streamPath = `${endpoint}/stream`;
const password = 'IsolatedSyncStream123!';
let app: ReturnType<typeof createApp>;
let hub: ReturnType<typeof createSyncNotificationStreamHub>;
let validated = false;
let number = 0;
type Signed = {
  bearer: string;
  deviceToken: string;
  userId: string;
  deviceId: string;
  sessionId: string;
};
type Frame = { event: string; id?: string; data: unknown; retry?: string };
type Collector = ReturnType<typeof collect>;
const collectors = new Set<Collector>();
const servers = new Set<{ origin: string; stop: () => Promise<void> }>();

function call(
  bearer = '',
  path = endpoint,
  method = 'GET',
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
async function json(response: Response, status = 200) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  return response.json();
}
async function fixture(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  plan?: 'pro' | 'max' | 'lifetime',
) {
  const created = (
    await auth.api.createUser({
      body: {
        email: `sync-stream-${++number}@example.com`,
        name: '隔离实时同步测试',
        role,
        password,
        data: { emailVerified: true },
      },
    })
  ).user;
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
    throw new Error('隔离 SSE 会话没有绑定。');
  return {
    bearer,
    deviceToken,
    userId: current.user.id,
    deviceId: current.session.deviceId,
    sessionId: current.session.id,
  };
}
function collect(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-accel-buffering')).toBe('no');
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
  if (!response.body) throw new Error('SSE 无响应流。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(event?: string, timeout = 8_000): Promise<Frame | undefined> {
      const signal = AbortSignal.timeout(timeout);
      let rejectTimeout!: (reason: Error) => void;
      const timedOut = new Promise<never>((_, reject) => {
        rejectTimeout = reject;
      });
      const onAbort = () =>
        rejectTimeout(new Error('未在测试期限内收到 SSE 帧。'));
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          const end = buffer.indexOf('\n\n');
          if (end >= 0) {
            const text = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const fields: Record<string, string> = {};
            for (const line of text.split('\n')) {
              const colon = line.indexOf(':');
              if (colon >= 0)
                fields[line.slice(0, colon)] = line
                  .slice(colon + 1)
                  .trimStart();
            }
            if (!fields.data) continue;
            const frame = {
              event: fields.event ?? 'message',
              ...(fields.id === undefined ? {} : { id: fields.id }),
              data: JSON.parse(fields.data) as unknown,
              ...(fields.retry === undefined ? {} : { retry: fields.retry }),
            };
            if (!event || frame.event === event) return frame;
            continue;
          }
          const chunk = await Promise.race([reader.read(), timedOut]);
          if (chunk.done) return undefined;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    async close() {
      await reader.cancel().catch(() => {});
    },
  };
}
async function connect(
  bearer: string,
  suffix = '',
  headers: Record<string, string> = {},
) {
  const stream = collect(
    await call(bearer, `${streamPath}${suffix}`, 'GET', headers),
  );
  collectors.add(stream);
  return stream;
}
async function publish(bearer: string) {
  return (
    (await json(await call(bearer, endpoint, 'POST'))) as {
      data: { version: string; changedAt: string };
    }
  ).data;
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
  expect((await snapshot(includeState)) === before).toBe(true);
}
async function resources() {
  const { rows } = await db.execute(
    sql`SELECT application_name AS name, count(*)::int AS count, bool_and(state = 'idle' AND xact_start IS NULL) AS idle FROM pg_stat_activity WHERE datname=current_database() AND application_name IN ('folinel-sync-listen','folinel-sync-check') GROUP BY application_name ORDER BY application_name`,
  );
  return rows;
}
async function server() {
  const child = spawn(
    'bun',
    ['--no-env-file', 'tests/fixtures/sync-stream-server.ts'],
    {
      env: {
        ...process.env,
        DATABASE_URL: testUrl,
        SMTP_FROM: 'invalid@example.test',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      signal: AbortSignal.timeout(60_000),
    },
  );
  let errorOutput = false;
  child.stderr.on('data', () => {
    errorOutput = true;
  });
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () => reject(new Error('隔离 SSE HTTP 启动失败。')));
      child.once('exit', () => reject(new Error('隔离 SSE HTTP 提前退出。')));
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('隔离 SSE 端口无效。'));
        }
      });
    });
    const value = {
      origin: `http://127.0.0.1:${port}`,
      stop: async () => {
        child.kill('SIGTERM');
        await closed;
        if (errorOutput)
          throw new Error('隔离 SSE HTTP 出现未预期的错误输出，未回显内容。');
      },
    };
    servers.add(value);
    return value;
  } catch (error) {
    child.kill('SIGTERM');
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

describe.skipIf(!testUrl)(
  'SSE（真实 Better Auth／专用 PostgreSQL／独立 Bun HTTP）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('必须明确配置 SSE 隔离库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_sync_stream_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      )
        throw new Error('仅允许本机 folinel_sync_stream_test_ 独立空库。');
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
          .map((record) => record.domain)
          .toSorted(),
      ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
      expect(postgresPool.options.max).toBe(1);
      const { rows } = await db.execute(
        sql`SELECT NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='folinel_sync_stream_test_failure') AS clean`,
      );
      expect(rows[0]?.clean).toBe(true);
      validated = true;
    });
    beforeEach(() => {
      hub = createSyncNotificationStreamHub();
      app = createApp(authHandler, {
        docsEnabled: false,
        syncNotificationStreamHub: hub,
      });
    });
    afterEach(async () => {
      for (const collector of collectors) await collector.close();
      collectors.clear();
      for (const child of servers) await child.stop();
      servers.clear();
      await hub.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
      mail.send.mockClear();
      if (!validated) return;
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_sync_stream_test_failure ON sync_notification_state`,
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS folinel_sync_stream_test_failure()`,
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
      expect((await resources()).length).toBe(0);
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it.each(['user', 'admin', 'super_admin'] as const)(
      '%s 原有效绑定 Bearer 接收初始／实时信号，不要求近期登录',
      async (role) => {
        const actor = await signed(await login(await fixture(role)));
        const old = new Date(Date.now() - 172_800_000);
        await db
          .update(session)
          .set({ createdAt: old, updatedAt: old })
          .where(eq(session.id, actor.sessionId));
        const before = await snapshot(false);
        const stream = await connect(actor.bearer);
        expect(await stream.next()).toMatchObject({
          event: 'sync-notification',
          id: '0',
          data: { data: { version: '0', changedAt: null } },
        });
        const accepted = await publish(actor.bearer);
        expect(await stream.next('sync-notification')).toMatchObject({
          id: '1',
          data: { data: accepted },
        });
        await unchanged(before, false);
        expect(mail.send).not.toHaveBeenCalled();
      },
    );
    it('同账号多个设备共享变更，不向另一个账号泄露版本或目标字段', async () => {
      const owner = await fixture('user', 'pro');
      const first = await signed(await login(owner));
      const second = await signed(await login(owner));
      const other = await signed(await login(await fixture()));
      const a = await connect(first.bearer);
      const b = await connect(second.bearer);
      const c = await connect(other.bearer);
      await a.next();
      await b.next();
      await c.next();
      let receivedOther = false;
      const blocked = c.next('sync-notification').then((value) => {
        receivedOther = value !== undefined;
        return value;
      });
      const accepted = await publish(first.bearer);
      for (const stream of [a, b]) {
        const value = await stream.next('sync-notification');
        if (!value) throw new Error('测试通知提前结束。');
        expect(value?.data).toEqual({ data: accepted });
        expect(
          Object.keys((value.data as { data: object }).data).toSorted(),
        ).toEqual(['changedAt', 'version']);
      }
      expect(receivedOther).toBe(false);
      await c.close();
      await blocked;
    });
    it('并发上报可合并为最新版本，不依赖逐条事件回放', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      await Promise.all(
        Array.from({ length: 10 }, () => publish(actor.bearer)),
      );
      let latest = '0';
      while (latest !== '10') {
        const frame = await stream.next('sync-notification');
        if (!frame?.id) throw new Error('并发通知提前结束。');
        expect(BigInt(frame.id) > BigInt(latest)).toBe(true);
        latest = frame.id;
      }
      expect((await db.select().from(syncNotificationState)).length).toBe(1);
    });
    it('重连／相同 Last-Event-ID 总发送最新状态，不推进服务端完成位置', async () => {
      const actor = await signed(await login(await fixture()));
      const first = await connect(actor.bearer);
      await first.next();
      await first.close();
      await publish(actor.bearer);
      const accepted = await publish(actor.bearer);
      const before = await snapshot();
      const reopened = await connect(actor.bearer, '?afterVersion=2', {
        'last-event-id': '2',
      });
      expect(await reopened.next()).toMatchObject({
        id: '2',
        data: { data: accepted },
      });
      await unchanged(before);
    });
    it('超过 2^53 的通知 ID／data 仍是精确字符串', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .insert(syncNotificationState)
        .values({ userId: actor.userId, version: 9_007_199_254_740_993n });
      const stream = await connect(
        actor.bearer,
        '?afterVersion=9007199254740992',
      );
      expect(await stream.next()).toMatchObject({
        id: '9007199254740993',
        data: { data: { version: '9007199254740993' } },
      });
      await publish(actor.bearer);
      expect(await stream.next('sync-notification')).toMatchObject({
        id: '9007199254740994',
        data: { data: { version: '9007199254740994' } },
      });
    });
    it.each([
      { suffix: '?afterVersion=01', headers: {}, status: 422 },
      { suffix: '?afterVersion=9223372036854775808', headers: {}, status: 422 },
      { suffix: '?afterVersion=0&afterVersion=1', headers: {}, status: 422 },
      { suffix: '', headers: { 'last-event-id': '-1' }, status: 422 },
      { suffix: '', headers: { 'last-event-id': '1' }, status: 409 },
      { suffix: '?afterVersion=1', headers: {}, status: 409 },
    ])(
      '开流前拒绝非法／超前位置 $suffix $headers，不返回 200 流',
      async ({ suffix, headers, status }) => {
        const actor = await signed(await login(await fixture()));
        const before = await snapshot();
        expect(
          await json(
            await call(actor.bearer, `${streamPath}${suffix}`, 'GET', headers),
            status,
          ),
        ).toMatchObject({
          error: {
            code:
              status === 409
                ? 'SYNC_NOTIFICATION_VERSION_AHEAD'
                : 'INVALID_REQUEST',
          },
        });
        expect(hub.stats().connections).toBe(0);
        await unchanged(before);
      },
    );
    it.each([
      {},
      { cookie: 'ignored=session' },
      { authorization: 'Basic ignored' },
    ])('匿名／Cookie／Basic %j 不能进入实时通道', async (headers) => {
      expect(
        await json(await call('', streamPath, 'GET', headers), 401),
      ).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
      expect(hub.stats().connections).toBe(0);
    });
    it('Cookie／设备秘密和伪造主体查询不能覆盖原 Bearer', async () => {
      const actor = await signed(await login(await fixture()));
      const response = await login(await fixture());
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      const other = await signed(response);
      if (!cookie) throw new Error('隔离 Cookie 缺失。');
      const stream = await connect(
        actor.bearer,
        `?userId=${other.userId}&deviceId=${other.deviceId}&role=super_admin`,
        { cookie, 'x-device-token': other.deviceToken },
      );
      await stream.next();
      const accepted = await publish(actor.bearer);
      expect((await stream.next('sync-notification'))?.data).toEqual({
        data: accepted,
      });
      expect((await db.select().from(syncNotificationState))[0]?.userId).toBe(
        actor.userId,
      );
    });
    it.each(['expired', 'unbound', 'banned', 'impersonated'] as const)(
      '无有效本人资格 %s 开始前拒绝，不遗留监听租约',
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
            .set(
              state === 'expired'
                ? { expiresAt: new Date(Date.now() - 1) }
                : state === 'unbound'
                  ? { deviceId: null }
                  : { impersonatedBy: actor.userId },
            )
            .where(eq(session.id, actor.sessionId));
        const response = await call(actor.bearer, streamPath);
        expect([401, 403].includes(response.status)).toBe(true);
        await json(response, response.status);
        expect(hub.stats().connections).toBe(0);
      },
    );
    it.each(['revoked', 'banned', 'impersonated', 'unbound'] as const)(
      '连接中 %s 在下一次资格检查清空待发状态并断流',
      async (state) => {
        const actor = await signed(await login(await fixture()));
        const stream = await connect(actor.bearer);
        await stream.next();
        if (state === 'revoked')
          await db.delete(session).where(eq(session.id, actor.sessionId));
        else if (state === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, actor.userId));
        else
          await db
            .update(session)
            .set(
              state === 'unbound'
                ? { deviceId: null }
                : { impersonatedBy: actor.userId },
            )
            .where(eq(session.id, actor.sessionId));
        await hub.refresh();
        const frame = await stream.next();
        if (!frame) throw new Error('测试未返回固定结束信息。');
        expect(frame?.event).toBe('sync-error');
        expect(
          ['UNAUTHORIZED', 'FORBIDDEN'].includes(
            (frame.data as { error: { code: string } }).error.code,
          ),
        ).toBe(true);
        expect(await stream.next()).toBeUndefined();
      },
    );
    it('同设备重登使原 Bearer 的 SSE 结束，新会话仍读取共享状态', async () => {
      const owner = await fixture();
      const actor = await signed(await login(owner));
      const stream = await connect(actor.bearer);
      await stream.next();
      const renewed = await signed(await login(owner, actor.deviceToken));
      await hub.refresh();
      expect(await stream.next()).toMatchObject({
        event: 'sync-error',
        data: { error: { code: 'UNAUTHORIZED' } },
      });
      const next = await connect(renewed.bearer);
      expect(await next.next()).toMatchObject({ id: '0' });
    });
    it('本人按设备退出通过原官方撤销路径结束对应流，不影响另一设备', async () => {
      const owner = await fixture('user', 'pro');
      const first = await signed(await login(owner));
      const remaining = await signed(await login(owner));
      const a = await connect(first.bearer);
      const b = await connect(remaining.bearer);
      await a.next();
      await b.next();
      await json(
        await call(
          remaining.bearer,
          `/api/v1/account/devices/${first.deviceId}`,
          'DELETE',
        ),
      );
      await hub.refresh();
      expect(await a.next()).toMatchObject({
        event: 'sync-error',
        data: { error: { code: 'UNAUTHORIZED' } },
      });
      await publish(remaining.bearer);
      expect(await b.next('sync-notification')).toMatchObject({ id: '1' });
      expect((await db.select().from(loginDevice)).length).toBe(2);
    });
    it('真实会话自然到期即使无新上报也关闭，不永久占用实时资源', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() + 2_000) })
        .where(eq(session.id, actor.sessionId));
      const stream = await connect(actor.bearer);
      expect(await stream.next()).toMatchObject({ id: '0' });
      expect(await stream.next('sync-error')).toMatchObject({
        data: { error: { code: 'UNAUTHORIZED' } },
      });
      expect(await stream.next()).toBeUndefined();
      await hub.stop();
      expect((await resources()).length).toBe(0);
    }, 12_000);
    it('真实静默撤销不依赖手动 refresh 或新发布，十秒周期主动关闭流', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      await db.delete(session).where(eq(session.id, actor.sessionId));
      expect(await stream.next('sync-error', 12_000)).toMatchObject({
        data: { error: { code: 'UNAUTHORIZED' } },
      });
      expect(await stream.next()).toBeUndefined();
    }, 15_000);
    it('Pro 到期主动复核原设备规则，只保留最近登录设备的流', async () => {
      const owner = await fixture('user', 'pro');
      const first = await signed(await login(owner));
      const latest = await signed(await login(owner));
      const a = await connect(first.bearer);
      const b = await connect(latest.bearer);
      await a.next();
      await b.next();
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      await hub.refresh();
      expect(await a.next()).toMatchObject({
        event: 'sync-error',
        data: { error: { code: 'UNAUTHORIZED' } },
      });
      await publish(latest.bearer);
      expect(await b.next('sync-notification')).toMatchObject({ id: '1' });
      expect((await db.select().from(loginDevice)).length).toBe(2);
    });
    it('存量未验证但有效绑定会话沿用本人资格，不顺带验证邮箱', async () => {
      const actor = await signed(await login(await fixture()));
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, actor.userId));
      const before = await snapshot();
      const stream = await connect(actor.bearer);
      await stream.next();
      await hub.refresh();
      await unchanged(before);
    });
    it('开流、持续读取和发布不清理无关过期验证码或刷新账号／会话', async () => {
      const actor = await signed(await login(await fixture()));
      await db.insert(verification).values({
        id: `sync-stream-expired-${number}`,
        identifier: 'isolated-sync-stream-expired-verification',
        value: 'isolated-hashed-test-value',
        expiresAt: new Date(Date.now() - 60_000),
      });
      const before = await snapshot(false);
      const stream = await connect(actor.bearer);
      await stream.next();
      await hub.refresh();
      await publish(actor.bearer);
      await stream.next('sync-notification');
      await unchanged(before, false);
    });
    it('同设备两流之外为 429，退出流不注销会话，释放后可重新连接', async () => {
      const actor = await signed(await login(await fixture()));
      const first = await connect(actor.bearer);
      const second = await connect(actor.bearer);
      await first.next();
      await second.next();
      const before = await snapshot();
      const response = await call(actor.bearer, streamPath);
      expect(await json(response, 429)).toMatchObject({
        error: { code: 'RATE_LIMITED' },
      });
      expect(
        /^[1-9][0-9]*$/.test(response.headers.get('retry-after') ?? ''),
      ).toBe(true);
      await first.close();
      const third = await connect(actor.bearer);
      await third.next();
      await unchanged(before);
    });
    it('多个客户端共享两条额外数据库连接，无长期事务，也不会借走业务池唯一连接', async () => {
      const owner = await fixture('user', 'pro');
      const a = await signed(await login(owner));
      const b = await signed(await login(owner));
      const first = await connect(a.bearer);
      const second = await connect(b.bearer);
      await first.next();
      await second.next();
      const rows = await resources();
      expect(rows).toEqual([
        { name: 'folinel-sync-check', count: 1, idle: true },
        { name: 'folinel-sync-listen', count: 1, idle: true },
      ]);
      expect(hub.stats()).toMatchObject({
        connections: 2,
        listenerConnections: 1,
        queryPoolConnections: 1,
      });
      await publish(a.bearer);
      expect(await second.next('sync-notification')).toMatchObject({ id: '1' });
    });
    it('第一次 LISTEN 前已提交的上报仍被初始新快照发现，不等周期补查', async () => {
      const actor = await signed(await login(await fixture()));
      const make = runtimeFactory.createPgSyncStreamRuntime;
      vi.spyOn(runtimeFactory, 'createPgSyncStreamRuntime').mockImplementation(
        () => {
          const runtime = make();
          const query = runtime.listener.query.bind(runtime.listener);
          vi.spyOn(runtime.listener, 'query').mockImplementation(
            async (text: string) => {
              if (text.startsWith('LISTEN')) await publish(actor.bearer);
              return query(text);
            },
          );
          return runtime;
        },
      );
      await hub.stop();
      hub = createSyncNotificationStreamHub();
      app = createApp(authHandler, {
        docsEnabled: false,
        syncNotificationStreamHub: hub,
      });
      const stream = await connect(actor.bearer);
      expect(await stream.next()).toMatchObject({ id: '1' });
    });
    it('LISTEN 完成前会话到期必须重新鉴权，不能提交迟到的 200 流', async () => {
      const actor = await signed(await login(await fixture()));
      const make = runtimeFactory.createPgSyncStreamRuntime;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      vi.spyOn(runtimeFactory, 'createPgSyncStreamRuntime').mockImplementation(
        () => {
          const runtime = make();
          const query = runtime.listener.query.bind(runtime.listener);
          vi.spyOn(runtime.listener, 'query').mockImplementation(
            async (text) => {
              const result = await query(text);
              if (text.startsWith('LISTEN')) {
                entered.resolve();
                await resume.promise;
              }
              return result;
            },
          );
          return runtime;
        },
      );
      await hub.stop();
      hub = createSyncNotificationStreamHub();
      app = createApp(authHandler, {
        docsEnabled: false,
        syncNotificationStreamHub: hub,
      });
      const pending = call(actor.bearer, streamPath);
      try {
        await entered.promise;
        await db
          .update(session)
          .set({ expiresAt: new Date(Date.now() - 1) })
          .where(eq(session.id, actor.sessionId));
        resume.resolve();
        await json(await pending, 401);
        expect(hub.stats().connections).toBe(0);
      } finally {
        resume.resolve();
        await pending;
      }
    });
    it('真实 SQL 等待有五秒期限，开流返回固定 503 并关闭查询池，不无限等待锁', async () => {
      const actor = await signed(await login(await fixture()));
      const blocker = new Client({
        connectionString: testUrl,
        connectionTimeoutMillis: 5_000,
        application_name: 'folinel-sync-test-blocker',
      });
      const logs = [
        vi.spyOn(console, 'error').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
      ];
      await blocker.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          'LOCK TABLE sync_notification_state IN ACCESS EXCLUSIVE MODE',
        );
        const response = await call(actor.bearer, streamPath);
        expect(await json(response, 503)).toEqual({
          error: {
            code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
            message: '同步通知暂时不可用，请稍后重新连接。',
          },
        });
        await hub.stop();
        expect((await resources()).length).toBe(0);
        expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
      } finally {
        await blocker.query('ROLLBACK').catch(() => {});
        await blocker.end();
      }
    }, 12_000);
    it('真实 pg_notify 在发布事务 COMMIT 前不输出，提交后才推送', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const make = authConfig.createTransactionAuth;
      const dialect = new PgDialect();
      vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
        (transaction, options) => {
          const scoped = make(transaction, options);
          if (options?.disableVerificationCleanup) {
            const execute = transaction.execute.bind(transaction);
            vi.spyOn(transaction, 'execute').mockImplementation((async (
              statement: Parameters<typeof transaction.execute>[0],
            ) => {
              const result = await execute(statement);
              const text =
                typeof statement === 'string'
                  ? statement
                  : dialect.sqlToQuery(statement.getSQL()).sql;
              if (text.includes('pg_notify')) {
                entered.resolve();
                await resume.promise;
              }
              return result;
            }) as typeof transaction.execute);
          }
          return scoped;
        },
      );
      let pushed = false;
      const waiting = stream.next('sync-notification').then((value) => {
        pushed = value !== undefined;
        return value;
      });
      const publishing = call(actor.bearer, endpoint, 'POST');
      try {
        await entered.promise;
        expect(pushed).toBe(false);
        resume.resolve();
        await json(await publishing);
        expect(await waiting).toMatchObject({ id: '1' });
      } finally {
        resume.resolve();
        await publishing.catch(() => undefined);
      }
    });
    it('延迟 COMMIT 真实失败回滚版本与 NOTIFY，不推送未提交的信号', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      await db.execute(
        sql`CREATE FUNCTION folinel_sync_stream_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '隔离 SSE 提交失败'; END; $$`,
      );
      await db.execute(
        sql`CREATE CONSTRAINT TRIGGER folinel_sync_stream_test_failure AFTER INSERT OR UPDATE ON sync_notification_state DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION folinel_sync_stream_test_failure()`,
      );
      const before = await snapshot();
      let pushed = false;
      const waiting = stream.next('sync-notification').then((value) => {
        pushed = value !== undefined;
        return value;
      });
      const logs = [
        vi.spyOn(console, 'error').mockImplementation(() => {}),
        vi.spyOn(console, 'warn').mockImplementation(() => {}),
      ];
      await json(await call(actor.bearer, endpoint, 'POST'), 500);
      await hub.refresh();
      expect(pushed).toBe(false);
      await unchanged(before);
      expect(logs.every((log) => log.mock.calls.length === 0)).toBe(true);
      await stream.close();
      await waiting;
    });
    it('可伪造 NOTIFY 仅唤醒查库，不能产生权威版本或跨账号信号', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      let pushed = false;
      const waiting = stream.next('sync-notification').then((value) => {
        pushed = value !== undefined;
        return value;
      });
      await db.execute(
        sql`SELECT pg_notify(${SYNC_NOTIFICATION_CHANNEL}, ${syncNotificationSignalKey(actor.userId)})`,
      );
      await db.execute(
        sql`SELECT pg_notify(${SYNC_NOTIFICATION_CHANNEL}, 'invalid-payload')`,
      );
      await hub.refresh();
      expect(pushed).toBe(false);
      expect((await db.select().from(syncNotificationState)).length).toBe(0);
      await stream.close();
      await waiting;
    });
    it('监听连接被数据库关闭时断流，重新连接恢复而不是静默保持假实时', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      await db.execute(
        sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND application_name='folinel-sync-listen'`,
      );
      expect(await stream.next()).toMatchObject({
        event: 'sync-error',
        data: { error: { code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE' } },
      });
      const reopened = await connect(actor.bearer);
      expect(await reopened.next()).toMatchObject({ id: '0' });
      await publish(actor.bearer);
      expect(await reopened.next('sync-notification')).toMatchObject({
        id: '1',
      });
    });
    it('真实 SSE 查询池故障失败关闭，不泄露 SQL／凭据或保留不断流假象', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      await db.execute(
        sql`ALTER TABLE sync_notification_state RENAME TO folinel_sync_stream_test_unavailable`,
      );
      try {
        await hub.refresh();
        expect(await stream.next()).toMatchObject({
          event: 'sync-error',
          data: { error: { code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE' } },
        });
      } finally {
        await db.execute(
          sql`ALTER TABLE folinel_sync_stream_test_unavailable RENAME TO sync_notification_state`,
        );
      }
    });
    it('不发新信号也有原生心跳，客户端取消等待时释放 PostgreSQL 资源', async () => {
      const actor = await signed(await login(await fixture()));
      const stream = await connect(actor.bearer);
      await stream.next();
      const frame = await stream.next('heartbeat');
      expect(frame?.id).toBeUndefined();
      expect(frame?.data).toEqual({ data: {} });
      await stream.close();
      await hub.stop();
      expect((await resources()).length).toBe(0);
    }, 10_000);
    it('两个独立 Bun 服务跨进程共享信号，HTTP 取消等待／另一长流停服后无遗留连接', async () => {
      const owner = await fixture('user', 'pro');
      const a = await signed(await login(owner));
      const b = await signed(await login(owner));
      const one = await server();
      const two = await server();
      const first = collect(
        await fetch(`${one.origin}${streamPath}`, {
          headers: { authorization: `Bearer ${a.bearer}` },
          signal: AbortSignal.timeout(30_000),
        }),
      );
      const second = collect(
        await fetch(`${two.origin}${streamPath}`, {
          headers: { authorization: `Bearer ${b.bearer}` },
          signal: AbortSignal.timeout(30_000),
        }),
      );
      collectors.add(first);
      collectors.add(second);
      await first.next();
      await second.next();
      await json(
        await fetch(`${one.origin}${endpoint}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${a.bearer}` },
          signal: AbortSignal.timeout(10_000),
        }),
      );
      expect(await first.next('sync-notification')).toMatchObject({ id: '1' });
      expect(await second.next('sync-notification')).toMatchObject({ id: '1' });
      const blocked = first.next('sync-notification');
      await first.close();
      expect(await blocked).toBeUndefined();
      collectors.delete(first);
      await vi.waitFor(
        async () => {
          expect(await resources()).toEqual([
            { name: 'folinel-sync-check', count: 1, idle: true },
            { name: 'folinel-sync-listen', count: 1, idle: true },
          ]);
        },
        { timeout: 5_000, interval: 50 },
      );
      await one.stop();
      servers.delete(one);
      await two.stop();
      servers.delete(two);
      expect((await resources()).length).toBe(0);
      expect(mail.send).not.toHaveBeenCalled();
    }, 30_000);
    it.each([
      { path: streamPath, method: 'POST' },
      { path: streamPath, method: 'DELETE' },
      { path: `${streamPath}/confirm`, method: 'POST' },
      {
        path: '/api/admin/v1/users/ignored/sync-notifications/stream',
        method: 'GET',
      },
    ])(
      '未授权 $method $path 不扩张后台、确认或修改入口',
      async ({ path, method }) => {
        const actor = await signed(await login(await fixture('super_admin')));
        const before = await snapshot();
        expect((await call(actor.bearer, path, method)).status).toBe(404);
        await unchanged(before);
      },
    );
  },
);
