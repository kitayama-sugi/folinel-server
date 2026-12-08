import { count, eq } from 'drizzle-orm';
import type { Database } from '../db/sqlite/runtime';
import {
  libraryChange,
  libraryReceipt,
  libraryRetention,
  syncNotificationState,
  user,
} from '../db/sqlite/schema';

// 仅供停服后的显式开发期清理；不重置同步版本或客户端防重放水位。
export async function clearSyncHistory(database: Database, apply = false) {
  return database.transaction(async (tx) => {
    const [changes] = await tx.select({ count: count() }).from(libraryChange);
    const [receipts] = await tx.select({ count: count() }).from(libraryReceipt);
    const owners = await tx
      .select({
        id: user.id,
        version: syncNotificationState.version,
        floor: libraryRetention.changeFloor,
      })
      .from(user)
      .leftJoin(
        syncNotificationState,
        eq(syncNotificationState.userId, user.id),
      )
      .leftJoin(libraryRetention, eq(libraryRetention.userId, user.id));
    if (apply) {
      for (const owner of owners) {
        const version = owner.version ?? 0n;
        const floor = owner.floor ?? 0n;
        if (floor > version) throw new Error('Invalid sync retention state');
        await tx
          .insert(libraryRetention)
          .values({
            userId: owner.id,
            changeFloor: version,
            legacyReceiptsExpireAt: new Date(0),
          })
          .onConflictDoUpdate({
            target: libraryRetention.userId,
            set: { changeFloor: version, legacyReceiptsExpireAt: new Date(0) },
          });
      }
      await tx.delete(libraryChange);
      await tx.delete(libraryReceipt);
    }
    return {
      applied: apply,
      owners: owners.length,
      changes: changes?.count ?? 0,
      receipts: receipts?.count ?? 0,
    };
  });
}
