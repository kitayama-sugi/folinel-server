import { and, asc, desc, eq, gt, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, session, user } from '../db/sqlite/schema';
import { createTransactionAuth } from './config';
import {
  type AccessFailure,
  AccessRejected,
  canManageUser,
  lockCurrentSession,
  lockManagementUsers,
  type ManagementInput,
  requireAccountSession,
  requireAdminSession,
} from './management-policy';

type OwnInput = { authorization: string };
type AdminInput = ManagementInput & { targetUserId: string };
type Scope = (OwnInput & { kind: 'own' }) | (AdminInput & { kind: 'admin' });
type SessionItem = {
  id: string;
  createdAt: string;
  expiresAt: string;
  isCurrent: boolean;
  ipAddress: string | null;
  userAgent: string | null;
};
type ListResult =
  | { status: 'listed'; data: { sessions: SessionItem[] } }
  | { status: 'invalid' | 'missing' }
  | AccessFailure;
type RevokeResult =
  | { status: 'revoked'; data: { revokedCount: number } }
  | { status: 'invalid' | 'missing' | 'session_missing' }
  | AccessFailure;
type Revocation =
  | { mode: 'one'; sessionId: string }
  | { mode: 'others' | 'all' };
const internalId = z.string().min(1).max(128);

async function listSessions(
  scope: Scope,
  database: Database,
): Promise<ListResult> {
  if (
    scope.kind === 'admin' &&
    !internalId.safeParse(scope.targetUserId).success
  )
    return { status: 'invalid' };
  try {
    return await database.transaction(
      async (transaction): Promise<ListResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const current =
          scope.kind === 'own'
            ? await requireAccountSession(scoped, scope.authorization)
            : await requireAdminSession(scoped, scope, { session: ['list'] });
        let targetId = current.user.id;
        if (scope.kind === 'admin') {
          const [target] = await transaction
            .select({ id: user.id, role: user.role, banned: user.banned })
            .from(user)
            .where(eq(user.id, scope.targetUserId))
            .limit(1);
          if (!target) return { status: 'missing' };
          if (
            target.id === current.user.id ||
            !canManageUser(current.user.role, target.role)
          )
            throw new AccessRejected('forbidden');
          if (target.banned)
            return { status: 'listed', data: { sessions: [] } };
          targetId = target.id;
        }
        // 无 adapter 的默认 100 条上限，列表 SQL 不读取 token。
        const records = await transaction
          .select({
            id: session.id,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
            ipAddress: session.ipAddress,
            userAgent: session.userAgent,
          })
          .from(session)
          .where(
            and(
              eq(session.userId, targetId),
              gt(session.expiresAt, new Date()),
            ),
          )
          .orderBy(desc(session.createdAt), asc(session.id));
        return {
          status: 'listed',
          data: {
            sessions: records.map((record) => ({
              ...record,
              createdAt: record.createdAt.toISOString(),
              expiresAt: record.expiresAt.toISOString(),
              isCurrent: record.id === current.session.id,
            })),
          },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

async function revokeSessions(
  scope: Scope,
  operation: Revocation,
  database: Database,
): Promise<RevokeResult> {
  const { mode } = operation;
  if (
    (scope.kind === 'admin' &&
      !internalId.safeParse(scope.targetUserId).success) ||
    (mode === 'one' && !internalId.safeParse(operation.sessionId).success)
  )
    return { status: 'invalid' };
  if (!/^Bearer \S+$/i.test(scope.authorization))
    return { status: 'unauthorized' };
  try {
    return await database.transaction(
      async (transaction): Promise<RevokeResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        let actorUserId: string;
        let ids: string[];
        if (scope.kind === 'own') {
          const initial = await requireAccountSession(
            scoped,
            scope.authorization,
          );
          actorUserId = initial.user.id;
          ids = [actorUserId];
        } else {
          actorUserId = scope.actorUserId;
          ids = [actorUserId, scope.targetUserId];
        }
        const records = await lockManagementUsers(transaction, ids);
        const current =
          scope.kind === 'own'
            ? await requireAccountSession(
                scoped,
                scope.authorization,
                actorUserId,
              )
            : await requireAdminSession(scoped, scope, { session: ['revoke'] });
        const actor = records.find(({ id }) => id === current.user.id);
        if (!actor || actor.banned || actor.role !== current.user.role)
          throw new AccessRejected('forbidden');
        const lockedCurrent = await lockCurrentSession(transaction, current);
        const target =
          scope.kind === 'own'
            ? actor
            : records.find(({ id }) => id === scope.targetUserId);
        if (!target) return { status: 'missing' };
        if (
          scope.kind === 'admin' &&
          (target.id === actor.id || !canManageUser(actor.role, target.role))
        )
          throw new AccessRejected('forbidden');
        if (mode === 'one' && target.banned)
          return { status: 'session_missing' };
        const headers = new Headers({ authorization: scope.authorization });
        const where = and(
          eq(session.userId, target.id),
          mode === 'one' ? eq(session.id, operation.sessionId) : undefined,
          mode === 'others' ? ne(session.id, lockedCurrent.id) : undefined,
        );
        let removed: number;
        if (mode === 'one') {
          const [selected] = await transaction
            .select({ id: session.id, token: session.token })
            .from(session)
            .where(and(where, gt(session.expiresAt, new Date())))
            .limit(1);
          if (!selected) return { status: 'session_missing' };
          // token 只在同一事务内交给官方撤销接口，客户端只提交 session ID。
          if (scope.kind === 'own') {
            const result = await scoped.api.revokeSession({
              headers,
              body: { token: selected.token },
            });
            if (result.status !== true) throw new Error('本人会话撤销未确认。');
          } else {
            const result = await scoped.api.revokeUserSession({
              headers,
              body: { sessionToken: selected.token },
            });
            if (result.success !== true)
              throw new Error('目标会话撤销未确认。');
          }
          removed = 1;
        } else {
          const selected = await transaction
            .select({ id: session.id })
            .from(session)
            .where(where)
            .orderBy(asc(session.id));
          removed = selected.length;
          if (removed > 0) {
            if (mode === 'all') {
              const result = await scoped.api.revokeUserSessions({
                headers,
                body: { userId: target.id },
              });
              if (result.success !== true)
                throw new Error('目标全部会话撤销未确认。');
            } else {
              const actual = await (await scoped.$context).adapter.deleteMany({
                model: 'session',
                where: [
                  { field: 'userId', value: target.id },
                  { field: 'id', value: lockedCurrent.id, operator: 'ne' },
                ],
              });
              if (actual !== removed) throw new Error('其它会话撤销数量不符。');
            }
          }
        }
        // 不带有效期条件核验，漏删不能因期间到期而被误判为成功。
        if (
          (
            await transaction
              .select({ id: session.id })
              .from(session)
              .where(where)
              .limit(1)
          ).length
        )
          throw new Error('会话撤销不完整。');
        if (
          scope.kind === 'admin' ||
          mode !== 'one' ||
          operation.sessionId !== lockedCurrent.id
        ) {
          const [preserved] = await transaction
            .select()
            .from(session)
            .where(eq(session.id, lockedCurrent.id))
            .limit(1);
          if (JSON.stringify(preserved) !== JSON.stringify(lockedCurrent))
            throw new Error('会话撤销改变了当前会话。');
        }
        if (removed > 0)
          await transaction.insert(auditEvent).values({
            actorUserId: actor.id,
            eventType:
              mode === 'one'
                ? 'session.revoked'
                : mode === 'others'
                  ? 'session.others_revoked'
                  : 'session.all_revoked',
            target: mode === 'one' ? operation.sessionId : target.id,
            outcome: 'success',
          });
        if (lockedCurrent.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        return { status: 'revoked', data: { revokedCount: removed } };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}

export function listOwnSessions(input: OwnInput, database: Database = db) {
  return listSessions(
    { kind: 'own', authorization: input.authorization },
    database,
  );
}
export function listAdminUserSessions(
  input: AdminInput,
  database: Database = db,
) {
  return listSessions({ ...input, kind: 'admin' }, database);
}
export function revokeOwnSession(
  input: OwnInput & { sessionId: string },
  database: Database = db,
) {
  return revokeSessions(
    { kind: 'own', authorization: input.authorization },
    { mode: 'one', sessionId: input.sessionId },
    database,
  );
}
export function revokeOwnOtherSessions(
  input: OwnInput,
  database: Database = db,
) {
  return revokeSessions(
    { kind: 'own', authorization: input.authorization },
    { mode: 'others' },
    database,
  );
}
export function revokeAdminUserSession(
  input: AdminInput & { sessionId: string },
  database: Database = db,
) {
  return revokeSessions(
    { ...input, kind: 'admin' },
    { mode: 'one', sessionId: input.sessionId },
    database,
  );
}
export function revokeAdminUserSessions(
  input: AdminInput,
  database: Database = db,
) {
  return revokeSessions({ ...input, kind: 'admin' }, { mode: 'all' }, database);
}
