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
import { db, postgresPool } from '../src/db/postgres/client';
import {
  account,
  auditEvent,
  blockedEmailDomain,
  session,
  user,
  verification,
} from '../src/db/postgres/schema';
import {
  isolatedCreateSession,
  isolatedDeviceHeaders,
} from './fixtures/login-device';

const mail = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../src/email/smtp', () => ({
  sendRegistrationCode: mail.send,
  sendEmailChangeCode: mail.send,
  sendPasswordResetCode: mail.send,
}));

const { auth, authHandler } = authConfig;
const authOptions: BetterAuthOptions = auth.options;
const app = createApp(authHandler, { docsEnabled: false });
const testUrl = process.env.USER_MANAGEMENT_TEST_DATABASE_URL;
const password = 'IsolatedUserManagement123!';
let validated = false;
let actor: Awaited<ReturnType<typeof fixture>>;

interface PageData {
  users: Array<{ id: string; email: string; role: string; banned: boolean }>;
  total: number;
  limit: number;
  offset: number;
}
interface DetailData {
  id: string;
  name: string;
  image: string | null;
  banned: boolean;
  banReason: string | null;
  banExpires: string | null;
  createdAt: string;
  updatedAt: string;
}
interface SessionData {
  sessions: Array<{
    id: string;
    createdAt: string;
    expiresAt: string;
    isCurrent: boolean;
    ipAddress: string | null;
    userAgent: string | null;
  }>;
}

async function addSession(userId: string) {
  const current = await isolatedCreateSession(userId);
  if (!current) throw new Error('隔离测试会话未创建。');
  return current;
}
async function fixture(
  email: string,
  role: 'user' | 'admin' | 'super_admin' = 'user',
  withPassword = false,
) {
  const created = (
    await auth.api.createUser({
      body: {
        email,
        name: '隔离用户管理测试',
        role,
        ...(withPassword ? { password } : {}),
        data: { emailVerified: true },
      },
    })
  ).user;
  const current = await addSession(created.id);
  return { user: created, token: current.token, current };
}
function call(
  path: string,
  method = 'GET',
  token = actor.token,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...headers,
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}
function changeStatus(
  targetId: string,
  banned = true,
  token = actor.token,
  reason = '隔离测试的停用原因',
) {
  return call(
    `/api/admin/v1/users/${encodeURIComponent(targetId)}/status`,
    'PATCH',
    token,
    banned ? { banned, reason } : { banned },
  );
}
function list(search: Record<string, string> = {}, token = actor.token) {
  return call(
    `/api/admin/v1/users?${new URLSearchParams(search)}`,
    'GET',
    token,
  );
}
async function snapshot() {
  // 仅做布尔比较，失败断言也不会打印密码哈希或会话凭据。
  return JSON.stringify({
    users: await db.select().from(user).orderBy(user.id),
    accounts: await db.select().from(account).orderBy(account.id),
    sessions: await db.select().from(session).orderBy(session.id),
    codes: await db.select().from(verification).orderBy(verification.id),
    audits: await db.select().from(auditEvent).orderBy(auditEvent.id),
  });
}
async function unchanged(before: string) {
  expect((await snapshot()) === before).toBe(true);
}
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as {
    error: { code: string; message: string };
  };
  expect(body).toMatchObject({ error: { code } });
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).toSorted()).toEqual(['code', 'message']);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
}
async function data<T = PageData>(response: Response): Promise<T> {
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(
    response.headers.has('set-cookie') ||
      response.headers.has('set-auth-token'),
  ).toBe(false);
  const body = (await response.json()) as { data: T };
  expect(Object.keys(body)).toEqual(['data']);
  return body.data;
}
function afterHttpPermission(
  action: 'ban' | 'get' | 'list' | 'revoke',
  change: () => Promise<unknown>,
) {
  const original = auth.api.userHasPermission;
  let changed = false;
  vi.spyOn(auth.api, 'userHasPermission').mockImplementation((async (
    input: Parameters<typeof original>[0],
  ) => {
    const result = await original(input);
    const permissions = input?.body.permissions;
    if (
      !changed &&
      (permissions?.user?.some((entry) => entry === action) ||
        permissions?.session?.some((entry) => entry === action))
    ) {
      changed = true;
      await change();
    }
    return result;
  }) as never);
}
function beforeApi(
  method:
    | 'banUser'
    | 'unbanUser'
    | 'revokeUserSessions'
    | 'revokeSession'
    | 'revokeUserSession',
  change: (
    scoped: ReturnType<typeof authConfig.createTransactionAuth>,
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => Promise<unknown>,
) {
  const factory = authConfig.createTransactionAuth;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const scoped = factory(transaction, options);
      const original = scoped.api[method];
      vi.spyOn(scoped.api, method).mockImplementation((async (
        ...args: never[]
      ) => {
        await change(scoped, transaction);
        return (original as (...args: never[]) => Promise<unknown>)(...args);
      }) as never);
      return scoped;
    },
  );
}
type UserUpdateHooks = NonNullable<
  NonNullable<NonNullable<BetterAuthOptions['databaseHooks']>['user']>['update']
>;
function withUserUpdateHooks(
  hooks: (
    transaction: Parameters<typeof authConfig.createTransactionAuth>[0],
  ) => UserUpdateHooks,
) {
  const factory = authConfig.createTransactionAuth;
  vi.spyOn(authConfig, 'createTransactionAuth').mockImplementation(
    (transaction, options) => {
      const previous = authOptions.databaseHooks;
      const original = previous?.user?.update;
      const extra = hooks(transaction);
      authOptions.databaseHooks = {
        ...previous,
        user: {
          ...previous?.user,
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
    },
  );
}
function sqlCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!current || typeof current !== 'object') return undefined;
    if ('code' in current && typeof current.code === 'string')
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}
async function signIn(email: string) {
  return call(
    '/api/auth/sign-in/email',
    'POST',
    '',
    { email, password },
    await isolatedDeviceHeaders(email),
  );
}

function beforeSessionOperation(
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
async function independentServer() {
  const child = spawn('bun', ['tests/fixtures/user-management-server.ts'], {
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
        reject(new Error('独立用户管理服务器启动失败。')),
      );
      child.once('exit', () =>
        reject(new Error('独立用户管理服务器提前退出。')),
      );
      lines.once('line', (line) => {
        try {
          const result = JSON.parse(line) as { port: number };
          if (!Number.isInteger(result.port) || result.port <= 0)
            throw new Error();
          resolve(result.port);
        } catch {
          reject(new Error('独立服务器端口无效。'));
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
  } catch (failure) {
    child.kill('SIGTERM');
    await closed;
    throw failure;
  } finally {
    lines.close();
  }
}

describe.skipIf(!testUrl)('剩余用户管理能力（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式选择用户管理隔离库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_user_management_test_[a-z0-9_]+$/.test(target.pathname) ||
      target.search
    )
      throw new Error('用户管理测试拒绝该数据库。');
    for (const table of [user, account, session, verification, auditEvent])
      expect((await db.select().from(table).limit(1)).length).toBe(0);
    expect(
      (await db.select().from(blockedEmailDomain))
        .map(({ domain }) => domain)
        .toSorted(),
    ).toEqual(['hotmail.com', 'live.com', 'outlook.com']);
    validated = true;
  });
  beforeEach(async () => {
    actor = await fixture('management-actor@example.com', 'super_admin');
    mail.send.mockReset();
    mail.send.mockResolvedValue(undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    expect(mail.send).not.toHaveBeenCalled();
    if (validated) {
      await db.delete(verification);
      await db.delete(auditEvent);
      await db.delete(user);
    }
  });
  afterAll(async () => {
    await postgresPool.end();
  });

  describe('停用／手动恢复', () => {
    it('普通用户停用会原子保存状态、撤销全部会话并记录成功审计', async () => {
      const target = await fixture('status-target@example.com', 'user', true);
      await addSession(target.user.id);
      const [before] = await db
        .select()
        .from(user)
        .where(eq(user.id, target.user.id));
      const credentials = JSON.stringify(await db.select().from(account));
      expect(await data(await changeStatus(target.user.id))).toEqual({
        id: target.user.id,
        banned: true,
      });
      const [after] = await db
        .select()
        .from(user)
        .where(eq(user.id, target.user.id));
      expect(after).toMatchObject({
        banned: true,
        banReason: '隔离测试的停用原因',
        banExpires: null,
        role: before?.role,
        email: before?.email,
        emailVerified: before?.emailVerified,
        name: before?.name,
        createdAt: before?.createdAt,
      });
      expect(
        JSON.stringify(await db.select().from(account)) === credentials,
      ).toBe(true);
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(0);
      expect(
        (await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${target.token}` }),
        })) === null,
      ).toBe(true);
      const events = await db
        .select({
          actor: auditEvent.actorUserId,
          type: auditEvent.eventType,
          target: auditEvent.target,
        })
        .from(auditEvent);
      expect(events).toEqual([
        { actor: actor.user.id, type: 'user.banned', target: target.user.id },
      ]);
      const denied = await signIn(target.user.email);
      expect(denied.status).toBe(403);
      expect((await denied.text()).includes('隔离测试的停用原因')).toBe(false);
    });

    it('手动恢复不改变凭据／角色／验证状态，也不复活旧会话', async () => {
      const target = await fixture('restore-target@example.com', 'admin', true);
      await changeStatus(target.user.id);
      const credentials = JSON.stringify(await db.select().from(account));
      expect(await data(await changeStatus(target.user.id, false))).toEqual({
        id: target.user.id,
        banned: false,
      });
      const [saved] = await db
        .select()
        .from(user)
        .where(eq(user.id, target.user.id));
      expect(saved).toMatchObject({
        role: 'admin',
        emailVerified: true,
        banned: false,
        banReason: null,
        banExpires: null,
      });
      expect(
        JSON.stringify(await db.select().from(account)) === credentials,
      ).toBe(true);
      expect(
        (await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${target.token}` }),
        })) === null,
      ).toBe(true);
      expect((await signIn(target.user.email)).status).toBe(200);
      expect(
        (await db.select({ type: auditEvent.eventType }).from(auditEvent))
          .map(({ type }) => type)
          .toSorted(),
      ).toEqual(['session.device_logged_in', 'user.banned', 'user.restored']);
    });

    it('停用和恢复未验证目标不会顺带恢复邮箱验证', async () => {
      const target = await fixture(
        'unverified-target@example.com',
        'user',
        true,
      );
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, target.user.id));
      expect((await changeStatus(target.user.id)).status).toBe(200);
      expect((await changeStatus(target.user.id, false)).status).toBe(200);
      const [saved] = await db
        .select({ emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, target.user.id));
      expect(saved?.emailVerified).toBe(false);
      expect((await signIn(target.user.email)).status).toBe(403);
    });

    it('存量停用到期仍不能通过登录自动恢复', async () => {
      const target = await fixture('expired-ban@example.com', 'user', true);
      await db
        .update(user)
        .set({
          banned: true,
          banReason: '不公开的存量原因',
          banExpires: new Date(Date.now() - 1_000),
        })
        .where(eq(user.id, target.user.id));
      const before = await snapshot();
      expect((await signIn(target.user.email)).status).toBe(403);
      await unchanged(before);
    });

    it('恢复时清理异常残留会话，不让旧 Bearer 重新生效', async () => {
      const target = await fixture('residual-session@example.com');
      await db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, target.user.id));
      expect((await changeStatus(target.user.id, false)).status).toBe(200);
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(0);
    });

    it('管理员可以停用和恢复普通用户，但不能处理管理员或超管', async () => {
      const admin = await fixture('status-admin@example.com', 'admin');
      const regular = await fixture('status-regular@example.com');
      expect(
        (await changeStatus(regular.user.id, true, admin.token)).status,
      ).toBe(200);
      expect(
        (await changeStatus(regular.user.id, false, admin.token)).status,
      ).toBe(200);
      const otherAdmin = await fixture('other-admin@example.com', 'admin');
      for (const target of [admin, otherAdmin, actor]) {
        const before = await snapshot();
        await error(
          await changeStatus(target.user.id, true, admin.token),
          403,
          'FORBIDDEN',
        );
        await unchanged(before);
      }
    });

    it('超管能处理管理员，但任何自己或超管目标都受到保护', async () => {
      const admin = await fixture('managed-admin@example.com', 'admin');
      expect((await changeStatus(admin.user.id)).status).toBe(200);
      expect((await changeStatus(admin.user.id, false)).status).toBe(200);
      const otherSuper = await fixture(
        'other-super@example.com',
        'super_admin',
      );
      for (const target of [actor, otherSuper]) {
        const before = await snapshot();
        await error(await changeStatus(target.user.id), 403, 'FORBIDDEN');
        await error(
          await changeStatus(target.user.id, false),
          403,
          'FORBIDDEN',
        );
        await unchanged(before);
      }
    });

    it('普通用户伪造角色和操作者仍不能停用他人', async () => {
      const regular = await fixture('forged-actor@example.com');
      const before = await snapshot();
      await error(
        await call(
          `/api/admin/v1/users/${actor.user.id}/status`,
          'PATCH',
          regular.token,
          {
            banned: true,
            reason: '测试原因',
            actorUserId: actor.user.id,
            role: 'super_admin',
          },
        ),
        403,
        'FORBIDDEN',
      );
      await unchanged(before);
    });

    it('重复状态返回 409，不覆盖原理由或追加重复审计', async () => {
      const target = await fixture('duplicate-status@example.com');
      expect((await changeStatus(target.user.id)).status).toBe(200);
      const banned = await snapshot();
      await error(
        await changeStatus(target.user.id, true, actor.token, '另一原因'),
        409,
        'USER_ALREADY_BANNED',
      );
      await unchanged(banned);
      expect((await changeStatus(target.user.id, false)).status).toBe(200);
      const restored = await snapshot();
      await error(
        await changeStatus(target.user.id, false),
        409,
        'USER_NOT_BANNED',
      );
      await unchanged(restored);
    });

    it('客户端到期／密码／角色不能改变停用策略，理由只做 trim', async () => {
      const target = await fixture('ignored-status-fields@example.com');
      expect(
        (
          await call(
            `/api/admin/v1/users/${target.user.id}/status`,
            'PATCH',
            actor.token,
            {
              banned: true,
              reason: '  明确测试原因  ',
              banExpiresIn: 1,
              role: 'super_admin',
              password,
              userId: actor.user.id,
            },
          )
        ).status,
      ).toBe(200);
      const [saved] = await db
        .select()
        .from(user)
        .where(eq(user.id, target.user.id));
      expect(saved).toMatchObject({
        banned: true,
        banExpires: null,
        banReason: '明确测试原因',
        role: 'user',
      });
    });

    it.each([
      {},
      { banned: 'true', reason: '原因' },
      { banned: true },
      { banned: true, reason: '' },
      { banned: true, reason: '   ' },
      { banned: true, reason: 1 },
      { banned: true, reason: 'x'.repeat(501) },
    ])('非法停用正文不改状态或会话', async (body) => {
      const target = await fixture('invalid-status@example.com');
      const before = await snapshot();
      await error(
        await call(
          `/api/admin/v1/users/${target.user.id}/status`,
          'PATCH',
          actor.token,
          body,
        ),
        422,
        'INVALID_REQUEST',
      );
      await unchanged(before);
    });

    it('目标不存在返回 404，非法目标 ID 返回 422', async () => {
      await error(await changeStatus('missing-user'), 404, 'USER_NOT_FOUND');
      await error(await changeStatus('x'.repeat(129)), 422, 'INVALID_REQUEST');
    });

    it.each([
      { label: '角色降为普通用户', values: { role: 'user' } },
      { label: '停用操作者', values: { banned: true } },
    ] as const)('HTTP 授权后$label仍在事务内拒绝', async ({ values }) => {
      const target = await fixture('actor-changed@example.com');
      afterHttpPermission('ban', () =>
        db.update(user).set(values).where(eq(user.id, actor.user.id)),
      );
      await error(await changeStatus(target.user.id), 403, 'FORBIDDEN');
      expect(
        (
          await db
            .select({ banned: user.banned })
            .from(user)
            .where(eq(user.id, target.user.id))
        )[0]?.banned,
      ).toBe(false);
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it('HTTP 授权后操作者会话撤销，在事务内返回 401', async () => {
      const target = await fixture('actor-revoked@example.com');
      afterHttpPermission('ban', () =>
        db.delete(session).where(eq(session.id, actor.current.id)),
      );
      await error(await changeStatus(target.user.id), 401, 'UNAUTHORIZED');
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it('HTTP 授权后普通目标升为管理员，管理员不能越过目标重查', async () => {
      const admin = await fixture('target-recheck-admin@example.com', 'admin');
      const target = await fixture('target-promoted@example.com');
      afterHttpPermission('ban', () =>
        db
          .update(user)
          .set({ role: 'admin' })
          .where(eq(user.id, target.user.id)),
      );
      await error(
        await changeStatus(target.user.id, true, admin.token),
        403,
        'FORBIDDEN',
      );
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it.each([true, false])(
      '官方用户更新 hook 拒绝 %s 状态时，整个事务回滚',
      async (banned) => {
        const target = await fixture('rejected-save@example.com');
        if (!banned) await changeStatus(target.user.id);
        const before = await snapshot();
        let reached = false;
        withUserUpdateHooks(() => ({
          before: async () => {
            reached = true;
            return false;
          },
        }));
        await error(
          await changeStatus(target.user.id, banned),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        expect(reached).toBe(true);
        await unchanged(before);
      },
    );

    it('用户保存阶段真实 SQL 失败，不留下状态、会话删除或审计', async () => {
      const target = await fixture('sql-save-failed@example.com');
      const before = await snapshot();
      let reached = false;
      withUserUpdateHooks((transaction) => ({
        before: async () => {
          reached = true;
          await transaction.execute(
            sql`select * from user_management_test_missing_table`,
          );
        },
      }));
      await error(
        await changeStatus(target.user.id),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect(reached).toBe(true);
      await unchanged(before);
    });

    it('官方会话删除被拒绝时，不把未清理会话的停用当作成功', async () => {
      const target = await fixture('delete-failed@example.com');
      const before = await snapshot();
      beforeApi('banUser', async (scoped) => {
        const context = await scoped.$context;
        vi.spyOn(
          context.internalAdapter,
          'deleteUserSessions',
        ).mockResolvedValue(undefined);
      });
      await error(
        await changeStatus(target.user.id),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      await unchanged(before);
    });

    it('审计 SQL 失败回滚已保存的停用和会话清理', async () => {
      const target = await fixture('audit-failed@example.com');
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint user_management_test_reject_audit check (event_type <> 'user.banned')`,
      );
      try {
        await error(
          await changeStatus(target.user.id),
          500,
          'INTERNAL_SERVER_ERROR',
        );
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint user_management_test_reject_audit`,
        );
      }
      await unchanged(before);
    });

    it('COMMIT 延迟约束失败不会发布成功状态，仍恢复原会话', async () => {
      const target = await fixture('commit-failed@example.com');
      await db.insert(auditEvent).values({
        actorUserId: actor.user.id,
        eventType: 'user.banned',
        target: target.user.id,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint user_management_test_deferred unique(target, event_type) deferrable initially deferred`,
      );
      try {
        await error(
          await changeStatus(target.user.id),
          500,
          'INTERNAL_SERVER_ERROR',
        );
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint user_management_test_deferred`,
        );
      }
      await unchanged(before);
    });

    it('超过 100 个会话仍全部撤销，不留下默认枚举上限之外的会话', async () => {
      const target = await fixture('many-status-sessions@example.com');
      for (let index = 0; index < 110; index += 1)
        await addSession(target.user.id);
      expect((await changeStatus(target.user.id)).status).toBe(200);
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(0);
    });

    it('并发停用持有操作者／目标锁，只有一次成功和成功审计', async () => {
      const target = await fixture('concurrent-status@example.com');
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      beforeApi('banUser', async () => {
        entered.resolve();
        await resume.promise;
      });
      const first = changeStatus(target.user.id);
      await entered.promise;
      try {
        for (const id of [actor.user.id, target.user.id]) {
          let code: string | undefined;
          try {
            await db.transaction((transaction) =>
              transaction.execute(
                sql`select id from "user" where id=${id} for update nowait`,
              ),
            );
          } catch (failure) {
            code = sqlCode(failure);
          }
          expect(code).toBe('55P03');
        }
      } finally {
        resume.resolve();
      }
      const second = changeStatus(target.user.id);
      const responses = await Promise.all([first, second]);
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 409,
      ]);
      expect((await db.select().from(auditEvent)).length).toBe(1);
    });
  });

  describe('只读详情及组合筛选', () => {
    it('管理只读接口前置鉴权拒绝已过期 Bearer，也不删除初始过期会话', async () => {
      const target = await fixture('expired-admin-read-target@example.com');
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.id, actor.current.id));
      const before = await snapshot();
      for (const path of [
        '/api/admin/v1/users',
        `/api/admin/v1/users/${target.user.id}`,
        `/api/admin/v1/users/${target.user.id}/sessions`,
      ])
        await error(await call(path), 401, 'UNAUTHORIZED');
      await unchanged(before);
    });
    it('详情只返回十一字段，理由只在授权管理详情中可见', async () => {
      const target = await fixture('detail-target@example.com');
      await db
        .update(user)
        .set({
          name: '详情测试',
          image: 'https://example.com/avatar',
          banned: true,
          banReason: '授权管理者可读原因',
        })
        .where(eq(user.id, target.user.id));
      const before = await snapshot();
      const result = await data<DetailData>(
        await call(`/api/admin/v1/users/${target.user.id}`),
      );
      expect(Object.keys(result).toSorted()).toEqual([
        'banExpires',
        'banReason',
        'banned',
        'createdAt',
        'email',
        'emailVerified',
        'id',
        'image',
        'name',
        'role',
        'updatedAt',
      ]);
      expect(result).toMatchObject({
        id: target.user.id,
        name: '详情测试',
        image: 'https://example.com/avatar',
        banned: true,
        banReason: '授权管理者可读原因',
        banExpires: null,
      });
      expect(Number.isFinite(Date.parse(result.createdAt))).toBe(true);
      expect(Number.isFinite(Date.parse(result.updatedAt))).toBe(true);
      const native = await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${target.token}` }),
        query: { disableRefresh: true },
      });
      expect(Boolean(native?.user && 'banReason' in native.user)).toBe(false);
      await unchanged(before);
    });

    it('管理员只能查普通详情；超管保留三角色只读范围', async () => {
      const admin = await fixture('detail-admin@example.com', 'admin');
      const regular = await fixture('detail-regular@example.com');
      expect(
        (
          await call(
            `/api/admin/v1/users/${regular.user.id}`,
            'GET',
            admin.token,
          )
        ).status,
      ).toBe(200);
      for (const target of [admin, actor])
        await error(
          await call(
            `/api/admin/v1/users/${target.user.id}`,
            'GET',
            admin.token,
          ),
          403,
          'FORBIDDEN',
        );
      for (const target of [regular, admin, actor])
        expect(
          (await call(`/api/admin/v1/users/${target.user.id}`)).status,
        ).toBe(200);
      await error(
        await call('/api/admin/v1/users/missing-user'),
        404,
        'USER_NOT_FOUND',
      );
    });

    it('组合筛选全部同时满足，关键词匹配姓名 OR 邮箱而不突破其它条件', async () => {
      const nameMatch = await fixture('no-email-match@example.com');
      const emailMatch = await fixture('alice-email@example.com');
      const wrongState = await fixture('alice-unverified@example.com');
      const wrongRole = await fixture('alice-admin@example.com', 'admin');
      for (const target of [nameMatch, emailMatch, wrongState, wrongRole])
        await db
          .update(user)
          .set({
            name: target === nameMatch ? 'Alice 名称' : '别的名称',
            createdAt: new Date('2026-06-01T00:00:00Z'),
          })
          .where(eq(user.id, target.user.id));
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, wrongState.user.id));
      const before = await snapshot();
      const result = await data(
        await list({
          role: 'user',
          emailVerified: 'true',
          banned: 'false',
          createdFrom: '2026-01-01T00:00:00Z',
          createdTo: '2026-12-31T23:59:59Z',
          keyword: ' ALICE ',
          limit: '1',
        }),
      );
      expect(result.total).toBe(2);
      expect(result.users.map((record: { id: string }) => record.id)).toEqual(
        [nameMatch.user.id, emailMatch.user.id].toSorted().slice(0, 1),
      );
      expect(Object.keys(result.users[0] ?? {}).toSorted()).toEqual([
        'banned',
        'email',
        'emailVerified',
        'id',
        'role',
      ]);
      await unchanged(before);
    });

    it('管理员列表和 total 都只包含普通目标，email／keyword 也不能扩大范围', async () => {
      const admin = await fixture('search-admin@example.com', 'admin');
      const regular = await fixture('search-regular@example.com');
      const result = await data(await list({}, admin.token));
      expect(result.total).toBe(1);
      expect(result.users.map((record: { id: string }) => record.id)).toEqual([
        regular.user.id,
      ]);
      expect(
        (await data(await list({ email: actor.user.email }, admin.token)))
          .total,
      ).toBe(0);
      expect(
        (await data(await list({ keyword: 'management-actor' }, admin.token)))
          .total,
      ).toBe(0);
      for (const role of ['admin', 'super_admin'])
        await error(await list({ role }, admin.token), 403, 'FORBIDDEN');
    });

    it.each(['%', '_', '\\', "' OR 1=1 --"])(
      '关键词 %s 按字面包含，不是通配符或 SQL',
      async (keyword) => {
        const target = await fixture('literal-keyword@example.com');
        await fixture('nonliteral-keyword@example.com');
        await db
          .update(user)
          .set({ name: `前缀${keyword}后缀` })
          .where(eq(user.id, target.user.id));
        const result = await data(await list({ keyword }));
        expect(result.total).toBe(1);
        expect(result.users.map((record: { id: string }) => record.id)).toEqual(
          [target.user.id],
        );
      },
    );

    it('时间范围含边界，时区等价；false 停用筛选包含 null', async () => {
      const target = await fixture('date-boundary@example.com');
      await db
        .update(user)
        .set({ createdAt: new Date('2026-06-01T00:00:00Z'), banned: null })
        .where(eq(user.id, target.user.id));
      const result = await data(
        await list({
          createdFrom: '2026-06-01T08:00:00+08:00',
          createdTo: '2026-06-01T00:00:00Z',
          banned: 'false',
        }),
      );
      expect(result.total).toBe(1);
      expect(result.users[0]).toMatchObject({
        id: target.user.id,
        banned: false,
      });
    });

    it('邮箱精确匹配与关键词／状态组合，未命中不回退成全量', async () => {
      const target = await fixture('combined+tag@example.com');
      const result = await data(
        await list({
          email: ' Combined+Tag@Example.COM ',
          keyword: 'combined',
          role: 'user',
        }),
      );
      expect(result.total).toBe(1);
      expect(result.users[0]?.id).toBe(target.user.id);
      expect(
        (await data(await list({ email: target.user.email, banned: 'true' })))
          .total,
      ).toBe(0);
    });

    it.each([
      { role: 'owner' },
      { emailVerified: '1' },
      { emailVerified: '' },
      { banned: 'FALSE' },
      { keyword: '' },
      { keyword: '   ' },
      { keyword: 'x'.repeat(101) },
      { createdFrom: '2026-01-01' },
      { createdFrom: '2026-02-30T00:00:00Z' },
      { createdTo: 'no-date' },
      {
        createdFrom: '2026-07-01T00:00:00Z',
        createdTo: '2026-06-01T00:00:00Z',
      },
    ])('非法筛选不能回退查询全部用户', async (search) => {
      const before = await snapshot();
      await error(await list(search), 422, 'INVALID_REQUEST');
      await unchanged(before);
    });

    it('HTTP 授权后普通目标升为管理员，详情重新限制管理员范围', async () => {
      const admin = await fixture('detail-recheck-admin@example.com', 'admin');
      const target = await fixture('detail-promoted@example.com');
      afterHttpPermission('get', () =>
        db
          .update(user)
          .set({ role: 'admin' })
          .where(eq(user.id, target.user.id)),
      );
      await error(
        await call(`/api/admin/v1/users/${target.user.id}`, 'GET', admin.token),
        403,
        'FORBIDDEN',
      );
    });
  });

  describe('本人及后台会话列表／主动撤销', () => {
    it.each(['user', 'admin', 'super_admin'] as const)(
      '%s 的旧有效会话即可查询和撤销其它，不要求近期登录或密码',
      async (role) => {
        const target = await fixture('old-effective-session@example.com', role);
        await db
          .update(session)
          .set({
            createdAt: new Date(Date.now() - 3 * 86_400_000),
            expiresAt: new Date(Date.now() + 86_400_000),
            ipAddress: '192.0.2.1',
            userAgent: '隔离测试线索',
          })
          .where(eq(session.id, target.current.id));
        const other = await addSession(target.user.id);
        const before = await snapshot();
        const result = await data<SessionData>(
          await call('/api/v1/account/sessions', 'GET', target.token),
        );
        expect(result.sessions).toHaveLength(2);
        expect(
          result.sessions
            .filter(({ isCurrent }) => isCurrent)
            .map(({ id }) => id),
        ).toEqual([target.current.id]);
        for (const record of result.sessions)
          expect(Object.keys(record).toSorted()).toEqual([
            'createdAt',
            'expiresAt',
            'id',
            'ipAddress',
            'isCurrent',
            'userAgent',
          ]);
        expect(
          result.sessions.find(({ id }) => id === target.current.id),
        ).toMatchObject({ ipAddress: '192.0.2.1', userAgent: '隔离测试线索' });
        await unchanged(before);
        expect(
          await data(
            await call(
              '/api/v1/account/sessions/revoke-others',
              'POST',
              target.token,
            ),
          ),
        ).toEqual({ revokedCount: 1 });
        const remaining = await db
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, target.user.id));
        expect(remaining.map(({ id }) => id)).toEqual([target.current.id]);
        expect(
          (await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${other.token}` }),
          })) === null,
        ).toBe(true);
      },
    );

    it('列表仅有效且完整超过 100 条，批量保留原会话并清理过期残留', async () => {
      const target = await fixture('complete-session-list@example.com');
      for (let index = 0; index < 110; index += 1)
        await addSession(target.user.id);
      const expired = await addSession(target.user.id);
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.id, expired.id));
      await fixture('foreign-session-list@example.com');
      const before = JSON.stringify(
        (
          await db
            .select()
            .from(session)
            .where(eq(session.id, target.current.id))
        )[0],
      );
      const result = await data<SessionData>(
        await call('/api/v1/account/sessions', 'GET', target.token),
      );
      expect(result.sessions).toHaveLength(111);
      expect(result.sessions.some(({ id }) => id === expired.id)).toBe(false);
      expect(
        await data(
          await call(
            '/api/v1/account/sessions/revoke-others',
            'POST',
            target.token,
          ),
        ),
      ).toEqual({ revokedCount: 111 });
      expect(
        JSON.stringify(
          (
            await db
              .select()
              .from(session)
              .where(eq(session.id, target.current.id))
          )[0],
        ) === before,
      ).toBe(true);
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(1);
    });

    it('本人单条撤销只影响自己的一条会话，不能用外部 ID 或 token 绕过归属', async () => {
      const target = await fixture('single-own-session@example.com');
      const other = await addSession(target.user.id);
      const foreign = await fixture('foreign-single-session@example.com');
      const before = await snapshot();
      for (const id of [foreign.current.id, other.token, 'missing-session'])
        await error(
          await call(
            `/api/v1/account/sessions/${encodeURIComponent(id)}`,
            'DELETE',
            target.token,
          ),
          404,
          'SESSION_NOT_FOUND',
        );
      await unchanged(before);
      expect(
        await data(
          await call(
            `/api/v1/account/sessions/${other.id}`,
            'DELETE',
            target.token,
          ),
        ),
      ).toEqual({ revokedCount: 1 });
      expect(
        (
          await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${target.token}` }),
            query: { disableRefresh: true },
          })
        )?.session.id,
      ).toBe(target.current.id);
      expect(
        (
          await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${foreign.token}` }),
            query: { disableRefresh: true },
          })
        )?.session.id,
      ).toBe(foreign.current.id);
      const events = await db
        .select({ type: auditEvent.eventType, target: auditEvent.target })
        .from(auditEvent);
      expect(events).toEqual([{ type: 'session.revoked', target: other.id }]);
    });

    it('本人可以撤销当前会话，成功后原 Bearer 的下一次请求为 401', async () => {
      const target = await fixture('revoke-current@example.com');
      expect(
        await data(
          await call(
            `/api/v1/account/sessions/${target.current.id}`,
            'DELETE',
            target.token,
          ),
        ),
      ).toEqual({ revokedCount: 1 });
      await error(
        await call('/api/v1/account/sessions', 'GET', target.token),
        401,
        'UNAUTHORIZED',
      );
    });

    it('没有其它会话时批量幂等成功，计数为零且不重复审计', async () => {
      const target = await fixture('no-other-sessions@example.com');
      const before = await snapshot();
      for (let index = 0; index < 2; index += 1)
        expect(
          await data(
            await call(
              '/api/v1/account/sessions/revoke-others',
              'POST',
              target.token,
            ),
          ),
        ).toEqual({ revokedCount: 0 });
      await unchanged(before);
    });

    it('有效的存量未验证会话也能管理自己会话，不改验证状态', async () => {
      const target = await fixture('unverified-own-session@example.com');
      await addSession(target.user.id);
      await db
        .update(user)
        .set({ emailVerified: false })
        .where(eq(user.id, target.user.id));
      expect(
        (await call('/api/v1/account/sessions', 'GET', target.token)).status,
      ).toBe(200);
      expect(
        (
          await call(
            '/api/v1/account/sessions/revoke-others',
            'POST',
            target.token,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await db
            .select({ verified: user.emailVerified })
            .from(user)
            .where(eq(user.id, target.user.id))
        )[0]?.verified,
      ).toBe(false);
    });

    it.each(['停用', '代登录'])(
      '%s 会话不能管理本人会话，失败不写审计',
      async (state) => {
        const target = await fixture('ineligible-own-session@example.com');
        if (state === '停用')
          await db
            .update(user)
            .set({ banned: true })
            .where(eq(user.id, target.user.id));
        else
          await db
            .update(session)
            .set({ impersonatedBy: actor.user.id })
            .where(eq(session.id, target.current.id));
        const before = await snapshot();
        await error(
          await call('/api/v1/account/sessions', 'GET', target.token),
          403,
          'FORBIDDEN',
        );
        await error(
          await call(
            `/api/v1/account/sessions/${target.current.id}`,
            'DELETE',
            target.token,
          ),
          403,
          'FORBIDDEN',
        );
        await error(
          await call(
            '/api/v1/account/sessions/revoke-others',
            'POST',
            target.token,
          ),
          403,
          'FORBIDDEN',
        );
        await unchanged(before);
      },
    );

    it('只 Cookie、失效或过期 Bearer 都不能列会话，不清理过期行', async () => {
      const target = await fixture('expired-actor-session@example.com');
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.id, target.current.id));
      const before = await snapshot();
      await error(
        await call('/api/v1/account/sessions', 'GET', target.token),
        401,
        'UNAUTHORIZED',
      );
      await error(
        await call('/api/v1/account/sessions', 'GET', 'invalid-token'),
        401,
        'UNAUTHORIZED',
      );
      const cookieOnly = await app.handle(
        new Request('http://localhost/api/v1/account/sessions', {
          headers: { cookie: `better-auth.session_token=${target.token}` },
        }),
      );
      await error(cookieOnly, 401, 'UNAUTHORIZED');
      await unchanged(before);
    });

    it('本人不能用查询参数、Cookie 或正文更改目标及撤销策略', async () => {
      const target = await fixture('ignored-session-fields@example.com');
      const other = await addSession(target.user.id);
      const foreign = await fixture('ignored-session-foreign@example.com');
      expect(
        await data(
          await call(
            `/api/v1/account/sessions/revoke-others?userId=${foreign.user.id}&role=super_admin`,
            'POST',
            target.token,
            {
              userId: foreign.user.id,
              sessionToken: foreign.token,
              revokeCurrentSession: true,
            },
          ),
        ),
      ).toEqual({ revokedCount: 1 });
      expect(
        (
          await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${foreign.token}` }),
            query: { disableRefresh: true },
          })
        )?.session.id,
      ).toBe(foreign.current.id);
      expect(
        (
          await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${target.token}` }),
            query: { disableRefresh: true },
          })
        )?.session.id,
      ).toBe(target.current.id);
      expect(
        (await auth.api.getSession({
          headers: new Headers({ authorization: `Bearer ${other.token}` }),
          query: { disableRefresh: true },
        })) === null,
      ).toBe(true);
    });

    it('过期的目标单条会话返回 404，不增加成功审计', async () => {
      const target = await fixture('expired-target-session@example.com');
      const expired = await addSession(target.user.id);
      await db
        .update(session)
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .where(eq(session.id, expired.id));
      const before = await snapshot();
      await error(
        await call(
          `/api/v1/account/sessions/${expired.id}`,
          'DELETE',
          target.token,
        ),
        404,
        'SESSION_NOT_FOUND',
      );
      await unchanged(before);
    });

    it('后台会话权限矩阵：admin 仅普通目标，超管可普通／管理员，自己及超管走本人接口', async () => {
      const admin = await fixture('session-admin@example.com', 'admin');
      const regular = await fixture('session-regular@example.com');
      const otherSuper = await fixture(
        'session-super@example.com',
        'super_admin',
      );
      const own = await data<SessionData>(
        await call(
          `/api/admin/v1/users/${regular.user.id}/sessions`,
          'GET',
          admin.token,
        ),
      );
      expect(own.sessions.map(({ id }) => id)).toEqual([regular.current.id]);
      expect(own.sessions.every(({ isCurrent }) => !isCurrent)).toBe(true);
      for (const target of [admin, actor, otherSuper])
        await error(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions`,
            'GET',
            admin.token,
          ),
          403,
          'FORBIDDEN',
        );
      for (const target of [regular, admin])
        expect(
          (await call(`/api/admin/v1/users/${target.user.id}/sessions`)).status,
        ).toBe(200);
      for (const target of [actor, otherSuper]) {
        await error(
          await call(`/api/admin/v1/users/${target.user.id}/sessions`),
          403,
          'FORBIDDEN',
        );
        await error(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions`,
            'DELETE',
          ),
          403,
          'FORBIDDEN',
        );
      }
      expect(
        (await call('/api/v1/account/sessions', 'GET', admin.token)).status,
      ).toBe(200);
      expect((await call('/api/v1/account/sessions')).status).toBe(200);
    });

    it('后台单条撤销必须属于路径目标，不能跨用户或使用 token', async () => {
      const target = await fixture('admin-single-target@example.com');
      const other = await addSession(target.user.id);
      const foreign = await fixture('admin-single-foreign@example.com');
      const before = await snapshot();
      for (const id of [foreign.current.id, other.token])
        await error(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions/${id}`,
            'DELETE',
          ),
          404,
          'SESSION_NOT_FOUND',
        );
      await unchanged(before);
      expect(
        await data(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions/${other.id}`,
            'DELETE',
          ),
        ),
      ).toEqual({ revokedCount: 1 });
      expect(
        (
          await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${foreign.token}` }),
            query: { disableRefresh: true },
          })
        )?.session.id,
      ).toBe(foreign.current.id);
    });

    it('后台清空全部有效／过期会话，超过 100 条且重复清空没有额外审计', async () => {
      const target = await fixture('admin-many-sessions@example.com', 'admin');
      for (let index = 0; index < 110; index += 1)
        await addSession(target.user.id);
      expect(
        await data(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions`,
            'DELETE',
          ),
        ),
      ).toEqual({ revokedCount: 111 });
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(0);
      const before = await snapshot();
      expect(
        await data(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions`,
            'DELETE',
          ),
        ),
      ).toEqual({ revokedCount: 0 });
      await unchanged(before);
      expect(
        await db
          .select({ type: auditEvent.eventType, target: auditEvent.target })
          .from(auditEvent),
      ).toEqual([{ type: 'session.all_revoked', target: target.user.id }]);
    });

    it('停用目标列表无有效会话，但授权后台可清理异常残留', async () => {
      const target = await fixture('banned-session-target@example.com');
      await db
        .update(user)
        .set({ banned: true })
        .where(eq(user.id, target.user.id));
      expect(
        await data(
          await call(`/api/admin/v1/users/${target.user.id}/sessions`),
        ),
      ).toEqual({ sessions: [] });
      expect(
        await data(
          await call(
            `/api/admin/v1/users/${target.user.id}/sessions`,
            'DELETE',
          ),
        ),
      ).toEqual({ revokedCount: 1 });
      expect(
        (
          await db
            .select({ banned: user.banned })
            .from(user)
            .where(eq(user.id, target.user.id))
        )[0]?.banned,
      ).toBe(true);
    });

    it('后台目标不存在和会话不存在有明确 404，非法 ID 为 422', async () => {
      await error(
        await call('/api/admin/v1/users/missing-user/sessions'),
        404,
        'USER_NOT_FOUND',
      );
      await error(
        await call('/api/admin/v1/users/missing-user/sessions', 'DELETE'),
        404,
        'USER_NOT_FOUND',
      );
      await error(
        await call(`/api/v1/account/sessions/${'x'.repeat(129)}`, 'DELETE'),
        422,
        'INVALID_REQUEST',
      );
      await error(
        await call(
          `/api/admin/v1/users/${actor.user.id}/sessions/${'x'.repeat(129)}`,
          'DELETE',
        ),
        422,
        'INVALID_REQUEST',
      );
    });

    it('HTTP 授权后操作者会话已撤销，后台清空不继续执行', async () => {
      const target = await fixture('revoke-after-gate@example.com');
      afterHttpPermission('revoke', () =>
        db.delete(session).where(eq(session.id, actor.current.id)),
      );
      await error(
        await call(`/api/admin/v1/users/${target.user.id}/sessions`, 'DELETE'),
        401,
        'UNAUTHORIZED',
      );
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(1);
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it('HTTP 授权后目标升为管理员，管理员清空仍重新保护目标', async () => {
      const admin = await fixture('revoke-recheck-admin@example.com', 'admin');
      const target = await fixture('revoke-promoted@example.com');
      afterHttpPermission('revoke', () =>
        db
          .update(user)
          .set({ role: 'admin' })
          .where(eq(user.id, target.user.id)),
      );
      await error(
        await call(
          `/api/admin/v1/users/${target.user.id}/sessions`,
          'DELETE',
          admin.token,
        ),
        403,
        'FORBIDDEN',
      );
      expect((await db.select().from(auditEvent)).length).toBe(0);
    });

    it.each(['revokeSession', 'revokeUserSession'] as const)(
      '官方 %s 漏删不能伪装成功，事务不增加审计',
      async (method) => {
        const target = await fixture('single-noop-delete@example.com');
        const other = await addSession(target.user.id);
        const before = await snapshot();
        beforeApi(method, async (scoped) => {
          vi.spyOn(
            (await scoped.$context).internalAdapter,
            'deleteSession',
          ).mockResolvedValue(undefined);
        });
        const path =
          method === 'revokeSession'
            ? `/api/v1/account/sessions/${other.id}`
            : `/api/admin/v1/users/${target.user.id}/sessions/${other.id}`;
        await error(
          await call(
            path,
            'DELETE',
            method === 'revokeSession' ? target.token : actor.token,
          ),
          500,
          'INTERNAL_SERVER_ERROR',
        );
        await unchanged(before);
      },
    );

    it('其它会话条件删除漏删返回 500，原会话和其它会话全部恢复', async () => {
      const target = await fixture('others-noop-delete@example.com');
      await addSession(target.user.id);
      const before = await snapshot();
      beforeSessionOperation(async (scoped) => {
        vi.spyOn(
          (await scoped.$context).adapter,
          'deleteMany',
        ).mockResolvedValue(0);
      });
      await error(
        await call(
          '/api/v1/account/sessions/revoke-others',
          'POST',
          target.token,
        ),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      await unchanged(before);
    });

    it('其它会话删除阶段真实 SQL 失败，不能部分撤销或误写审计', async () => {
      const target = await fixture('session-sql-failed@example.com');
      await addSession(target.user.id);
      const before = await snapshot();
      let reached = false;
      beforeSessionOperation(async (scoped, transaction) => {
        vi.spyOn(
          (await scoped.$context).adapter,
          'deleteMany',
        ).mockImplementation(async () => {
          reached = true;
          await transaction.execute(
            sql`select * from user_management_test_missing_table`,
          );
          return 0;
        });
      });
      await error(
        await call(
          '/api/v1/account/sessions/revoke-others',
          'POST',
          target.token,
        ),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      expect(reached).toBe(true);
      await unchanged(before);
    });

    it('后台批量漏删回滚，不发布已清空的假成功', async () => {
      const target = await fixture('admin-noop-delete@example.com');
      const before = await snapshot();
      beforeApi('revokeUserSessions', async (scoped) => {
        vi.spyOn(
          (await scoped.$context).internalAdapter,
          'deleteUserSessions',
        ).mockResolvedValue(undefined);
      });
      await error(
        await call(`/api/admin/v1/users/${target.user.id}/sessions`, 'DELETE'),
        500,
        'INTERNAL_SERVER_ERROR',
      );
      await unchanged(before);
    });

    it.each([
      'session.revoked',
      'session.others_revoked',
      'session.all_revoked',
    ])('%s 审计保存失败恢复所有会话', async (eventType) => {
      const target = await fixture('session-audit-failed@example.com');
      const other = await addSession(target.user.id);
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint user_management_test_session_audit check (event_type <> ${sql.raw(`'${eventType}'`)})`,
      );
      try {
        const response =
          eventType === 'session.revoked'
            ? await call(
                `/api/v1/account/sessions/${other.id}`,
                'DELETE',
                target.token,
              )
            : eventType === 'session.others_revoked'
              ? await call(
                  '/api/v1/account/sessions/revoke-others',
                  'POST',
                  target.token,
                )
              : await call(
                  `/api/admin/v1/users/${target.user.id}/sessions`,
                  'DELETE',
                );
        await error(response, 500, 'INTERNAL_SERVER_ERROR');
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint user_management_test_session_audit`,
        );
      }
      await unchanged(before);
    });

    it('会话撤销 COMMIT 失败恢复原 Bearer 和其它会话', async () => {
      const target = await fixture('session-commit-failed@example.com');
      await addSession(target.user.id);
      await db.insert(auditEvent).values({
        actorUserId: target.user.id,
        eventType: 'session.others_revoked',
        target: target.user.id,
      });
      const before = await snapshot();
      await db.execute(
        sql`alter table audit_event add constraint user_management_test_session_deferred unique(target, event_type) deferrable initially deferred`,
      );
      try {
        await error(
          await call(
            '/api/v1/account/sessions/revoke-others',
            'POST',
            target.token,
          ),
          500,
          'INTERNAL_SERVER_ERROR',
        );
      } finally {
        await db.execute(
          sql`alter table audit_event drop constraint user_management_test_session_deferred`,
        );
      }
      await unchanged(before);
    });

    it('两次并发单条撤销只成功一次，重复请求为 404', async () => {
      const target = await fixture('concurrent-session-revoke@example.com');
      const other = await addSession(target.user.id);
      const responses = await Promise.all([
        call(`/api/v1/account/sessions/${other.id}`, 'DELETE', target.token),
        call(`/api/v1/account/sessions/${other.id}`, 'DELETE', target.token),
      ]);
      expect(responses.map(({ status }) => status).toSorted()).toEqual([
        200, 404,
      ]);
      expect((await db.select().from(auditEvent)).length).toBe(1);
    });

    it('先持有用户锁的在途登录会被后续停用撤销，不留下遗漏会话', async () => {
      const target = await fixture(
        'inflight-before-ban@example.com',
        'user',
        true,
      );
      const previous = authOptions.databaseHooks;
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      authOptions.databaseHooks = {
        ...previous,
        session: {
          ...previous?.session,
          create: {
            ...previous?.session?.create,
            before: async (record, context) => {
              const result = await previous?.session?.create?.before?.(
                record,
                context,
              );
              if (
                context?.path === '/sign-in/email' &&
                record.userId === target.user.id
              ) {
                entered.resolve();
                await resume.promise;
              }
              return result;
            },
          },
        },
      };
      const login = signIn(target.user.email);
      try {
        await entered.promise;
        let code: string | undefined;
        try {
          await db.transaction((transaction) =>
            transaction.execute(
              sql`select id from "user" where id=${target.user.id} for update nowait`,
            ),
          );
        } catch (failure) {
          code = sqlCode(failure);
        }
        expect(code).toBe('55P03');
        const ban = changeStatus(target.user.id);
        resume.resolve();
        const signed = await login;
        expect(signed.status).toBe(200);
        const token = signed.headers.get('set-auth-token');
        expect(Boolean(token)).toBe(true);
        expect((await ban).status).toBe(200);
        expect(
          (await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${token}` }),
          })) === null,
        ).toBe(true);
        expect(
          (
            await db
              .select({ id: session.id })
              .from(session)
              .where(eq(session.userId, target.user.id))
          ).length,
        ).toBe(0);
      } finally {
        resume.resolve();
        authOptions.databaseHooks = previous;
        await login;
      }
    });

    it('停用先持有目标锁时，后续密码登录等待并最终被拒绝', async () => {
      const target = await fixture(
        'ban-before-inflight@example.com',
        'user',
        true,
      );
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      beforeApi('banUser', async () => {
        entered.resolve();
        await resume.promise;
      });
      const ban = changeStatus(target.user.id);
      await entered.promise;
      const login = signIn(target.user.email);
      resume.resolve();
      const [banned, signed] = await Promise.all([ban, login]);
      expect(banned.status).toBe(200);
      expect(signed.status).toBe(403);
      expect(
        (
          await db
            .select({ id: session.id })
            .from(session)
            .where(eq(session.userId, target.user.id))
        ).length,
      ).toBe(0);
    });

    it('全部新增原生列表、撤销、停用和恢复入口仍不可绕过', async () => {
      const before = await snapshot();
      for (const [method, path] of [
        ['GET', '/api/auth/list-sessions'],
        ['POST', '/api/auth/revoke-session'],
        ['POST', '/api/auth/revoke-other-sessions'],
        ['POST', '/api/auth/revoke-sessions'],
        ['POST', '/api/auth/admin/ban-user'],
        ['POST', '/api/auth/admin/unban-user'],
        ['GET', '/api/auth/admin/get-user'],
        ['POST', '/api/auth/admin/list-user-sessions'],
        ['POST', '/api/auth/admin/revoke-user-session'],
        ['POST', '/api/auth/admin/revoke-user-sessions'],
      ] as const)
        expect((await call(path, method)).status).toBe(404);
      await unchanged(before);
    });

    it('独立 Bun HTTP 完整验证详情、筛选、本人撤销、停用／恢复及后台清空', async () => {
      const target = await fixture(
        'http-managed-target@example.com',
        'user',
        true,
      );
      const other = await addSession(target.user.id);
      const server = await independentServer();
      const http = (
        path: string,
        method = 'GET',
        token = actor.token,
        body?: unknown,
      ) =>
        fetch(`${server.origin}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      try {
        expect(
          (await http(`/api/admin/v1/users/${target.user.id}`)).status,
        ).toBe(200);
        expect(
          (
            await data(
              await http(`/api/admin/v1/users?keyword=http-managed&role=user`),
            )
          ).total,
        ).toBe(1);
        expect(
          (
            await data<SessionData>(
              await http('/api/v1/account/sessions', 'GET', target.token),
            )
          ).sessions,
        ).toHaveLength(2);
        expect(
          await data(
            await http(
              `/api/v1/account/sessions/${other.id}`,
              'DELETE',
              target.token,
            ),
          ),
        ).toEqual({ revokedCount: 1 });
        expect(
          await data(
            await http(
              '/api/v1/account/sessions/revoke-others',
              'POST',
              target.token,
            ),
          ),
        ).toEqual({ revokedCount: 0 });
        expect(
          (
            await http(
              `/api/admin/v1/users/${target.user.id}/status`,
              'PATCH',
              actor.token,
              { banned: true, reason: 'HTTP 测试停用' },
            )
          ).status,
        ).toBe(200);
        await error(
          await http('/api/v1/account/sessions', 'GET', target.token),
          401,
          'UNAUTHORIZED',
        );
        expect(
          (
            await http('/api/auth/sign-in/email', 'POST', '', {
              email: target.user.email,
              password,
            })
          ).status,
        ).toBe(403);
        expect(
          (
            await http(
              `/api/admin/v1/users/${target.user.id}/status`,
              'PATCH',
              actor.token,
              { banned: false },
            )
          ).status,
        ).toBe(200);
        await error(
          await http('/api/v1/account/sessions', 'GET', target.token),
          401,
          'UNAUTHORIZED',
        );
        const signed = await http('/api/auth/sign-in/email', 'POST', '', {
          email: target.user.email,
          password,
        });
        expect(signed.status).toBe(200);
        const token = signed.headers.get('set-auth-token');
        expect(Boolean(token)).toBe(true);
        expect(
          (await http('/api/v1/account/sessions', 'GET', token ?? '')).status,
        ).toBe(200);
        expect(
          await data(
            await http(
              `/api/admin/v1/users/${target.user.id}/sessions`,
              'DELETE',
            ),
          ),
        ).toEqual({ revokedCount: 1 });
        await error(
          await http('/api/v1/account/sessions', 'GET', token ?? ''),
          401,
          'UNAUTHORIZED',
        );
      } finally {
        await server.stop();
      }
    });
  });
});
