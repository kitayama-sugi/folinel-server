import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  canViewUser,
  type ManagementInput,
  requireAccountSession,
  requireAdminSession,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import { aiSubscription, membership, user } from '../../db/sqlite/schema';
import {
  assertCodeRow,
  type CodeRow,
  validMembershipDate,
} from '../redemption-codes/state';
import {
  type MembershipDatabase,
  MembershipRejected,
  type MembershipResult,
  membershipFailure,
} from './access';

export type MembershipProfile = {
  userId: string;
  memberships: Array<{
    plan: 'pro' | 'pro_plus';
    active: boolean;
    expiresAt: string | null;
  }>;
};
export async function readMembershipProfile(
  database: import('../../db/sqlite/client').SqliteExecutor,
  userId: string,
  now = new Date(),
): Promise<MembershipProfile> {
  const rows = await database
    .select()
    .from(membership)
    .where(
      and(
        eq(membership.userId, userId),
        inArray(membership.plan, ['pro', 'pro_plus']),
      ),
    );
  for (const row of rows) {
    if (
      !['pro', 'pro_plus'].includes(row.plan) ||
      !validMembershipDate(row.createdAt) ||
      !validMembershipDate(row.updatedAt) ||
      row.updatedAt.getTime() < row.createdAt.getTime() ||
      !row.expiresAt ||
      !validMembershipDate(row.expiresAt)
    )
      throw new Error('会员记录结构异常。');
  }
  return {
    userId,
    memberships: (['pro', 'pro_plus'] as const).map((plan) => {
      const record = rows.find((row) => row.plan === plan);
      return {
        plan,
        active: (record?.expiresAt?.getTime() ?? 0) > now.getTime(),
        expiresAt: record?.expiresAt?.toISOString() ?? null,
      };
    }),
  };
}

export async function getOwnMemberships(
  input: { authorization: string },
  database: MembershipDatabase = db,
): Promise<MembershipResult<MembershipProfile>> {
  try {
    return await database.transaction(async (transaction) => {
      const scoped = createTransactionAuth(transaction, {
        readOnlySession: true,
        disableVerificationCleanup: true,
      });
      const current = await requireAccountSession(scoped, input.authorization);
      if (!current.user.emailVerified)
        throw new MembershipRejected('unverified');
      return {
        status: 'ok' as const,
        data: await readMembershipProfile(transaction, current.user.id),
      };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
export async function getAdminUserMemberships(
  input: ManagementInput & { targetUserId: string },
  database: MembershipDatabase = db,
): Promise<MembershipResult<MembershipProfile>> {
  if (!z.string().min(1).max(128).safeParse(input.targetUserId).success)
    return { status: 'invalid' };
  try {
    return await database.transaction(async (transaction) => {
      const scoped = createTransactionAuth(transaction, {
        readOnlySession: true,
        disableVerificationCleanup: true,
      });
      const current = await requireAdminSession(scoped, input, {
        membership: ['get'],
      });
      const [target] = await transaction
        .select({ id: user.id, role: user.role })
        .from(user)
        .where(eq(user.id, input.targetUserId));
      if (!target) throw new MembershipRejected('missing');
      if (!canViewUser(current.user.role, target.role))
        throw new AccessRejected('forbidden');
      return {
        status: 'ok' as const,
        data: await readMembershipProfile(transaction, target.id),
      };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}

// 调用方已在同一串行事务中复核身份并保存码的核销者。
export async function applyMembershipCode(
  database: import('../../db/sqlite/client').SqliteExecutor,
  userId: string,
  code: CodeRow,
  now: Date,
) {
  assertCodeRow(code);
  const [previous] = await database
    .select()
    .from(membership)
    .where(and(eq(membership.userId, userId), eq(membership.plan, code.plan)));
  const expiresAt = new Date(
    Math.max(now.getTime(), previous?.expiresAt?.getTime() ?? 0) +
      (code.durationDays ?? 0) * 86_400_000,
  );
  if (expiresAt && !validMembershipDate(expiresAt))
    throw new Error('会员期限超出可表示范围。');
  const [saved] = await database
    .insert(membership)
    .values({
      userId,
      plan: code.plan,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [membership.userId, membership.plan],
      set: { expiresAt, updatedAt: now },
    })
    .returning();
  if (
    !saved ||
    saved.userId !== userId ||
    saved.plan !== code.plan ||
    saved.expiresAt?.getTime() !== expiresAt?.getTime() ||
    saved.createdAt.getTime() !==
      (previous?.createdAt.getTime() ?? now.getTime()) ||
    saved.updatedAt.getTime() !== now.getTime()
  )
    throw new Error('会员权益未正确保存。');
  // 续费不重置月度锚点；过期后重开建立新的额度周期。
  if (
    code.plan === 'pro_plus' &&
    (!previous?.expiresAt || previous.expiresAt <= now)
  ) {
    await database
      .insert(aiSubscription)
      .values({ userId, anchorAt: now })
      .onConflictDoUpdate({
        target: aiSubscription.userId,
        set: { anchorAt: now },
      });
  }
  return expiresAt;
}
