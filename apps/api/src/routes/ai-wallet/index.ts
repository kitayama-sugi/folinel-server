import { createHash, randomBytes } from 'node:crypto';
import { and, count, desc, eq, gte, lt, sql } from 'drizzle-orm';
import { Elysia, t } from 'elysia';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { z } from 'zod';
import {
  AccessRejected,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import {
  aiPurchaseCode,
  aiWallet,
  aiWalletLedger,
  aiWalletRedemption,
  aiWalletRequest,
  auditEvent,
  user,
} from '../../db/sqlite/schema';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess } from '../../plugins/admin-access';
import {
  consumeMembershipLimit,
  membershipFailure,
} from '../memberships/access';
import {
  membershipErrors,
  membershipLimitModel,
  membershipResponse,
} from '../memberships/model';
import { withAiOwner } from './owner';
import {
  grantPurchaseInTransaction,
  readWallet,
  walletConfig,
  walletEligibility,
} from './service';

const failures = {
  PRO_PLUS_REQUIRED: [403, '需要有效 Pro+ 会员。'],
  USER_NOT_FOUND: [404, '目标账号不存在。'],
  AI_WALLET_CONFLICT: [409, '入账操作冲突或可冲正余额不足。'],
  AI_CODE_UNAVAILABLE: [409, '点数码不可用。'],
  AI_NOT_CONFIGURED: [503, 'AI 月赠点尚未配置。'],
} as const;
class WalletError extends Error {
  constructor(readonly code: keyof typeof failures) {
    super(code);
  }
}
const points = z.number().int().min(1).max(1_000_000);
const userParams = z.object({ userId: z.string().min(1).max(128) });
const digest = (code: string) =>
  createHash('sha256').update(code).digest('hex');
const authorization = (request: Request) =>
  request.headers.get('authorization') ?? '';
const limit = new RateLimiterMemory({ points: 10, duration: 60 });
const adminLimit = new RateLimiterMemory({ points: 30, duration: 60 });
const units = z.number().int().nonnegative();
const balanceModel = z.object({
  eligible: z.boolean(),
  unitScale: z.literal(500),
  giftUnits: units,
  purchasedUnits: units,
  reservedGiftUnits: units,
  reservedPurchasedUnits: units,
  period: z
    .object({
      startsAt: z.iso.datetime(),
      endsAt: z.iso.datetime(),
      grantedUnits: units,
      remainingUnits: units,
    })
    .nullable(),
});
const entryModel = z.object({
  id: z.uuid(),
  entryType: z.string(),
  category: z.string(),
  giftDelta: z.number().int(),
  purchasedDelta: z.number().int(),
  createdAt: z.iso.datetime(),
});
const codeModel = z.object({
  id: z.uuid(),
  suffix: z.string(),
  units,
  status: z.enum(['active', 'expired', 'disabled', 'redeemed']),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().nullable(),
});
const errors = {
  ...membershipErrors,
  400: errorResponseModel(t.Literal('INVALID_JSON')),
  403: errorResponseModel(
    t.UnionEnum(['FORBIDDEN', 'EMAIL_NOT_VERIFIED', 'PRO_PLUS_REQUIRED']),
  ),
  404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
  409: errorResponseModel(
    t.UnionEnum(['AI_WALLET_CONFLICT', 'AI_CODE_UNAVAILABLE']),
  ),
  429: membershipLimitModel,
  503: errorResponseModel(t.Literal('AI_NOT_CONFIGURED')),
};
const response = <T extends z.ZodType>(data: T) => ({
  ...errors,
  200: z.object({ data }),
});
const detail = (operationId: string, summary: string, admin = false) => ({
  operationId,
  summary,
  tags: [admin ? '管理' : '会员'],
  security: [{ bearerAuth: [] }],
});
async function respond(work: () => Promise<unknown>) {
  try {
    return membershipResponse({ status: 'ok', data: await work() });
  } catch (error) {
    if (error instanceof WalletError) {
      const [status, message] = failures[error.code];
      return Response.json(
        { error: { code: error.code, message } },
        { status, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (error instanceof AccessRejected)
      return membershipResponse({ status: error.status });
    return membershipResponse(membershipFailure(error));
  }
}
function configuration() {
  try {
    return walletConfig();
  } catch {
    throw new WalletError('AI_NOT_CONFIGURED');
  }
}
async function balance(
  tx: Parameters<typeof readWallet>[0],
  userId: string,
  now: Date,
) {
  const wallet = await readWallet(
    tx,
    userId,
    now,
    (await walletEligibility(tx, userId, now))
      ? configuration()
      : { monthlyGiftUnits: 0 },
  );
  return {
    ...wallet,
    unitScale: 500,
    period: wallet.period
      ? {
          ...wallet.period,
          startsAt: wallet.period.startsAt.toISOString(),
          endsAt: wallet.period.endsAt.toISOString(),
        }
      : null,
  };
}
const entryView = ({
  id,
  entryType,
  category,
  giftDelta,
  purchasedDelta,
  createdAt,
}: typeof aiWalletLedger.$inferSelect) => ({
  id,
  entryType,
  category,
  giftDelta,
  purchasedDelta,
  createdAt: createdAt.toISOString(),
});
function codeView(
  row: typeof aiPurchaseCode.$inferSelect,
  redeemed: boolean,
  now: Date,
) {
  return {
    id: row.id,
    suffix: row.suffix,
    units: row.units,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    status: redeemed
      ? 'redeemed'
      : row.disabledAt
        ? 'disabled'
        : row.expiresAt && row.expiresAt <= now
          ? 'expired'
          : 'active',
  };
}
type Tx = Parameters<typeof readWallet>[0];
const audit = (
  tx: Tx,
  actorUserId: string,
  eventType: string,
  target: string,
) => tx.insert(auditEvent).values({ actorUserId, eventType, target });
function manage<T>(
  request: Request,
  actorUserId: string,
  mode: 'read' | 'manage',
  work: (tx: Tx, now: Date) => Promise<T>,
) {
  return respond(() =>
    db.transaction(async (tx) => {
      await requireSuperAdminPermission(
        tx,
        { actorUserId, authorization: authorization(request) },
        { aiWallet: [mode] },
      );
      await consumeMembershipLimit(adminLimit, `${actorUserId}:${mode}`);
      return work(tx, new Date());
    }),
  );
}
async function requireTarget(tx: Tx, userId: string) {
  const [target] = await tx
    .select({ id: user.id })
    .from(user)
    .where(eq(user.id, userId));
  if (!target) throw new WalletError('USER_NOT_FOUND');
}

export const walletRoutes = new Elysia({ name: 'ai-wallet-account' })
  .get(
    '/api/v1/account/ai/wallet',
    {
      response: response(balanceModel),
      detail: detail(
        'readOwnAiWallet',
        '读取本人 AI 钱包，500 字符单位等于 1 点',
      ),
    },
    ({ request }) =>
      respond(() =>
        withAiOwner(authorization(request), {}, (tx, { actor }) =>
          balance(tx, actor.id, new Date()),
        ),
      ),
  )
  .post(
    '/api/v1/account/ai/wallet/redeem',
    {
      body: z.strictObject({ code: z.string().regex(/^AI-[0-9a-fA-F]{32}$/) }),
      response: response(
        z.object({ codeId: z.uuid(), units, replayed: z.boolean() }),
      ),
      detail: detail(
        'redeemAiPurchaseCode',
        '本人 Pro+ 核销点数码，同码本人重试不重复入账',
      ),
    },
    ({ request, body }) =>
      respond(() =>
        withAiOwner(authorization(request), {}, async (tx, { actor }) => {
          const now = new Date();
          await consumeMembershipLimit(limit, actor.id);
          if (!(await walletEligibility(tx, actor.id, now)))
            throw new WalletError('PRO_PLUS_REQUIRED');
          const [code] = await tx
            .select()
            .from(aiPurchaseCode)
            .where(eq(aiPurchaseCode.digest, digest(body.code.toLowerCase())));
          if (!code) throw new WalletError('AI_CODE_UNAVAILABLE');
          const [prior] = await tx
            .select()
            .from(aiWalletRedemption)
            .where(eq(aiWalletRedemption.codeId, code.id));
          if (prior?.userId === actor.id)
            return { codeId: code.id, units: prior.units, replayed: true };
          if (
            prior ||
            code.disabledAt ||
            (code.expiresAt && code.expiresAt <= now)
          )
            throw new WalletError('AI_CODE_UNAVAILABLE');
          const ledger = await grantPurchaseInTransaction(
            tx,
            actor.id,
            code.units,
            `redeem:${code.id}`,
            now,
          );
          await tx.insert(aiWalletRedemption).values({
            codeId: code.id,
            userId: actor.id,
            units: code.units,
            ledgerId: ledger.id,
            redeemedAt: now,
          });
          await audit(tx, actor.id, 'ai_wallet.code_redeemed', code.id);
          return { codeId: code.id, units: code.units, replayed: false };
        }),
      ),
  );

export const adminWalletRoutes = new Elysia({ name: 'ai-wallet-admin' })
  .use(adminAccess)
  .get(
    '/api/v1/admin/ai-wallet-usage',
    {
      query: z.object({
        month: z.string().regex(/^[2-9][0-9]{3}-(?:0[1-9]|1[0-2])$/),
      }),
      response: response(
        z.object({
          month: z.string(),
          unitScale: z.literal(500),
          categories: z.array(
            z.object({
              category: z.string(),
              requests: units,
              settled: units,
              released: units,
              reserved: units,
              chargedUnits: units,
            }),
          ),
        }),
      ),
      detail: detail(
        'readAiWalletUsage',
        '按上海自然月查看生成及向量分类用量',
        true,
      ),
    },
    ({ request, adminUser, query }) =>
      manage(request, adminUser.id, 'read', async (tx) => {
        const monthStartUtc = new Date(`${query.month}-01T00:00:00Z`);
        const start = new Date(monthStartUtc.getTime() - 8 * 3600000);
        monthStartUtc.setUTCMonth(monthStartUtc.getUTCMonth() + 1);
        const end = new Date(monthStartUtc.getTime() - 8 * 3600000);
        const r = aiWalletRequest;
        const categories = await tx
          .select({
            category: r.category,
            requests: count(),
            settled: sql<number>`sum(${r.state} = 'settled')`,
            released: sql<number>`sum(${r.state} = 'released')`,
            reserved: sql<number>`sum(${r.state} = 'reserved')`,
            chargedUnits: sql<number>`sum(${r.chargedGiftUnits} + ${r.chargedPurchasedUnits})`,
          })
          .from(r)
          .where(and(gte(r.createdAt, start), lt(r.createdAt, end)))
          .groupBy(r.category)
          .orderBy(r.category);
        return { month: query.month, unitScale: 500, categories };
      }),
  )
  .get(
    '/api/v1/admin/ai-wallets/:userId',
    {
      params: userParams,
      response: response(
        z.object({ wallet: balanceModel, ledger: z.array(entryModel) }),
      ),
      detail: detail(
        'readAdminAiWallet',
        '超管读取指定账号钱包及最近 100 条流水',
        true,
      ),
    },
    ({ request, adminUser, params }) =>
      manage(request, adminUser.id, 'read', async (tx, now) => {
        await requireTarget(tx, params.userId);
        const wallet = await balance(tx, params.userId, now);
        const ledger = await tx
          .select()
          .from(aiWalletLedger)
          .where(eq(aiWalletLedger.userId, params.userId))
          .orderBy(desc(aiWalletLedger.createdAt), desc(aiWalletLedger.id))
          .limit(100);
        return { wallet, ledger: ledger.map(entryView) };
      }),
  )
  .post(
    '/api/v1/admin/ai-wallets/:userId/grants',
    {
      params: userParams,
      body: z.strictObject({ points, requestId: z.uuid() }),
      response: response(entryModel),
      detail: detail(
        'grantAiPurchasePoints',
        '超管人工发放购买点，不构成付款记录',
        true,
      ),
    },
    ({ request, adminUser, params, body }) =>
      manage(request, adminUser.id, 'manage', async (tx, now) => {
        const id = params.userId;
        await requireTarget(tx, id);
        const key = `manual:${body.requestId.toLowerCase()}`;
        const [prior] = await tx
          .select()
          .from(aiWalletLedger)
          .where(
            and(
              eq(aiWalletLedger.userId, id),
              eq(aiWalletLedger.idempotencyKey, key),
            ),
          );
        if (prior && prior.purchasedDelta !== body.points * 500)
          throw new WalletError('AI_WALLET_CONFLICT');
        const entry = await grantPurchaseInTransaction(
          tx,
          id,
          body.points * 500,
          key,
          now,
        );
        if (!prior)
          await audit(tx, adminUser.id, 'ai_wallet.purchase_granted', entry.id);
        return entryView(entry);
      }),
  )
  .post(
    '/api/v1/admin/ai-wallets/:userId/reversals',
    {
      params: userParams,
      body: z.strictObject({ grantId: z.uuid(), points }),
      response: response(entryModel),
      detail: detail(
        'reverseAiPurchaseGrant',
        '超管对人工发放追加一次冲正，仅冲正可确认未消费的点数',
        true,
      ),
    },
    ({ request, adminUser, params, body }) =>
      manage(request, adminUser.id, 'manage', async (tx, now) => {
        const id = params.userId;
        const debit = body.points * 500;
        const key = `reversal:${body.grantId.toLowerCase()}`;
        const [prior] = await tx
          .select()
          .from(aiWalletLedger)
          .where(
            and(
              eq(aiWalletLedger.userId, id),
              eq(aiWalletLedger.idempotencyKey, key),
            ),
          );
        if (prior?.purchasedDelta === -debit) return entryView(prior);
        const [grant] = await tx
          .select()
          .from(aiWalletLedger)
          .where(
            and(
              eq(aiWalletLedger.userId, id),
              eq(aiWalletLedger.id, body.grantId.toLowerCase()),
            ),
          );
        const [wallet] = await tx
          .select()
          .from(aiWallet)
          .where(eq(aiWallet.userId, id));
        if (prior || !grant?.idempotencyKey.startsWith('manual:') || !wallet)
          throw new WalletError('AI_WALLET_CONFLICT');
        // 保守地把发放后的购买点结算消费与当前购买点预留视为可能来自这笔发放。
        const spent = await tx
          .select({ charged: aiWalletRequest.chargedPurchasedUnits })
          .from(aiWalletRequest)
          .where(
            and(
              eq(aiWalletRequest.userId, id),
              eq(aiWalletRequest.state, 'settled'),
              gte(aiWalletRequest.finishedAt, grant.createdAt),
            ),
          );
        const uncertain = spent.reduce(
          (sum, row) => sum + row.charged,
          wallet.reservedPurchasedUnits,
        );
        if (
          debit >
          Math.min(
            grant.purchasedDelta - uncertain,
            wallet.purchasedUnits - wallet.reservedPurchasedUnits,
          )
        )
          throw new WalletError('AI_WALLET_CONFLICT');
        await tx
          .update(aiWallet)
          .set({
            purchasedUnits: wallet.purchasedUnits - debit,
            updatedAt: now,
          })
          .where(eq(aiWallet.userId, id));
        const [entry] = await tx
          .insert(aiWalletLedger)
          .values({
            userId: id,
            idempotencyKey: key,
            entryType: 'adjustment',
            purchasedDelta: -debit,
            category: 'adjustment',
            createdAt: now,
          })
          .returning();
        if (!entry) throw new Error('冲正未保存。');
        await audit(tx, adminUser.id, 'ai_wallet.purchase_reversed', entry.id);
        return entryView(entry);
      }),
  )
  .get(
    '/api/v1/admin/ai-purchase-codes',
    {
      response: response(z.array(codeModel)),
      detail: detail(
        'listAiPurchaseCodes',
        '超管列出最近 100 个点数码，不回传原文或摘要',
        true,
      ),
    },
    ({ request, adminUser }) =>
      manage(request, adminUser.id, 'read', async (tx, now) => {
        const rows = await tx
          .select({
            code: aiPurchaseCode,
            redemption: aiWalletRedemption.codeId,
          })
          .from(aiPurchaseCode)
          .leftJoin(
            aiWalletRedemption,
            eq(aiWalletRedemption.codeId, aiPurchaseCode.id),
          )
          .orderBy(desc(aiPurchaseCode.createdAt), desc(aiPurchaseCode.id))
          .limit(100);
        return rows.map((row) =>
          codeView(row.code, row.redemption !== null, now),
        );
      }),
  )
  .post(
    '/api/v1/admin/ai-purchase-codes',
    {
      body: z.strictObject({ points, expiresAt: z.iso.datetime().optional() }),
      response: response(codeModel.extend({ code: z.string() })),
      detail: detail(
        'issueAiPurchaseCode',
        '超管发行一次性点数码，原文仅返回一次',
        true,
      ),
    },
    ({ request, adminUser, body }) =>
      manage(request, adminUser.id, 'manage', async (tx, now) => {
        const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
        if (expiresAt && expiresAt <= now)
          throw new WalletError('AI_CODE_UNAVAILABLE');
        const secret = `AI-${randomBytes(16).toString('hex')}`;
        const [row] = await tx
          .insert(aiPurchaseCode)
          .values({
            digest: digest(secret.toLowerCase()),
            suffix: secret.slice(-4),
            units: body.points * 500,
            createdAt: now,
            expiresAt,
          })
          .returning();
        if (!row) throw new Error('点数码未保存。');
        await audit(tx, adminUser.id, 'ai_wallet.code_issued', row.id);
        return { ...codeView(row, false, now), code: secret };
      }),
  )
  .patch(
    '/api/v1/admin/ai-purchase-codes/:id/disable',
    {
      params: z.object({ id: z.uuid() }),
      response: response(codeModel),
      detail: detail('disableAiPurchaseCode', '超管停用未核销点数码', true),
    },
    ({ request, adminUser, params }) =>
      manage(request, adminUser.id, 'manage', async (tx, now) => {
        const id = params.id.toLowerCase();
        const [row] = await tx
          .select()
          .from(aiPurchaseCode)
          .where(eq(aiPurchaseCode.id, id));
        const [used] = await tx
          .select()
          .from(aiWalletRedemption)
          .where(eq(aiWalletRedemption.codeId, id));
        if (!row || used) throw new WalletError('AI_CODE_UNAVAILABLE');
        if (!row.disabledAt) {
          await tx
            .update(aiPurchaseCode)
            .set({ disabledAt: now })
            .where(eq(aiPurchaseCode.id, id));
          await audit(tx, adminUser.id, 'ai_wallet.code_disabled', id);
        }
        return codeView(
          { ...row, disabledAt: row.disabledAt ?? now },
          false,
          now,
        );
      }),
  );
