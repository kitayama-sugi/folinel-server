import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { libraryUploadState } from '../../db/sqlite/schema';
import { syncNotificationSignalKey } from '../sync-notifications/channel';
import { publishSyncSignal } from '../sync-notifications/stream-runtime';
import { withOwner } from './access';
import { changeFolder, changeTag } from './collections';
import { changeEntry } from './entries';
import { LibraryError } from './errors';
import { conflict, type Writer, writer } from './journal';
import type { Change, mutation } from './model';
import { changeAnnotation, changePosition } from './reading';

function apply(w: Writer, c: Change) {
  switch (c.type) {
    case 'entry.save':
    case 'entry.flags':
    case 'entry.folder':
    case 'entry.tag':
    case 'entry.delete':
      return changeEntry(w, c);
    case 'tag.create':
    case 'tag.rename':
    case 'tag.delete':
      return changeTag(w, c);
    case 'folder.create':
    case 'folder.rename':
    case 'folder.move':
    case 'folder.delete':
      return changeFolder(w, c);
    case 'annotation.create':
    case 'annotation.edit':
    case 'annotation.delete':
      return changeAnnotation(w, c);
    case 'position.save':
    case 'position.delete':
      return changePosition(w, c);
  }
}
export async function mutate(auth: string, input: z.infer<typeof mutation>) {
  const { change, operationId, client } = input;
  // JSON 对象键顺序不影响同一操作的重试。
  const digest = createHash('sha256')
    .update(
      JSON.stringify(change, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) =>
                a < b ? -1 : a > b ? 1 : 0,
              ),
            )
          : v,
      ),
    )
    .digest('hex');
  const saved = await withOwner(auth, async (tx, owner) => {
    // 开发期不保留旧协议入口，已清理的旧请求不能作为新操作重放。
    if (!client) throw new LibraryError('LIBRARY_PROTOCOL_REQUIRED');
    const [last] = await tx
      .select()
      .from(libraryUploadState)
      .where(
        and(
          eq(libraryUploadState.userId, owner),
          eq(libraryUploadState.clientId, client.id),
        ),
      );
    const sequence = BigInt(client.sequence);
    if (last && sequence < last.sequence)
      throw new LibraryError('LIBRARY_OPERATION_EXPIRED');
    if (last && sequence === last.sequence) {
      if (last.operationId !== operationId || last.digest !== digest)
        conflict();
      return { id: last.id, version: last.version, signal: undefined };
    }
    const w = writer(tx, owner);
    let signal: string | undefined;
    const result = await apply(
      {
        ...w,
        touch: async (event) => {
          signal = syncNotificationSignalKey(owner);
          return w.touch(event);
        },
      },
      change,
    );
    const state = { sequence, operationId, digest, ...result };
    await tx
      .insert(libraryUploadState)
      .values({ userId: owner, clientId: client.id, ...state })
      .onConflictDoUpdate({
        target: [libraryUploadState.userId, libraryUploadState.clientId],
        set: state,
      });
    return { ...result, signal };
  });
  if (saved.signal) publishSyncSignal(saved.signal);
  return { id: saved.id, version: String(saved.version) };
}
