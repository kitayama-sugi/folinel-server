import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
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
import * as devices from '../src/auth/login-devices';
import {
  registrationCodeLimiter,
  registrationConfirmLimiter,
} from '../src/auth/registration';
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

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));
const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.DEVICE_TEST_DATABASE_URL;
const password = 'IsolatedDevicePassword123!';
const usedEmails = new Set<string>();
let validated = false;
let number = 0;

async function fixture(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  verified = true,
) {
  const email = `device-${++number}@example.com`;
  usedEmails.add(email);
  return (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离设备测试',
        role,
        password,
        data: { emailVerified: verified },
      },
    })
  ).user;
}
function call(
  path: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
function login(
  owner: { email: string },
  deviceToken?: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return call(
    '/api/auth/sign-in/email',
    'POST',
    { email: owner.email, password, ...extra },
    {
      ...headers,
      ...(deviceToken === undefined ? {} : { 'x-device-token': deviceToken }),
    },
  );
}
async function signed(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bearer = response.headers.get('set-auth-token');
  const deviceToken = response.headers.get('set-device-token');
  expect(Boolean(bearer)).toBe(true);
  expect(
    typeof deviceToken === 'string' && /^DEV-[a-f0-9]{64}$/.test(deviceToken),
  ).toBe(true);
  const result = (await response.json()) as {
    token: string;
    user: { id: string; role: string };
  };
  const current = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${bearer}` }),
    query: { disableRefresh: true },
  });
  expect(
    current?.user.id === result.user.id &&
      current.session.token === result.token &&
      Boolean(current.session.deviceId),
  ).toBe(true);
  return {
    bearer: bearer as string,
    deviceToken: deviceToken as string,
    userId: result.user.id,
    current: current as NonNullable<typeof current>,
  };
}
async function rejected(
  response: Response,
  status: number,
  code: string,
  native = true,
) {
  expect(response.status).toBe(status);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const result = (await response.json()) as {
    code?: string;
    error?: { code: string };
  };
  expect(native ? result.code : result.error?.code).toBe(code);
  expect(
    ['set-cookie', 'set-auth-token', 'set-device-token'].some((name) =>
      response.headers.has(name),
    ),
  ).toBe(false);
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
    otps: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}
async function unchanged(before: string) {
  // 只比较布尔值；断言失败也不打印密码、OTP、Bearer 或设备秘密。
  expect((await snapshot()) === before).toBe(true);
}
async function entitlement(
  userId: string,
  plan: 'pro' | 'max' | 'lifetime' = 'pro',
) {
  await db.insert(membership).values({
    userId,
    plan,
    expiresAt: plan === 'lifetime' ? null : new Date(Date.now() + 60_000),
  });
}
async function live(owner: { id: string }) {
  return db
    .select({
      id: session.id,
      deviceId: session.deviceId,
      expiresAt: session.expiresAt,
    })
    .from(session)
    .where(eq(session.userId, owner.id));
}
async function readCurrent(token: string) {
  return call('/api/auth/get-session', 'GET', undefined, {
    authorization: `Bearer ${token}`,
  });
}
async function issueRegistration() {
  const email = `device-registration-${++number}@example.com`;
  usedEmails.add(email);
  const response = await call('/api/v1/auth/register', 'POST', {
    email,
    password,
  });
  expect(response.status).toBe(200);
  const otp = mail.send.mock.calls.at(-1)?.[1];
  expect(typeof otp === 'string' && /^[0-9]{6}$/.test(otp)).toBe(true);
  return { email, password, otp: otp as string };
}
async function failWrites(
  table: 'login_device' | 'audit_event',
  deferred = false,
) {
  await db.execute(
    sql`CREATE FUNCTION folinel_device_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '隔离设备测试写入失败'; END; $$`,
  );
  await db.execute(
    sql.raw(
      deferred
        ? `CREATE CONSTRAINT TRIGGER folinel_device_test_failure AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION folinel_device_test_failure()`
        : `CREATE TRIGGER folinel_device_test_failure BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION folinel_device_test_failure()`,
    ),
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
      child.once('error', () => reject(new Error('独立设备服务器启动失败。')));
      child.once('exit', () => reject(new Error('独立设备服务器提前退出。')));
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('独立设备服务器端口无效。'));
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
  '设备绑定与登录限额（明确隔离 PostgreSQL／SMTP 替身）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请显式配置设备独立测试库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_device_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      )
        throw new Error('只允许本机 folinel_device_test_ 独立空库。');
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
    beforeEach(() => {
      mail.send.mockResolvedValue(undefined);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      mail.send.mockClear();
      if (!validated) return;
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_device_test_failure ON login_device`,
      );
      await db.execute(
        sql`DROP TRIGGER IF EXISTS folinel_device_test_failure ON audit_event`,
      );
      await db.execute(
        sql`DROP FUNCTION IF EXISTS folinel_device_test_failure()`,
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
      for (const email of usedEmails) {
        await registrationCodeLimiter.delete(email);
        await registrationConfirmLimiter.delete(email);
      }
      usedEmails.clear();
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('免费首次密码登录绑定设备，只保存秘密哈希及服务端会话关联', async () => {
      const owner = await fixture();
      const current = await signed(await login(owner));
      const stored = await db
        .select()
        .from(loginDevice)
        .where(eq(loginDevice.userId, owner.id));
      expect(stored.length).toBe(1);
      expect(
        stored[0]?.credentialHash ===
          devices.hashDeviceToken(current.deviceToken),
      ).toBe(true);
      expect(stored[0]?.id === current.current.session.deviceId).toBe(true);
      expect(
        (await db.select({ type: auditEvent.eventType }).from(auditEvent)).map(
          (row) => row.type,
        ),
      ).toEqual(['session.device_logged_in']);
    });
    it.each(['user', 'admin', 'super_admin'] as const)(
      '免费 %s 新设备超限不踢旧设备，也不因角色豁免',
      async (role) => {
        const owner = await fixture(role);
        const first = await signed(await login(owner));
        const before = await snapshot();
        await rejected(await login(owner), 409, 'DEVICE_LIMIT_REACHED');
        await unchanged(before);
        expect((await readCurrent(first.bearer)).status).toBe(200);
      },
    );
    it('相同 IP／User-Agent 和旧 Cookie／Bearer 不代替安装凭据', async () => {
      const owner = await fixture();
      const first = await signed(
        await login(
          owner,
          undefined,
          {},
          {
            'user-agent': 'isolated-device-client',
            'x-forwarded-for': '127.0.0.1',
          },
        ),
      );
      const before = await snapshot();
      await rejected(
        await login(
          owner,
          undefined,
          {},
          {
            'user-agent': 'isolated-device-client',
            'x-forwarded-for': '127.0.0.1',
            authorization: `Bearer ${first.bearer}`,
          },
        ),
        409,
        'DEVICE_LIMIT_REACHED',
      );
      await unchanged(before);
    });
    it('同设备正确密码重登只保留新会话，原 Bearer 不复活', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      const second = await signed(await login(owner, first.deviceToken));
      expect(second.deviceToken === first.deviceToken).toBe(true);
      expect(
        second.current.session.deviceId === first.current.session.deviceId,
      ).toBe(true);
      expect((await live(owner)).length).toBe(1);
      expect(await (await readCurrent(first.bearer)).json()).toBeNull();
    });
    it('正文设备 ID／秘密／角色不能绕过免费一台', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      const before = await snapshot();
      await rejected(
        await login(owner, undefined, {
          deviceId: first.current.session.deviceId,
          deviceToken: first.deviceToken,
          role: 'super_admin',
          deviceLimit: null,
        }),
        409,
        'DEVICE_LIMIT_REACHED',
      );
      await unchanged(before);
    });
    it('错误密码先被原生认证拒绝，不披露别人的设备归属或名额', async () => {
      const first = await fixture();
      const second = await fixture();
      const device = await signed(await login(first));
      const before = await snapshot();
      await rejected(
        await login(second, device.deviceToken, {
          password: 'WrongDevicePassword123!',
        }),
        401,
        'INVALID_EMAIL_OR_PASSWORD',
      );
      await unchanged(before);
    });
    it('正确密码不能复用跨账号设备凭据，失败不建立任何新设备／会话', async () => {
      const first = await fixture();
      const second = await fixture();
      const device = await signed(await login(first));
      const before = await snapshot();
      await rejected(
        await login(second, device.deviceToken),
        403,
        'DEVICE_CREDENTIAL_INVALID',
      );
      await unchanged(before);
    });
    it('格式正确但未知的设备秘密不默认为新安装', async () => {
      const owner = await fixture();
      const before = await snapshot();
      await rejected(
        await login(owner, `DEV-${'f'.repeat(64)}`),
        403,
        'DEVICE_CREDENTIAL_INVALID',
      );
      await unchanged(before);
    });
    it('设备头格式错误返回项目 422，不回显秘密或消费登录状态', async () => {
      const owner = await fixture();
      const before = await snapshot();
      await rejected(
        await login(owner, 'private-invalid-device-value'),
        422,
        'INVALID_REQUEST',
        false,
      );
      await unchanged(before);
    });
    it.each(['pro', 'lifetime'] as const)(
      '有效 %s 可登录多个安装，同设备重登不影响其他设备',
      async (plan) => {
        const owner = await fixture();
        await entitlement(owner.id, plan);
        const first = await signed(await login(owner));
        const second = await signed(await login(owner));
        const third = await signed(await login(owner));
        await signed(await login(owner, first.deviceToken));
        expect((await live(owner)).length).toBe(3);
        expect(await (await readCurrent(first.bearer)).json()).toBeNull();
        expect((await (await readCurrent(second.bearer)).json()) !== null).toBe(
          true,
        );
        expect((await (await readCurrent(third.bearer)).json()) !== null).toBe(
          true,
        );
      },
    );
    it('只有 Max 的账号仍为免费设备额度，既有 Max 日期不改变', async () => {
      const owner = await fixture();
      await entitlement(owner.id, 'max');
      await signed(await login(owner));
      const before = await snapshot();
      await rejected(await login(owner), 409, 'DEVICE_LIMIT_REACHED');
      await unchanged(before);
    });
    it('Pro 到期后认证检查保留最近登录一台，旧 Bearer 及 Cookie 均失效', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const firstResponse = await login(owner);
      const cookie = firstResponse.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ');
      const first = await signed(firstResponse);
      const second = await signed(await login(owner));
      const third = await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      await rejected(
        await call('/api/v1/account/sessions', 'GET', undefined, {
          authorization: `Bearer ${first.bearer}`,
        }),
        401,
        'UNAUTHORIZED',
        false,
      );
      const saved = await live(owner);
      expect(saved.length).toBe(1);
      expect(saved[0]?.id === third.current.session.id).toBe(true);
      expect(await (await readCurrent(second.bearer)).json()).toBeNull();
      expect(
        await (
          await call('/api/auth/get-session', 'GET', undefined, { cookie })
        ).json(),
      ).toBeNull();
      expect((await (await readCurrent(third.bearer)).json()) !== null).toBe(
        true,
      );
    });
    it('到期后正确密码的新设备登录先提交缩减，再拒绝超限新设备', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const first = await signed(await login(owner));
      const second = await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      await rejected(await login(owner), 409, 'DEVICE_LIMIT_REACHED');
      const records = await live(owner);
      expect(records.length).toBe(1);
      expect(records[0]?.id === second.current.session.id).toBe(true);
      expect((await db.select().from(loginDevice)).length).toBe(2);
      expect(await (await readCurrent(first.bearer)).json()).toBeNull();
    });
    it('Pro 到期后的最近设备重登可提交缩减和新会话，不误把被撤销设备当作保留设备', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const first = await signed(await login(owner));
      const recent = await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      const renewed = await signed(await login(owner, recent.deviceToken));
      expect(renewed.deviceToken).toBe(recent.deviceToken);
      expect((await live(owner)).map((row) => row.id)).toEqual([
        renewed.current.session.id,
      ]);
      expect(await (await readCurrent(first.bearer)).json()).toBeNull();
      expect(await (await readCurrent(recent.bearer)).json()).toBeNull();
    });
    it('Pro 续期不会复活缩减时撤销的旧会话，原设备可重新登录', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const first = await signed(await login(owner));
      const second = await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      await readCurrent(second.bearer);
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() + 60_000) })
        .where(eq(membership.userId, owner.id));
      expect(await (await readCurrent(first.bearer)).json()).toBeNull();
      await signed(await login(owner, first.deviceToken));
      expect((await live(owner)).length).toBe(2);
    });
    it('免费退出后释放名额，但设备记录和本人重登凭据保留', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      expect(
        (
          await call(
            '/api/auth/sign-out',
            'POST',
            {},
            { authorization: `Bearer ${first.bearer}` },
          )
        ).status,
      ).toBe(200);
      expect((await live(owner)).length).toBe(0);
      await signed(await login(owner, first.deviceToken));
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it('全部会话过期的设备不占用免费新设备名额', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(session.id, first.current.session.id));
      await signed(await login(owner));
      expect((await db.select().from(loginDevice)).length).toBe(2);
      expect(
        (await live(owner)).filter(
          (entry) => entry.expiresAt.getTime() > Date.now(),
        ).length,
      ).toBe(1);
    });
    it('超过 100 个不同设备到期后完整缩减，不能使用库默认枚举上限', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const first = await signed(await login(owner));
      const base = new Date();
      const rows = await db
        .insert(loginDevice)
        .values(
          Array.from({ length: 109 }, (_, index) => ({
            userId: owner.id,
            credentialHash: devices.hashDeviceToken(
              devices.generateDeviceToken(),
            ),
            createdAt: base,
            lastLoggedInAt: new Date(base.getTime() + index + 1),
          })),
        )
        .returning({ id: loginDevice.id });
      const entries = rows.map((row) => ({
        id: randomUUID(),
        token: randomUUID(),
        userId: owner.id,
        deviceId: row.id,
        createdAt: base,
        updatedAt: base,
        expiresAt: new Date(base.getTime() + 86_400_000),
      }));
      await db.insert(session).values(entries);
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      await rejected(
        await call('/api/v1/account/sessions', 'GET', undefined, {
          authorization: `Bearer ${first.bearer}`,
        }),
        401,
        'UNAUTHORIZED',
        false,
      );
      const remaining = await live(owner);
      expect(remaining.length).toBe(1);
      expect(remaining[0]?.id === entries.at(-1)?.id).toBe(true);
      expect((await db.select().from(loginDevice)).length).toBe(110);
    });
    it('原生表单登录也经过事务绑定／限额及官方 Origin 检查，不走无绑定回退', async () => {
      const owner = await fixture();
      const send = (deviceToken?: string) =>
        app.handle(
          new Request('http://localhost/api/auth/sign-in/email', {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              origin: process.env.BETTER_AUTH_URL as string,
              ...(deviceToken ? { 'x-device-token': deviceToken } : {}),
            },
            body: new URLSearchParams({ email: owner.email, password }),
          }),
        );
      const first = await signed(await send());
      await rejected(await send(), 409, 'DEVICE_LIMIT_REACHED');
      await signed(await send(first.deviceToken));
      expect((await live(owner)).length).toBe(1);
    });
    it('未绑定旧会话无法进入本人／管理业务或原生查询，账号数据不清空', async () => {
      const owner = await fixture('super_admin');
      const legacy = await (await auth.$context).internalAdapter.createSession(
        owner.id,
      );
      if (!legacy) throw new Error('旧会话测试准备失败。');
      await rejected(
        await call('/api/admin/v1/me', 'GET', undefined, {
          authorization: `Bearer ${legacy.token}`,
        }),
        401,
        'UNAUTHORIZED',
        false,
      );
      expect(await (await readCurrent(legacy.token)).json()).toBeNull();
      expect((await db.select().from(user)).length).toBe(1);
      expect((await db.select().from(account)).length).toBe(1);
      await signed(await login(owner));
    });
    it('直接调用原 handler 也不能建立没有事务设备上下文的公开会话', async () => {
      const owner = await fixture();
      const before = await snapshot();
      let prevented = false;
      try {
        const response = await auth.handler(
          new Request('http://localhost/api/auth/sign-in/email', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: owner.email, password }),
          }),
        );
        prevented = response.status === 403;
      } catch (error) {
        prevented =
          error instanceof APIError &&
          error.statusCode === 403 &&
          error.body?.code === 'DEVICE_BINDING_REQUIRED';
      }
      expect(prevented).toBe(true);
      await unchanged(before);
    });
    it('并发免费新设备登录只有一个成功，不能超发名额', async () => {
      const owner = await fixture();
      const results = await Promise.all([login(owner), login(owner)]);
      expect(results.map((response) => response.status).toSorted()).toEqual([
        200, 409,
      ]);
      await signed(
        results.find((response) => response.status === 200) as Response,
      );
      await rejected(
        results.find((response) => response.status === 409) as Response,
        409,
        'DEVICE_LIMIT_REACHED',
      );
      expect((await live(owner)).length).toBe(1);
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it('并发同设备重登串行替换，最终只有一个有效会话', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      const results = await Promise.all([
        login(owner, first.deviceToken),
        login(owner, first.deviceToken),
      ]);
      expect(results.map((response) => response.status)).toEqual([200, 200]);
      expect((await live(owner)).length).toBe(1);
      expect((await db.select().from(loginDevice)).length).toBe(1);
    });
    it.each(['login_device', 'audit_event'] as const)(
      '%s 真实写入失败回滚设备与新会话，不发布任何凭据',
      async (table) => {
        const owner = await fixture();
        const before = await snapshot();
        await failWrites(table);
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        await rejected(await login(owner), 500, 'INTERNAL_SERVER_ERROR', false);
        expect(logged).not.toHaveBeenCalled();
        await unchanged(before);
      },
    );
    it('同设备重登审计失败时旧会话和设备时间一并恢复', async () => {
      const owner = await fixture();
      const first = await signed(await login(owner));
      const before = await snapshot();
      await failWrites('audit_event');
      await rejected(
        await login(owner, first.deviceToken),
        500,
        'INTERNAL_SERVER_ERROR',
        false,
      );
      await unchanged(before);
    });
    it('真实 COMMIT 阶段失败回滚新设备／新会话／审计', async () => {
      const owner = await fixture();
      const before = await snapshot();
      await failWrites('login_device', true);
      await rejected(await login(owner), 500, 'INTERNAL_SERVER_ERROR', false);
      await unchanged(before);
    });
    it('到期撤销审计失败时认证拒绝 500，不回退到未约束会话', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      const first = await signed(await login(owner));
      await signed(await login(owner));
      await db
        .update(membership)
        .set({ expiresAt: new Date(Date.now() - 1) })
        .where(eq(membership.userId, owner.id));
      const before = await snapshot();
      await failWrites('audit_event');
      await rejected(
        await call('/api/v1/account/sessions', 'GET', undefined, {
          authorization: `Bearer ${first.bearer}`,
        }),
        500,
        'INTERNAL_SERVER_ERROR',
        false,
      );
      await unchanged(before);
    });
    it('创建后 Pro 额度降低时最后复核回滚新登录，不自动踢旧设备', async () => {
      const owner = await fixture();
      await entitlement(owner.id);
      await signed(await login(owner));
      const before = await snapshot();
      const original = devices.recordDeviceLogin;
      vi.spyOn(devices, 'recordDeviceLogin').mockImplementation(
        async (transaction, attempt) => {
          await original(transaction, attempt);
          await transaction
            .update(membership)
            .set({ expiresAt: new Date(Date.now() - 1) })
            .where(eq(membership.userId, owner.id));
        },
      );
      await rejected(await login(owner), 409, 'DEVICE_LIMIT_REACHED');
      await unchanged(before);
    });
    it('注册 OTP 确认自动登录也绑定免费设备，秘密只在响应头发布', async () => {
      const body = await issueRegistration();
      const response = await call(
        '/api/v1/auth/verify-registration',
        'POST',
        body,
      );
      expect(response.status).toBe(200);
      const result = (await response.json()) as {
        data: { token: string; user: { id: string } };
      };
      expect(Object.keys(result.data).toSorted()).toEqual(['token', 'user']);
      expect(
        /^DEV-[a-f0-9]{64}$/.test(
          response.headers.get('set-device-token') ?? '',
        ),
      ).toBe(true);
      expect((await db.select().from(loginDevice)).length).toBe(1);
      expect((await db.select().from(session))[0]?.deviceId !== null).toBe(
        true,
      );
      expect(
        (await (await readCurrent(result.data.token)).json()) !== null,
      ).toBe(true);
    });
    it('错误注册 OTP 不创建设备，官方错误次数仍持久保存', async () => {
      const body = await issueRegistration();
      const response = await call('/api/v1/auth/verify-registration', 'POST', {
        ...body,
        otp: body.otp === '000000' ? '111111' : '000000',
      });
      await rejected(response, 400, 'INVALID_VERIFICATION_CODE', false);
      expect((await db.select().from(loginDevice)).length).toBe(0);
      expect((await db.select().from(session)).length).toBe(0);
      expect((await db.select().from(user)).length).toBe(0);
    });
    it('注册不能复用其他账号设备秘密；失败恢复 OTP 和待创建账号', async () => {
      const owner = await fixture();
      const existing = await signed(await login(owner));
      const body = await issueRegistration();
      const before = await snapshot();
      await rejected(
        await call('/api/v1/auth/verify-registration', 'POST', body, {
          'x-device-token': existing.deviceToken,
        }),
        403,
        'DEVICE_CREDENTIAL_INVALID',
        false,
      );
      await unchanged(before);
      expect(
        (await call('/api/v1/auth/verify-registration', 'POST', body)).status,
      ).toBe(200);
    });
    it('注册设备审计失败回滚 OTP／密码／账号／设备，正确码可重试', async () => {
      const body = await issueRegistration();
      const before = await snapshot();
      await failWrites('audit_event');
      await rejected(
        await call('/api/v1/auth/verify-registration', 'POST', body),
        500,
        'INTERNAL_SERVER_ERROR',
        false,
      );
      await unchanged(before);
      await db.execute(
        sql`DROP TRIGGER folinel_device_test_failure ON audit_event`,
      );
      expect(
        (await call('/api/v1/auth/verify-registration', 'POST', body)).status,
      ).toBe(200);
    });
    it('设备最后复核耗尽 OTP 期限时不能发布注册会话，全部状态可回滚', async () => {
      const body = await issueRegistration();
      const before = await snapshot();
      const original = devices.assertDeviceLoginSaved;
      const expiredNow = Date.now() + 601_000;
      vi.spyOn(devices, 'assertDeviceLoginSaved').mockImplementation(
        async (...args) => {
          await original(...args);
          vi.spyOn(Date, 'now').mockReturnValue(expiredNow);
        },
      );
      await rejected(
        await call('/api/v1/auth/verify-registration', 'POST', body),
        410,
        'REGISTRATION_CODE_EXPIRED',
        false,
      );
      await unchanged(before);
    });
    it('数据库复合外键禁止跨用户设备关联，而不是只检查设备存在', async () => {
      const first = await fixture();
      const second = await fixture();
      const one = await signed(await login(first));
      const two = await signed(await login(second));
      let denied = false;
      try {
        await db
          .update(session)
          .set({ deviceId: one.current.session.deviceId as string })
          .where(eq(session.id, two.current.session.id));
      } catch (error) {
        const cause =
          error && typeof error === 'object' && 'cause' in error
            ? error.cause
            : error;
        denied = Boolean(
          cause &&
            typeof cause === 'object' &&
            'code' in cause &&
            cause.code === '23503',
        );
      }
      expect(denied).toBe(true);
      expect(
        (await live(second))[0]?.deviceId === two.current.session.deviceId,
      ).toBe(true);
    });
    it('设备表启用 RLS，默认无客户端权限，显式授予 SELECT 仍不能读到其他设备', async () => {
      const owner = await fixture();
      await signed(await login(owner));
      const flags = await db.execute(
        sql`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.login_device'::regclass`,
      );
      expect(flags.rows[0]?.relrowsecurity).toBe(true);
      await db.execute(sql`CREATE ROLE folinel_device_test_client NOLOGIN`);
      try {
        const permission = await db.execute(
          sql`SELECT has_table_privilege('folinel_device_test_client', 'public.login_device', 'SELECT') AS allowed`,
        );
        expect(permission.rows[0]?.allowed).toBe(false);
        await db.execute(
          sql`GRANT SELECT ON public.login_device TO folinel_device_test_client`,
        );
        await db.transaction(async (transaction) => {
          await transaction.execute(
            sql`SET LOCAL ROLE folinel_device_test_client`,
          );
          expect((await transaction.select().from(loginDevice)).length).toBe(0);
        });
      } finally {
        await db.execute(
          sql`REVOKE ALL ON public.login_device FROM folinel_device_test_client`,
        );
        await db.execute(sql`DROP ROLE folinel_device_test_client`);
      }
    });
    it.each([
      '/api/auth/update-session',
      '/api/auth/sign-in/email-otp',
      '/api/auth/multi-session/set-active',
      '/api/auth/device/code',
    ])('关闭原生 %s 不能绕过设备策略', async (path) => {
      expect((await call(path, 'POST', {})).status).toBe(404);
      expect((await db.select().from(loginDevice)).length).toBe(0);
    });
    it('独立 Bun HTTP 验证免费拒绝／同设备替换／Bearer 查询，SMTP 发送前阻断', async () => {
      const owner = await fixture();
      const signal = AbortSignal.timeout(30_000);
      const server = await independentServer(signal);
      try {
        const send = (deviceToken?: string) =>
          fetch(`${server.origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(deviceToken === undefined
                ? {}
                : { 'x-device-token': deviceToken }),
            },
            body: JSON.stringify({ email: owner.email, password }),
            signal,
          });
        const first = await signed(await send());
        await rejected(await send(), 409, 'DEVICE_LIMIT_REACHED');
        const second = await signed(await send(first.deviceToken));
        const old = await fetch(`${server.origin}/api/auth/get-session`, {
          headers: { authorization: `Bearer ${first.bearer}` },
          signal,
        });
        expect(await old.json()).toBeNull();
        const current = await fetch(
          `${server.origin}/api/v1/account/sessions`,
          { headers: { authorization: `Bearer ${second.bearer}` }, signal },
        );
        expect(current.status).toBe(200);
        expect((await live(owner)).length).toBe(1);
      } finally {
        await server.stop();
      }
    }, 60_000);
  },
);
