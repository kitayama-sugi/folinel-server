import { and, eq } from 'drizzle-orm';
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
import {
  membership,
  membershipPlans,
  membershipPointGrant,
  redemptionCode,
  user,
} from '../../db/sqlite/schema';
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
    plan: 'pro' | 'max' | 'lifetime';
    active: boolean;
    expiresAt: string | null;
  }>;
  giftedPoints: number;
};
export async function readMembershipProfile(
  database: import('../../db/sqlite/client').SqliteExecutor,
  userId: string,
  now = new Date(),
): Promise<MembershipProfile> {
  const rows = await database
    .select()
    .from(membership)
    .where(eq(membership.userId, userId));
  for (const row of rows) {
    if (
      !membershipPlans.includes(row.plan) ||
      !validMembershipDate(row.createdAt) ||
      !validMembershipDate(row.updatedAt) ||
      row.updatedAt.getTime() < row.createdAt.getTime() ||
      (row.plan === 'lifetime'
        ? row.expiresAt !== null
        : !row.expiresAt || !validMembershipDate(row.expiresAt))
    )
      throw new Error('会员记录结构异常。');
  }
  const grants = await database
    .select()
    .from(membershipPointGrant)
    .where(eq(membershipPointGrant.userId, userId));
  const lifetime = rows.find((row) => row.plan === 'lifetime');
  if (grants.length > 1 || Boolean(lifetime) !== Boolean(grants[0]))
    throw new Error('永久会员与一次赠点记录不符。');
  const gift = grants[0];
  if (gift) {
    const [source] = await database
      .select()
      .from(redemptionCode)
      .where(eq(redemptionCode.id, gift.codeId));
    if (!source) throw new Error('买断赠点来源不存在。');
    assertCodeRow(source);
    if (
      source.plan !== 'lifetime' ||
      source.redeemedByUserId !== userId ||
      source.giftPoints !== gift.points ||
      !source.redeemedAt ||
      !validMembershipDate(gift.createdAt) ||
      gift.createdAt.getTime() !== source.redeemedAt.getTime() ||
      gift.points < 1 ||
      gift.points > 1_000_000
    )
      throw new Error('买断赠点与核销来源不符。');
  }
  return {
    userId,
    memberships: membershipPlans.map((plan) => {
      const record = rows.find((row) => row.plan === plan);
      return {
        plan,
        active: Boolean(
          record &&
            (plan === 'lifetime' ||
              (record.expiresAt?.getTime() ?? 0) > now.getTime()),
        ),
        expiresAt: record?.expiresAt?.toISOString() ?? null,
      };
    }),
    giftedPoints: gift?.points ?? 0,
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

// 调用方持有本人行锁和码锁，并已在同一事务写入码的核销者；不提供独立赠点接口。
export async function applyMembershipCode(
  database: import('../../db/sqlite/client').SqliteExecutor,
  userId: string,
  code: CodeRow,
  now: Date,
) {
  const [previous] = await database
    .select()
    .from(membership)
    .where(and(eq(membership.userId, userId), eq(membership.plan, code.plan)));
  if (code.plan === 'lifetime' && previous)
    throw new MembershipRejected('lifetime_owned');
  const expiresAt =
    code.plan === 'lifetime'
      ? null
      : new Date(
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
  if (code.plan === 'lifetime') {
    if (!code.giftPoints) throw new Error('买断赠点缺失。');
    const [gift] = await database
      .insert(membershipPointGrant)
      .values({
        userId,
        codeId: code.id,
        points: code.giftPoints,
        createdAt: now,
      })
      .returning();
    if (
      !gift ||
      gift.userId !== userId ||
      gift.codeId !== code.id ||
      gift.points !== code.giftPoints ||
      gift.createdAt.getTime() !== now.getTime()
    )
      throw new Error('买断赠点未正确保存。');
  }
  return expiresAt;
}
