import { and, eq, gt, lt, lte, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import type { Database } from '../../db/sqlite/runtime';
import {
  aiGiftPeriod,
  aiSubscription,
  aiWallet,
  aiWalletLedger,
  aiWalletRequest,
  membership,
} from '../../db/sqlite/schema';

export type WalletErrorCode =
  | 'AI_NOT_CONFIGURED'
  | 'PRO_PLUS_REQUIRED'
  | 'INSUFFICIENT_BALANCE'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_WALLET_INPUT'
  | 'REQUEST_NOT_FOUND'
  | 'REQUEST_STATE_CONFLICT'
  | 'WALLET_INTERNAL_ERROR';

export class WalletServiceError extends Error {
  constructor(
    readonly code: WalletErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WalletServiceError';
  }
}

export type WalletConfig = { monthlyGiftUnits: number };
export function walletConfig(): WalletConfig {
  const raw = process.env.AI_MONTHLY_GIFT_UNITS;
  const monthlyGiftUnits = raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : 0;
  assertConfig({ monthlyGiftUnits });
  return { monthlyGiftUnits };
}
type Category = 'generation' | 'embedding_index' | 'embedding_query';
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n: number) => Number.isSafeInteger(n) && n >= 0;
function assertConfig(config: WalletConfig) {
  if (!positive(config.monthlyGiftUnits))
    throw new WalletServiceError('AI_NOT_CONFIGURED', 'AI 月赠点配置无效。');
}

// 以会员开通时间为锚点，按上海月历逐月推进；月底日期在短月钳制。
export function giftCycle(anchor: Date, now: Date) {
  const offset = 8 * 60 * 60 * 1000;
  if (
    !Number.isFinite(anchor.getTime()) ||
    !Number.isFinite(now.getTime()) ||
    now < anchor
  )
    throw new WalletServiceError(
      'WALLET_INTERNAL_ERROR',
      'AI 赠点周期时间异常。',
    );
  const a = new Date(anchor.getTime() + offset);
  const n = new Date(now.getTime() + offset);
  let month =
    (n.getUTCFullYear() - a.getUTCFullYear()) * 12 +
    n.getUTCMonth() -
    a.getUTCMonth();
  const boundary = (index: number) => {
    const date = new Date(a);
    date.setUTCDate(1);
    date.setUTCMonth(a.getUTCMonth() + index);
    const last = new Date(date);
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(0);
    date.setUTCDate(Math.min(a.getUTCDate(), last.getUTCDate()));
    return new Date(date.getTime() - offset);
  };
  if (boundary(month) > now) month--;
  return { startsAt: boundary(month), endsAt: boundary(month + 1) };
}

export async function walletEligibility(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
) {
  const [plan] = await tx
    .select()
    .from(membership)
    .where(and(eq(membership.userId, userId), eq(membership.plan, 'pro_plus')));
  return Boolean(plan?.expiresAt && plan.expiresAt > now);
}
async function ensureWallet(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
  config: WalletConfig,
) {
  assertConfig(config);
  const [plan] = await tx
    .select()
    .from(membership)
    .where(and(eq(membership.userId, userId), eq(membership.plan, 'pro_plus')));
  if (!plan?.expiresAt || plan.expiresAt <= now)
    throw new WalletServiceError('PRO_PLUS_REQUIRED', 'Pro+ 会员资格不足。');
  const [subscription] = await tx
    .select()
    .from(aiSubscription)
    .where(eq(aiSubscription.userId, userId));
  const cycle = giftCycle(subscription?.anchorAt ?? plan.createdAt, now);
  await tx.insert(aiWallet).values({ userId }).onConflictDoNothing();
  const previous = and(
    eq(aiGiftPeriod.userId, userId),
    lt(aiGiftPeriod.startsAt, cycle.startsAt),
  );
  await tx
    .update(aiGiftPeriod)
    .set({ endsAt: cycle.startsAt })
    .where(and(previous, gt(aiGiftPeriod.endsAt, cycle.startsAt)));
  const stalePeriods = await tx
    .update(aiGiftPeriod)
    .set({ remainingUnits: 0 })
    .where(
      and(
        eq(aiGiftPeriod.userId, userId),
        lte(aiGiftPeriod.endsAt, cycle.startsAt),
        gt(aiGiftPeriod.remainingUnits, 0),
      ),
    )
    .returning({ id: aiGiftPeriod.id });
  const [inserted] = await tx
    .insert(aiGiftPeriod)
    .values({
      userId,
      ...cycle,
      grantedUnits: config.monthlyGiftUnits,
      remainingUnits: config.monthlyGiftUnits,
    })
    .onConflictDoNothing()
    .returning();
  const [period] = await tx
    .select()
    .from(aiGiftPeriod)
    .where(
      and(
        eq(aiGiftPeriod.userId, userId),
        eq(aiGiftPeriod.startsAt, cycle.startsAt),
      ),
    );
  if (!period)
    throw new WalletServiceError(
      'WALLET_INTERNAL_ERROR',
      'AI 月赠点周期创建失败。',
    );
  if (inserted || stalePeriods.length)
    await tx
      .update(aiWallet)
      .set({
        giftUnits: sql`${aiWallet.reservedGiftUnits} + ${period.remainingUnits}`,
        updatedAt: now,
      })
      .where(eq(aiWallet.userId, userId));
  if (inserted)
    await tx.insert(aiWalletLedger).values({
      userId,
      idempotencyKey: `cycle:${period.id}`,
      entryType: 'gift_grant',
      giftDelta: period.grantedUnits,
      category: 'grant',
      createdAt: now,
    });
  return period;
}
export async function readWallet(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
  config: WalletConfig,
) {
  const eligible = await walletEligibility(tx, userId, now);
  const [wallet] = await tx
    .select()
    .from(aiWallet)
    .where(eq(aiWallet.userId, userId));
  if (!eligible)
    return {
      eligible,
      giftUnits: 0,
      purchasedUnits: wallet?.purchasedUnits ?? 0,
      reservedGiftUnits: wallet?.reservedGiftUnits ?? 0,
      reservedPurchasedUnits: wallet?.reservedPurchasedUnits ?? 0,
    };
  const period = await ensureWallet(tx, userId, now, config);
  const [current] = await tx
    .select()
    .from(aiWallet)
    .where(eq(aiWallet.userId, userId));
  if (!current)
    throw new WalletServiceError('WALLET_INTERNAL_ERROR', 'AI 钱包不存在。');
  return {
    eligible,
    giftUnits: period.remainingUnits,
    purchasedUnits: current.purchasedUnits,
    reservedGiftUnits: current.reservedGiftUnits,
    reservedPurchasedUnits: current.reservedPurchasedUnits,
    period: {
      startsAt: period.startsAt,
      endsAt: period.endsAt,
      grantedUnits: period.grantedUnits,
      remainingUnits: period.remainingUnits,
    },
  };
}

export async function grantPurchaseInTransaction(
  tx: SqliteTransaction,
  userId: string,
  units: number,
  key: string,
  now = new Date(),
) {
  if (!positive(units) || !key || key.length > 128)
    throw new WalletServiceError(
      'INVALID_WALLET_INPUT',
      '购买点入账参数无效。',
    );
  const [existing] = await tx
    .select()
    .from(aiWalletLedger)
    .where(
      and(
        eq(aiWalletLedger.userId, userId),
        eq(aiWalletLedger.idempotencyKey, key),
      ),
    );
  if (existing) {
    if (
      existing.entryType !== 'purchase_grant' ||
      existing.purchasedDelta !== units
    )
      throw new WalletServiceError(
        'IDEMPOTENCY_CONFLICT',
        '购买点幂等键内容冲突。',
      );
    return existing;
  }
  await tx.insert(aiWallet).values({ userId }).onConflictDoNothing();
  await tx
    .update(aiWallet)
    .set({
      purchasedUnits: sql`${aiWallet.purchasedUnits} + ${units}`,
      updatedAt: now,
    })
    .where(eq(aiWallet.userId, userId));
  const [entry] = await tx
    .insert(aiWalletLedger)
    .values({
      userId,
      idempotencyKey: key,
      entryType: 'purchase_grant',
      purchasedDelta: units,
      category: 'grant',
      createdAt: now,
    })
    .returning();
  if (!entry)
    throw new WalletServiceError(
      'WALLET_INTERNAL_ERROR',
      'AI 购买点流水写入失败。',
    );
  return entry;
}

export async function reserveWalletInTransaction(
  tx: SqliteTransaction,
  input: {
    userId: string;
    idempotencyKey: string;
    inputUnits: number;
    outputLimitUnits: number;
    category: Category;
  },
  now: Date,
  config: WalletConfig,
) {
  const {
    userId,
    idempotencyKey: key,
    inputUnits,
    outputLimitUnits,
    category,
  } = input;
  if (
    !key ||
    key.length > 128 ||
    !nonnegative(inputUnits) ||
    !nonnegative(outputLimitUnits) ||
    !Number.isSafeInteger(inputUnits + outputLimitUnits) ||
    inputUnits + outputLimitUnits < 1
  )
    throw new WalletServiceError('INVALID_WALLET_INPUT', '预留参数无效。');
  const [existing] = await tx
    .select()
    .from(aiWalletRequest)
    .where(
      and(
        eq(aiWalletRequest.userId, userId),
        eq(aiWalletRequest.idempotencyKey, key),
      ),
    );
  if (existing) {
    if (
      existing.inputUnits !== inputUnits ||
      existing.outputLimitUnits !== outputLimitUnits ||
      existing.category !== category
    )
      throw new WalletServiceError('IDEMPOTENCY_CONFLICT', '幂等键内容冲突。');
    return { request: existing, replayed: true };
  }
  const period = await ensureWallet(tx, userId, now, config);
  const [wallet] = await tx
    .select()
    .from(aiWallet)
    .where(eq(aiWallet.userId, userId));
  if (!wallet)
    throw new WalletServiceError('WALLET_INTERNAL_ERROR', 'AI 钱包不存在。');
  const total = inputUnits + outputLimitUnits;
  const purchasedAvailable =
    wallet.purchasedUnits - wallet.reservedPurchasedUnits;
  if (period.remainingUnits + purchasedAvailable < total)
    throw new WalletServiceError('INSUFFICIENT_BALANCE', 'AI 点数余额不足。');
  const reservedGiftUnits = Math.min(period.remainingUnits, total);
  const reservedPurchasedUnits = total - reservedGiftUnits;
  const [request] = await tx
    .insert(aiWalletRequest)
    .values({
      userId,
      idempotencyKey: key,
      inputUnits,
      outputLimitUnits,
      reservedGiftUnits,
      reservedPurchasedUnits,
      category,
      createdAt: now,
    })
    .returning();
  if (!request)
    throw new WalletServiceError('WALLET_INTERNAL_ERROR', 'AI 预留写入失败。');
  await tx
    .update(aiGiftPeriod)
    .set({
      remainingUnits: sql`${aiGiftPeriod.remainingUnits} - ${reservedGiftUnits}`,
    })
    .where(eq(aiGiftPeriod.id, period.id));
  await tx
    .update(aiWallet)
    .set({
      reservedGiftUnits: sql`${aiWallet.reservedGiftUnits} + ${reservedGiftUnits}`,
      reservedPurchasedUnits: sql`${aiWallet.reservedPurchasedUnits} + ${reservedPurchasedUnits}`,
      updatedAt: now,
    })
    .where(eq(aiWallet.userId, userId));
  if (reservedGiftUnits || reservedPurchasedUnits)
    await tx.insert(aiWalletLedger).values({
      userId,
      requestId: request.id,
      idempotencyKey: `reserve:${key}`,
      entryType: 'reserve',
      giftDelta: -reservedGiftUnits,
      purchasedDelta: -reservedPurchasedUnits,
      category,
      createdAt: now,
    });
  return { request, replayed: false };
}
export async function finishWalletRequestInTransaction(
  tx: SqliteTransaction,
  userId: string,
  key: string,
  outcome: 'settle' | 'release',
  actualOutputUnits: number,
  now: Date,
  actualInputUnits?: number,
) {
  if (!nonnegative(actualOutputUnits))
    throw new WalletServiceError('INVALID_WALLET_INPUT', '实际用量无效。');
  const [request] = await tx
    .select()
    .from(aiWalletRequest)
    .where(
      and(
        eq(aiWalletRequest.userId, userId),
        eq(aiWalletRequest.idempotencyKey, key),
      ),
    );
  if (!request)
    throw new WalletServiceError('REQUEST_NOT_FOUND', 'AI 钱包请求不存在。');
  const target = outcome === 'settle' ? 'settled' : 'released';
  if (request.state !== 'reserved') {
    if (request.state === target) return request;
    throw new WalletServiceError(
      'REQUEST_STATE_CONFLICT',
      'AI 钱包请求已按另一结果结束。',
    );
  }
  const inputUnits = actualInputUnits ?? request.inputUnits;
  if (!nonnegative(inputUnits) || inputUnits > request.inputUnits)
    throw new WalletServiceError(
      'INVALID_WALLET_INPUT',
      '实际输入超过预留额度。',
    );
  const charge =
    outcome === 'release'
      ? 0
      : inputUnits + Math.min(actualOutputUnits, request.outputLimitUnits);
  if (charge > request.reservedGiftUnits + request.reservedPurchasedUnits)
    throw new WalletServiceError(
      'INVALID_WALLET_INPUT',
      '结算用量超过预留额度。',
    );
  const chargedGiftUnits = Math.min(request.reservedGiftUnits, charge);
  const chargedPurchasedUnits = charge - chargedGiftUnits;
  const giftRefund = request.reservedGiftUnits - chargedGiftUnits;
  const [period] = await tx
    .select()
    .from(aiGiftPeriod)
    .where(
      and(
        eq(aiGiftPeriod.userId, userId),
        lte(aiGiftPeriod.startsAt, request.createdAt),
        gt(aiGiftPeriod.endsAt, request.createdAt),
      ),
    );
  const refundableGift = period && period.endsAt > now ? giftRefund : 0;
  await tx
    .update(aiWallet)
    .set({
      giftUnits: sql`${aiWallet.giftUnits} - ${request.reservedGiftUnits - refundableGift}`,
      purchasedUnits: sql`${aiWallet.purchasedUnits} - ${chargedPurchasedUnits}`,
      reservedGiftUnits: sql`${aiWallet.reservedGiftUnits} - ${request.reservedGiftUnits}`,
      reservedPurchasedUnits: sql`${aiWallet.reservedPurchasedUnits} - ${request.reservedPurchasedUnits}`,
      updatedAt: now,
    })
    .where(eq(aiWallet.userId, userId));
  if (period && refundableGift)
    await tx
      .update(aiGiftPeriod)
      .set({
        remainingUnits: sql`${aiGiftPeriod.remainingUnits} + ${refundableGift}`,
      })
      .where(eq(aiGiftPeriod.id, period.id));
  const [finished] = await tx
    .update(aiWalletRequest)
    .set({
      inputUnits: outcome === 'settle' ? inputUnits : request.inputUnits,
      chargedGiftUnits,
      chargedPurchasedUnits,
      state: target,
      finishedAt: now,
    })
    .where(
      and(
        eq(aiWalletRequest.id, request.id),
        eq(aiWalletRequest.state, 'reserved'),
      ),
    )
    .returning();
  const purchasedRefund =
    request.reservedPurchasedUnits - chargedPurchasedUnits;
  if (outcome === 'release') {
    if (refundableGift || request.reservedPurchasedUnits)
      await tx.insert(aiWalletLedger).values({
        userId,
        requestId: request.id,
        idempotencyKey: `finish:${key}`,
        entryType: 'release',
        giftDelta: refundableGift,
        purchasedDelta: request.reservedPurchasedUnits,
        category: request.category,
        createdAt: now,
      });
  } else if (refundableGift || purchasedRefund) {
    await tx.insert(aiWalletLedger).values({
      userId,
      requestId: request.id,
      idempotencyKey: `finish:${key}`,
      entryType: 'settle',
      giftDelta: refundableGift,
      purchasedDelta: purchasedRefund,
      category: request.category,
      createdAt: now,
    });
  }
  if (!finished)
    throw new WalletServiceError('WALLET_INTERNAL_ERROR', 'AI 结算写入失败。');
  return finished;
}

// 上游任务的时限小于五分钟。进程异常退出留下的预留由维护循环分批释放。
export async function releaseExpiredWalletRequests(
  database: Database,
  now = new Date(),
) {
  return database.transaction(async (tx) => {
    const rows = await tx
      .select({
        userId: aiWalletRequest.userId,
        key: aiWalletRequest.idempotencyKey,
      })
      .from(aiWalletRequest)
      .where(
        and(
          eq(aiWalletRequest.state, 'reserved'),
          lte(aiWalletRequest.createdAt, new Date(now.getTime() - 300_000)),
        ),
      )
      .orderBy(aiWalletRequest.createdAt)
      .limit(100);
    for (const row of rows)
      await finishWalletRequestInTransaction(
        tx,
        row.userId,
        row.key,
        'release',
        0,
        now,
      );
    return rows.length;
  });
}
