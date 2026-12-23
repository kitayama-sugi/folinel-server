import { createHash } from 'node:crypto';
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { type Database, db } from '../../db/sqlite/runtime';
import {
  aiLedger,
  aiPeriod,
  aiRequest,
  aiSettings,
  aiSubscription,
  membership,
} from '../../db/sqlite/schema';
import {
  assertMembershipActorUnchanged,
  lockMembershipActor,
} from '../memberships/access';
import {
  type AiPricing,
  AiRejected,
  countAiCharacters,
  monthlyPeriod,
  readAiPricing,
} from './policy';

type Options = { database?: Database; now?: Date };
// 本人鉴权、额度写入和结束复核共用同一事务。
export async function withAiOwner<T>(
  authorization: string,
  options: Options,
  work: (
    tx: SqliteTransaction,
    locked: Awaited<ReturnType<typeof lockMembershipActor>>,
  ) => Promise<T>,
) {
  return (options.database ?? db).transaction(async (tx) => {
    const locked = await lockMembershipActor(tx, authorization);
    const result = await work(tx, locked);
    await assertMembershipActorUnchanged(tx, locked);
    return result;
  });
}
export async function readEntitlement(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
) {
  const [member] = await tx
    .select()
    .from(membership)
    .where(and(eq(membership.userId, userId), eq(membership.plan, 'pro_plus')));
  return {
    eligible: Boolean(member?.expiresAt && member.expiresAt > now),
    membershipExpiresAt: member?.expiresAt?.toISOString() ?? null,
  };
}
export async function ensurePeriod(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
  pricing: AiPricing,
) {
  const [subscription] = await tx
    .select()
    .from(aiSubscription)
    .where(eq(aiSubscription.userId, userId));
  if (!subscription) throw new Error('AI 会员缺少周期锚点。');
  const window = monthlyPeriod(subscription.anchorAt, now);
  await tx
    .insert(aiPeriod)
    .values({
      userId,
      anchorAt: subscription.anchorAt,
      ...window,
      grantedUnits: pricing.monthlyUnits,
    })
    .onConflictDoNothing();
  const [period] = await tx
    .select()
    .from(aiPeriod)
    .where(
      and(
        eq(aiPeriod.userId, userId),
        eq(aiPeriod.anchorAt, subscription.anchorAt),
        eq(aiPeriod.startsAt, window.startsAt),
      ),
    );
  if (!period) throw new Error('AI 月度额度未保存。');
  return period;
}
export async function currentPricing(tx: SqliteTransaction) {
  const [settings] = await tx.select().from(aiSettings);
  return readAiPricing(process.env, settings);
}
export async function getOwnAiPoints(
  authorization: string,
  options: Options = {},
) {
  return withAiOwner(authorization, options, async (tx, locked) => {
    const now = options.now ?? new Date();
    const entitlement = await readEntitlement(tx, locked.actor.id, now);
    const pricing = await currentPricing(tx);
    const period = entitlement.eligible
      ? await ensurePeriod(tx, locked.actor.id, now, pricing)
      : null;
    return {
      ...entitlement,
      unitScale: 1000 as const,
      pricing: {
        version: pricing.version,
        inputUnitsPerCharacter: pricing.inputRate,
        outputUnitsPerCharacter: pricing.outputRate,
      },
      period: period
        ? {
            id: period.id,
            startsAt: period.startsAt.toISOString(),
            endsAt: period.endsAt.toISOString(),
            grantedUnits: period.grantedUnits,
            reservedUnits: period.reservedUnits,
            spentUnits: period.spentUnits,
            availableUnits:
              period.grantedUnits - period.reservedUnits - period.spentUnits,
          }
        : null,
    };
  });
}
const reservationInput = z
  .object({
    requestId: z.uuid().transform((value) => value.toLowerCase()),
    inputText: z.string().max(4_000_000),
    maxOutputCharacters: z.number().int().min(1).max(100_000),
  })
  .strict();
// 仅供服务端生成流程调用；inputText 必须是实际发送的用户内容及历史，不含平台提示词。
export async function reserveAiPoints(
  authorization: string,
  input: z.infer<typeof reservationInput>,
  options: Options = {},
) {
  return withAiOwner(authorization, options, async (tx, locked) =>
    reserveInTransaction(tx, locked.actor.id, input, options.now ?? new Date()),
  );
}
export async function reserveInTransaction(
  tx: SqliteTransaction,
  userId: string,
  input: z.infer<typeof reservationInput>,
  now: Date,
  pricingOverride?: AiPricing,
) {
  const parsed = reservationInput.safeParse(input);
  if (!parsed.success) throw new AiRejected('invalid');
  const value = parsed.data;
  const inputCharacters = countAiCharacters(value.inputText);
  if (inputCharacters < 1 || inputCharacters > 1_000_000)
    throw new AiRejected('invalid');
  const digest = createHash('sha256')
    .update(JSON.stringify([value.inputText, value.maxOutputCharacters]))
    .digest('hex');
  const [existing] = await tx
    .select()
    .from(aiRequest)
    .where(
      and(
        eq(aiRequest.userId, userId),
        eq(aiRequest.requestId, value.requestId),
      ),
    );
  if (existing) {
    if (existing.digest !== digest) throw new AiRejected('conflict');
    return { request: existing, replayed: true };
  }
  if (!(await readEntitlement(tx, userId, now)).eligible)
    throw new AiRejected('membership_required');
  const pricing = pricingOverride ?? (await currentPricing(tx));
  const period = await ensurePeriod(tx, userId, now, pricing);
  const inputUnits = inputCharacters * pricing.inputRate;
  const available =
    period.grantedUnits - period.reservedUnits - period.spentUnits;
  const outputLimit = Math.min(
    value.maxOutputCharacters,
    Math.floor((available - inputUnits) / pricing.outputRate),
  );
  if (outputLimit < 1) throw new AiRejected('insufficient');
  const reservedUnits = inputUnits + outputLimit * pricing.outputRate;
  const [changed] = await tx
    .update(aiPeriod)
    .set({ reservedUnits: sql`${aiPeriod.reservedUnits} + ${reservedUnits}` })
    .where(
      and(
        eq(aiPeriod.id, period.id),
        gte(
          sql`${aiPeriod.grantedUnits} - ${aiPeriod.reservedUnits} - ${aiPeriod.spentUnits}`,
          reservedUnits,
        ),
      ),
    )
    .returning();
  if (!changed) throw new AiRejected('insufficient');
  const [request] = await tx
    .insert(aiRequest)
    .values({
      userId,
      requestId: value.requestId,
      digest,
      periodId: period.id,
      state: 'reserved',
      inputCharacters,
      outputLimit,
      inputRate: pricing.inputRate,
      outputRate: pricing.outputRate,
      priceVersion: pricing.version,
      reservedUnits,
      createdAt: now,
    })
    .returning();
  if (!request) throw new Error('AI 预留请求未保存。');
  await tx.insert(aiLedger).values({
    userId,
    periodId: period.id,
    requestId: request.id,
    phase: 'reserve',
    reservedDelta: reservedUnits,
    spentDelta: 0,
    createdAt: now,
  });
  return { request, replayed: false };
}
const completionInput = z
  .object({
    userId: z.string().min(1).max(128),
    id: z.uuid(),
    outcome: z.enum(['completed', 'cancelled', 'failed']),
    outputText: z.string().max(400_000),
  })
  .strict();
// 服务端终态回调：不要求原会话／会员仍有效，始终归还到原周期。绝不暴露为客户端接口。
export async function finishAiRequest(
  input: z.infer<typeof completionInput>,
  options: Options = {},
) {
  const parsed = completionInput.safeParse(input);
  if (!parsed.success) throw new AiRejected('invalid');
  const value = parsed.data;
  const outputCharacters = countAiCharacters(value.outputText);
  return (options.database ?? db).transaction(async (tx) => {
    const where = and(
      eq(aiRequest.id, value.id),
      eq(aiRequest.userId, value.userId),
    );
    const [request] = await tx.select().from(aiRequest).where(where);
    if (!request) throw new AiRejected('missing');
    if (
      outputCharacters > request.outputLimit ||
      (value.outcome === 'completed' && outputCharacters === 0)
    )
      throw new AiRejected('invalid');
    if (request.state !== 'reserved') {
      if (
        request.outcome !== value.outcome ||
        request.outputCharacters !== outputCharacters
      )
        throw new AiRejected('conflict');
      const [balance] = await tx
        .select()
        .from(aiPeriod)
        .where(eq(aiPeriod.id, request.periodId));
      if (!balance) throw new Error('AI 额度周期不存在。');
      return {
        ...request,
        remainingUnits:
          balance.grantedUnits - balance.spentUnits - balance.reservedUnits,
      };
    }
    const now = options.now ?? new Date();
    const released =
      value.outcome === 'failed' ||
      (value.outcome === 'cancelled' && outputCharacters === 0);
    const chargedUnits = released
      ? 0
      : request.inputCharacters * request.inputRate +
        outputCharacters * request.outputRate;
    const [period] = await tx
      .update(aiPeriod)
      .set({
        reservedUnits: sql`${aiPeriod.reservedUnits} - ${request.reservedUnits}`,
        spentUnits: sql`${aiPeriod.spentUnits} + ${chargedUnits}`,
      })
      .where(
        and(
          eq(aiPeriod.id, request.periodId),
          eq(aiPeriod.userId, request.userId),
          gte(aiPeriod.reservedUnits, request.reservedUnits),
        ),
      )
      .returning();
    if (!period) throw new Error('AI 结算额度不一致。');
    const [saved] = await tx
      .update(aiRequest)
      .set({
        state: released ? 'released' : 'settled',
        chargedUnits,
        outputCharacters,
        outcome: value.outcome,
        finishedAt: now,
      })
      .where(and(where, eq(aiRequest.state, 'reserved')))
      .returning();
    if (!saved) throw new Error('AI 结算请求未保存。');
    await tx.insert(aiLedger).values({
      userId: request.userId,
      periodId: request.periodId,
      requestId: request.id,
      phase: 'finish',
      reservedDelta: -request.reservedUnits,
      spentDelta: chargedUnits,
      createdAt: now,
    });
    return {
      ...saved,
      remainingUnits:
        period.grantedUnits - period.spentUnits - period.reservedUnits,
    };
  });
}

// 生成总时限 180 秒，额外留出结算时间；复用终态事务确保原周期与流水一致。
export async function releaseExpiredChats(database: Database, now: Date) {
  const rows = await database.transaction((tx) =>
    tx
      .select({ id: aiRequest.id, userId: aiRequest.userId })
      .from(aiRequest)
      .where(
        and(
          eq(aiRequest.state, 'reserved'),
          lte(aiRequest.createdAt, new Date(now.getTime() - 300000)),
        ),
      )
      .limit(100),
  );
  for (const row of rows) {
    try {
      await finishAiRequest(
        { ...row, outputText: '', outcome: 'failed' },
        { database, now },
      );
    } catch (error) {
      if (!(error instanceof AiRejected && error.reason === 'conflict'))
        throw error;
    }
  }
}
