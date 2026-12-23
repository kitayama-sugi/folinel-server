import { randomUUID } from 'node:crypto';
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
} from 'drizzle-orm';
import { z } from 'zod';
import {
  type ManagementInput,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import { redemptionCode } from '../../db/sqlite/schema';
import {
  assertMembershipActorUnchanged,
  codeCreationLimiter,
  consumeMembershipLimit,
  lockMembershipActor,
  type MembershipDatabase,
  MembershipRejected,
  type MembershipResult,
  membershipFailure,
} from '../memberships/access';
import { writeRedemptionAudit } from './audit';
import {
  assertCodeRow,
  type CodeRow,
  codeHash,
  codeStatus,
  codeView,
  generateCode,
  validMembershipDate,
} from './state';

const deadline = z.iso.datetime({ offset: true }).nullable().optional();
const common = {
  count: z.number().int().min(1).max(100).default(1),
  expiresAt: deadline,
};
const benefitInput = z
  .object({
    ...common,
    plan: z.enum(['pro', 'pro_plus']),
    durationDays: z.number().int().min(1).max(3650),
  })
  .strict();

export type CodeBenefit = {
  plan: 'pro' | 'pro_plus';
  durationDays: number;
  count?: number;
  expiresAt?: string | null;
};

export type CreatedCodes = {
  batchId: string;
  codes: Array<{ id: string; code: string }>;
};

const idInput = z.uuid().transform((value) => value.toLowerCase());
const codeFilters = z.object({
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().min(0).max(1_000_000),
  plan: z.enum(['pro', 'pro_plus']).optional(),
  status: z.enum(['available', 'expired', 'disabled', 'redeemed']).optional(),
  batchId: idInput.optional(),
});

type CodePage = {
  codes: Array<ReturnType<typeof codeView>>;
  total: number;
  limit: number;
  offset: number;
};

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
        durationDays: benefit.durationDays,
        giftPoints: null,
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
      await writeRedemptionAudit(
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
      await requireSuperAdminPermission(transaction, input, {
        redemptionCode: ['list'],
      });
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
        filter.plan
          ? eq(redemptionCode.plan, filter.plan)
          : inArray(redemptionCode.plan, ['pro', 'pro_plus']),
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
      await requireSuperAdminPermission(transaction, input, {
        redemptionCode: ['get'],
      });
      const [code] = await transaction
        .select()
        .from(redemptionCode)
        .where(eq(redemptionCode.id, parsed.data));
      if (!code || !['pro', 'pro_plus'].includes(code.plan))
        throw new MembershipRejected('code_missing');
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
      if (!code || !['pro', 'pro_plus'].includes(code.plan))
        throw new MembershipRejected('code_missing');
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
      await writeRedemptionAudit(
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
