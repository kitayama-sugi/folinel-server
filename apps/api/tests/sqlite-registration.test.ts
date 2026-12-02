import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Elysia } from 'elysia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashDeviceToken } from '../src/auth/device-policy';
import * as sqliteDevice from '../src/auth/login-devices';
import {
  registrationCodeLimiter,
  registrationConfirmLimiter,
} from '../src/auth/registration-workflow';
import { createSqliteAuth } from '../src/auth/sqlite';
import { createSqliteRegistrationService } from '../src/auth/sqlite-registration';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  loginDevice,
  membership,
  session,
  user,
  verification,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { markEmailDeliveryFailure } from '../src/email/delivery-context';
import * as smtp from '../src/email/smtp';
import { createRegistrationRoutes } from '../src/routes/auth-registration/routes';

let directory: string;
let database: Awaited<ReturnType<typeof openSqliteDatabase>>;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof makeApp>;
const email = 'registration@example.test';
const password = 'RegistrationPassword123!';
const oldPassword = 'UntrustedOldPassword123!';
const makeApp = () =>
  new Elysia().use(
    createRegistrationRoutes(createSqliteRegistrationService(store)),
  );
function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost/api/v1/auth/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}
function confirm(
  otp: string,
  selectedEmail = email,
  headers: Record<string, string> = {},
  extra: Record<string, unknown> = {},
) {
  return post(
    'verify-registration',
    { email: selectedEmail, otp, password, ...extra },
    headers,
  );
}
async function issue(selectedEmail = email) {
  const before = vi.mocked(smtp.sendRegistrationCode).mock.calls.length;
  expect(
    (await post('register', { email: selectedEmail, password })).status,
  ).toBe(200);
  const otp = vi.mocked(smtp.sendRegistrationCode).mock.calls[before]?.[1];
  expect(otp).toMatch(/^\d{6}$/);
  return otp as string;
}
async function cooldown(selectedEmail = email) {
  await database.db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61000) })
    .where(
      eq(verification.identifier, `registration-request:${selectedEmail}`),
    );
  await registrationCodeLimiter.delete(selectedEmail);
}
async function snapshot() {
  const result: Record<string, unknown> = {};
  for (const table of [
    'user',
    'account',
    'session',
    'verification',
    'login_device',
    'membership',
    'audit_event',
  ])
    result[table] = (
      await database.client.execute(`select * from "${table}" order by rowid`)
    ).rows;
  return result;
}
function auth() {
  return createSqliteAuth(database.db, async () => {
    throw new Error('测试读取不创建会话');
  });
}
async function legacy(
  options: {
    verified?: boolean;
    role?: 'user' | 'admin' | 'super_admin';
    banned?: boolean;
    selectedEmail?: string;
  } = {},
) {
  const selectedEmail = options.selectedEmail ?? email;
  const id = randomUUID();
  const hash = await (await auth().$context).password.hash(oldPassword);
  await database.db.insert(user).values({
    id,
    name: '存量账号',
    email: selectedEmail,
    emailVerified: options.verified ?? false,
    role: options.role ?? 'user',
    banned: options.banned ?? false,
  });
  await database.db.insert(account).values({
    id: randomUUID(),
    userId: id,
    accountId: id,
    providerId: 'credential',
    password: hash,
  });
  return id;
}
async function successful(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    data: {
      token: string;
      user: { id: string; email: string; emailVerified: boolean; role: string };
    };
  };
  expect(body.data.user).toMatchObject({
    email,
    emailVerified: true,
    role: 'user',
  });
  expect(Object.keys(body.data).sort()).toEqual(['token', 'user']);
  expect(response.headers.get('set-auth-token')).toBe(body.data.token);
  const deviceToken = response.headers.get('set-device-token');
  expect(deviceToken).toMatch(/^DEV-[a-f0-9]{64}$/);
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const bound = await auth().api.getSession({
    headers: new Headers({ authorization: `Bearer ${body.data.token}` }),
  });
  expect(bound?.user.id).toBe(body.data.user.id);
  const devices = await database.db.select().from(loginDevice);
  expect(
    devices.find((device) => device.id === bound?.session.deviceId)
      ?.credentialHash,
  ).toBe(hashDeviceToken(deviceToken as string));
  const [credentials] = await database.db
    .select()
    .from(account)
    .where(eq(account.userId, body.data.user.id));
  expect(credentials?.password).not.toBe(password);
  expect(
    await (await auth().$context).password.verify({
      hash: credentials?.password ?? '',
      password,
    }),
  ).toBe(true);
  return body.data;
}
function expectNoCredentials(response: Response) {
  for (const name of ['set-auth-token', 'set-device-token', 'set-cookie'])
    expect(response.headers.has(name)).toBe(false);
  expect(response.headers.get('cache-control')).toBe('no-store');
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-registration-test-'));
  const path = join(directory, 'registration.sqlite');
  await initializeSqliteDatabase(path);
  database = await openSqliteDatabase(path);
  store = await openSqliteStore(path);
  app = makeApp();
  await registrationCodeLimiter.delete(email);
  await registrationConfirmLimiter.delete(email);
  vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store?.close();
  database?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 注册 HTTP 与事务（隔离文件及 SMTP 替身）', () => {
  it('申请只保存官方哈希验证码和持久发送间隔，不保存密码或创建账号', async () => {
    const response = await post('register', {
      email: ' Registration@Example.Test ',
      password,
      role: 'super_admin',
    });
    expect(response.status).toBe(200);
    expectNoCredentials(response);
    expect(await response.json()).toEqual({
      data: { expiresAt: expect.any(String), resendAfter: 60 },
    });
    const rows = await database.db.select().from(verification);
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.identifier === `sign-in-otp-${email}`)?.value,
    ).toMatch(/^[A-Za-z0-9_-]{43}:0$/);
    for (const table of [user, account, session, loginDevice, auditEvent])
      expect(await database.db.select().from(table)).toEqual([]);
    expect(JSON.stringify(await snapshot())).not.toContain(password);
    expect(vi.mocked(smtp.sendRegistrationCode).mock.calls[0]?.[0]).toBe(email);
  });
  it('确认才创建普通账号、密码、绑定设备和两条成功审计', async () => {
    const otp = await issue();
    await successful(
      await confirm(
        otp,
        email,
        { cookie: 'other=ignored', authorization: 'Bearer other' },
        { role: 'super_admin', userId: 'other', deviceId: randomUUID() },
      ),
    );
    expect(
      (await database.db.select().from(auditEvent))
        .map((row) => row.eventType)
        .sort(),
    ).toEqual(['session.device_logged_in', 'user.registered']);
    expect(
      (await database.db.select().from(verification)).map(
        (row) => row.identifier,
      ),
    ).toEqual([`registration-request:${email}`]);
  });
  it('确认使用本次密码，申请期间的密码从不保存', async () => {
    const otp = await issue();
    const response = await confirm(otp, email, {}, { password: oldPassword });
    expect(response.status).toBe(200);
    const [credentials] = await database.db.select().from(account);
    expect(
      await (await auth().$context).password.verify({
        hash: credentials?.password ?? '',
        password: oldPassword,
      }),
    ).toBe(true);
    expect(
      await (await auth().$context).password.verify({
        hash: credentials?.password ?? '',
        password,
      }),
    ).toBe(false);
  });
  it('重发轮换官方记录，持久间隔在服务重建后仍生效', async () => {
    await issue();
    const before = await database.db.select().from(verification);
    await registrationCodeLimiter.delete(email);
    await store.close();
    store = await openSqliteStore(join(directory, 'registration.sqlite'));
    app = makeApp();
    const limited = await post('resend', { email });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await database.db.select().from(verification)).toEqual(before);
    await cooldown();
    expect((await post('resend', { email })).status).toBe(200);
    const after = await database.db.select().from(verification);
    expect(
      after.find((row) => row.identifier === `sign-in-otp-${email}`)?.id,
    ).not.toBe(
      before.find((row) => row.identifier === `sign-in-otp-${email}`)?.id,
    );
    const otp = vi
      .mocked(smtp.sendRegistrationCode)
      .mock.calls.at(-1)?.[1] as string;
    await successful(await confirm(otp));
  });
  it('错误码计数精确五次且耗尽后正确码、服务重建均不能绕过', async () => {
    const otp = await issue();
    const wrong = otp === '000000' ? '111111' : '000000';
    for (let index = 1; index <= 5; index++) {
      const response = await confirm(wrong);
      expect(response.status).toBe(index === 5 ? 403 : 400);
      expectNoCredentials(response);
      const [row] = await database.db
        .select()
        .from(verification)
        .where(eq(verification.identifier, `sign-in-otp-${email}`));
      expect(row?.value.endsWith(`:${index}`)).toBe(true);
    }
    await registrationConfirmLimiter.delete(email);
    await store.close();
    store = await openSqliteStore(join(directory, 'registration.sqlite'));
    app = makeApp();
    const before = await snapshot();
    expect((await confirm(otp)).status).toBe(403);
    expect(await snapshot()).toEqual(before);
  });
  it('错误但未耗尽后正确码仍可成功', async () => {
    const otp = await issue();
    expect((await confirm(otp === '000000' ? '111111' : '000000')).status).toBe(
      400,
    );
    await successful(await confirm(otp));
  });
  it('并发确认与重放只有一次提交账号、密码、设备、会话和审计', async () => {
    const otp = await issue();
    const responses = await Promise.all([confirm(otp), confirm(otp)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    for (const table of [user, account, loginDevice, session])
      expect(await database.db.select().from(table)).toHaveLength(1);
    expect(await database.db.select().from(auditEvent)).toHaveLength(2);
    const before = await snapshot();
    expect((await confirm(otp)).status).toBe(409);
    expect(await snapshot()).toEqual(before);
  });
  it('并发错误累计五次，不能丢计数或误创建账号', async () => {
    const otp = await issue();
    const wrong = otp === '000000' ? '111111' : '000000';
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => confirm(wrong)),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([
      400, 400, 400, 400, 403,
    ]);
    const [row] = await database.db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `sign-in-otp-${email}`));
    expect(row?.value.endsWith(':5')).toBe(true);
    expect(await database.db.select().from(user)).toEqual([]);
  });
  it('同邮箱并发申请只发送一封邮件', async () => {
    const responses = await Promise.all([
      post('register', { email, password }),
      post('resend', { email }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 429]);
    expect(smtp.sendRegistrationCode).toHaveBeenCalledTimes(1);
  });
  it.each(['throw', 'marked'] as const)(
    'SMTP %s 失败不保存新状态，恢复后可申请',
    async (kind) => {
      vi.mocked(smtp.sendRegistrationCode).mockImplementationOnce(async () => {
        if (kind === 'throw') throw new Error('不可公开SMTP原文');
        markEmailDeliveryFailure();
      });
      const before = await snapshot();
      const response = await post('register', { email, password });
      expect(response.status).toBe(503);
      expectNoCredentials(response);
      expect(await snapshot()).toEqual(before);
      expect(await response.text()).not.toContain('不可公开');
      await issue();
    },
  );
  it('重发失败恢复旧码、已错次数和发送间隔，原码可以继续确认', async () => {
    const otp = await issue();
    await confirm(otp === '000000' ? '111111' : '000000');
    await cooldown();
    const before = await snapshot();
    vi.mocked(smtp.sendRegistrationCode).mockRejectedValueOnce(
      new Error('发信失败'),
    );
    expect((await post('resend', { email })).status).toBe(503);
    expect(await snapshot()).toEqual(before);
    await successful(await confirm(otp));
  });
  it('邮件等待期间其他连接看不到未提交的验证码或账号', async () => {
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.mocked(smtp.sendRegistrationCode).mockImplementationOnce(async () => {
      started();
      await pending;
    });
    const request = post('register', { email, password });
    await entered;
    try {
      expect(await database.db.select().from(verification)).toEqual([]);
      expect(await database.db.select().from(user)).toEqual([]);
    } finally {
      release();
    }
    expect((await request).status).toBe(200);
  });
  it('存量未验证普通账号保留 ID，清理超过默认分页数的不可信密码和会话', async () => {
    const id = await legacy();
    await database.db.insert(account).values(
      Array.from({ length: 105 }, (_, i) => ({
        id: `old-account-${i}`,
        userId: id,
        accountId: `old-${i}`,
        providerId: `old-${i}`,
      })),
    );
    await database.db.insert(session).values(
      Array.from({ length: 105 }, (_, i) => ({
        id: `old-session-${i}`,
        token: `old-token-${i}`,
        userId: id,
        expiresAt: new Date(Date.now() + 3600000),
      })),
    );
    const result = await successful(await confirm(await issue()));
    expect(result.user.id).toBe(id);
    expect(await database.db.select().from(account)).toHaveLength(1);
    expect(await database.db.select().from(session)).toHaveLength(1);
  });
  it.each(['user', 'admin', 'super_admin'] as const)(
    '已验证 %s 不能借注册覆盖密码',
    async (role) => {
      await legacy({ role, verified: true });
      const otp = await auth().api.createVerificationOTP({
        body: { email, type: 'sign-in' },
      });
      const before = await snapshot();
      expect((await post('register', { email, password })).status).toBe(409);
      expect((await confirm(otp)).status).toBe(409);
      expect(await snapshot()).toEqual(before);
      expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
    },
  );
  it.each(['banned', 'admin', 'super_admin'] as const)(
    '未验证 %s 不可恢复或提权',
    async (kind) => {
      await legacy(kind === 'banned' ? { banned: true } : { role: kind });
      const before = await snapshot();
      expect((await post('register', { email, password })).status).toBe(403);
      expect((await confirm('123456')).status).toBe(403);
      expect(await snapshot()).toEqual(before);
    },
  );
  it.each(['a@outlook.com', 'a@sub.hotmail.com', 'a@LIVE.COM'])(
    '域名限制覆盖三个入口 %s',
    async (selectedEmail) => {
      for (const path of ['register', 'resend', 'verify-registration']) {
        const response = await post(path, {
          email: selectedEmail,
          password,
          otp: '123456',
        });
        expect(response.status).toBe(403);
        expectNoCredentials(response);
      }
      expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
      expect(await database.db.select().from(verification)).toEqual([]);
    },
  );
  it('发码后新增的域名规则在确认时生效，删除规则后可重试原码', async () => {
    const otp = await issue();
    await database.db
      .insert(blockedEmailDomain)
      .values({ domain: 'example.test' });
    const before = await snapshot();
    expect((await confirm(otp)).status).toBe(403);
    expect(await snapshot()).toEqual(before);
    await database.db
      .delete(blockedEmailDomain)
      .where(eq(blockedEmailDomain.domain, 'example.test'));
    await successful(await confirm(otp));
  });
  it('他人或未知设备秘密失败不消费正确 OTP，省略凭据后可重试', async () => {
    const otp = await issue();
    const other = await legacy({
      selectedEmail: 'other@example.test',
      verified: true,
    });
    const token = `DEV-${'a'.repeat(64)}`;
    await database.db
      .insert(loginDevice)
      .values({ userId: other, credentialHash: hashDeviceToken(token) });
    const before = await snapshot();
    const response = await confirm(otp, email, { 'x-device-token': token });
    expect(response.status).toBe(403);
    expectNoCredentials(response);
    expect(await snapshot()).toEqual(before);
    await successful(await confirm(otp));
  });
  it('本人设备凭据重用同设备，保留原登记和有效会员', async () => {
    const id = await legacy();
    const token = `DEV-${'b'.repeat(64)}`;
    const [device] = await database.db
      .insert(loginDevice)
      .values({ userId: id, credentialHash: hashDeviceToken(token) })
      .returning();
    await database.db.insert(membership).values([
      { userId: id, plan: 'pro', expiresAt: new Date(Date.now() + 86400000) },
      { userId: id, plan: 'max', expiresAt: new Date(Date.now() + 86400000) },
      { userId: id, plan: 'lifetime' },
    ]);
    const response = await confirm(await issue(), email, {
      'x-device-token': token,
    });
    await successful(response);
    expect(response.headers.get('set-device-token')).toBe(token);
    expect((await database.db.select().from(loginDevice))[0]?.id).toBe(
      device?.id,
    );
    expect(await database.db.select().from(membership)).toHaveLength(3);
  });
  it.each(['audit_event', 'account', 'login_device', 'session'])(
    '%s 写入失败整笔回滚，修复后原验证码可重试',
    async (table) => {
      const otp = await issue();
      const before = await snapshot();
      await database.client.execute(
        `create trigger fail_registration before insert on "${table}" begin select raise(abort,'isolated-secret-query-failure'); end`,
      );
      const response = await confirm(otp);
      expect(response.status).toBe(500);
      expectNoCredentials(response);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(await snapshot()).toEqual(before);
      await database.client.execute('drop trigger fail_registration');
      await successful(await confirm(otp));
    },
  );
  it('错误计数保存失败回滚次数，恢复后仍能正确累计', async () => {
    const otp = await issue();
    const wrong = otp === '000000' ? '111111' : '000000';
    const before = await snapshot();
    await database.client.execute(
      "create trigger fail_count before insert on verification when new.value like '%:1' begin select raise(abort,'count-failure'); end",
    );
    expect((await confirm(wrong)).status).toBe(500);
    expect(await snapshot()).toEqual(before);
    await database.client.execute('drop trigger fail_count');
    expect((await confirm(wrong)).status).toBe(400);
    await successful(await confirm(otp));
  });
  it('过期、其他用途及其他邮箱验证码都不能创建账号', async () => {
    const otp = await issue();
    expect((await confirm(otp, 'another@example.test')).status).toBe(400);
    await database.db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verification.identifier, `sign-in-otp-${email}`));
    expect([400, 410]).toContain((await confirm(otp)).status);
    const other = await auth().api.createVerificationOTP({
      body: { email, type: 'forget-password' },
    });
    expect((await confirm(other)).status).toBe(400);
    expect(await database.db.select().from(user)).toEqual([]);
  });
  it('缺码确认受十次内存限流保护', async () => {
    for (let index = 0; index < 10; index++)
      expect((await confirm('123456')).status).toBe(400);
    const response = await confirm('123456');
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expectNoCredentials(response);
  });
  it('存储关闭后返回脱敏失败，不发信或产生凭据', async () => {
    await store.close();
    const response = await post('register', { email, password });
    expect(response.status).toBe(500);
    expectNoCredentials(response);
    expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
  });
  it.each([
    ['register', { email, password: 'short' }, {}],
    ['register', { email: 'invalid', password }, {}],
    ['verify-registration', { email, password, otp: '12345' }, {}],
    [
      'verify-registration',
      { email, password, otp: '123456' },
      { 'x-device-token': 'invalid' },
    ],
  ])('参数校验拒绝 %s 的非法输入', async (path, body, headers) => {
    const response = await post(path, body, headers as Record<string, string>);
    expect(response.status).toBe(422);
    expectNoCredentials(response);
    expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
  });
  it.each([
    '/api/auth/sign-up/email',
    '/api/auth/sign-in/email-otp',
    '/api/auth/email-otp/send-verification-otp',
  ])('SQLite 注册组件不暴露原生入口 %s', async (path) => {
    expect(
      (
        await app.handle(
          new Request(`http://localhost${path}`, { method: 'POST' }),
        )
      ).status,
    ).toBe(404);
  });
  it('COMMIT 时延迟外键失败不发布凭据，恢复后原码能再次确认', async () => {
    const otp = await issue();
    const before = await snapshot();
    await database.client.execute(
      'create table registration_commit_failure (user_id text references user(id) deferrable initially deferred)',
    );
    await database.client.execute(
      "create trigger fail_commit after insert on audit_event begin insert into registration_commit_failure values ('missing-test-user'); end",
    );
    const response = await confirm(otp);
    expect(response.status).toBe(500);
    expectNoCredentials(response);
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await database.client.execute(
          'select * from registration_commit_failure',
        )
      ).rows,
    ).toEqual([]);
    await database.client.execute('drop trigger fail_commit');
    await successful(await confirm(otp));
  });
  it('密码保存被异常触发器篡改时核验失败，整笔回滚', async () => {
    const otp = await issue();
    const before = await snapshot();
    await database.client.execute(
      "create trigger corrupt_password after insert on account begin update account set password='invalid-isolated-hash' where id=new.id; end",
    );
    const response = await confirm(otp);
    expect(response.status).toBe(500);
    expectNoCredentials(response);
    expect(await snapshot()).toEqual(before);
    await database.client.execute('drop trigger corrupt_password');
    await successful(await confirm(otp));
  });
  it('队列满和等待超时不执行发码，不泄露内部错误或重复发信', async () => {
    await store.close();
    store = await openSqliteStore(join(directory, 'registration.sqlite'), {
      maxPending: 1,
      waitTimeoutMs: 50,
    });
    app = makeApp();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = store.transaction(async () => {
      entered();
      await gate;
    });
    await running;
    const queued = store
      .transaction(async () => '不应执行')
      .then(
        () => 'unexpected',
        (error: unknown) => error,
      );
    try {
      const response = await post('register', { email, password });
      expect(response.status).toBe(500);
      expectNoCredentials(response);
      expect(await response.text()).not.toContain('SQLITE');
      expect(await queued).toMatchObject({ code: 'SQLITE_WAIT_TIMEOUT' });
      const timeout = await post('resend', { email });
      expect(timeout.status).toBe(500);
      expectNoCredentials(timeout);
      expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
    } finally {
      release();
      await first;
    }
    await issue();
  });
  it('同一规范化邮箱的异常存量数据必须失败，不能把密码交给任意账号', async () => {
    await legacy({ selectedEmail: 'Registration@Example.Test' });
    const before = await snapshot();
    expect((await post('register', { email, password })).status).toBe(500);
    expect((await confirm('123456')).status).toBe(500);
    expect(await snapshot()).toEqual(before);
    expect(smtp.sendRegistrationCode).not.toHaveBeenCalled();
  });
  it('新会话设备最后复核超出验证码期限时回滚全部注册状态', async () => {
    const otp = await issue();
    const before = await snapshot();
    const actual = Date.now();
    const original = sqliteDevice.assertDeviceLoginSaved;
    // 原复核完成后推进最终期限检查时钟。
    vi.spyOn(sqliteDevice, 'assertDeviceLoginSaved').mockImplementationOnce(
      async (...args) => {
        await original(...args);
        vi.spyOn(Date, 'now').mockReturnValue(actual + 601000);
      },
    );
    const response = await confirm(otp);
    vi.restoreAllMocks();
    expect(response.status).toBe(410);
    expectNoCredentials(response);
    expect(await snapshot()).toEqual(before);
    await successful(await confirm(otp));
  });
});
