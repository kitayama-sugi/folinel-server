import { and, eq } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { libraryChange } from '../../db/sqlite/schema';
import { advanceSyncVersion } from '../sync-notifications/service';
import { LibraryError } from './errors';
export type Resource = typeof libraryChange.$inferSelect.resource;
export type Target = {
  resource: Resource;
  id: string;
  entryId?: string;
  deleted?: boolean;
};
export const cursor = (n: bigint) => n.toString().padStart(19, '0');
export async function recordChange(
  tx: SqliteTransaction,
  owner: string,
  v: bigint,
  event: Target,
) {
  await tx.insert(libraryChange).values({
    userId: owner,
    cursor: cursor(v),
    resource: event.resource,
    id: event.id,
    entryId: event.entryId ?? null,
    deleted: event.deleted ?? false,
  });
}
export type Writer = {
  tx: SqliteTransaction;
  owner: string;
  touch: (event: Target) => Promise<bigint>;
};
export function writer(tx: SqliteTransaction, owner: string): Writer {
  return {
    tx,
    owner,
    async touch(event) {
      const { version } = await advanceSyncVersion(tx, owner);
      await recordChange(tx, owner, version, event);
      return version;
    },
  };
}
export function required<T>(row: T | undefined): T {
  if (!row) throw new LibraryError('LIBRARY_NOT_FOUND');
  return row;
}
export function conflict(): never {
  throw new LibraryError('LIBRARY_CONFLICT');
}
export function guard(base: string, current: bigint, field: bigint = current) {
  const b = BigInt(base);
  if (b < field || b > current) conflict();
}

export const scoped = (
  t: { userId: AnySQLiteColumn; id: AnySQLiteColumn },
  owner: string,
  id: string,
) => and(eq(t.userId, owner), eq(t.id, id));
