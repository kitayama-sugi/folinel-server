import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { decodeDigest, encodeDigest } from '../src/db/sqlite/digest-codec';
import { decodeJson, encodeJson } from '../src/db/sqlite/json-codec';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import {
  libraryAnnotation,
  libraryEntry,
  libraryPosition,
  libraryReceipt,
  user,
} from '../src/db/sqlite/schema';

const id = '11111111-1111-4111-8111-111111111111';
const digest = createHash('sha256').update('test request').digest('hex');
let directory: string;
let db: Awaited<ReturnType<typeof openSqliteDatabase>>;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-storage-optimization-'));
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  db = await openSqliteDatabase(file);
  await db.db
    .insert(user)
    .values({ id: 'owner', name: '测试', email: 'test@example.test' });
  await db.db.insert(libraryEntry).values({
    userId: 'owner',
    id,
    canonicalUrl: 'https://example.test/article',
    meta: {
      kind: 'article',
      title: '正文',
      summary: '',
      author: '',
      coverUrl: null,
    },
    savedAt: '2026-12-08T00:00:00Z',
    updatedAt: '2026-12-08T00:00:00Z',
    version: 1n,
    clocks: { body: '1' },
  });
});
afterEach(() => {
  db?.close();
  rmSync(directory, { recursive: true, force: true });
});
describe('批注／位置压缩及回执摘要', () => {
  it('小内容保留文本，重复内容压缩且每个字段完整恢复', () => {
    expect(encodeJson({ note: '工作' })).toBe('{"note":"工作"}');
    const value = {
      note: '想法包含中文和表情🐈'.repeat(200),
      anchors: [{ text: '定位段落'.repeat(100) }],
    };
    const packed = encodeJson(value);
    expect(packed).toBeInstanceOf(Buffer);
    expect(decodeJson(packed)).toEqual(value);
    expect(() => decodeJson(Buffer.from('invalid'))).toThrow();
  });
  it('通过实际 SQLite 保存／读取批注和位置，兼容旧文本', async () => {
    const annotation = {
      quote: '引用',
      anchors: [{ block: 0, text: '定位段落'.repeat(100), start: 0, end: 2 }],
      hasHighlight: true,
      note: '完整想法'.repeat(100),
      style: 'underline' as const,
      color: 'yellow' as const,
    };
    const position = {
      version: 1 as const,
      block: 0,
      text: '阅读定位'.repeat(100),
      offset: 1,
      fraction: 0.5,
      viewportOffset: 0,
      progress: 0.5,
      atEnd: false,
    };
    await db.db.insert(libraryAnnotation).values({
      userId: 'owner',
      id,
      entryId: id,
      data: annotation,
      createdAt: '2026-12-08T00:00:00Z',
      version: 2n,
      clocks: { created: '2' },
    });
    await db.db.insert(libraryPosition).values({
      userId: 'owner',
      entryId: id,
      data: position,
      updatedAt: '2026-12-08T00:00:00Z',
      version: 3n,
    });
    expect((await db.db.select().from(libraryAnnotation))[0]?.data).toEqual(
      annotation,
    );
    expect((await db.db.select().from(libraryPosition))[0]?.data).toEqual(
      position,
    );
    for (const table of ['library_annotation', 'library_position'])
      expect(
        (await db.client.execute(`SELECT typeof(data) AS t FROM ${table}`))
          .rows[0]?.t,
      ).toBe('blob');
    await db.client.execute({
      sql: 'UPDATE library_position SET data=?',
      args: [JSON.stringify(position)],
    });
    expect((await db.db.select().from(libraryPosition))[0]?.data).toEqual(
      position,
    );
  });
  it('摘要存 32 字节且读取后仍按原值比较，旧摘要也能读取', async () => {
    await db.db
      .insert(libraryReceipt)
      .values({ userId: 'owner', operationId: id, digest, id, version: 1n });
    expect(
      (
        await db.client.execute(
          'SELECT typeof(digest) AS t,length(digest) AS n FROM library_receipt',
        )
      ).rows[0],
    ).toMatchObject({ t: 'blob', n: 32 });
    expect((await db.db.select().from(libraryReceipt))[0]?.digest).toBe(digest);
    await db.client.execute({
      sql: 'UPDATE library_receipt SET digest=?',
      args: [digest],
    });
    expect((await db.db.select().from(libraryReceipt))[0]?.digest).toBe(digest);
    expect(decodeDigest(encodeDigest(digest))).toBe(digest);
    expect(() => encodeDigest('bad')).toThrow();
    expect(() => decodeDigest(new Uint8Array(31))).toThrow();
  });
});
