import { eq } from 'drizzle-orm';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { libraryRetention } from '../../db/sqlite/schema';

// 旧升级期已取消；保留现有表结构，期限字段固定为已到期，不再参与协议判断。
export async function ensureLibraryRetention(
  tx: SqliteTransaction,
  owner: string,
) {
  await tx
    .insert(libraryRetention)
    .values({
      userId: owner,
      legacyReceiptsExpireAt: new Date(0),
    })
    .onConflictDoNothing();
  const [state] = await tx
    .select()
    .from(libraryRetention)
    .where(eq(libraryRetention.userId, owner));
  if (!state) throw new Error('Missing retention state');
  return state;
}
