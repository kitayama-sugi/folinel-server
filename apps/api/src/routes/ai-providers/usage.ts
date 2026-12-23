import { and, eq, sql } from 'drizzle-orm';
import type { z } from 'zod';
import {
  type ManagementInput,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import { auditEvent, aiProviderUsage as usage } from '../../db/sqlite/schema';
import { type costInput, ProviderError, type UsageReport } from './model';

// 仅记录各站调用计数。超时、取消和重试也可能产生上游费用。
export async function recordAttempt(
  attempt: Omit<
    typeof usage.$inferInsert,
    'month' | 'costFen' | 'revision' | 'calls'
  >,
  startedAt: number,
) {
  const values = {
    ...attempt,
    month: new Date(startedAt + 8 * 3600000).toISOString().slice(0, 7),
    calls: 1,
  };
  await db.transaction((tx) =>
    tx
      .insert(usage)
      .values(values)
      .onConflictDoUpdate({
        target: [usage.month, usage.providerId],
        set: {
          name: values.name,
          calls: sql`${usage.calls}+1`,
          tests: sql`${usage.tests}+${values.tests}`,
          failed: sql`${usage.failed}+${values.failed}`,
          cancelled: sql`${usage.cancelled}+${values.cancelled}`,
          inputCharacters: sql`${usage.inputCharacters}+${values.inputCharacters}`,
          outputCharacters: sql`${usage.outputCharacters}+${values.outputCharacters}`,
          firstTextCount: sql`${usage.firstTextCount}+${values.firstTextCount}`,
          firstTextMs: sql`${usage.firstTextMs}+${values.firstTextMs}`,
          latencyMs: sql`${usage.latencyMs}+${values.latencyMs}`,
        },
      }),
  );
}

export function getUsage(actor: ManagementInput, month: string) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, { aiProvider: ['read'] });
    const providers = await tx
      .select()
      .from(usage)
      .where(eq(usage.month, month))
      .orderBy(usage.name, usage.providerId);
    return {
      month,
      providers,
    } satisfies UsageReport;
  });
}

export function saveCost(
  actor: ManagementInput,
  input: z.infer<typeof costInput>,
) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, { aiProvider: ['publish'] });
    const { month, providerId, costFen, revision } = input;
    const where = and(eq(usage.month, month), eq(usage.providerId, providerId));
    const [row] = await tx.select().from(usage).where(where);
    if (!row) throw new ProviderError('AI_PROVIDER_MISSING');
    if (row.revision !== revision)
      throw new ProviderError('AI_CONFIG_CONFLICT');
    await tx
      .update(usage)
      .set({ costFen, revision: revision + 1 })
      .where(where);
    await tx.insert(auditEvent).values({
      actorUserId: actor.actorUserId,
      eventType: 'ai_provider.cost_updated',
      target: `${month}:${providerId}:${revision + 1}`,
    });
    return { ...input, revision: revision + 1 };
  });
}
