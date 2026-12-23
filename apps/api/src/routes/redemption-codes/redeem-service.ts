import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../../db/sqlite/runtime';
import { redemptionCode } from '../../db/sqlite/schema';
import {
  assertMembershipActorUnchanged,
  consumeMembershipLimit,
  lockMembershipActor,
  type MembershipDatabase,
  MembershipRejected,
  type MembershipResult,
  membershipFailure,
  redemptionLimiter,
} from '../memberships/access';
import {
  applyMembershipCode,
  type MembershipProfile,
  readMembershipProfile,
} from '../memberships/service';
import { writeRedemptionAudit } from './audit';
import {
  assertCodeRow,
  codeHash,
  codeStatus,
  redemptionInput,
  validMembershipDate,
} from './state';

export type RedemptionResult = MembershipProfile & {
  codeId: string;
  replayed: boolean;
};

export async function redeemMembershipCode(
  input: { authorization: string; code: string },
  database: MembershipDatabase = db,
): Promise<MembershipResult<RedemptionResult>> {
  const parsed = redemptionInput.safeParse(input.code);
  if (!parsed.success) return { status: 'invalid' };
  const hash = codeHash(parsed.data);
  try {
    return await database.transaction(async (transaction) => {
      const locked = await lockMembershipActor(
        transaction,
        input.authorization,
      );
      await consumeMembershipLimit(redemptionLimiter, locked.actor.id);
      const [code] = await transaction
        .select()
        .from(redemptionCode)
        .where(eq(redemptionCode.codeHash, hash));
      if (!code || !['pro', 'pro_plus'].includes(code.plan))
        throw new MembershipRejected('unavailable');
      assertCodeRow(code);
      if (code.codeHash !== hash || code.codeSuffix !== parsed.data.slice(-4))
        throw new Error('兑换码查找与秘密指纹不符。');
      const now = new Date();
      const before = await readMembershipProfile(
        transaction,
        locked.actor.id,
        now,
      );
      if (code.redeemedAt) {
        if (code.redeemedByUserId !== locked.actor.id)
          throw new MembershipRejected('unavailable');
        const existing = before.memberships.find(
          (item) => item.plan === code.plan,
        );
        if (
          !existing?.expiresAt ||
          !code.redeemedExpiresAt ||
          Date.parse(existing.expiresAt) < code.redeemedExpiresAt.getTime()
        )
          throw new Error('本人核销结果与当前会员记录不符。');
        await assertMembershipActorUnchanged(transaction, locked);
        return {
          status: 'ok' as const,
          data: { ...before, codeId: code.id, replayed: true },
        };
      }
      if (codeStatus(code, now) !== 'available')
        throw new MembershipRejected('unavailable');
      const previous = before.memberships.find(
        (item) => item.plan === code.plan,
      );
      const expiresAt = new Date(
        Math.max(
          now.getTime(),
          previous?.expiresAt ? Date.parse(previous.expiresAt) : 0,
        ) +
          code.durationDays * 86_400_000,
      );
      if (expiresAt && !validMembershipDate(expiresAt))
        throw new Error('会员叠加期限超出范围。');
      const changed = {
        ...code,
        redeemedAt: now,
        redeemedByUserId: locked.actor.id,
        redeemedExpiresAt: expiresAt,
      };
      const [saved] = await transaction
        .update(redemptionCode)
        .set({
          redeemedAt: now,
          redeemedByUserId: locked.actor.id,
          redeemedExpiresAt: expiresAt,
        })
        .where(
          and(
            eq(redemptionCode.id, code.id),
            isNull(redemptionCode.redeemedAt),
            isNull(redemptionCode.disabledAt),
          ),
        )
        .returning();
      if (JSON.stringify(saved) !== JSON.stringify(changed))
        throw new Error('兑换码核销未正确保存。');
      const applied = await applyMembershipCode(
        transaction,
        locked.actor.id,
        code,
        now,
      );
      if (applied?.getTime() !== expiresAt?.getTime())
        throw new Error('会员与核销时长不符。');
      const after = await readMembershipProfile(
        transaction,
        locked.actor.id,
        now,
      );
      for (const item of after.memberships) {
        const original = before.memberships.find(
          (row) => row.plan === item.plan,
        );
        if (
          item.expiresAt !==
            (item.plan === code.plan
              ? (expiresAt?.toISOString() ?? null)
              : original?.expiresAt) ||
          item.active !== (item.plan === code.plan ? true : original?.active)
        )
          throw new Error('核销改变了非目标会员。');
      }
      await writeRedemptionAudit(
        transaction,
        locked.actor.id,
        'membership.redeemed',
        code.id,
      );
      const currentProfile = await readMembershipProfile(
        transaction,
        locked.actor.id,
      );
      // 最终过期复查之后不再读取业务数据，避免慢读取跨过期仍提交。
      await assertMembershipActorUnchanged(transaction, locked);
      if (code.expiresAt && code.expiresAt.getTime() <= Date.now())
        throw new MembershipRejected('unavailable');
      return {
        status: 'ok' as const,
        data: {
          ...currentProfile,
          codeId: code.id,
          replayed: false,
        },
      };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
