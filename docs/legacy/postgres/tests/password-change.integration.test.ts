import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { BetterAuthOptions } from 'better-auth';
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
import { passwordChangeLimiter } from '../src/auth/password-change';
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  membership,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import {
  isolatedDeviceHeaders,
  isolatedSignInEmail,
} from './fixtures/login-device';

const mocks = vi.hoisted(() => ({
  registration: vi.fn(),
  emailChange: vi.fn(),
  reset: vi.fn(),
}));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mocks.registration,
  sendEmailChangeCode: mocks.emailChange,
  sendPasswordResetCode: mocks.reset,
}));

const testUrl = process.env.PASSWORD_CHANGE_TEST_DATABASE_URL;
const { auth, authHandler } = authConfig;
const authOptions: BetterAuthOptions = auth.options;
const app = createApp(authHandler, { docsEnabled: false });
const endpoint = '/api/v1/account/password';
const password = 'CurrentPasswordChange123!';
const newPassword = 'NewPasswordChange456!';
let validated = false;
const usedUsers = new Set<string>();

async function fixture(
  email = 'password-change@example.com',
  role: 'user' | 'admin' | 'super_admin' = 'user',
  value = password,
) {
  const created = (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离改密码测试',
        role,
        password: value,
        data: { emailVerified: true },
      },
    })
  ).user;
  usedUsers.add(created.id);
  const signed = await isolatedSignInEmail({
    body: { email, password: value },
    returnHeaders: true,
  });
  const token = signed.headers.get('set-auth-token');
  if (!token) throw new Error('测试会话未建立。');
  const current = await auth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
    query: { disableRefresh: true },
  });
  if (!current) throw new Error('测试会话无效。');
  return { user: created, token, current, headers: signed.headers };
}
function request(
  token: string,
  body: unknown = { currentPassword: password, newPassword },
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${endpoint}`, {
      method: 'PATCH',
      headers: {
        ...headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}
async function snapshot() {
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    codes: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}

async function signIn(
  email: string,
  value: string,
  headers: Record<string, string> = {},
  reuseDevice = true,
) {
  return app.handle(
    new Request('http://localhost/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        ...(reuseDevice ? await isolatedDeviceHeaders(email) : {}),
        ...headers,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, password: value }),
    }),
  );
}
async function assertSuccess(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: { changed: boolean } };
  expect(Object.keys(body)).toEqual(['data']);
  expect(Object.keys(body.data)).toEqual(['changed']);
  expect(body.data.changed).toBe(true);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
}
function beforeNativeChange(
  operation: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const scoped = factory(transaction, options);
      const original = scoped.api.changePassword;
      vi.spyOn(scoped.api, 'changePassword').mockImplementation((async (
        ...args: never[]
      ) => {
        await operation(scoped, transaction);
        return (original as (...args: never[]) => Promise<unknown>)(...args);
      }) as never);
      return scoped;
    });
}
type UpdateHooks = NonNullable<
  NonNullable<
    NonNullable<BetterAuthOptions['databaseHooks']>['account']
  >['update']
>;
function withAccountUpdateHooks(
  hooks:
    | UpdateHooks
    | ((
        transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
      ) => UpdateHooks),
) {
  const factory = authConfig.createTransactionAuth;
  return vi
    .spyOn(authConfig, 'createTransactionAuth')
    .mockImplementation((transaction, options) => {
      const previous = authOptions.databaseHooks;
      const original = previous?.account?.update;
      const extra = typeof hooks === 'function' ? hooks(transaction) : hooks;
      // 创建实例前通过官方配置注入；保留原有 hooks，不访问内部队列。
      authOptions.databaseHooks = {
        ...previous,
        account: {
          ...previous?.account,
          update: {
            before: async (record, context) => {
              const result = await original?.before?.(record, context);
              if (result === false) return false;
              const actual =
                result && typeof result === 'object'
                  ? ({ ...record, ...result.data } as typeof record)
                  : record;
              const changed = await extra.before?.(actual, context);
              if (changed === false) return false;
              return changed && typeof changed === 'object'
                ? { data: { ...actual, ...changed.data } }
                : result;
            },
            after: async (record, context) => {
              await original?.after?.(record, context);
              await extra.after?.(record, context);
            },
          },
        },
      };
      try {
        return factory(transaction, options);
      } finally {
        authOptions.databaseHooks = previous;
      }
    });
}
function sqlCode(error: unknown) {
  let current = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === 'object';
    depth += 1
  ) {
    if ('code' in current && typeof current.code === 'string')
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

async function independentServer() {
  const child = spawn('bun', ['tests/fixtures/password-change-server.ts'], {
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      SMTP_FROM: 'invalid@example.test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.resume();
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      child.once('error', () =>
        reject(new Error('独立改密码服务器启动失败。')),
      );
      child.once('exit', () => reject(new Error('独立改密码服务器提前退出。')));
      lines.once('line', (line) => {
        try {
          const { port } = JSON.parse(line) as { port: number };
          if (!Number.isInteger(port) || port <= 0) throw new Error();
          resolve(port);
        } catch {
          reject(new Error('独立改密码服务器端口无效。'));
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
  '已登录改密码（独立 PostgreSQL，禁止真实发信）',
  () => {
    beforeAll(async () => {
      if (!testUrl) throw new Error('请明确选择改密码隔离库。');
      const target = new URL(testUrl);
      if (
        process.env.DATABASE_URL !== testUrl ||
        target.hostname !== '127.0.0.1' ||
        !/^\/folinel_password_change_test_[a-z0-9_]+$/.test(target.pathname) ||
        target.search
      )
        throw new Error('只允许本机 folinel_password_change_test_ 独立空库。');
      for (const table of [user, account, session, verification, auditEvent])
        expect((await db.select().from(table).limit(1)).length).toBe(0);
      expect(
        (await db.select().from(blockedEmailDomain))
          .map(({ domain }) => domain)
          .toSorted(),
      ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
      validated = true;
    });
    beforeEach(() => {
      for (const sender of Object.values(mocks))
        sender.mockReset().mockResolvedValue(undefined);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      vi.useRealTimers();
      if (validated) {
        for (const id of usedUsers) await passwordChangeLimiter.delete(id);
        usedUsers.clear();
        await db.delete(verification);
        await db.delete(auditEvent);
        await db.delete(membership);
        await db.delete(user);
      }
    });
    afterAll(async () => {
      await postgresPool.end();
    });

    it('验证当前密码后新密码生效，只保留当前原 Bearer并记录一次审计', async () => {
      const target = await fixture();
      const other = await isolatedSignInEmail({
        body: { email: target.user.email, password },
        returnHeaders: true,
      });
      const userBefore = JSON.stringify(await db.select().from(user));
      const response = await request(target.token);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { data: { changed: boolean } };
      expect(Object.keys(body)).toEqual(['data']);
      expect(Object.keys(body.data)).toEqual(['changed']);
      expect(body.data.changed).toBe(true);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(
        response.headers.has('set-auth-token') ||
          response.headers.has('set-cookie'),
      ).toBe(false);
      const current = await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${target.token}` }),
        query: { disableRefresh: true },
      });
      expect(
        Boolean(current && current.session.id === target.current.session.id),
      ).toBe(true);
      const revoked = await auth.api.getSession({
        headers: new Headers({
          authorization: `Bearer ${other.headers.get('set-auth-token')}`,
        }),
        query: { disableRefresh: true },
      });
      expect(revoked === null).toBe(true);
      expect(JSON.stringify(await db.select().from(user)) === userBefore).toBe(
        true,
      );
      const stored = (
        await db
          .select()
          .from(account)
          .where(eq(account.userId, target.user.id))
      )[0];
      const context = await auth.$context;
      expect(
        Boolean(
          stored?.password &&
            (await context.password.verify({
              hash: stored.password,
              password: newPassword,
            })),
        ),
      ).toBe(true);
      expect(
        Boolean(
          stored?.password &&
            (await context.password.verify({
              hash: stored.password,
              password,
            })),
        ),
      ).toBe(false);
      const events = await db.select().from(auditEvent);
      expect(events.length).toBe(1);
      expect(events[0]?.eventType).toBe('user.password_changed');
      expect(
        events[0]?.actorUserId === target.user.id &&
          events[0]?.target === target.user.id,
      ).toBe(true);
      for (const sender of Object.values(mocks))
        expect(sender).not.toHaveBeenCalled();
    });

    it('错误当前密码返回明确 400，旧密码、所有会话及审计均不改变', async () => {
      const target = await fixture();
      const before = await snapshot();
      const response = await request(target.token, {
        currentPassword: 'WrongCurrentPassword123!',
        newPassword,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: 'INVALID_CURRENT_PASSWORD' },
      });
      expect((await snapshot()) === before).toBe(true);
    });
    it.each(['user', 'admin', 'super_admin'] as const)(
      '三角色 %s 都只能修改自己的密码，不改变角色／验证状态',
      async (role) => {
        const target = await fixture('role-password@example.com', role);
        const before = JSON.stringify(await db.select().from(user));
        await assertSuccess(await request(target.token));
        expect(JSON.stringify(await db.select().from(user)) === before).toBe(
          true,
        );
      },
    );

    it('两天前创建但仍有效的会话可以改密码，不沿用邮箱变更的15分钟限制', async () => {
      const target = await fixture('old-session@example.com');
      await db
        .update(session)
        .set({
          createdAt: new Date(Date.now() - 2 * 86_400_000),
          updatedAt: new Date(Date.now() - 2 * 86_400_000),
        })
        .where(eq(session.id, target.current.session.id));
      const before = JSON.stringify(await db.select().from(session));
      await assertSuccess(await request(target.token));
      expect(JSON.stringify(await db.select().from(session)) === before).toBe(
        true,
      );
    });

    it('已有禁用域名账号仍可修改密码，不读取新邮箱注册政策', async () => {
      const target = await fixture('existing@outlook.com');
      await assertSuccess(await request(target.token));
    });

    it.each(['unverified', 'banned', 'impersonated'] as const)(
      '%s 状态不能借旧会话改密码或恢复权限',
      async (kind) => {
        const target = await fixture('status-password@example.com');
        if (kind === 'unverified')
          await db
            .update(user)
            .set({ emailVerified: false })
            .where(eq(user.id, target.user.id));
        if (kind === 'banned')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, target.user.id));
        if (kind === 'impersonated')
          await db
            .update(session)
            .set({ impersonatedBy: 'test-actor' })
            .where(eq(session.id, target.current.session.id));
        const before = await snapshot();
        const response = await request(target.token);
        expect(response.status).toBe(403);
        expect(
          ((await response.json()) as { error: { code: string } }).error.code,
        ).toBe(kind === 'unverified' ? 'EMAIL_NOT_VERIFIED' : 'FORBIDDEN');
        expect((await snapshot()) === before).toBe(true);
        expect(await passwordChangeLimiter.get(target.user.id)).toBeNull();
      },
    );

    it.each(['invalid', 'expired', 'revoked'] as const)(
      '%s 会话返回401，不写密码或审计',
      async (kind) => {
        const target = await fixture('invalid-session@example.com');
        if (kind === 'expired')
          await db
            .update(session)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .where(eq(session.id, target.current.session.id));
        if (kind === 'revoked')
          await db
            .delete(session)
            .where(eq(session.id, target.current.session.id));
        const accountBefore = JSON.stringify(await db.select().from(account));
        expect(
          (
            await request(
              kind === 'invalid' ? 'invalid-session-token' : target.token,
            )
          ).status,
        ).toBe(401);
        expect(
          JSON.stringify(await db.select().from(account)) === accountBefore,
        ).toBe(true);
        expect((await db.select().from(auditEvent)).length).toBe(0);
      },
    );

    it('没有密码凭据的旧会话返回409，不借此创建新密码账户', async () => {
      const target = await fixture('no-credential@example.com');
      await db.delete(account).where(eq(account.userId, target.user.id));
      const before = await snapshot();
      const response = await request(target.token);
      expect(response.status).toBe(409);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe('PASSWORD_NOT_SET');
      expect((await snapshot()) === before).toBe(true);
    });

    it('异常 credential 关系失败关闭，不择一修改历史凭据', async () => {
      const target = await fixture('bad-credential@example.com');
      await db
        .update(account)
        .set({ accountId: 'another-account' })
        .where(eq(account.userId, target.user.id));
      const before = await snapshot();
      expect((await request(target.token)).status).toBe(500);
      expect((await snapshot()) === before).toBe(true);
    });

    it('前端用户ID／角色／撤销选项及其它Cookie不能修改另一账号或保留其它会话', async () => {
      const target = await fixture('own-target@example.com');
      const other = await fixture('other-target@example.com', 'super_admin');
      await isolatedSignInEmail({
        body: { email: target.user.email, password },
      });
      const beforeOther = JSON.stringify(
        await db
          .select()
          .from(account)
          .where(eq(account.userId, other.user.id)),
      );
      await assertSuccess(
        await request(
          target.token,
          {
            currentPassword: password,
            newPassword,
            userId: other.user.id,
            role: 'super_admin',
            revokeOtherSessions: false,
            requestId: 'ignored',
          },
          { cookie: other.headers.get('set-cookie') ?? '' },
        ),
      );
      expect(
        JSON.stringify(
          await db
            .select()
            .from(account)
            .where(eq(account.userId, other.user.id)),
        ) === beforeOther,
      ).toBe(true);
      expect(
        (
          await db
            .select()
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(1);
      expect(
        (
          await db
            .select()
            .from(session)
            .where(eq(session.userId, other.user.id))
        ).length,
      ).toBe(1);
    });

    it('新旧密码相同返回409，错误当前密码仍优先返回400，不消费会话或审计', async () => {
      const target = await fixture('unchanged-password@example.com');
      const before = await snapshot();
      const same = await request(target.token, {
        currentPassword: password,
        newPassword: password,
      });
      expect(same.status).toBe(409);
      expect(
        ((await same.json()) as { error: { code: string } }).error.code,
      ).toBe('PASSWORD_UNCHANGED');
      expect(
        (
          await request(target.token, {
            currentPassword: newPassword,
            newPassword,
          })
        ).status,
      ).toBe(400);
      expect((await snapshot()) === before).toBe(true);
    });

    it('密码保留空白／Unicode，不自行trim或变更大小写', async () => {
      const target = await fixture('unicode-password@example.com');
      const value = ' NewPassword密码🙂456! ';
      await assertSuccess(
        await request(target.token, {
          currentPassword: password,
          newPassword: value,
        }),
      );
      const context = await auth.$context;
      const saved = (
        await db
          .select()
          .from(account)
          .where(eq(account.userId, target.user.id))
      )[0];
      expect(
        Boolean(
          saved?.password &&
            (await context.password.verify({
              hash: saved.password,
              password: value,
            })),
        ),
      ).toBe(true);
      expect(
        Boolean(
          saved?.password &&
            (await context.password.verify({
              hash: saved.password,
              password: value.trim(),
            })),
        ),
      ).toBe(false);
    });

    it('110个其它会话全部清理，不受库默认100条枚举上限影响', async () => {
      const target = await fixture('many-sessions@example.com');
      await db.insert(session).values(
        Array.from({ length: 110 }, (_, index) => ({
          id: `test-old-session-${index}`,
          token: `test-old-token-${index}`,
          userId: target.user.id,
          createdAt: new Date(),
          updatedAt: new Date(),
          expiresAt: new Date(Date.now() + 86_400_000),
        })),
      );
      await assertSuccess(await request(target.token));
      const records = await db
        .select({ id: session.id })
        .from(session)
        .where(eq(session.userId, target.user.id));
      expect(
        records.length === 1 && records[0]?.id === target.current.session.id,
      ).toBe(true);
    });

    it.each([
      { label: '缺少旧密码', body: { newPassword } },
      { label: '缺少新密码', body: { currentPassword: password } },
      { label: '空旧密码', body: { currentPassword: '', newPassword } },
      { label: '旧密码非字符串', body: { currentPassword: 123, newPassword } },
      {
        label: '新密码非字符串',
        body: { currentPassword: password, newPassword: 123 },
      },
      {
        label: '新密码太短',
        body: { currentPassword: password, newPassword: 'short' },
      },
      {
        label: '新密码太长',
        body: { currentPassword: password, newPassword: 'a'.repeat(129) },
      },
      {
        label: '旧密码太长',
        body: { currentPassword: 'a'.repeat(129), newPassword },
      },
    ])('非法参数 $label 不写数据或消耗已登录用户限流点数', async ({ body }) => {
      const target = await fixture('invalid-input@example.com');
      const before = await snapshot();
      expect((await request(target.token, body)).status).toBe(422);
      expect((await snapshot()) === before).toBe(true);
      expect(await passwordChangeLimiter.get(target.user.id)).toBeNull();
    });

    it('错误密码等有效尝试每用户每进程每分钟最多五次，不吞异常成成功', async () => {
      const target = await fixture('password-rate@example.com');
      const before = await snapshot();
      for (let attempt = 0; attempt < 5; attempt += 1)
        expect(
          (
            await request(target.token, {
              currentPassword: 'WrongPassword123!',
              newPassword,
            })
          ).status,
        ).toBe(400);
      const response = await request(target.token);
      expect(response.status).toBe(429);
      expect(Number(response.headers.get('retry-after')) > 0).toBe(true);
      expect((await snapshot()) === before).toBe(true);
    });

    it('同账号并发修改只提交一次，第二个旧密码失败，原会话不轮换', async () => {
      const target = await fixture('concurrent-password@example.com');
      const values = [newPassword, 'AnotherNewPassword789!'];
      const responses = await Promise.all(
        values.map((value) =>
          request(target.token, {
            currentPassword: password,
            newPassword: value,
          }),
        ),
      );
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 400,
      ]);
      const saved = (
        await db
          .select()
          .from(account)
          .where(eq(account.userId, target.user.id))
      )[0];
      const context = await auth.$context;
      const matches = await Promise.all(
        values.map((value) =>
          context.password.verify({
            hash: saved?.password ?? '',
            password: value,
          }),
        ),
      );
      expect(matches.filter(Boolean).length).toBe(1);
      expect((await db.select().from(auditEvent)).length).toBe(1);
      expect((await db.select().from(session)).length).toBe(1);
    });

    it('不同账号的并发修改不混用认证实例、凭据或撤销目标', async () => {
      const first = await fixture('parallel-one@example.com');
      const second = await fixture('parallel-two@example.com', 'admin');
      const responses = await Promise.all([
        request(first.token),
        request(second.token),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([200, 200]);
      expect((await db.select().from(auditEvent)).length).toBe(2);
      expect((await db.select().from(session)).length).toBe(2);
    });

    it.each(['reject', 'sql'] as const)(
      '官方密码保存阶段 %s 故障回滚，修复后旧密码仍可重试',
      async (fault) => {
        const target = await fixture('save-fault@example.com');
        await isolatedSignInEmail({
          body: { email: target.user.email, password },
        });
        const before = await snapshot();
        let reached = false;
        const interception = withAccountUpdateHooks((transaction) => ({
          before: async () => {
            reached = true;
            if (fault === 'reject') return false;
            await transaction.execute(
              sql`select * from password_change_test_missing_table`,
            );
          },
        }));
        try {
          expect((await request(target.token)).status).toBe(500);
          expect(reached).toBe(true);
          expect((await snapshot()) === before).toBe(true);
        } finally {
          interception.mockRestore();
        }
        await assertSuccess(await request(target.token));
      },
    );

    it('库查找或更新其它用户凭据时失败关闭，不能跨账号改密码', async () => {
      const target = await fixture('wrong-credential-target@example.com');
      const other = await fixture('wrong-credential-other@example.com');
      const before = await snapshot();
      const otherCredential = await (
        await auth.$context
      ).internalAdapter.findCredentialAccount(other.user.id);
      const interception = beforeNativeChange(async (scoped) => {
        vi.spyOn(
          (await scoped.$context).internalAdapter,
          'findCredentialAccount',
        ).mockResolvedValue(otherCredential);
      });
      try {
        expect((await request(target.token)).status).toBe(500);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('会话删除被库吞成零条时仍检查残留，失败回滚密码和审计', async () => {
      const target = await fixture('incomplete-delete@example.com');
      await isolatedSignInEmail({
        body: { email: target.user.email, password },
      });
      const before = await snapshot();
      const interception = beforeNativeChange(async (scoped) => {
        const context = await scoped.$context;
        const remove = context.adapter.deleteMany;
        vi.spyOn(context.adapter, 'deleteMany').mockImplementation(
          async (input) => (input.model === 'session' ? 0 : remove(input)),
        );
      });
      try {
        expect((await request(target.token)).status).toBe(500);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      await assertSuccess(await request(target.token));
    });

    it('真实会话删除 SQL 故障在新密码写入后回滚全部状态', async () => {
      const target = await fixture('delete-sql-fault@example.com');
      await isolatedSignInEmail({
        body: { email: target.user.email, password },
      });
      const before = await snapshot();
      let reached = false;
      const interception = beforeNativeChange(async (scoped, transaction) => {
        const context = await scoped.$context;
        const remove = context.adapter.deleteMany;
        vi.spyOn(context.adapter, 'deleteMany').mockImplementation(
          async (input) => {
            if (input.model === 'session') {
              reached = true;
              await transaction.execute(
                sql`select * from password_change_test_missing_table`,
              );
            }
            return remove(input);
          },
        );
      });
      try {
        expect((await request(target.token)).status).toBe(500);
        expect(reached).toBe(true);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
      await assertSuccess(await request(target.token));
    });

    it('审计插入真实约束失败时恢复旧密码和所有会话，不能返回半成品成功', async () => {
      const target = await fixture('audit-fault@example.com');
      await isolatedSignInEmail({
        body: { email: target.user.email, password },
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint password_change_test_reject_audit check (event_type <> 'user.password_changed')`,
      );
      try {
        expect((await request(target.token)).status).toBe(500);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint password_change_test_reject_audit`,
        );
      }
      await assertSuccess(await request(target.token));
    });

    it('数据库 COMMIT 明确失败时恢复密码、会话和审计，不发布成功', async () => {
      const target = await fixture('commit-fault@example.com');
      const before = await snapshot();
      await db.execute(
        sql`alter table verification add constraint password_change_test_deferred_identifier unique (identifier) deferrable initially deferred`,
      );
      const interception = beforeNativeChange(async (_scoped, transaction) => {
        await transaction.insert(verification).values([
          {
            id: 'password-commit-one',
            identifier: 'password-change-test:collision',
            value: 'test',
            expiresAt: new Date(Date.now() + 60_000),
          },
          {
            id: 'password-commit-two',
            identifier: 'password-change-test:collision',
            value: 'test',
            expiresAt: new Date(Date.now() + 60_000),
          },
        ]);
      });
      try {
        expect((await request(target.token)).status).toBe(500);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        await db.execute(
          sql`alter table verification drop constraint password_change_test_deferred_identifier`,
        );
      }
      await assertSuccess(await request(target.token));
    });

    it('库或hook改变非密码资料时回滚，不顺带修改账号信息', async () => {
      const target = await fixture('profile-fault@example.com');
      const before = await snapshot();
      const interception = beforeNativeChange(async (_scoped, transaction) => {
        await transaction
          .update(user)
          .set({ name: '异常测试字段' })
          .where(eq(user.id, target.user.id));
      });
      try {
        expect((await request(target.token)).status).toBe(500);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
      }
    });

    it('操作期间会话过期时回滚密码，不完成已失效身份的修改', async () => {
      const target = await fixture('expiry-fault@example.com');
      const before = await snapshot();
      vi.useFakeTimers({ toFake: ['Date'] });
      const interception = withAccountUpdateHooks({
        before: async () => {
          vi.setSystemTime(target.current.session.expiresAt.getTime() + 1000);
        },
      });
      try {
        expect((await request(target.token)).status).toBe(401);
        expect((await snapshot()) === before).toBe(true);
      } finally {
        interception.mockRestore();
        vi.useRealTimers();
      }
    });

    it('原生改密码、验证／设置密码和管理员代设密码仍为404，不能绕过项目策略', async () => {
      const target = await fixture('native-bypass@example.com');
      const before = await snapshot();
      for (const path of [
        '/api/auth/change-password',
        '/api/auth/verify-password',
        '/api/auth/set-password',
        '/api/auth/admin/set-user-password',
        '/api/auth/email-otp/reset-password',
      ]) {
        const response = await app.handle(
          new Request(`http://localhost${path}`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${target.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              currentPassword: password,
              newPassword,
              revokeOtherSessions: false,
              userId: target.user.id,
            }),
          }),
        );
        expect(response.status).toBe(404);
      }
      expect((await snapshot()) === before).toBe(true);
    });

    it('Pro 下在途其他设备旧密码登录与改密码持有同一用户锁，不能在撤销后补建遗漏会话', async () => {
      const target = await fixture('in-flight-login@example.com');
      await db.insert(membership).values({
        userId: target.user.id,
        plan: 'pro',
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      let entered: (() => void) | undefined;
      let release: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      let paused = false;
      const install = (context: Awaited<typeof auth.$context>) => {
        const create = context.internalAdapter.createSession;
        vi.spyOn(context.internalAdapter, 'createSession').mockImplementation(
          async (...args) => {
            if (args[0] === target.user.id && !paused) {
              paused = true;
              entered?.();
              await ready;
            }
            return create(...args);
          },
        );
      };
      install(await auth.$context);
      const previousHooks = authOptions.databaseHooks;
      const originalCreate = previousHooks?.session?.create;
      authOptions.databaseHooks = {
        ...previousHooks,
        session: {
          ...previousHooks?.session,
          create: {
            ...originalCreate,
            before: async (record, context) => {
              const original = await originalCreate?.before?.(record, context);
              if (original === false) return false;
              const actual =
                original && typeof original === 'object'
                  ? ({ ...record, ...original.data } as typeof record)
                  : record;
              if (actual.userId === target.user.id && !paused) {
                paused = true;
                entered?.();
                await ready;
              }
              return original;
            },
          },
        },
      };
      const incoming = signIn(target.user.email, password, {}, false);
      let changing: Promise<Response> | undefined;
      try {
        await started;
        let locked = false;
        try {
          await db.transaction((transaction) =>
            transaction
              .select({ id: user.id })
              .from(user)
              .where(eq(user.id, target.user.id))
              .for('update', { noWait: true }),
          );
        } catch (error) {
          if (sqlCode(error) !== '55P03') throw new Error('用户行锁测试失败。');
          locked = true;
        }
        expect(locked).toBe(true);
        changing = request(target.token);
        release?.();
        const signed = await incoming;
        expect(signed.status).toBe(200);
        await assertSuccess(await changing);
        const oldLoginToken = signed.headers.get('set-auth-token');
        expect(Boolean(oldLoginToken)).toBe(true);
        expect(
          (await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${oldLoginToken}` }),
            query: { disableRefresh: true },
          })) === null,
        ).toBe(true);
        expect((await signIn(target.user.email, password)).status).toBe(401);
        expect((await signIn(target.user.email, newPassword)).status).toBe(200);
      } finally {
        release?.();
        await incoming;
        if (changing) await changing;
        authOptions.databaseHooks = previousHooks;
      }
    });

    it('事务登录实例继续共享官方原生限流，不每次重建清空桶', async () => {
      const target = await fixture('native-rate-password@example.com');
      const previousRate = authOptions.rateLimit;
      const previousAdvanced = authOptions.advanced;
      authOptions.rateLimit = { ...previousRate, enabled: true };
      authOptions.advanced = {
        ...previousAdvanced,
        ipAddress: {
          ...previousAdvanced?.ipAddress,
          ipAddressHeaders: ['x-test-client-ip'],
        },
      };
      try {
        const statuses = [];
        for (let attempt = 0; attempt < 4; attempt += 1)
          statuses.push(
            (
              await signIn(target.user.email, 'WrongPassword123!', {
                'x-test-client-ip': '198.51.100.42',
              })
            ).status,
          );
        expect(statuses).toEqual([401, 401, 401, 429]);
      } finally {
        authOptions.rateLimit = previousRate;
        authOptions.advanced = previousAdvanced;
      }
    });

    it('独立Bun HTTP进程验证改密码、原Bearer保留、其它会话失效及新旧密码登录', async () => {
      const target = await fixture('http-password@example.com');
      const other = await isolatedSignInEmail({
        body: { email: target.user.email, password },
        returnHeaders: true,
      });
      const server = await independentServer();
      try {
        const response = await fetch(`${server.origin}${endpoint}`, {
          method: 'PATCH',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${target.token}`,
          },
          body: JSON.stringify({ currentPassword: password, newPassword }),
        });
        await assertSuccess(response);
        const current = await fetch(`${server.origin}/api/auth/get-session`, {
          headers: { authorization: `Bearer ${target.token}` },
        });
        expect(current.status).toBe(200);
        const currentBody = (await current.json()) as {
          session?: { id: string };
        };
        expect(currentBody.session?.id === target.current.session.id).toBe(
          true,
        );
        const revoked = await fetch(`${server.origin}/api/auth/get-session`, {
          headers: {
            authorization: `Bearer ${other.headers.get('set-auth-token')}`,
          },
        });
        expect((await revoked.json()) === null).toBe(true);
        const login = async (value: string) =>
          fetch(`${server.origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: {
              ...(await isolatedDeviceHeaders(target.user.email)),
              'content-type': 'application/json',
            },
            body: JSON.stringify({ email: target.user.email, password: value }),
          });
        expect((await login(password)).status).toBe(401);
        const signed = await login(newPassword);
        expect(signed.status).toBe(200);
        expect(signed.headers.has('set-auth-token')).toBe(true);
        expect(
          (await db.select({ type: auditEvent.eventType }).from(auditEvent))
            .map((row) => row.type)
            .toSorted(),
        ).toEqual(['session.device_logged_in', 'user.password_changed']);
      } finally {
        await server.stop();
      }
    });
  },
);
