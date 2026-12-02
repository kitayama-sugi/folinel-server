import { APIError } from 'better-auth/api';
import { and, eq, ne } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { account, auditEvent, session, user } from '../db/sqlite/schema';
import { type auth, createTransactionAuth } from './config';

const passwordInput = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(128),
});
export const passwordChangeLimiter = new RateLimiterMemory({
  keyPrefix: 'password-change',
  points: 5,
  duration: 60,
});
type FailureStatus =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'unverified'
  | 'invalid_password'
  | 'unchanged'
  | 'not_set'
  | 'limited';
export type PasswordChangeFailure = {
  status: FailureStatus;
  retryAfter?: number;
};
type ChangeResult =
  | { status: 'changed'; data: { changed: true } }
  | PasswordChangeFailure;
type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
class ChangeRejected extends Error {
  constructor(
    readonly status: FailureStatus,
    readonly retryAfter?: number,
  ) {
    super('密码修改被拒绝。');
  }
}
function assertSession(
  current: AuthSession | null,
  expectedUserId?: string,
): asserts current is AuthSession {
  if (!current) throw new ChangeRejected('unauthorized');
  if (
    (expectedUserId !== undefined && current.user.id !== expectedUserId) ||
    current.user.banned ||
    current.session.impersonatedBy
  )
    throw new ChangeRejected('forbidden');
  if (!current.user.emailVerified) throw new ChangeRejected('unverified');
  if (
    current.user.role !== 'user' &&
    current.user.role !== 'admin' &&
    current.user.role !== 'super_admin'
  )
    throw new Error('账号角色不符合当前配置。');
}

export async function changeOwnPassword(
  input: {
    authorization: string;
    currentPassword: string;
    newPassword: string;
  },
  database: Database = db,
): Promise<ChangeResult> {
  const parsed = passwordInput.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  if (!/^Bearer \S+$/i.test(input.authorization))
    return { status: 'unauthorized' };
  const { currentPassword, newPassword } = parsed.data;
  try {
    return await database.transaction(
      async (transaction): Promise<ChangeResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const sessionInput = {
          headers: new Headers({ authorization: input.authorization }),
          query: { disableCookieCache: true, disableRefresh: true },
        };
        const initial = await scoped.api.getSession(sessionInput);
        assertSession(initial);
        const [actor] = await transaction
          .select()
          .from(user)
          .where(eq(user.id, initial.user.id))
          .limit(1);
        if (!actor) throw new ChangeRejected('unauthorized');
        if (actor.banned) throw new ChangeRejected('forbidden');
        if (!actor.emailVerified) throw new ChangeRejected('unverified');
        const current = await scoped.api.getSession(sessionInput);
        assertSession(current, actor.id);
        if (
          current.user.role !== actor.role ||
          current.user.email !== actor.email
        )
          throw new Error('会话与锁定账号不符。');
        const [lockedSession] = await transaction
          .select()
          .from(session)
          .where(
            and(
              eq(session.id, current.session.id),
              eq(session.userId, actor.id),
            ),
          )
          .limit(1);
        if (!lockedSession || lockedSession.expiresAt.getTime() <= Date.now())
          throw new ChangeRejected('unauthorized');
        if (lockedSession.impersonatedBy) throw new ChangeRejected('forbidden');
        if (
          lockedSession.token !== current.session.token ||
          !Number.isFinite(lockedSession.createdAt.getTime()) ||
          lockedSession.createdAt.getTime() > Date.now()
        )
          throw new Error('当前会话记录异常。');
        try {
          await passwordChangeLimiter.consume(actor.id);
        } catch (error) {
          if (error instanceof RateLimiterRes)
            throw new ChangeRejected(
              'limited',
              Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
            );
          throw error;
        }
        const readCredentials = () =>
          transaction
            .select({
              id: account.id,
              userId: account.userId,
              accountId: account.accountId,
              providerId: account.providerId,
              password: account.password,
            })
            .from(account)
            .where(
              and(
                eq(account.userId, actor.id),
                eq(account.providerId, 'credential'),
              ),
            );
        const credentials = await readCredentials();
        if (!credentials.length) throw new ChangeRejected('not_set');
        const credential = credentials[0];
        if (
          credentials.length !== 1 ||
          !credential ||
          credential.accountId !== actor.id
        )
          throw new Error('账号密码凭据关系异常。');
        if (!credential.password) throw new ChangeRejected('not_set');
        const context = await scoped.$context;
        const update = context.internalAdapter.updateAccount;
        let writes = 0;
        let writtenHash: string | undefined;
        // 只观察本次库写入的目标和结果，不自行验证当前密码或生成哈希。
        context.internalAdapter.updateAccount = async (id, data) => {
          if (
            id !== credential.id ||
            writes !== 0 ||
            typeof data.password !== 'string' ||
            !data.password ||
            Object.keys(data).some((key) => key !== 'password')
          )
            throw new Error('密码更新超出当前凭据范围。');
          writes += 1;
          writtenHash = data.password;
          const saved = await update(id, data);
          if (!saved || saved.id !== credential.id || saved.userId !== actor.id)
            throw new Error('密码凭据更新未确认。');
          return saved;
        };
        const result = await (async () => {
          try {
            return await scoped.api.changePassword({
              headers: sessionInput.headers,
              body: {
                currentPassword,
                newPassword,
                revokeOtherSessions: false,
              },
              returnHeaders: true,
            });
          } catch (error) {
            if (
              error instanceof APIError &&
              error.body?.code === 'INVALID_PASSWORD' &&
              writes === 0
            )
              throw new ChangeRejected('invalid_password');
            if (
              error instanceof APIError &&
              error.statusCode === 401 &&
              !(await scoped.api.getSession(sessionInput))
            )
              throw new ChangeRejected('unauthorized');
            throw error;
          } finally {
            context.internalAdapter.updateAccount = update;
          }
        })();
        if (
          writes !== 1 ||
          !writtenHash ||
          result.response.token !== null ||
          result.response.user.id !== actor.id ||
          result.headers.has('set-auth-token') ||
          result.headers.has('set-cookie')
        )
          throw new Error('密码修改结果与当前会话不符。');
        const saved = await readCredentials();
        const changed = saved[0];
        if (
          saved.length !== 1 ||
          !changed ||
          changed.id !== credential.id ||
          changed.accountId !== actor.id ||
          changed.password !== writtenHash ||
          !(await context.password.verify({
            hash: changed.password,
            password: newPassword,
          }))
        )
          throw new Error('新密码未正确保存。');
        // 使用库的实际等效规则，覆盖其 Unicode 规范化；仅在当前密码已验证后判断。
        if (
          await context.password.verify({
            hash: changed.password,
            password: currentPassword,
          })
        )
          throw new ChangeRejected('unchanged');
        // 官方枚举撤销默认最多 100 条；沿用 adapter 条件删除，原会话 ID／令牌不变。
        const deleted = await context.adapter.deleteMany({
          model: 'session',
          where: [
            { field: 'userId', value: actor.id },
            { field: 'id', value: lockedSession.id, operator: 'ne' },
          ],
        });
        if (!Number.isSafeInteger(deleted) || deleted < 0)
          throw new Error('会话撤销结果异常。');
        const remaining = await transaction
          .select({ id: session.id })
          .from(session)
          .where(
            and(eq(session.userId, actor.id), ne(session.id, lockedSession.id)),
          )
          .limit(1);
        if (remaining.length) throw new Error('其它会话撤销不完整。');
        const final = await scoped.api.getSession(sessionInput);
        assertSession(final, actor.id);
        if (
          final.session.id !== lockedSession.id ||
          final.session.token !== lockedSession.token
        )
          throw new Error('密码修改改变了当前会话。');
        const [finalActor] = await transaction
          .select()
          .from(user)
          .where(eq(user.id, actor.id))
          .limit(1);
        const [finalSession] = await transaction
          .select()
          .from(session)
          .where(eq(session.id, lockedSession.id))
          .limit(1);
        if (
          JSON.stringify(finalActor) !== JSON.stringify(actor) ||
          JSON.stringify(finalSession) !== JSON.stringify(lockedSession)
        )
          throw new Error('密码修改改变了非密码资料或当前会话。');
        await transaction.insert(auditEvent).values({
          actorUserId: actor.id,
          eventType: 'user.password_changed',
          target: actor.id,
          outcome: 'success',
        });
        if (lockedSession.expiresAt.getTime() <= Date.now())
          throw new ChangeRejected('unauthorized');
        return { status: 'changed', data: { changed: true } };
      },
    );
  } catch (error) {
    if (error instanceof ChangeRejected)
      return {
        status: error.status,
        ...(error.retryAfter === undefined
          ? {}
          : { retryAfter: error.retryAfter }),
      };
    throw error;
  }
}
