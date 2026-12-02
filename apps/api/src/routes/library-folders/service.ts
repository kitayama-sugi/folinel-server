import { and, count, eq, isNull } from 'drizzle-orm';
import { libraryFolder as folder } from '../../db/sqlite/schema';
import { withOwner } from '../library/access';
import { LibraryError } from '../library/errors';
import { type Writer, writer } from '../library/journal';
import { syncNotificationSignalKey } from '../sync-notifications/channel';
import {
  readSyncState,
  syncNotificationVersionInput,
} from '../sync-notifications/service';
import { publishSyncSignal } from '../sync-notifications/stream-runtime';

export const folderLimit = 10_000;
type Folder = typeof folder.$inferSelect;
function present(row: Folder) {
  return {
    id: row.id,
    parentId: row.parentId,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    version: row.version.toString(),
  };
}
export function listFolders(authorization: string) {
  return withOwner(authorization, async (tx, owner) => {
    const state = await readSyncState(tx, owner);
    const rows = await tx
      .select()
      .from(folder)
      .where(eq(folder.userId, owner))
      .orderBy(folder.id);
    return {
      folders: rows.map(present),
      version: state?.version.toString() ?? '0',
    };
  });
}
type Change = { id: string; name: string } & (
  | { kind: 'create'; parentId: string | null; createdAt?: string | undefined }
  | { kind: 'rename'; baseVersion: string }
);
export async function applyFolderWrite(w: Writer, change: Change) {
  const { tx, owner } = w;
  const name = change.name.trim();
  if (
    !name ||
    [...name].length > 128 ||
    /\p{Cc}/u.test(name) ||
    (change.kind === 'rename' &&
      !syncNotificationVersionInput.safeParse(change.baseVersion).success)
  )
    throw new LibraryError('INVALID_REQUEST');
  const nameKey = name.toLowerCase();
  const scope = eq(folder.userId, owner);
  const target = and(scope, eq(folder.id, change.id));
  const [previous] = await tx.select().from(folder).where(target);
  if (change.kind === 'rename' && !previous)
    throw new LibraryError('FOLDER_NOT_FOUND');
  const parentId =
    change.kind === 'create' ? change.parentId : (previous?.parentId ?? null);
  if (previous) {
    if (previous.parentId === parentId && previous.name === name)
      return { row: previous };
    if (
      change.kind === 'create' ||
      previous.version.toString() !== change.baseVersion
    )
      throw new LibraryError('FOLDER_CONFLICT');
  } else if (parentId !== null) {
    const [parent] = await tx
      .select({ id: folder.id })
      .from(folder)
      .where(and(scope, eq(folder.id, parentId)));
    if (!parent) throw new LibraryError('FOLDER_NOT_FOUND');
  }
  const [sibling] = await tx
    .select({ id: folder.id })
    .from(folder)
    .where(
      and(
        scope,
        eq(folder.nameKey, nameKey),
        parentId === null
          ? isNull(folder.parentId)
          : eq(folder.parentId, parentId),
      ),
    );
  if (sibling && sibling.id !== change.id)
    throw new LibraryError('FOLDER_NAME_TAKEN');
  if (!previous) {
    const [total] = await tx
      .select({ size: count() })
      .from(folder)
      .where(scope);
    if (total && total.size >= folderLimit)
      throw new LibraryError('FOLDER_LIMIT');
  }
  const version = await w.touch({ resource: 'folder', id: change.id });
  const [row] = previous
    ? await tx
        .update(folder)
        .set({ name, nameKey, version })
        .where(target)
        .returning()
    : await tx
        .insert(folder)
        .values({
          userId: owner,
          id: change.id,
          ...(change.kind === 'create' && change.createdAt
            ? { createdAt: new Date(change.createdAt) }
            : {}),
          parentId,
          name,
          nameKey,
          version,
        })
        .returning();
  if (!row) throw new Error('文件夹未保存。');
  return { row, signal: syncNotificationSignalKey(owner) };
}
export async function writeFolder(authorization: string, change: Change) {
  const saved = await withOwner(authorization, (tx, owner) =>
    applyFolderWrite(writer(tx, owner), change),
  );
  if (saved.signal) publishSyncSignal(saved.signal);
  return present(saved.row);
}
