import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import {
  libraryEntry,
  libraryAnnotation as notes,
  libraryPosition as positions,
} from '../../db/sqlite/schema';
import { conflict, guard, required, scoped, type Writer } from './journal';
import type { AnnotationData, Change } from './model';
export async function changeAnnotation(
  w: Writer,
  c: Extract<Change, { type: `annotation.${string}` }>,
) {
  const { tx, owner } = w,
    target = scoped(notes, owner, c.id);
  const [old] = await tx.select().from(notes).where(target);
  if (c.type === 'annotation.create') {
    if (old) conflict();
    required(
      (
        await tx
          .select({ id: libraryEntry.id })
          .from(libraryEntry)
          .where(scoped(libraryEntry, owner, c.entryId))
      )[0],
    );
    const { id, entryId, createdAt, type: _, ...data } = c;
    const version = await w.touch({ resource: 'annotation', id, entryId });
    await tx.insert(notes).values({
      userId: owner,
      id,
      entryId,
      data,
      createdAt: createdAt ?? new Date().toISOString(),
      version,
      clocks: { created: String(version) },
    });
    return { id, version };
  }
  const row = required(old),
    event = { resource: 'annotation' as const, id: c.id, entryId: row.entryId };
  const remove = async () => {
    const version = await w.touch({ ...event, deleted: true });
    await tx.delete(notes).where(target);
    return { id: c.id, version };
  };
  if (c.type === 'annotation.delete') {
    guard(c.baseVersion, row.version);
    return remove();
  }
  const data: AnnotationData = { ...row.data, ...c.selection };
  for (const k of ['color', 'style', 'note', 'hasHighlight'] as const) {
    if (c[k] !== undefined) Object.assign(data, { [k]: c[k] });
  }
  const clocks = { ...row.clocks };
  const changed = (Object.keys(data) as (keyof AnnotationData)[]).filter(
    (key) => !isDeepStrictEqual(data[key], row.data[key]),
  );
  if (!changed.length) return { id: c.id, version: row.version };
  for (const key of changed)
    guard(
      c.baseVersion,
      row.version,
      BigInt(clocks[key] ?? clocks.created ?? row.version),
    );
  if (!data.note && !data.hasHighlight) return remove();
  const version = await w.touch(event);
  for (const key of changed) clocks[key] = String(version);
  await tx.update(notes).set({ data, version, clocks }).where(target);
  return { id: c.id, version };
}
export async function changePosition(
  w: Writer,
  c: Extract<Change, { type: `position.${string}` }>,
) {
  const { tx, owner } = w;
  required(
    (
      await tx
        .select({ id: libraryEntry.id })
        .from(libraryEntry)
        .where(scoped(libraryEntry, owner, c.id))
    )[0],
  );
  const target = and(eq(positions.userId, owner), eq(positions.entryId, c.id));
  const [old] = await tx.select().from(positions).where(target);
  if (
    c.type === 'position.save' &&
    old &&
    isDeepStrictEqual(c.position, old.data)
  )
    return { id: c.id, version: old.version };
  if (c.type === 'position.delete') required(old);
  guard(c.baseVersion, old?.version ?? 0n);
  const version = await w.touch({
    resource: 'position',
    id: c.id,
    entryId: c.id,
    deleted: c.type === 'position.delete',
  });
  if (c.type === 'position.delete') await tx.delete(positions).where(target);
  else {
    const data = {
      data: c.position,
      updatedAt: new Date().toISOString(),
      version,
    };
    await tx
      .insert(positions)
      .values({ userId: owner, entryId: c.id, ...data })
      .onConflictDoUpdate({
        target: [positions.userId, positions.entryId],
        set: data,
      });
  }
  return { id: c.id, version };
}
