import { and, eq, or } from 'drizzle-orm';
import {
  libraryBody as bodies,
  libraryEntry as entries,
  libraryFolder,
  libraryTag,
  libraryEntryTag as links,
} from '../../db/sqlite/schema';
import { conflict, guard, required, scoped, type Writer } from './journal';
import type { Change } from './model';
export async function changeEntry(
  w: Writer,
  c: Extract<Change, { type: `entry.${string}` }>,
) {
  const { tx, owner } = w;
  const target = scoped(entries, owner, c.id);
  const [previous] = await tx.select().from(entries).where(target);
  const event = { resource: 'entry' as const, id: c.id };
  if (c.type === 'entry.save') {
    const { canonicalUrl, platformId, contentId, kind } = c.result;
    const sourceIdentity = contentId?.trim()
      ? JSON.stringify([platformId, contentId])
      : null;
    const matches = await tx
      .select({ id: entries.id, version: entries.version })
      .from(entries)
      .where(
        and(
          eq(entries.userId, owner),
          or(
            eq(entries.canonicalUrl, canonicalUrl),
            sourceIdentity
              ? eq(entries.sourceIdentity, sourceIdentity)
              : undefined,
          ),
        ),
      );
    if (matches.length > 1) conflict();
    const match = matches[0];
    if (match && match.id !== c.id) {
      if (previous || c.baseVersion !== undefined) conflict();
      return { id: match.id, version: match.version };
    }
    if (previous) {
      if (!c.baseVersion) conflict();
      guard(
        c.baseVersion,
        previous.version,
        BigInt(previous.clocks.body ?? previous.version),
      );
    } else if (c.baseVersion !== undefined && c.baseVersion !== '0') conflict();
    const version = await w.touch(event);
    const now = new Date().toISOString();
    const data = {
      canonicalUrl,
      sourceIdentity,
      meta: {
        kind,
        title: c.title,
        summary: c.summary,
        author: c.author,
        coverUrl: c.coverUrl,
      },
      updatedAt: now,
      version,
      clocks: {
        ...previous?.clocks,
        body: String(version),
        created: previous?.clocks.created ?? String(version),
      },
    };
    if (previous) await tx.update(entries).set(data).where(target);
    else
      await tx.insert(entries).values({
        userId: owner,
        id: c.id,
        ...data,
        savedAt: c.savedAt ?? now,
      });
    const body = {
      markdown: c.markdown,
      plainText: c.plainText,
      result: c.result,
    };
    await tx
      .insert(bodies)
      .values({ userId: owner, entryId: c.id, data: body })
      .onConflictDoUpdate({
        target: [bodies.userId, bodies.entryId],
        set: { data: body },
      });
    return { id: c.id, version };
  }
  const entry = required(previous);
  const clocks = { ...entry.clocks };
  const fieldVersion = (key: string) =>
    BigInt(clocks[key] ?? clocks.created ?? entry.version);
  if (c.type === 'entry.delete') {
    guard(c.baseVersion, entry.version);
    const version = await w.touch({ ...event, deleted: true });
    await tx.delete(entries).where(target);
    return { id: c.id, version };
  }
  if (c.type === 'entry.tag') {
    required(
      (
        await tx
          .select({ id: libraryTag.id })
          .from(libraryTag)
          .where(scoped(libraryTag, owner, c.tagId))
      )[0],
    );
    const [link] = await tx
      .select()
      .from(links)
      .where(
        and(
          eq(links.userId, owner),
          eq(links.entryId, c.id),
          eq(links.tagId, c.tagId),
        ),
      );
    if ((link?.enabled ?? false) === c.enabled)
      return { id: c.id, version: entry.version };
    guard(
      c.baseVersion,
      entry.version,
      link?.version ?? fieldVersion('created'),
    );
    const version = await w.touch(event);
    await tx
      .insert(links)
      .values({
        userId: owner,
        entryId: c.id,
        tagId: c.tagId,
        enabled: c.enabled,
        version,
      })
      .onConflictDoUpdate({
        target: [links.userId, links.entryId, links.tagId],
        set: { enabled: c.enabled, version },
      });
    await tx.update(entries).set({ version }).where(target);
    return { id: c.id, version };
  }
  const updates: Partial<
    Pick<
      typeof entries.$inferSelect,
      'isRead' | 'isStarred' | 'isArchived' | 'folderId'
    >
  > = {};
  if (c.type === 'entry.folder') {
    if (c.folderId !== null)
      required(
        (
          await tx
            .select({ id: libraryFolder.id })
            .from(libraryFolder)
            .where(scoped(libraryFolder, owner, c.folderId))
        )[0],
      );
    if (entry.folderId !== c.folderId) updates.folderId = c.folderId;
  } else
    for (const key of ['isRead', 'isStarred', 'isArchived'] as const) {
      if (c[key] !== undefined && c[key] !== entry[key]) updates[key] = c[key];
    }
  const keys = Object.keys(updates);
  if (!keys.length) return { id: c.id, version: entry.version };
  for (const key of keys)
    guard(c.baseVersion, entry.version, fieldVersion(key));
  const version = await w.touch(event);
  for (const key of keys) clocks[key] = String(version);
  await tx
    .update(entries)
    .set({ ...updates, clocks, version })
    .where(target);
  return { id: c.id, version };
}
