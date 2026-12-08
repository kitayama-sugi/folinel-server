import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { SqliteTransaction } from '../../db/sqlite/client';
import {
  libraryBody as bodies,
  libraryEntry as entries,
  libraryChange as events,
  libraryFolder as folders,
  libraryRetention,
  libraryEntryTag as links,
  libraryAnnotation as notes,
  libraryPosition as positions,
  libraryTag as tags,
} from '../../db/sqlite/schema';
import { readSyncState } from '../sync-notifications/service';
import { withOwner } from './access';
import { LibraryError } from './errors';
import { conflict, cursor, type Resource, required, scoped } from './journal';
import type { changesQuery, page, snapshotQuery } from './model';

type Page = z.infer<typeof page>;
function windowOf<T extends { id: string }>(rows: T[], limit: number) {
  return {
    items: rows.slice(0, limit),
    nextId: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export function listTags(auth: string, p: Page) {
  return withOwner(auth, async (tx, owner) => {
    const rows = await tx
      .select()
      .from(tags)
      .where(
        and(
          eq(tags.userId, owner),
          p.afterId ? gt(tags.id, p.afterId) : undefined,
        ),
      )
      .orderBy(tags.id)
      .limit(p.limit + 1);
    return windowOf(
      rows.map(({ id, name, version, createdAt }) => ({
        id,
        name,
        version: String(version),
        createdAt,
      })),
      p.limit,
    );
  });
}
async function presentEntries(
  tx: SqliteTransaction,
  owner: string,
  rows: (typeof entries.$inferSelect)[],
) {
  const related = rows.length
    ? await tx
        .select({ entryId: links.entryId, tagId: links.tagId })
        .from(links)
        .where(
          and(
            eq(links.userId, owner),
            eq(links.enabled, true),
            inArray(
              links.entryId,
              rows.map((r) => r.id),
            ),
          ),
        )
        .orderBy(links.tagId)
    : [];
  const grouped = new Map<string, string[]>();
  for (const { entryId, tagId } of related) {
    const ids = grouped.get(entryId) ?? [];
    ids.push(tagId);
    grouped.set(entryId, ids);
  }
  return rows.map(({ userId: _, clocks: __, meta, version, ...row }) => ({
    ...row,
    ...meta,
    version: String(version),
    tagIds: grouped.get(row.id) ?? [],
  }));
}
export function listEntries(auth: string, p: Page) {
  return withOwner(auth, async (tx, owner) => {
    const rows = await tx
      .select()
      .from(entries)
      .where(
        and(
          eq(entries.userId, owner),
          p.afterId ? gt(entries.id, p.afterId) : undefined,
        ),
      )
      .orderBy(entries.id)
      .limit(p.limit + 1);
    return windowOf(await presentEntries(tx, owner, rows), p.limit);
  });
}
export function getEntry(auth: string, id: string) {
  return withOwner(auth, async (tx, owner) => {
    const row = required(
      (
        await tx
          .select()
          .from(entries)
          .where(scoped(entries, owner, id))
      )[0],
    );
    const body = required(
      (
        await tx
          .select()
          .from(bodies)
          .where(and(eq(bodies.userId, owner), eq(bodies.entryId, id)))
      )[0],
    );
    return {
      ...required((await presentEntries(tx, owner, [row]))[0]),
      body: body.data,
    };
  });
}
function presentNote({
  id,
  entryId,
  createdAt,
  version,
  data,
}: typeof notes.$inferSelect) {
  return { id, entryId, createdAt, version: String(version), ...data };
}
export function getAnnotation(auth: string, id: string) {
  return withOwner(auth, async (tx, owner) =>
    presentNote(
      required(
        (
          await tx
            .select()
            .from(notes)
            .where(scoped(notes, owner, id))
        )[0],
      ),
    ),
  );
}
export function entryNotes(auth: string, id: string, p: Page) {
  return withOwner(auth, async (tx, owner) => {
    required(
      (
        await tx
          .select({ id: entries.id })
          .from(entries)
          .where(scoped(entries, owner, id))
      )[0],
    );
    const rows = await tx
      .select()
      .from(notes)
      .where(
        and(
          eq(notes.userId, owner),
          eq(notes.entryId, id),
          p.afterId ? gt(notes.id, p.afterId) : undefined,
        ),
      )
      .orderBy(notes.id)
      .limit(p.limit + 1);
    return windowOf(rows.map(presentNote), p.limit);
  });
}
export function getPosition(auth: string, id: string) {
  return withOwner(auth, async (tx, owner) => {
    required(
      (
        await tx
          .select({ id: entries.id })
          .from(entries)
          .where(scoped(entries, owner, id))
      )[0],
    );
    const [row] = await tx
      .select()
      .from(positions)
      .where(and(eq(positions.userId, owner), eq(positions.entryId, id)));
    return row
      ? {
          entryId: id,
          position: row.data,
          progress: row.data.progress,
          updatedAt: row.updatedAt,
          version: String(row.version),
        }
      : null;
  });
}
export function getChanges(auth: string, q: z.infer<typeof changesQuery>) {
  return withOwner(auth, async (tx, owner) => {
    const latest = (await readSyncState(tx, owner))?.version ?? 0n,
      after = BigInt(q.afterVersion),
      until = BigInt(q.untilVersion ?? latest);
    if (after > until || until > latest) conflict();
    const [retention] = await tx
      .select({ floor: libraryRetention.changeFloor })
      .from(libraryRetention)
      .where(eq(libraryRetention.userId, owner));
    if (after < (retention?.floor ?? 0n))
      throw new LibraryError('LIBRARY_CURSOR_EXPIRED');
    const rows = await tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.userId, owner),
          gt(events.cursor, cursor(after)),
          lte(events.cursor, cursor(until)),
        ),
      )
      .orderBy(events.cursor)
      .limit(q.limit + 1);
    const changes = rows
      .slice(0, q.limit)
      .map(({ resource, id, entryId, deleted, cursor }) => ({
        resource,
        id,
        entryId,
        deleted,
        version: String(BigInt(cursor)),
      }));
    const hasMore = rows.length > q.limit;
    return {
      changes,
      untilVersion: String(until),
      nextVersion: hasMore ? required(changes.at(-1)).version : String(until),
      hasMore,
    };
  });
}

export function getTag(auth: string, id: string) {
  return withOwner(auth, async (tx, owner) => {
    const item = required(
      (
        await tx
          .select()
          .from(tags)
          .where(scoped(tags, owner, id))
      )[0],
    );
    return {
      id: item.id,
      name: item.name,
      version: String(item.version),
      createdAt: item.createdAt,
    };
  });
}
export function getFolder(auth: string, id: string) {
  return withOwner(auth, async (tx, owner) => {
    const item = required(
      (
        await tx
          .select()
          .from(folders)
          .where(scoped(folders, owner, id))
      )[0],
    );
    return {
      id: item.id,
      parentId: item.parentId,
      name: item.name,
      version: String(item.version),
      createdAt: item.createdAt.toISOString(),
    };
  });
}
export function getSnapshot(auth: string, q: z.infer<typeof snapshotQuery>) {
  return withOwner(auth, async (tx, owner) => {
    const version = String((await readSyncState(tx, owner))?.version ?? 0n);
    if (q.version !== undefined && q.version !== version) conflict();
    // cursor 只在同版本内翻页，各资源用复合主键顺序扫描。正文由客户端按需获取。
    const [afterType, afterId] = q.after?.split(':') ?? ['', ''];
    const resources = [
      'annotation',
      'entry',
      'folder',
      'position',
      'tag',
    ] as const;
    const items: { resource: Resource; id: string; entryId: string | null }[] =
      [];
    for (const resource of resources) {
      if (resource < (afterType ?? '')) continue;
      const following = resource === afterType ? (afterId ?? '') : '';
      const remaining = q.limit + 1 - items.length;
      const table = {
        annotation: notes,
        entry: entries,
        folder: folders,
        position: positions,
        tag: tags,
      }[resource];
      const key = 'id' in table ? table.id : table.entryId;
      const parent = 'entryId' in table ? table.entryId : sql<null>`null`;
      const rows = await tx
        .select({ id: key, entryId: parent })
        .from(table)
        .where(and(eq(table.userId, owner), gt(key, following)))
        .orderBy(key)
        .limit(remaining);
      for (const row of rows) items.push({ resource, ...row });
      if (items.length > q.limit) break;
    }
    const last = items[q.limit - 1];
    return {
      version,
      nextCursor:
        items.length > q.limit && last ? `${last.resource}:${last.id}` : null,
      items: items.slice(0, q.limit),
    };
  });
}
