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
import * as authConfig from '../src/auth/config';
import { emailChangeConfirmLimiter } from '../src/auth/email-change-confirm';
import { emailChangeRequestLimiter } from '../src/auth/email-change-request';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import * as emailChangeDelivery from '../src/email/email-change-delivery';
import * as smtp from '../src/email/smtp';
import { isolatedSignInEmail } from './fixtures/login-device';

const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.EMAIL_CHANGE_TEST_DATABASE_URL;
const password = 'TestEmailChangePassword123!';
const seedDomains = ['outlook.com', 'hotmail.com', 'live.com'];
const fixtureIds: string[] = [];
let databaseValidated = false;
let actorId: string;
let actorToken: string;

interface EmailChangeRequestData {
  newEmail: string;
  expiresAt: string;
}

async function createFixtureUser(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
) {
  const created = await auth.api.createUser({
    body: {
      email,
      password,
      name: '更换邮箱的隔离测试账号',
      role,
      data: { emailVerified: true },
    },
  });
  fixtureIds.push(created.user.id);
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

function requestChange(
  newEmail = 'new@example.com',
  token = actorToken,
  extra: Record<string, unknown> = {},
) {
  return app.handle(
    new Request('http://localhost/api/v1/account/email-change/request', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...extra, newEmail }),
    }),
  );
}

async function successfulRequest(
  response: Response,
): Promise<EmailChangeRequestData> {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-auth-token')).toBe(false);
  expect(response.headers.has('set-cookie')).toBe(false);
  const result = (await response.json()) as { data: EmailChangeRequestData };
  expect(Object.keys(result)).toEqual(['data']);
  expect(Object.keys(result.data).toSorted()).toEqual([
    'expiresAt',
    'newEmail',
  ]);
  return result.data;
}

async function intervalFor(userId = actorId) {
  return db
    .select()
    .from(verification)
    .where(eq(verification.identifier, `email-change-request:${userId}`));
}

async function verificationState() {
  return db.select().from(verification).orderBy(verification.id);
}

async function expectNoRequestState() {
  expect(await verificationState()).toEqual([]);
  expect(await db.select({ id: auditEvent.id }).from(auditEvent)).toEqual([]);
}

async function passCooldown(userId = actorId) {
  // 只改测试夹具的时间并重置测试进程计数，不等待真实分钟或影响业务库。
  await db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61_000) })
    .where(eq(verification.identifier, `email-change-request:${userId}`));
  await emailChangeRequestLimiter.delete(userId);
}

function beforeNativeRequest(
  operation: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const scoped = factory(transaction, options);
      const native = scoped.api.requestEmailChangeEmailOTP;
      vi.spyOn(scoped.api, 'requestEmailChangeEmailOTP').mockImplementation(
        (async (input: Parameters<typeof native>[0]) => {
          await operation(scoped, transaction);
          return native(input);
        }) as never,
      );
      return scoped;
    },
  );
}

describe.skipIf(!testUrl)('申请更换邮箱（独立 PostgreSQL，SMTP 替身）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置更换邮箱的独立测试数据库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_email_change_test_[a-z0-9_]+$/.test(target.pathname) ||
      target.search !== ''
    )
      throw new Error(
        '此测试仅允许显式指定本机 folinel_email_change_test_ 开头的独立数据库。',
      );
    expect(await db.select({ id: user.id }).from(user).limit(1)).toEqual([]);
    expect(await db.select({ id: account.id }).from(account).limit(1)).toEqual(
      [],
    );
    expect(await db.select({ id: session.id }).from(session).limit(1)).toEqual(
      [],
    );
    expect(
      await db.select({ id: verification.id }).from(verification).limit(1),
    ).toEqual([]);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent).limit(1),
    ).toEqual([]);
    expect(
      (await db.select().from(blockedEmailDomain))
        .map(({ domain }) => domain)
        .toSorted(),
    ).toEqual(seedDomains.toSorted());
    databaseValidated = true;
  });

  beforeEach(async () => {
    // 本文件所有路径使用替身，禁止自动化测试真实发信。
    vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
    vi.spyOn(smtp, 'sendEmailChangeCode').mockResolvedValue();
    const actor = await createFixtureUser('old@example.com');
    actorId = actor.id;
    actorToken = await signIn(actor.credentials);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (databaseValidated) {
      for (const id of fixtureIds) {
        await emailChangeRequestLimiter.delete(id);
        await emailChangeConfirmLimiter.delete(id);
      }
      fixtureIds.length = 0;
      // 仅在经过安全校验的隔离库内清理，业务接口不删除审计。
      await db.delete(verification);
      await db.delete(auditEvent);
      await db.delete(user);
      await db
        .delete(blockedEmailDomain)
        .where(notInArray(blockedEmailDomain.domain, seedDomains));
      await db
        .insert(blockedEmailDomain)
        .values(seedDomains.map((domain) => ({ domain })))
        .onConflictDoNothing();
    }
  });

  afterAll(async () => {
    await postgresPool.end();
  });

  it('真实原生 OTP 以哈希绑定内部 ID，SMTP 后原子提交申请和审计，原资料与会话不变', async () => {
    const before = {
      users: await db.select().from(user),
      accounts: await db.select().from(account),
      sessions: await db.select().from(session),
    };
    const data = await successfulRequest(
      await requestChange(' New@Example.com '),
    );
    expect(data.newEmail).toBe('new@example.com');
    const remaining = Date.parse(data.expiresAt) - Date.now();
    expect(remaining > 0 && remaining <= 600_000).toBe(true);
    const records = await verificationState();
    expect(records).toHaveLength(2);
    const interval = records.find(
      (record) => record.identifier === `email-change-request:${actorId}`,
    );
    expect(interval?.value).toBe('cooldown');
    const otp = records.find(
      (record) =>
        record.identifier === `change-email-otp-${actorId}:new@example.com`,
    );
    const calls = vi.mocked(smtp.sendEmailChangeCode).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe('new@example.com');
    const code = calls[0]?.[1] ?? '';
    expect(/^\d{6}$/.test(code)).toBe(true);
    const hash = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code)),
    ).toString('base64url');
    // 只断言布尔结果，失败报告也不输出动态验证码或会话凭据。
    expect(otp?.value === `${hash}:0`).toBe(true);
    expect(
      otp && otp.expiresAt.getTime() >= Date.parse(data.expiresAt),
    ).toBeTruthy();
    const after = {
      users: await db.select().from(user),
      accounts: await db.select().from(account),
      sessions: await db.select().from(session),
    };
    expect(JSON.stringify(after) === JSON.stringify(before)).toBe(true);
    const events = await db.select().from(auditEvent);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorUserId: actorId,
      eventType: 'user.email_change_requested',
      target: actorId,
      outcome: 'success',
    });
    expect(vi.mocked(smtp.sendRegistrationCode)).not.toHaveBeenCalled();
  });

  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 只能申请自己的邮箱，客户端身份和角色无效',
    async (role) => {
      await db.update(user).set({ role }).where(eq(user.id, actorId));
      const other = await createFixtureUser('other@example.com');
      await successfulRequest(
        await requestChange('new@example.com', actorToken, {
          userId: other.id,
          role: 'super_admin',
        }),
      );
      expect(await intervalFor(other.id)).toEqual([]);
      expect(await intervalFor()).toHaveLength(1);
      const [actor] = await db
        .select({ role: user.role, email: user.email })
        .from(user)
        .where(eq(user.id, actorId));
      expect(actor).toEqual({ role, email: 'old@example.com' });
    },
  );

  it('只有真实 Cookie 也不能申请，项目入口明确要求 Bearer', async () => {
    const login = await isolatedSignInEmail({
      body: { email: 'old@example.com', password },
      asResponse: true,
    });
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    expect(Boolean(cookie)).toBe(true);
    const response = await app.handle(
      new Request('http://localhost/api/v1/account/email-change/request', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ newEmail: 'new@example.com' }),
      }),
    );
    expect(response.status).toBe(401);
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it.each(['invalid', 'expired'] as const)('%s 凭据不能申请', async (kind) => {
    if (kind === 'expired')
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.userId, actorId));
    expect(
      (
        await requestChange(
          'new@example.com',
          kind === 'invalid' ? 'invalid-token' : actorToken,
        )
      ).status,
    ).toBe(401);
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it.each([
    {
      label: '停用',
      table: 'user',
      values: { banned: true },
      code: 'FORBIDDEN',
    },
    {
      label: '未验证',
      table: 'user',
      values: { emailVerified: false },
      code: 'EMAIL_NOT_VERIFIED',
    },
    {
      label: '代登录',
      table: 'session',
      values: { impersonatedBy: 'acting-user' },
      code: 'FORBIDDEN',
    },
    {
      label: '超过 15 分钟',
      table: 'session',
      values: { createdAt: new Date(Date.now() - 16 * 60_000) },
      code: 'SESSION_NOT_FRESH',
    },
  ] as const)(
    '$label 状态使用 PostgreSQL 当前值拒绝，不生成申请',
    async (state) => {
      if (state.table === 'user')
        await db.update(user).set(state.values).where(eq(user.id, actorId));
      else
        await db
          .update(session)
          .set(state.values)
          .where(eq(session.userId, actorId));
      const response = await requestChange();
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { code: state.code },
      });
      expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
      await expectNoRequestState();
    },
  );

  it('锁定用户前发生停用状态变化，按锁定后的当前账号重新拒绝', async () => {
    const factory = authConfig.createTransactionAuth;
    let changed = false;
    vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
      (transaction, options) => {
        const scoped = factory(transaction, options);
        const getSession = scoped.api.getSession;
        vi.spyOn(scoped.api, 'getSession').mockImplementation((async (
          input: Parameters<typeof getSession>[0],
        ) => {
          const result = await getSession(input);
          if (!changed) {
            changed = true;
            await db
              .update(user)
              .set({ banned: true })
              .where(eq(user.id, actorId));
          }
          return result;
        }) as never);
        return scoped;
      },
    );
    expect((await requestChange()).status).toBe(403);
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it.each(['not-an-email', '', 'a'.repeat(255), '用户@example.com'])(
    '无效标准邮箱只返回 422 %s',
    async (newEmail) => {
      const response = await requestChange(newEmail);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
      });
      expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
      await expectNoRequestState();
    },
  );

  it('新旧邮箱规范化后相同返回 409，不发码', async () => {
    const response = await requestChange(' OLD@Example.com ');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_UNCHANGED' },
    });
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it.each([
    'target@outlook.com',
    'target@sub.outlook.com',
    'target@HOTMAIL.COM',
    'target@live.com',
  ])('禁用域名及子域名拒绝更换 %s', async (newEmail) => {
    const response = await requestChange(newEmail);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_DOMAIN_BLOCKED' },
    });
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('域名匹配不误伤相似后缀，动态 Punycode 规则限制子域名', async () => {
    await db.insert(blockedEmailDomain).values({ domain: 'xn--fsqu00a.com' });
    expect((await requestChange('target@sub.xn--fsqu00a.com')).status).toBe(
      403,
    );
    const data = await successfulRequest(
      await requestChange('target@outlook.com.example.org'),
    );
    expect(data.newEmail).toBe('target@outlook.com.example.org');
  });

  it('已有账号原邮箱被新规则禁用，仍能登录并申请允许的新邮箱', async () => {
    await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
    const token = await signIn({ email: 'old@example.com', password });
    const data = await successfulRequest(
      await requestChange('new@example.org', token),
    );
    expect(data.newEmail).toBe('new@example.org');
    const [actor] = await db
      .select({ email: user.email })
      .from(user)
      .where(eq(user.id, actorId));
    expect(actor?.email).toBe('old@example.com');
  });

  it('邮箱被其他账号占用即使存量值有大写也返回 409，不泄露占用者资料', async () => {
    const other = await createFixtureUser('used@example.com');
    await db
      .update(user)
      .set({ email: 'Used@Example.com' })
      .where(eq(user.id, other.id));
    const response = await requestChange(' USED@Example.com ');
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: {
        code: 'EMAIL_ALREADY_USED',
        message: '此邮箱已被使用，请选择其他邮箱。',
      },
    });
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('成功冷却保存在数据库，重置进程计数或使用另一会话仍不能绕过', async () => {
    await successfulRequest(await requestChange());
    await emailChangeRequestLimiter.delete(actorId);
    const secondToken = await signIn({ email: 'old@example.com', password });
    const response = await requestChange('second@example.com', secondToken);
    expect(response.status).toBe(429);
    const retry = Number(response.headers.get('retry-after'));
    expect(Number.isInteger(retry) && retry > 0 && retry <= 60).toBe(true);
    expect(vi.mocked(smtp.sendEmailChangeCode)).toHaveBeenCalledOnce();
    expect(await intervalFor()).toHaveLength(1);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent),
    ).toHaveLength(1);
  });

  it('失败申请也消耗每用户尝试次数，换会话／邮箱无效，不影响另一用户', async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(
        (await requestChange(`target-${attempt}@outlook.com`)).status,
      ).toBe(403);
    }
    const secondToken = await signIn({ email: 'old@example.com', password });
    const limited = await requestChange('new@example.com', secondToken);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after')) > 0).toBe(true);
    const other = await createFixtureUser('other@example.com');
    const token = await signIn(other.credentials);
    await successfulRequest(await requestChange('new@example.com', token));
    expect(await intervalFor(actorId)).toEqual([]);
    expect(await intervalFor(other.id)).toHaveLength(1);
  });

  it('同用户并发只提交一轮和一封邮件，另一请求读取持久冷却', async () => {
    const responses = await Promise.all([
      requestChange(),
      requestChange('second@example.com'),
    ]);
    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 429,
    ]);
    expect(await verificationState()).toHaveLength(2);
    expect(await intervalFor()).toHaveLength(1);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent),
    ).toHaveLength(1);
    expect(vi.mocked(smtp.sendEmailChangeCode)).toHaveBeenCalledOnce();
  });

  it('不同用户并发申请同一未占用邮箱，各自绑定 OTP，不预留目标邮箱', async () => {
    const other = await createFixtureUser('other@example.com');
    const token = await signIn(other.credentials);
    const responses = await Promise.all([
      requestChange(),
      requestChange('new@example.com', token),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    expect(await verificationState()).toHaveLength(4);
    for (const id of [actorId, other.id]) {
      expect(
        await db
          .select({ id: verification.id })
          .from(verification)
          .where(
            eq(
              verification.identifier,
              `change-email-otp-${id}:new@example.com`,
            ),
          ),
      ).toHaveLength(1);
      expect(await intervalFor(id)).toHaveLength(1);
    }
    expect(
      await db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.email, 'new@example.com')),
    ).toEqual([]);
    expect(vi.mocked(smtp.sendEmailChangeCode)).toHaveBeenCalledTimes(2);
  });

  it('同目标重发用官方 hook 轮换 OTP，不需要申请 ID 或同标识旧码', async () => {
    await successfulRequest(await requestChange());
    const [firstOtp] = await db
      .select({ id: verification.id })
      .from(verification)
      .where(
        eq(
          verification.identifier,
          `change-email-otp-${actorId}:new@example.com`,
        ),
      );
    await passCooldown();
    await successfulRequest(await requestChange());
    const records = await verificationState();
    expect(records).toHaveLength(2);
    expect(records.some((record) => record.id === firstOtp?.id)).toBe(false);
    expect(await intervalFor()).toHaveLength(1);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent),
    ).toHaveLength(2);
  });

  it('SMTP 尚未完成时其他连接只看得到旧 OTP 和间隔，不提前提交新记录或审计', async () => {
    await successfulRequest(await requestChange());
    await passCooldown();
    const before = await verificationState();
    vi.mocked(smtp.sendEmailChangeCode).mockImplementation(async () => {
      expect(
        JSON.stringify(await verificationState()) === JSON.stringify(before),
      ).toBe(true);
      expect(
        await db.select({ id: auditEvent.id }).from(auditEvent),
      ).toHaveLength(1);
    });
    await successfulRequest(await requestChange('second@example.com'));
    expect((await intervalFor())[0]?.value).toBe('cooldown');
    expect(
      (await verificationState()).some(
        (record) =>
          record.identifier ===
          `change-email-otp-${actorId}:second@example.com`,
      ),
    ).toBe(true);
    expect(
      await db.select({ id: auditEvent.id }).from(auditEvent),
    ).toHaveLength(2);
  });

  it('切换目标保留各自的官方 OTP，不存确认轮次，原生绕过入口仍关闭', async () => {
    const first = await successfulRequest(await requestChange());
    const firstCode = vi.mocked(smtp.sendEmailChangeCode).mock.calls[0]?.[1];
    await passCooldown();
    await successfulRequest(await requestChange('second@example.com'));
    const [interval] = await intervalFor();
    expect(interval?.value).toBe('cooldown');
    expect(
      (await verificationState()).filter((record) =>
        record.identifier.startsWith('change-email-otp-'),
      ).length,
    ).toBe(2);
    const oldConfirmation = await app.handle(
      new Request('http://localhost/api/v1/account/email-change/confirm', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${actorToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ newEmail: first.newEmail, otp: firstCode }),
      }),
    );
    expect(oldConfirmation.status).toBe(200);
    expect(await oldConfirmation.json()).toMatchObject({
      data: { id: actorId, email: first.newEmail, emailVerified: true },
    });
    for (const path of ['/api/auth/email-otp/change-email']) {
      expect(
        (
          await app.handle(
            new Request(`http://localhost${path}`, {
              method: 'POST',
              headers: { authorization: `Bearer ${actorToken}` },
            }),
          )
        ).status,
      ).toBe(404);
    }
  });

  it('首次 SMTP 失败返回脱敏 503，验证码、申请和审计全回滚，恢复后可重试', async () => {
    vi.mocked(smtp.sendEmailChangeCode).mockRejectedValue(
      new Error('不应披露的 SMTP 配置或地址'),
    );
    const response = await requestChange();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: 'EMAIL_DELIVERY_FAILED',
        message: '验证码邮件发送失败，请稍后重试。',
      },
    });
    await expectNoRequestState();
    vi.mocked(smtp.sendEmailChangeCode).mockResolvedValue();
    await successfulRequest(await requestChange());
  });

  it.each(['new@example.com', 'second@example.com'])(
    '已有 OTP 的 SMTP 失败恢复旧码、发送间隔和尝试次数 %s',
    async (target) => {
      await successfulRequest(await requestChange());
      await passCooldown();
      await db
        .update(verification)
        .set({ value: sql`regexp_replace(${verification.value}, ':0$', ':2')` })
        .where(
          eq(
            verification.identifier,
            `change-email-otp-${actorId}:new@example.com`,
          ),
        );
      const before = await verificationState();
      vi.mocked(smtp.sendEmailChangeCode).mockRejectedValue(
        new Error('不应回显的 SMTP 故障'),
      );
      expect((await requestChange(target)).status).toBe(503);
      expect(
        JSON.stringify(await verificationState()) === JSON.stringify(before),
      ).toBe(true);
      expect((await intervalFor())[0]?.value).toBe('cooldown');
      expect(
        await db.select({ id: auditEvent.id }).from(auditEvent),
      ).toHaveLength(1);
      vi.mocked(smtp.sendEmailChangeCode).mockResolvedValue();
      const retry = await successfulRequest(await requestChange(target));
      expect(retry.newEmail).toBe(target);
    },
  );

  it('审计约束导致真实 SQL 失败时回滚，已被 SMTP 接受的码不可成为有效申请', async () => {
    await db.execute(
      sql`alter table audit_event add constraint email_change_test_reject_audit check (event_type <> 'user.email_change_requested')`,
    );
    try {
      const response = await requestChange();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(vi.mocked(smtp.sendEmailChangeCode)).toHaveBeenCalledOnce();
      await expectNoRequestState();
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint email_change_test_reject_audit`,
      );
    }
    await successfulRequest(await requestChange());
  });

  it('发送间隔真实写入失败时不发信，并回滚原生 OTP', async () => {
    await db.execute(
      sql`alter table verification add constraint email_change_test_reject_interval check (identifier not like 'email-change-request:%')`,
    );
    try {
      expect((await requestChange()).status).toBe(500);
      expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
      await expectNoRequestState();
    } finally {
      await db.execute(
        sql`alter table verification drop constraint email_change_test_reject_interval`,
      );
    }
    await successfulRequest(await requestChange());
  });

  it('原生会话中间层吞掉真实 SQL 异常，外层重读仍返回 500 而不是未登录', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    beforeNativeRequest(async (scoped, transaction) => {
      const context = await scoped.$context;
      vi.spyOn(context.internalAdapter, 'findSession').mockImplementation(
        (async () => {
          await transaction.execute(
            sql`select * from email_change_test_missing_table`,
          );
        }) as never,
      );
    });
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: '服务暂时不可用，请稍后重试。',
      },
    });
    expect(log).not.toHaveBeenCalled();
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('官方 OTP 轮换 hook 内真实 SQL 失败不能误报成功或发信', async () => {
    beforeNativeRequest(async (scoped, transaction) => {
      const context = await scoped.$context;
      vi.spyOn(
        context.internalAdapter,
        'deleteVerificationByIdentifier',
      ).mockImplementation(async () => {
        await transaction.execute(
          sql`select * from email_change_test_missing_table`,
        );
      });
    });
    expect((await requestChange()).status).toBe(500);
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('真实原生库吞掉验证码回调异常后，仍返回 500、回滚且不发邮件或日志', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(emailChangeDelivery, 'captureEmailChangeCode').mockImplementation(
      () => {
        throw new Error('不得输出的回调异常或验证码');
      },
    );
    const response = await requestChange();
    expect(response.status).toBe(500);
    expect(log).not.toHaveBeenCalled();
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('前置检查后目标邮箱被占用，原生返回 success 但不发码时映射 409', async () => {
    beforeNativeRequest(async () => {
      await createFixtureUser('new@example.com');
    });
    const response = await requestChange();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_ALREADY_USED' },
    });
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it('原生生成前当前会话被撤销，真实失效才映射 401，不生成申请', async () => {
    beforeNativeRequest(async () => {
      await db.delete(session).where(eq(session.userId, actorId));
    });
    expect((await requestChange()).status).toBe(401);
    expect(vi.mocked(smtp.sendEmailChangeCode)).not.toHaveBeenCalled();
    await expectNoRequestState();
  });

  it.each([
    { label: '会话撤销', status: 401, code: 'UNAUTHORIZED' },
    { label: '域名禁用', status: 403, code: 'EMAIL_DOMAIN_BLOCKED' },
    { label: '新邮箱占用', status: 409, code: 'EMAIL_ALREADY_USED' },
    { label: '会话变旧', status: 403, code: 'SESSION_NOT_FRESH' },
  ])(
    'SMTP 后$label 时重新检查并回滚，不把已发送邮件当作已提交申请',
    async (state) => {
      vi.mocked(smtp.sendEmailChangeCode).mockImplementation(async () => {
        switch (state.label) {
          case '会话撤销':
            await db.delete(session).where(eq(session.userId, actorId));
            break;
          case '域名禁用':
            await db
              .insert(blockedEmailDomain)
              .values({ domain: 'example.com' });
            break;
          case '新邮箱占用':
            await createFixtureUser('new@example.com');
            break;
          case '会话变旧':
            await db
              .update(session)
              .set({ createdAt: new Date(Date.now() - 16 * 60_000) })
              .where(eq(session.userId, actorId));
            break;
        }
      });
      const response = await requestChange();
      expect(response.status).toBe(state.status);
      expect(await response.json()).toMatchObject({
        error: { code: state.code },
      });
      expect(vi.mocked(smtp.sendEmailChangeCode)).toHaveBeenCalledOnce();
      await expectNoRequestState();
      const [actor] = await db
        .select({ email: user.email })
        .from(user)
        .where(eq(user.id, actorId));
      expect(actor?.email).toBe('old@example.com');
    },
  );

  it('有大小写的真实内部 ID 不被 server-only 通用发码 API 折叠', async () => {
    const id = 'EmailChangeMixedID';
    fixtureIds.push(id);
    await db.insert(user).values({
      id,
      name: '大小写 ID 夹具',
      email: 'mixed@example.com',
      emailVerified: true,
      role: 'user',
    });
    const context = await auth.$context;
    await context.internalAdapter.linkAccount({
      providerId: 'credential',
      accountId: id,
      userId: id,
      password: await context.password.hash(password),
    });
    const token = await signIn({ email: 'mixed@example.com', password });
    await successfulRequest(await requestChange('new@example.com', token));
    expect(await intervalFor(id)).toHaveLength(1);
    expect(
      await db
        .select({ id: verification.id })
        .from(verification)
        .where(
          eq(verification.identifier, `change-email-otp-${id}:new@example.com`),
        ),
    ).toHaveLength(1);
    expect(
      await db
        .select({ id: verification.id })
        .from(verification)
        .where(
          eq(
            verification.identifier,
            `change-email-otp-${id.toLowerCase()}:new@example.com`,
          ),
        ),
    ).toEqual([]);
  });

  it('无 ID 注册确认后的 Bearer 可以继续申请邮箱变更', async () => {
    const registration = await app.handle(
      new Request('http://localhost/api/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'registered@example.org', password }),
      }),
    );
    expect(registration.status).toBe(200);
    const code = vi.mocked(smtp.sendRegistrationCode).mock.calls[0]?.[1];
    expect(Boolean(code)).toBe(true);
    const result = await app.handle(
      new Request('http://localhost/api/v1/auth/verify-registration', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'registered@example.org',
          otp: code,
          password,
        }),
      }),
    );
    expect(result.status).toBe(200);
    const token = result.headers.get('set-auth-token');
    expect(Boolean(token)).toBe(true);
    const verified = (await result.json()) as {
      data: { user: { id: string; role: string; emailVerified: boolean } };
    };
    fixtureIds.push(verified.data.user.id);
    expect(verified.data.user).toMatchObject({
      role: 'user',
      emailVerified: true,
    });
    await successfulRequest(
      await requestChange('changed@example.org', token as string),
    );
  });
});
