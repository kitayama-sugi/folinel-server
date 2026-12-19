import { and, eq, gte, lte, sql } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import type { Database } from '../../db/sqlite/runtime';
import { aiPeriod, vectorRequest } from '../../db/sqlite/schema';
import { readAiPricing } from '../ai-points/policy';
import { ensurePeriod, readEntitlement } from '../ai-points/service';
import { VectorError } from './model';

type Receipt = typeof vectorRequest.$inferSelect;
export async function requireProPlus(
  tx: SqliteTransaction,
  userId: string,
  now: Date,
) {
  if (!(await readEntitlement(tx, userId, now)).eligible)
    throw new VectorError('PRO_PLUS_REQUIRED');
}
export async function reserve(
  tx: SqliteTransaction,
  request: Pick<
    Receipt,
    | 'userId'
    | 'requestId'
    | 'operation'
    | 'inputRate'
    | 'inputCharacters'
    | 'digest'
  >,
  now: Date,
) {
  const { userId, requestId, inputCharacters, inputRate } = request;
  const [prior] = await tx
    .select()
    .from(vectorRequest)
    .where(
      and(
        eq(vectorRequest.userId, userId),
        eq(vectorRequest.requestId, requestId),
      ),
    );
  if (prior) throw new VectorError('VECTOR_REQUEST_CONFLICT');
  const period = await ensurePeriod(tx, userId, now, readAiPricing());
  const units = inputCharacters * inputRate;
  const [changed] = await tx
    .update(aiPeriod)
    .set({ reservedUnits: sql`${aiPeriod.reservedUnits}+${units}` })
    .where(
      and(
        eq(aiPeriod.id, period.id),
        gte(
          sql`${aiPeriod.grantedUnits}-${aiPeriod.reservedUnits}-${aiPeriod.spentUnits}`,
          units,
        ),
      ),
    )
    .returning();
  if (!changed) throw new VectorError('AI_POINTS_INSUFFICIENT');
  const [saved] = await tx
    .insert(vectorRequest)
    .values({
      ...request,
      periodId: period.id,
      state: 'reserved',
      createdAt: now,
    })
    .returning();
  if (!saved) throw new Error('向量点数预留失败。');
  return saved;
}
// 结算与索引写入同事务。失败或中断时，按原请求和原周期归还预留。
export async function settle(
  tx: SqliteTransaction,
  row: Receipt,
  success: boolean,
) {
  const units = row.inputRate * row.inputCharacters;
  const [saved] = await tx
    .update(vectorRequest)
    .set({ state: success ? 'settled' : 'released', finishedAt: new Date() })
    .where(
      and(
        eq(vectorRequest.userId, row.userId),
        eq(vectorRequest.requestId, row.requestId),
        eq(vectorRequest.state, 'reserved'),
      ),
    )
    .returning();
  if (!saved) {
    if (success) throw new VectorError('VECTOR_REQUEST_CONFLICT');
    return 0;
  }
  const [balance] = await tx
    .update(aiPeriod)
    .set({
      reservedUnits: sql`${aiPeriod.reservedUnits}-${units}`,
      spentUnits: sql`${aiPeriod.spentUnits}+${success ? units : 0}`,
    })
    .where(
      and(
        eq(aiPeriod.id, row.periodId),
        eq(aiPeriod.userId, row.userId),
        gte(aiPeriod.reservedUnits, units),
      ),
    )
    .returning();
  if (!balance) throw new Error('向量额度不一致。');
  return units;
}
export function releaseExpiredVectors(database: Database, now: Date) {
  return database.transaction(async (tx) => {
    const expired = await tx
      .select()
      .from(vectorRequest)
      .where(
        and(
          eq(vectorRequest.state, 'reserved'),
          lte(vectorRequest.createdAt, new Date(now.getTime() - 120000)),
        ),
      )
      .limit(100);
    for (const row of expired) await settle(tx, row, false);
  });
}
