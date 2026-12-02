import { and, eq, isNull, sql } from 'drizzle-orm';
import {
  libraryEntry as entries,
  libraryFolder as folders,
  libraryEntryTag as links,
  libraryTag as tags,
} from '../../db/sqlite/schema';
import { applyFolderWrite } from '../library-folders/service';
import { conflict, guard, required, scoped, type Writer } from './journal';
import type { Change } from './model';
export async function changeTag(
  w: Writer,
  c: Extract<Change, { type: `tag.${string}` }>,
) {
  const { tx, owner } = w,
    target = scoped(tags, owner, c.id),
    event = { resource: 'tag' as const, id: c.id };
  const [old] = await tx.select().from(tags).where(target);
  if (c.type === 'tag.delete') {
    guard(c.baseVersion, required(old).version);
    const version = await w.touch({ ...event, deleted: true });
    // 标签删除事件同时移除该标签的全部关联，文章详情版本反映此次变化。
    await tx
      .update(entries)
      .set({ version })
      .where(
        and(
          eq(entries.userId, owner),
          sql`${entries.id} in (select ${links.entryId} from ${links} where ${links.userId}=${owner} and ${links.tagId}=${c.id} and ${links.enabled}=1)`,
        ),
      );
    await tx.delete(tags).where(target);
    return { id: c.id, version };
  }
  if (c.type === 'tag.rename') required(old);
  if (old?.name === c.name) return { id: c.id, version: old.version };
  if (old) {
    if (c.type === 'tag.create') conflict();
    guard(c.baseVersion, old.version);
  }
  const nameKey = c.name.toLowerCase();
  const [dup] = await tx
    .select({ id: tags.id })
    .from(tags)
    .where(and(eq(tags.userId, owner), eq(tags.nameKey, nameKey)));
  if (dup && dup.id !== c.id) conflict();
  const version = await w.touch(event);
  if (c.type === 'tag.create')
    await tx.insert(tags).values({
      userId: owner,
      id: c.id,
      name: c.name,
      nameKey,
      createdAt: c.createdAt ?? new Date().toISOString(),
      version,
    });
  else
    await tx.update(tags).set({ name: c.name, nameKey, version }).where(target);
  return { id: c.id, version };
}
export async function changeFolder(
  w: Writer,
  c: Extract<Change, { type: `folder.${string}` }>,
) {
  if (c.type === 'folder.create' || c.type === 'folder.rename') {
    const { row } = await applyFolderWrite(
      w,
      c.type === 'folder.create'
        ? {
            kind: 'create',
            id: c.id,
            name: c.name,
            parentId: c.parentId,
            createdAt: c.createdAt,
          }
        : {
            kind: 'rename',
            id: c.id,
            name: c.name,
            baseVersion: c.baseVersion,
          },
    );
    return { id: row.id, version: row.version };
  }
  const { tx, owner } = w,
    target = scoped(folders, owner, c.id);
  const old = required((await tx.select().from(folders).where(target))[0]);
  if (c.type === 'folder.move' && old.parentId === c.parentId)
    return { id: c.id, version: old.version };
  guard(c.baseVersion, old.version);
  const tree = sql`with recursive tree(id,depth) as (select ${c.id},0 union all select f.id,tree.depth+1 from library_folder f join tree on tree.id=f.parent_id where f.user_id=${owner}) select id from tree order by depth,id`;
  const event = { resource: 'folder' as const, id: c.id };
  if (c.type === 'folder.move') {
    if (c.parentId) {
      required(
        (
          await tx
            .select({ id: folders.id })
            .from(folders)
            .where(scoped(folders, owner, c.parentId))
        )[0],
      );
      if ((await tx.all(sql`select 1 where ${c.parentId} in (${tree})`)).length)
        conflict();
    }
    const [sibling] = await tx
      .select({ id: folders.id })
      .from(folders)
      .where(
        and(
          eq(folders.userId, owner),
          eq(folders.nameKey, old.nameKey),
          c.parentId === null
            ? isNull(folders.parentId)
            : eq(folders.parentId, c.parentId),
        ),
      );
    if (sibling) conflict();
    const version = await w.touch(event);
    await tx
      .update(folders)
      .set({ parentId: c.parentId, version })
      .where(target);
    return { id: c.id, version };
  }
  // 离线端可能只同步过树的一部分，每个删除的节点分别留下游标。
  const ids = await tx.all<{ id: string }>(tree);
  let version = old.version;
  for (const node of ids)
    version = await w.touch({ resource: 'folder', id: node.id, deleted: true });
  await tx
    .update(entries)
    .set({
      folderId: null,
      version,
      clocks: sql`json_set(${entries.clocks}, '$.folderId', ${String(version)})`,
    })
    .where(
      and(eq(entries.userId, owner), sql`${entries.folderId} in (${tree})`),
    );
  // 从叶到根显式删除，避免深树触发 SQLite 递归级联上限。
  for (const node of ids.reverse())
    await tx.delete(folders).where(scoped(folders, owner, node.id));
  return { id: c.id, version };
}
