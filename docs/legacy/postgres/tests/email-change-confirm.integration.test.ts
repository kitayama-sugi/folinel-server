import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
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
import * as smtp from '../src/email/smtp';
import {
  isolatedCreateSession,
  isolatedSignInEmail,
} from './fixtures/login-device';

const { auth, authHandler } = authConfig;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.EMAIL_CHANGE_CONFIRM_TEST_DATABASE_URL;
const seedDomains = ['outlook.com', 'hotmail.com', 'live.com'];
const password = 'EmailConfirmationTestPassword123!';
const fixtureIds: string[] = [];
let validated = false;
let actorId: string;
let token: string;

async function createFixture(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
) {
  const result = await auth.api.createUser({
    body: {
      email,
      password,
      name: '邮箱确认隔离测试',
      role,
      data: { emailVerified: true },
    },
  });
  fixtureIds.push(result.user.id);
  return { id: result.user.id, email };
}

async function login(email = 'old@example.com') {
  const result = await isolatedSignInEmail({
    body: { email, password },
    asResponse: true,
  });
  expect(result.status).toBe(200);
  const signed = result.headers.get('set-auth-token');
  expect(Boolean(signed)).toBe(true);
  return signed as string;
}

async function prepare(newEmail = 'new@example.com', bearer = token) {
  const previous = vi.mocked(smtp.sendEmailChangeCode).mock.calls.length;
  const response = await app.handle(
    new Request('http://localhost/api/v1/account/email-change/request', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ newEmail }),
    }),
  );
  expect(response.status).toBe(200);
  const data = (await response.json()) as {
    data: { newEmail: string; expiresAt: string };
  };
  expect(Object.keys(data.data).toSorted()).toEqual(['expiresAt', 'newEmail']);
  const code = vi.mocked(smtp.sendEmailChangeCode).mock.calls[previous]?.[1];
  expect(typeof code === 'string' && /^[0-9]{6}$/.test(code)).toBe(true);
  return { newEmail: data.data.newEmail, otp: code as string };
}

function confirm(
  body: { newEmail: string; otp: string },
  bearer = token,
  extra: Record<string, unknown> = {},
) {
  return app.handle(
    new Request('http://localhost/api/v1/account/email-change/confirm', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...extra, ...body }),
    }),
  );
}

function wrongCode(otp: string) {
  return otp === '000000' ? '111111' : '000000';
}

async function cooldown(userId = actorId) {
  return (
    await db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `email-change-request:${userId}`))
  )[0];
}

async function otpRecord(userId = actorId, email = 'new@example.com') {
  return (
    await db
      .select()
      .from(verification)
      .where(eq(verification.identifier, `change-email-otp-${userId}:${email}`))
  )[0];
}

async function successfulConfirmation(
  response: Response,
  expectedId = actorId,
  email = 'new@example.com',
) {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(response.headers.has('set-auth-token')).toBe(false);
  expect(await response.json()).toEqual({
    data: { id: expectedId, email, emailVerified: true },
  });
}

async function state() {
  return {
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    verifications: await db
      .select()
      .from(verification)
      .orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  };
}

async function assertStateUnchanged(before: Awaited<ReturnType<typeof state>>) {
  // 不把带会话／哈希的动态记录输出到失败日志。
  expect(JSON.stringify(await state()) === JSON.stringify(before)).toBe(true);
}

async function passCooldown(userId = actorId) {
  await db
    .update(verification)
    .set({ createdAt: new Date(Date.now() - 61_000) })
    .where(eq(verification.identifier, `email-change-request:${userId}`));
  await emailChangeRequestLimiter.delete(userId);
}

function beforeNative(
  operation: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const original = authConfig.createTransactionAuth;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const scoped = original(transaction, options);
      const native = scoped.api.changeEmailEmailOTP;
      vi.spyOn(scoped.api, 'changeEmailEmailOTP').mockImplementation((async (
        input: Parameters<typeof native>[0],
      ) => {
        await operation(scoped, transaction);
        return native(input);
      }) as never);
      return scoped;
    },
  );
}

async function startIndependentServer() {
  const child = spawn('bun', ['tests/fixtures/email-change-server.ts'], {
    env: {
      ...process.env,
      SMTP_FROM: 'invalid@example.test',
      DATABASE_URL: testUrl,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // 不转发子进程原始错误输出，以免意外输出 SQL 或凭据。
  child.stderr.resume();
  const exit = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立 Bun 测试服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立 Bun 测试服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const value = JSON.parse(line) as { port: number };
          if (!Number.isInteger(value.port) || value.port <= 0)
            throw new Error();
          resolve(value.port);
        } catch {
          reject(new Error('独立 Bun 测试服务器未返回有效端口。'));
        }
      });
    });
    return {
      origin: `http://127.0.0.1:${port}`,
      stop: async () => {
        child.kill('SIGTERM');
        await exit;
      },
    };
  } catch (error) {
    child.kill('SIGTERM');
    await exit;
    throw error;
  } finally {
    lines.close();
  }
}

describe.skipIf(!testUrl)('确认更换邮箱（独立 PostgreSQL，SMTP 替身）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置邮箱确认独立测试库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_email_change_confirm_test_[a-z0-9_]+$/.test(
        target.pathname,
      ) ||
      target.search
    ) {
      throw new Error('只允许本机 folinel_email_change_confirm_test_ 独立库。');
    }
    for (const table of [user, account, session, verification, auditEvent]) {
      expect((await db.select().from(table).limit(1)).length).toBe(0);
    }
    expect(
      (await db.select().from(blockedEmailDomain))
        .map(({ domain }) => domain)
        .toSorted(),
    ).toEqual(seedDomains.toSorted());
    validated = true;
  });

  beforeEach(async () => {
    vi.spyOn(smtp, 'sendRegistrationCode').mockResolvedValue();
    vi.spyOn(smtp, 'sendEmailChangeCode').mockResolvedValue();
    const actor = await createFixture('old@example.com');
    actorId = actor.id;
    token = await login();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (validated) {
      for (const id of fixtureIds) {
        await emailChangeRequestLimiter.delete(id);
        await emailChangeConfirmLimiter.delete(id);
      }
      fixtureIds.length = 0;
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

  it('完整申请／确认改变邮箱，密码、ID、角色和当前会话不变，其他用户不受影响', async () => {
    const otherToken = await login();
    const other = await createFixture('other@example.com', 'admin');
    const otherUserToken = await login(other.email);
    const beforeAccounts = await db.select().from(account).orderBy(account.id);
    const current = await auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${token}` }),
      query: { disableRefresh: true },
    });
    const beforeSession = await db
      .select()
      .from(session)
      .where(eq(session.id, current?.session.id ?? 'missing'));
    const request = await prepare();
    const interval = await cooldown();
    await successfulConfirmation(
      await confirm(request, token, {
        userId: other.id,
        role: 'super_admin',
      }),
    );
    expect(
      JSON.stringify(await db.select().from(account).orderBy(account.id)) ===
        JSON.stringify(beforeAccounts),
    ).toBe(true);
    expect(
      JSON.stringify(
        await db
          .select()
          .from(session)
          .where(eq(session.id, current?.session.id ?? 'missing')),
      ) === JSON.stringify(beforeSession),
    ).toBe(true);
    expect(
      (
        await db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, actorId))
      ).length,
    ).toBe(1);
    expect(
      await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${otherToken}` }),
      }),
    ).toBeNull();
    expect(
      Boolean(
        await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${otherUserToken}` }),
        }),
      ),
    ).toBe(true);
    const [updated] = await db
      .select({
        id: user.id,
        email: user.email,
        role: user.role,
        verified: user.emailVerified,
      })
      .from(user)
      .where(eq(user.id, actorId));
    expect(updated).toEqual({
      id: actorId,
      email: 'new@example.com',
      role: 'user',
      verified: true,
    });
    expect(await otpRecord()).toBeUndefined();
    expect(JSON.stringify(await cooldown()) === JSON.stringify(interval)).toBe(
      true,
    );
    const events = await db
      .select()
      .from(auditEvent)
      .where(eq(auditEvent.eventType, 'user.email_changed'));
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({
      actorUserId: actorId,
      target: actorId,
      outcome: 'success',
    });
    const reads = await auth.api.getSession({
      headers: new Headers({ authorization: `Bearer ${token}` }),
    });
    expect(reads?.user.email).toBe('new@example.com');
    const quiet = authConfig.createTransactionAuth(db);
    expect(
      (
        await quiet.api.signInEmail({
          body: { email: 'old@example.com', password },
          asResponse: true,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await quiet.api.signInEmail({
          body: { email: 'new@example.com', password },
          asResponse: true,
        })
      ).status,
    ).toBe(200);
    expect(vi.mocked(smtp.sendEmailChangeCode).mock.calls.length).toBe(1);
    expect(vi.mocked(smtp.sendRegistrationCode).mock.calls.length).toBe(0);
  });

  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 都可以确认自己，但角色不变化',
    async (role) => {
      await db.update(user).set({ role }).where(eq(user.id, actorId));
      const request = await prepare();
      await successfulConfirmation(await confirm(request));
      expect(
        (
          await db
            .select({ role: user.role })
            .from(user)
            .where(eq(user.id, actorId))
        )[0]?.role,
      ).toBe(role);
    },
  );

  it('超过 100 个有效会话及过期会话全部撤销，只保留当前登录', async () => {
    const sessions = await Promise.all(
      Array.from({ length: 109 }, () => isolatedCreateSession(actorId)),
    );
    await db
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(session.id, sessions[0]?.id ?? 'missing'));
    const request = await prepare();
    await successfulConfirmation(await confirm(request));
    expect(
      (
        await db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, actorId))
      ).length,
    ).toBe(1);
  });

  it('错误次数真实保存，五次错误结束本轮，清除进程限流后正确码也不能绕过', async () => {
    const request = await prepare();
    const before = await cooldown();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const response = await confirm({
        ...request,
        otp: wrongCode(request.otp),
      });
      expect(response.status).toBe(attempt === 5 ? 403 : 400);
      expect((await otpRecord())?.value.endsWith(`:${attempt}`)).toBe(true);
    }
    await emailChangeConfirmLimiter.delete(actorId);
    expect((await confirm(request)).status).toBe(403);
    expect((await otpRecord())?.value.endsWith(':5')).toBe(true);
    expect(JSON.stringify(await cooldown()) === JSON.stringify(before)).toBe(
      true,
    );
    expect(
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, actorId))
      )[0]?.email,
    ).toBe('old@example.com');
    expect(
      (
        await db
          .select({ id: auditEvent.id })
          .from(auditEvent)
          .where(eq(auditEvent.eventType, 'user.email_changed'))
      ).length,
    ).toBe(0);
  });

  it('错误后正确码仍可确认，错误次数不是另一份手工验证状态', async () => {
    const request = await prepare();
    expect(
      (await confirm({ ...request, otp: wrongCode(request.otp) })).status,
    ).toBe(400);
    expect((await otpRecord())?.value.endsWith(':1')).toBe(true);
    await successfulConfirmation(await confirm(request));
    expect(await otpRecord()).toBeUndefined();
  });

  it.each(['exhausted', 'confirmed', 'missing'] as const)(
    '%s 验证结果不影响持久发码冷却，不需要申请终态',
    async (status) => {
      const request = await prepare();
      if (status === 'confirmed')
        await successfulConfirmation(await confirm(request));
      if (status === 'exhausted') {
        for (let attempt = 0; attempt < 5; attempt += 1)
          await confirm({ ...request, otp: wrongCode(request.otp) });
      }
      if (status === 'missing') {
        await db
          .delete(verification)
          .where(
            eq(
              verification.identifier,
              `change-email-otp-${actorId}:new@example.com`,
            ),
          );
        expect((await confirm(request)).status).toBe(400);
      }
      await emailChangeRequestLimiter.delete(actorId);
      const retry = await app.handle(
        new Request('http://localhost/api/v1/account/email-change/request', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ newEmail: 'next@example.com' }),
        }),
      );
      expect(retry.status).toBe(429);
      expect(Number(retry.headers.get('retry-after')) > 0).toBe(true);
      await passCooldown();
      const next = await prepare('next@example.com');
      expect(next.newEmail).toBe('next@example.com');
      await emailChangeConfirmLimiter.delete(actorId);
      await successfulConfirmation(
        await confirm(next),
        actorId,
        'next@example.com',
      );
    },
  );

  it('相同会话并发正确确认只提交一次，重放不重复审计或撤销新会话', async () => {
    const request = await prepare();
    const responses = await Promise.all([confirm(request), confirm(request)]);
    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 409,
    ]);
    const newToken = await login('new@example.com');
    expect((await confirm(request)).status).toBe(409);
    expect(
      Boolean(
        await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${newToken}` }),
        }),
      ),
    ).toBe(true);
    expect(
      (
        await db
          .select({ id: auditEvent.id })
          .from(auditEvent)
          .where(eq(auditEvent.eventType, 'user.email_changed'))
      ).length,
    ).toBe(1);
  });

  it('两个会话并发确认，成功者保留，另一会话失效并拒绝后续写入', async () => {
    const second = await login();
    const request = await prepare();
    const responses = await Promise.all([
      confirm(request),
      confirm(request, second),
    ]);
    expect(responses.map((response) => response.status).toSorted()).toEqual([
      200, 401,
    ]);
    expect(
      (
        await db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, actorId))
      ).length,
    ).toBe(1);
  });

  it('并发错误不丢失计数，只能得到四次普通错误和一次耗尽', async () => {
    const request = await prepare();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        confirm({ ...request, otp: wrongCode(request.otp) }),
      ),
    );
    expect(responses.map((response) => response.status).toSorted()).toEqual([
      400, 400, 400, 400, 403,
    ]);
    expect((await otpRecord())?.value.endsWith(':5')).toBe(true);
  });

  it('独立 Bun 进程经真实 HTTP 并发，PostgreSQL 仍累计五次错误并保证单次成功', async () => {
    const request = await prepare();
    const first = await startIndependentServer();
    const second = await startIndependentServer();
    const send = (origin: string, body: typeof request) =>
      fetch(`${origin}/api/v1/account/email-change/confirm`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    try {
      const guesses = await Promise.all(
        Array.from({ length: 5 }, (_, index) =>
          send(index % 2 ? first.origin : second.origin, {
            ...request,
            otp: wrongCode(request.otp),
          }),
        ),
      );
      expect(guesses.map((response) => response.status).toSorted()).toEqual([
        400, 400, 400, 400, 403,
      ]);
      expect((await send(second.origin, request)).status).toBe(403);
      await passCooldown();
      const next = await prepare('next@example.com');
      const confirmed = await Promise.all([
        send(first.origin, next),
        send(second.origin, next),
      ]);
      expect(confirmed.map((response) => response.status).toSorted()).toEqual([
        200, 409,
      ]);
      expect(
        (
          await db
            .select({ id: auditEvent.id })
            .from(auditEvent)
            .where(eq(auditEvent.eventType, 'user.email_changed'))
        ).length,
      ).toBe(1);
    } finally {
      await first.stop();
      await second.stop();
    }
  }, 30_000);

  it('另一账号不能用目标账号的新邮箱和验证码确认，不能消耗目标次数', async () => {
    const request = await prepare();
    const other = await createFixture('other@example.com');
    const otherToken = await login(other.email);
    const before = await state();
    expect(
      (
        await confirm(request, otherToken, {
          userId: actorId,
          role: 'super_admin',
        })
      ).status,
    ).toBe(400);
    await assertStateUnchanged(before);
  });

  it('同目标重发轮换官方 OTP，旧码不能验证新记录，不需要轮次 ID', async () => {
    const first = await prepare();
    await passCooldown();
    const second = await prepare();
    const wrong = first.otp === second.otp ? wrongCode(second.otp) : first.otp;
    expect((await confirm({ ...second, otp: wrong })).status).toBe(400);
    expect((await otpRecord())?.value.endsWith(':1')).toBe(true);
    await successfulConfirmation(await confirm(second));
  });

  it('不同目标的未过期 OTP 各自有效，但不能混用验证码或绕过项目入口', async () => {
    const first = await prepare();
    await passCooldown();
    const second = await prepare('second@example.com');
    const mismatched =
      first.otp === second.otp ? wrongCode(first.otp) : second.otp;
    expect((await confirm({ ...first, otp: mismatched })).status).toBe(400);
    expect(
      (
        await app.handle(
          new Request('http://localhost/api/auth/email-otp/change-email', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
          }),
        )
      ).status,
    ).toBe(404);
    await successfulConfirmation(await confirm(first));
    await successfulConfirmation(
      await confirm(second),
      actorId,
      'second@example.com',
    );
    expect((await confirm(first)).status).toBe(400);
  });

  it('发送间隔记录过期不影响仍有效的官方 OTP，确认不依赖申请元数据', async () => {
    const request = await prepare();
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(verification.identifier, `email-change-request:${actorId}`));
    await successfulConfirmation(await confirm(request));
  });

  it('OTP 已过期且被库正常清理时返回无效验证码，不保存历史状态', async () => {
    const request = await prepare();
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(
        eq(
          verification.identifier,
          `change-email-otp-${actorId}:new@example.com`,
        ),
      );
    // 通过官方读取触发正常清理，不假定确认前已有其他请求完成清理。
    const context = await auth.$context;
    await context.internalAdapter.findVerificationValue(
      `email-change-request:${actorId}`,
    );
    expect(await otpRecord()).toBeUndefined();
    expect((await confirm(request)).status).toBe(400);
    expect((await cooldown())?.value).toBe('cooldown');
    expect(
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, actorId))
      )[0]?.email,
    ).toBe('old@example.com');
  });

  it('会话读取后 OTP 才过期，官方明确过期错误映射 410 并保留冷却', async () => {
    const request = await prepare();
    beforeNative(async () => {
      await db
        .update(verification)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(
          eq(
            verification.identifier,
            `change-email-otp-${actorId}:new@example.com`,
          ),
        );
    });
    expect((await confirm(request)).status).toBe(410);
    expect((await cooldown())?.value).toBe('cooldown');
    expect(
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, actorId))
      )[0]?.email,
    ).toBe('old@example.com');
  });

  it.each([
    { label: '停用', table: 'user', values: { banned: true }, status: 403 },
    {
      label: '未验证',
      table: 'user',
      values: { emailVerified: false },
      status: 403,
    },
    {
      label: '过旧',
      table: 'session',
      values: { createdAt: new Date(Date.now() - 16 * 60_000) },
      status: 403,
    },
    {
      label: '代登录',
      table: 'session',
      values: { impersonatedBy: 'acting-user' },
      status: 403,
    },
    {
      label: '过期',
      table: 'session',
      values: { expiresAt: new Date(Date.now() - 1_000) },
      status: 401,
    },
  ] as const)('申请后当前账号／会话 $label 不得确认', async (change) => {
    const request = await prepare();
    if (change.table === 'user')
      await db.update(user).set(change.values).where(eq(user.id, actorId));
    else
      await db
        .update(session)
        .set(change.values)
        .where(eq(session.userId, actorId));
    const before = await state();
    expect((await confirm(request)).status).toBe(change.status);
    await assertStateUnchanged(before);
  });

  it('会话变旧后重新登录，同一内部用户仍可确认，旧会话被撤销', async () => {
    const request = await prepare();
    await db
      .update(session)
      .set({ createdAt: new Date(Date.now() - 16 * 60_000) })
      .where(eq(session.userId, actorId));
    const fresh = await login();
    await successfulConfirmation(await confirm(request, fresh));
    expect(
      await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${token}` }),
      }),
    ).toBeNull();
  });

  it('当前邮箱变化不依赖旧邮箱快照，仍可确认同一内部用户的有效 OTP', async () => {
    const request = await prepare();
    await db
      .update(user)
      .set({ email: 'changed@example.org' })
      .where(eq(user.id, actorId));
    await successfulConfirmation(await confirm(request));
  });

  it.each(['example.com', 'new-domain.example.com'])(
    '申请后禁用新邮箱域名／子域名，拒绝确认 %s',
    async (domain) => {
      const request = await prepare(`target@${domain}`);
      await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
      const before = await state();
      expect((await confirm(request)).status).toBe(403);
      await assertStateUnchanged(before);
    },
  );

  it('仅禁用原邮箱不影响确认允许的新邮箱', async () => {
    const request = await prepare('new@example.org');
    await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
    await successfulConfirmation(
      await confirm(request),
      actorId,
      'new@example.org',
    );
  });

  it('申请不预留目标，目标被占用时 409 且保留本轮正确码', async () => {
    const request = await prepare();
    await createFixture('new@example.com');
    const before = await state();
    expect((await confirm(request)).status).toBe(409);
    await assertStateUnchanged(before);
  });

  it('预检后实际邮箱唯一约束竞争返回 409，已消费 OTP 回滚恢复', async () => {
    const request = await prepare();
    beforeNative(async (scoped) => {
      const context = await scoped.$context;
      const update = context.internalAdapter.updateUser;
      vi.spyOn(context.internalAdapter, 'updateUser').mockImplementation(
        (async (...args: Parameters<typeof update>) => {
          await createFixture('new@example.com');
          return update(...args);
        }) as never,
      );
    });
    const beforeOTP = await otpRecord();
    const response = await confirm(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: 'EMAIL_ALREADY_USED' },
    });
    expect(
      JSON.stringify(await otpRecord()) === JSON.stringify(beforeOTP),
    ).toBe(true);
    expect(
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, actorId))
      )[0]?.email,
    ).toBe('old@example.com');
    expect((await cooldown())?.value).toBe('cooldown');
  });

  it('原生按旧邮箱查到另一用户时，内部 ID 保护阻止更新并恢复 OTP', async () => {
    const request = await prepare();
    const other = await createFixture('other@example.com');
    const otherData = await (
      await auth.$context
    ).internalAdapter.findUserByEmail(other.email);
    const before = await state();
    beforeNative(async (scoped) => {
      const context = await scoped.$context;
      const find = context.internalAdapter.findUserByEmail;
      vi.spyOn(context.internalAdapter, 'findUserByEmail').mockImplementation(
        async (email, options) =>
          email === 'old@example.com' ? otherData : find(email, options),
      );
    });
    expect((await confirm(request)).status).toBe(500);
    await assertStateUnchanged(before);
  });

  it.each(['session', 'revoke'] as const)(
    '官方 %s 内真实 SQL 故障不被未登录或成功掩盖，整笔事务回滚',
    async (part) => {
      const request = await prepare();
      const before = await state();
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      beforeNative(async (scoped, transaction) => {
        const context = await scoped.$context;
        if (part === 'session')
          vi.spyOn(context.internalAdapter, 'findSession').mockImplementation(
            (async () => {
              await transaction.execute(
                sql`select * from email_confirm_test_missing_table`,
              );
            }) as never,
          );
        else
          vi.spyOn(context.adapter, 'deleteMany').mockImplementation(
            (async () => {
              await transaction.execute(
                sql`select * from email_confirm_test_missing_table`,
              );
            }) as never,
          );
      });
      const response = await confirm(request);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: '服务暂时不可用，请稍后重试。',
        },
      });
      expect(log).not.toHaveBeenCalled();
      await assertStateUnchanged(before);
    },
  );

  it('数据库禁止 JSON 申请状态时，发码和确认仍可成功且不维护终态', async () => {
    await db.execute(
      sql`alter table verification add constraint email_confirm_test_no_application_state check (value not like '{%')`,
    );
    try {
      const request = await prepare();
      await successfulConfirmation(await confirm(request));
      expect((await cooldown())?.value).toBe('cooldown');
    } finally {
      await db.execute(
        sql`alter table verification drop constraint email_confirm_test_no_application_state`,
      );
    }
  });

  it('成功审计实际写入失败恢复全部旧状态，修复后可重试且只有一条成功事件', async () => {
    await login();
    const request = await prepare();
    const before = await state();
    await db.execute(
      sql`alter table audit_event add constraint email_confirm_test_reject_audit check (event_type <> 'user.email_changed')`,
    );
    try {
      expect((await confirm(request)).status).toBe(500);
      await assertStateUnchanged(before);
    } finally {
      await db.execute(
        sql`alter table audit_event drop constraint email_confirm_test_reject_audit`,
      );
    }
    await successfulConfirmation(await confirm(request));
    expect(
      (
        await db
          .select({ id: auditEvent.id })
          .from(auditEvent)
          .where(eq(auditEvent.eventType, 'user.email_changed'))
      ).length,
    ).toBe(1);
  });

  it('官方第五次错误计数写入失败必须回滚，修复后恢复精确次数', async () => {
    const request = await prepare();
    for (let attempt = 0; attempt < 4; attempt += 1)
      expect(
        (await confirm({ ...request, otp: wrongCode(request.otp) })).status,
      ).toBe(400);
    const before = await state();
    await db.execute(
      sql`alter table verification add constraint email_confirm_test_reject_count check (value not like '%:5')`,
    );
    try {
      expect(
        (await confirm({ ...request, otp: wrongCode(request.otp) })).status,
      ).toBe(500);
      await assertStateUnchanged(before);
    } finally {
      await db.execute(
        sql`alter table verification drop constraint email_confirm_test_reject_count`,
      );
    }
    expect(
      (await confirm({ ...request, otp: wrongCode(request.otp) })).status,
    ).toBe(403);
    expect((await otpRecord())?.value.endsWith(':5')).toBe(true);
  });

  it('正确验证后的规则变化同样回滚，不能提交已经被禁用的新邮箱', async () => {
    const request = await prepare();
    beforeNative(async (scoped) => {
      const context = await scoped.$context;
      const update = context.internalAdapter.updateUser;
      vi.spyOn(context.internalAdapter, 'updateUser').mockImplementation(
        (async (...args: Parameters<typeof update>) => {
          const result = await update(...args);
          await db.insert(blockedEmailDomain).values({ domain: 'example.com' });
          return result;
        }) as never,
      );
    });
    const response = await confirm(request);
    expect(response.status).toBe(403);
    expect(
      (
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, actorId))
      )[0]?.email,
    ).toBe('old@example.com');
    expect((await otpRecord())?.value.endsWith(':0')).toBe(true);
    expect((await cooldown())?.value).toBe('cooldown');
  });

  it('新邮箱规范化不折叠内部用户 ID 的大小写', async () => {
    const id = 'ConfirmationMixedUserID';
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
      userId: id,
      accountId: id,
      providerId: 'credential',
      password: await context.password.hash(password),
    });
    const mixedToken = await login('mixed@example.com');
    const request = await prepare('new@example.com', mixedToken);
    expect(Boolean(await otpRecord(id))).toBe(true);
    await successfulConfirmation(await confirm(request, mixedToken), id);
  });

  it('非法格式不增加库计数或尝试点，合法但缺码的目标受每用户 10 次限流', async () => {
    const request = await prepare();
    for (let attempt = 0; attempt < 3; attempt += 1)
      expect((await confirm({ ...request, otp: 'bad' })).status).toBe(422);
    expect((await otpRecord())?.value.endsWith(':0')).toBe(true);
    for (let attempt = 0; attempt < 10; attempt += 1)
      expect(
        (await confirm({ ...request, newEmail: 'missing@example.com' })).status,
      ).toBe(400);
    const response = await confirm(request);
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('retry-after')) > 0).toBe(true);
    expect((await otpRecord())?.value.endsWith(':0')).toBe(true);
  });
});
