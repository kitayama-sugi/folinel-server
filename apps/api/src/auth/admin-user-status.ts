import { eq } from 'drizzle-orm';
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
  requireAdminSession,
} from './management-policy';

const statusInput = z.discriminatedUnion('banned', [
  z.object({
    banned: z.literal(true),
    reason: z.string().max(500).trim().min(1),
  }),
  z.object({ banned: z.literal(false) }),
]);
type StatusResult =
  | { status: 'changed'; data: { id: string; banned: boolean } }
  | { status: 'invalid' | 'missing' | 'already_banned' | 'not_banned' }
  | AccessFailure;

export async function changeAdminUserStatus(
  input: ManagementInput & {
    targetUserId: string;
    banned: boolean;
    reason?: string;
  },
  database: Database = db,
): Promise<StatusResult> {
  const parsed = statusInput.safeParse(input);
  if (
    !parsed.success ||
    !z.string().min(1).max(128).safeParse(input.targetUserId).success
  )
    return { status: 'invalid' };
  try {
    return await database.transaction(
      async (transaction): Promise<StatusResult> => {
        const records = await lockManagementUsers(transaction, [
          input.actorUserId,
          input.targetUserId,
        ]);
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const current = await requireAdminSession(scoped, input, {
          user: ['ban'],
        });
        const actor = records.find(({ id }) => id === current.user.id);
        if (!actor || actor.banned || actor.role !== current.user.role)
          throw new AccessRejected('forbidden');
        const lockedSession = await lockCurrentSession(transaction, current);
        if (input.targetUserId === actor.id)
          throw new AccessRejected('forbidden');
        const target = records.find(({ id }) => id === input.targetUserId);
        if (!target) return { status: 'missing' };
        if (!canManageUser(actor.role, target.role))
          throw new AccessRejected('forbidden');
        if (Boolean(target.banned) === parsed.data.banned)
          return {
            status: parsed.data.banned ? 'already_banned' : 'not_banned',
          };

        const headers = new Headers({ authorization: input.authorization });
        const result = parsed.data.banned
          ? await scoped.api.banUser({
              headers,
              body: { userId: target.id, banReason: parsed.data.reason },
            })
          : await (async () => {
              // 恢复也清理异常残留，不能复活停用前的 Bearer。
              await (await scoped.$context).internalAdapter.deleteUserSessions(
                target.id,
              );
              return scoped.api.unbanUser({
                headers,
                body: { userId: target.id },
              });
            })();
        const [saved] = await transaction
          .select()
          .from(user)
          .where(eq(user.id, target.id))
          .limit(1);
        if (
          !saved ||
          result.user.id !== target.id ||
          result.user.banned !== parsed.data.banned ||
          saved.banned !== parsed.data.banned ||
          saved.banExpires !== null ||
          saved.banReason !== (parsed.data.banned ? parsed.data.reason : null)
        )
          throw new Error('账号状态变更未正确保存。');
        for (const field of [
          'id',
          'email',
          'emailVerified',
          'role',
          'name',
          'image',
          'createdAt',
        ] as const)
          if (JSON.stringify(saved[field]) !== JSON.stringify(target[field]))
            throw new Error('账号状态变更改变了其它资料。');
        const remaining = await transaction
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, target.id))
          .limit(1);
        if (remaining.length) throw new Error('目标账号会话清理不完整。');
        await transaction.insert(auditEvent).values({
          actorUserId: actor.id,
          eventType: parsed.data.banned ? 'user.banned' : 'user.restored',
          target: target.id,
          outcome: 'success',
        });
        if (lockedSession.expiresAt.getTime() <= Date.now())
          throw new AccessRejected('unauthorized');
        return {
          status: 'changed',
          data: { id: target.id, banned: parsed.data.banned },
        };
      },
    );
  } catch (error) {
    if (error instanceof AccessRejected) return { status: error.status };
    throw error;
  }
}
