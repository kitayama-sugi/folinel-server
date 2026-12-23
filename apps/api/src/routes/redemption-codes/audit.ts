import type { SqliteTransaction } from '../../db/sqlite/client';
import { auditEvent } from '../../db/sqlite/schema';

export async function writeRedemptionAudit(
  database: SqliteTransaction,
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
  ) {
    throw new Error('会员成功审计未保存。');
  }
}
