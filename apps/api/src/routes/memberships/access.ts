import { eq } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  lockCurrentSession,
  lockManagementUsers,
  type ManagementInput,
  requireAccountSession,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import type { Database } from '../../db/sqlite/runtime';
import { session, user } from '../../db/sqlite/schema';

export type MembershipDatabase = Database;
export type MembershipFailureStatus =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'unverified'
  | 'missing'
  | 'code_missing'
  | 'unavailable'
  | 'already_redeemed'
  | 'lifetime_owned'
  | 'limited';
export type MembershipFailure = {
  status: MembershipFailureStatus;
  retryAfter?: number;
};
export type MembershipResult<T> = { status: 'ok'; data: T } | MembershipFailure;
export class MembershipRejected extends Error {
  constructor(
    readonly status: MembershipFailureStatus,
    readonly retryAfter?: number,
  ) {
    super('会员或兑换码操作被拒绝。');
  }
}
export function membershipFailure(error: unknown): MembershipFailure {
  if (error instanceof AccessRejected) return { status: error.status };
  if (error instanceof MembershipRejected)
    return {
      status: error.status,
      ...(error.retryAfter === undefined
        ? {}
        : { retryAfter: error.retryAfter }),
    };
  throw error;
}
export const redemptionLimiter = new RateLimiterMemory({
  keyPrefix: 'membership-redeem',
  points: 10,
  duration: 60,
});
export const codeCreationLimiter = new RateLimiterMemory({
  keyPrefix: 'membership-code-create',
  points: 3,
  duration: 60,
});
export async function consumeMembershipLimit(
  limiter: RateLimiterMemory,
  key: string,
) {
  try {
    await limiter.consume(key);
  } catch (error) {
    if (error instanceof RateLimiterRes)
      throw new MembershipRejected(
        'limited',
        Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
      );
    throw error;
  }
}
type CodeAction = 'create' | 'list' | 'get' | 'disable';
export async function lockMembershipActor(
  database: SqliteTransaction,
  authorization: string,
  admin?: ManagementInput & { action: CodeAction },
) {
  const scoped = createTransactionAuth(database, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const read = () =>
    admin
      ? requireAdminSession(scoped, admin, { redemptionCode: [admin.action] })
      : requireAccountSession(scoped, authorization);
  const initial = await read();
  const [actor] = await lockManagementUsers(database, [initial.user.id]);
  if (!actor) throw new AccessRejected('unauthorized');
  const current = await read();
  if (
    actor.banned ||
    actor.id !== current.user.id ||
    actor.role !== current.user.role ||
    actor.email !== current.user.email ||
    (admin && actor.role !== 'super_admin')
  )
    throw new AccessRejected('forbidden');
  if (!actor.emailVerified) throw new MembershipRejected('unverified');
  const lockedSession = await lockCurrentSession(database, current);
  return { actor, lockedSession };
}
export async function assertMembershipActorUnchanged(
  database: SqliteTransaction,
  locked: Awaited<ReturnType<typeof lockMembershipActor>>,
) {
  const [actor] = await database
    .select()
    .from(user)
    .where(eq(user.id, locked.actor.id));
  const [current] = await database
    .select()
    .from(session)
    .where(eq(session.id, locked.lockedSession.id));
  if (
    JSON.stringify(actor) !== JSON.stringify(locked.actor) ||
    JSON.stringify(current) !== JSON.stringify(locked.lockedSession)
  )
    throw new Error('会员操作改变了账号或会话。');
  if (locked.lockedSession.expiresAt.getTime() <= Date.now())
    throw new AccessRejected('unauthorized');
}
