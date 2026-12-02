import { randomUUID } from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
} from 'drizzle-orm';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import {
  auditEvent,
  membershipPointGrant,
  redemptionCode,
} from '../../db/sqlite/schema';
import {
  assertMembershipActorUnchanged,
  codeCreationLimiter,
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
import {
  assertCodeRow,
  type CodeRow,
  codeHash,
  codeStatus,
  codeView,
  generateCode,
  redemptionInput,
  validMembershipDate,
} from './state';

const deadline = z.iso.datetime({ offset: true }).nullable().optional();
const common = {
  count: z.number().int().min(1).max(100).default(1),
  expiresAt: deadline,
};
const benefitInput = z.union([
  z
    .object({
      ...common,
      plan: z.enum(['pro', 'max']),
      durationDays: z.number().int().min(1).max(3650),
    })
    .strict(),
  z
    .object({
      ...common,
      plan: z.literal('lifetime'),
      giftPoints: z.number().int().min(1).max(1_000_000),
    })
    .strict(),
]);
export type CodeBenefit = {
  plan: 'pro' | 'max' | 'lifetime';
  durationDays?: number;
  giftPoints?: number;
  count?: number;
  expiresAt?: string | null;
};
export type CreatedCodes = {
  batchId: string;
  codes: Array<{ id: string; code: string }>;
};
export type RedemptionResult = MembershipProfile & {
  codeId: string;
  replayed: boolean;
};
const idInput = z.uuid().transform((value) => value.toLowerCase());
const codeFilters = z.object({
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().min(0).max(1_000_000),
  plan: z.enum(['pro', 'max', 'lifetime']).optional(),
  status: z.enum(['available', 'expired', 'disabled', 'redeemed']).optional(),
  batchId: idInput.optional(),
});
type CodePage = {
  codes: Array<ReturnType<typeof codeView>>;
  total: number;
  limit: number;
  offset: number;
};
async function requireCodeAccess(
  database: import('../../db/sqlite/client').SqliteTransaction,
  input: ManagementInput,
  action: 'create' | 'list' | 'get' | 'disable',
) {
  const scoped = createTransactionAuth(database, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, input, {
    redemptionCode: [action],
  });
  if (current.user.role !== 'super_admin')
    throw new AccessRejected('forbidden');
}
async function writeAudit(
  database: import('../../db/sqlite/client').SqliteTransaction,
  actorUserId: string,
  eventType: string,
  target: string,
) {
  const [event] = await database
    .insert(auditEvent)
    .values({ actorUserId, eventType, target, outcome: 'success' })
    .returning();
  if (
    !event ||
    event.actorUserId !== actorUserId ||
    event.eventType !== eventType ||
    event.target !== target ||
    event.outcome !== 'success'
  )
    throw new Error('会员成功审计未保存。');
}
export async function createRedemptionCodes(
  input: ManagementInput & { benefit: CodeBenefit },
  database: MembershipDatabase = db,
): Promise<MembershipResult<CreatedCodes>> {
  const parsed = benefitInput.safeParse(input.benefit);
  if (!parsed.success) return { status: 'invalid' };
  const benefit = parsed.data;
  const expiresAt = benefit.expiresAt ? new Date(benefit.expiresAt) : null;
  try {
    return await database.transaction(async (transaction) => {
      const locked = await lockMembershipActor(
        transaction,
        input.authorization,
        { ...input, action: 'create' },
      );
      if (
        expiresAt &&
        (!validMembershipDate(expiresAt) || expiresAt.getTime() <= Date.now())
      )
        throw new MembershipRejected('invalid');
      await consumeMembershipLimit(codeCreationLimiter, locked.actor.id);
      const now = new Date();
      const batchId = randomUUID();
      const codes = Array.from({ length: benefit.count }, () => ({
        id: randomUUID(),
        code: generateCode(),
      }));
      const values: CodeRow[] = codes.map(({ id, code }) => ({
        id,
        batchId,
        codeHash: codeHash(code),
        codeSuffix: code.slice(-4),
        plan: benefit.plan,
        durationDays: 'durationDays' in benefit ? benefit.durationDays : null,
        giftPoints: 'giftPoints' in benefit ? benefit.giftPoints : null,
        expiresAt,
        createdAt: now,
        createdByUserId: locked.actor.id,
        disabledAt: null,
        disabledByUserId: null,
        disableReason: null,
        redeemedAt: null,
        redeemedByUserId: null,
        redeemedExpiresAt: null,
      }));
      if (
        new Set(values.map((row) => row.codeHash)).size !== values.length ||
        new Set(values.map((row) => row.id)).size !== values.length
      )
        throw new Error('随机兑换码生成重复。');
      // 冲突时整批回滚；不把哈希唯一约束详情写进数据库失败日志。
      const saved = await transaction
        .insert(redemptionCode)
        .values(values)
        .onConflictDoNothing()
        .returning();
      if (
        saved.length !== values.length ||
        saved.some(
          (row) =>
            JSON.stringify(row) !==
            JSON.stringify(values.find((value) => value.id === row.id)),
        )
      )
        throw new Error('兑换码批次未完整保存。');
      await writeAudit(
        transaction,
        locked.actor.id,
        'redemption_codes.created',
        batchId,
      );
      await assertMembershipActorUnchanged(transaction, locked);
      if (expiresAt && expiresAt.getTime() <= Date.now())
        throw new MembershipRejected('invalid');
      return { status: 'ok' as const, data: { batchId, codes } };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
export async function listRedemptionCodes(
  input: ManagementInput & z.input<typeof codeFilters>,
  database: MembershipDatabase = db,
): Promise<MembershipResult<CodePage>> {
  const parsed = codeFilters.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  const filter = parsed.data;
  try {
    return await database.transaction(async (transaction) => {
      await requireCodeAccess(transaction, input, 'list');
      const now = new Date();
      const unredeemed = isNull(redemptionCode.redeemedAt);
      const enabled = isNull(redemptionCode.disabledAt);
      const state =
        filter.status === 'redeemed'
          ? isNotNull(redemptionCode.redeemedAt)
          : filter.status === 'disabled'
            ? and(unredeemed, isNotNull(redemptionCode.disabledAt))
            : filter.status === 'expired'
              ? and(unredeemed, enabled, lte(redemptionCode.expiresAt, now))
              : filter.status === 'available'
                ? and(
                    unredeemed,
                    enabled,
                    or(
                      isNull(redemptionCode.expiresAt),
                      gt(redemptionCode.expiresAt, now),
                    ),
                  )
                : undefined;
      const where = and(
        state,
        filter.plan ? eq(redemptionCode.plan, filter.plan) : undefined,
        filter.batchId ? eq(redemptionCode.batchId, filter.batchId) : undefined,
      );
      const rows = await transaction
        .select()
        .from(redemptionCode)
        .where(where)
        .orderBy(desc(redemptionCode.createdAt), asc(redemptionCode.id))
        .limit(filter.limit)
        .offset(filter.offset);
      const [total] = await transaction
        .select({ value: count() })
        .from(redemptionCode)
        .where(where);
      if (
        !total ||
        !Number.isSafeInteger(total.value) ||
        total.value < rows.length ||
        rows.length > filter.limit
      )
        throw new Error('兑换码分页查询结果异常。');
      const codes = rows.map((row) => {
        if (
          (filter.plan && row.plan !== filter.plan) ||
          (filter.batchId && row.batchId !== filter.batchId) ||
          (filter.status && codeStatus(row, now) !== filter.status)
        )
          throw new Error('兑换码查询结果超出筛选范围。');
        return codeView(row, now);
      });
      return {
        status: 'ok' as const,
        data: {
          codes,
          total: total.value,
          limit: filter.limit,
          offset: filter.offset,
        },
      };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
export async function getRedemptionCode(
  input: ManagementInput & { codeId: string },
  database: MembershipDatabase = db,
): Promise<MembershipResult<ReturnType<typeof codeView>>> {
  const parsed = idInput.safeParse(input.codeId);
  if (!parsed.success) return { status: 'invalid' };
  try {
    return await database.transaction(async (transaction) => {
      await requireCodeAccess(transaction, input, 'get');
      const [code] = await transaction
        .select()
        .from(redemptionCode)
        .where(eq(redemptionCode.id, parsed.data));
      if (!code) throw new MembershipRejected('code_missing');
      if (code.id !== parsed.data) throw new Error('兑换码详情查询目标不符。');
      return { status: 'ok' as const, data: codeView(code, new Date()) };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
export async function disableRedemptionCode(
  input: ManagementInput & { codeId: string; disabled: true; reason: string },
  database: MembershipDatabase = db,
): Promise<MembershipResult<{ id: string; disabled: true }>> {
  const parsed = z
    .object({
      codeId: idInput,
      disabled: z.literal(true),
      reason: z.string().max(500).trim().min(1),
    })
    .safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  try {
    return await database.transaction(async (transaction) => {
      const locked = await lockMembershipActor(
        transaction,
        input.authorization,
        { ...input, action: 'disable' },
      );
      const [code] = await transaction
        .select()
        .from(redemptionCode)
        .where(eq(redemptionCode.id, parsed.data.codeId));
      if (!code) throw new MembershipRejected('code_missing');
      assertCodeRow(code);
      if (code.redeemedAt) throw new MembershipRejected('already_redeemed');
      if (code.disabledAt) {
        await assertMembershipActorUnchanged(transaction, locked);
        return {
          status: 'ok' as const,
          data: { id: code.id, disabled: true as const },
        };
      }
      const changed = {
        ...code,
        disabledAt: new Date(),
        disabledByUserId: locked.actor.id,
        disableReason: parsed.data.reason,
      };
      const [saved] = await transaction
        .update(redemptionCode)
        .set({
          disabledAt: changed.disabledAt,
          disabledByUserId: changed.disabledByUserId,
          disableReason: changed.disableReason,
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
        throw new Error('兑换码停用未正确保存。');
      await writeAudit(
        transaction,
        locked.actor.id,
        'redemption_code.disabled',
        code.id,
      );
      await assertMembershipActorUnchanged(transaction, locked);
      return {
        status: 'ok' as const,
        data: { id: code.id, disabled: true as const },
      };
    });
  } catch (error) {
    return membershipFailure(error);
  }
}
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
      if (!code) throw new MembershipRejected('unavailable');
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
        if (code.plan === 'lifetime') {
          const [gift] = await transaction
            .select()
            .from(membershipPointGrant)
            .where(eq(membershipPointGrant.userId, locked.actor.id));
          // 买断重试只承认首次赠点的同一来源码，不能把另一张异常已用码当成幂等。
          if (
            !gift ||
            gift.codeId !== code.id ||
            gift.points !== code.giftPoints ||
            gift.createdAt.getTime() !== code.redeemedAt.getTime()
          )
            throw new Error('买断幂等核销与首次赠点来源不符。');
        }
        const existing = before.memberships.find(
          (item) => item.plan === code.plan,
        );
        if (
          !existing ||
          (code.plan === 'lifetime'
            ? !existing.active
            : !existing.expiresAt ||
              !code.redeemedExpiresAt ||
              Date.parse(existing.expiresAt) < code.redeemedExpiresAt.getTime())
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
      if (
        code.plan === 'lifetime' &&
        before.memberships.some(
          (item) => item.plan === 'lifetime' && item.active,
        )
      )
        throw new MembershipRejected('lifetime_owned');
      const previous = before.memberships.find(
        (item) => item.plan === code.plan,
      );
      const expiresAt =
        code.plan === 'lifetime'
          ? null
          : new Date(
              Math.max(
                now.getTime(),
                previous?.expiresAt ? Date.parse(previous.expiresAt) : 0,
              ) +
                (code.durationDays ?? 0) * 86_400_000,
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
      if (
        after.giftedPoints !==
        (code.plan === 'lifetime' ? code.giftPoints : before.giftedPoints)
      )
        throw new Error('核销赠点金额不符。');
      await writeAudit(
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
