import type { SqliteTransaction } from '../../db/sqlite/client';
import { type Database, db } from '../../db/sqlite/runtime';
import {
  assertMembershipActorUnchanged,
  lockMembershipActor,
} from '../memberships/access';

// 本人鉴权、额度写入和结束复核共用同一事务。
export function withAiOwner<T>(
  authorization: string,
  options: { database?: Database },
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
