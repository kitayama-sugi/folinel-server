import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decodeBody, encodeBody } from '../src/db/sqlite/body-codec';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { libraryBody, libraryEntry, user } from '../src/db/sqlite/schema';
import type { Body } from '../src/routes/library/model';

const id = '11111111-1111-4111-8111-111111111111';
const body: Body = {
  markdown: '# 正文\n\n中文、English 与 emoji 🐈\n'.repeat(100),
  plainText: '搜索纯文本，不要求与 Markdown 相同。',
  result: {
    schemaVersion: 1,
    platformId: 'test',
    sourceVersion: '1',
    inputUrl: 'https://example.test/article',
    resolvedUrl: 'https://example.test/article',
    canonicalUrl: 'https://example.test/article',
    kind: 'article',
    title: '无损正文',
    text: '原始文本',
    html: '<p>保留解析信息</p>',
    markdown: '原始 Markdown',
    media: [],
  },
};
let directory: string;
let database: Awaited<ReturnType<typeof openSqliteDatabase>>;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-body-compression-'));
  const path = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(path);
  database = await openSqliteDatabase(path);
  await database.db
    .insert(user)
    .values({ id: 'owner', name: '测试', email: 'body@example.test' });
  await database.db.insert(libraryEntry).values({
    userId: 'owner',
    id,
    canonicalUrl: body.result.canonicalUrl,
    meta: {
      kind: 'article',
      title: '正文',
      summary: '',
      author: '',
      coverUrl: null,
    },
    savedAt: '2026-12-08T00:00:00.000Z',
    updatedAt: '2026-12-08T00:00:00.000Z',
    version: 1n,
    clocks: { body: '1' },
  });
});
afterEach(() => {
  database?.close();
  rmSync(directory, { recursive: true, force: true });
});
describe('正文无损压缩与真实 SQLite', () => {
  it('通过实际 Drizzle 写入 BLOB，解压后恢复每个字段', async () => {
    await database.db
      .insert(libraryBody)
      .values({ userId: 'owner', entryId: id, data: body });
    const row = (
      await database.client.execute(
        'SELECT typeof(data) AS type,length(data) AS bytes FROM library_body',
      )
    ).rows[0];
    expect(row?.type).toBe('blob');
    expect(Number(row?.bytes)).toBeLessThan(
      Buffer.byteLength(JSON.stringify(body)),
    );
    expect((await database.db.select().from(libraryBody))[0]?.data).toEqual(
      body,
    );
    const updated = { ...body, markdown: '新正文\n\n二次修改 🎉' };
    await database.db
      .update(libraryBody)
      .set({ data: updated })
      .where(eq(libraryBody.entryId, id));
    expect((await database.db.select().from(libraryBody))[0]?.data).toEqual(
      updated,
    );
    expect(
      (
        await database.client.execute(
          'SELECT count(*) AS count FROM library_body',
        )
      ).rows[0]?.count,
    ).toBe(1);
  });
  it('已有 TEXT 正文仍可读取，下一次保存转为 BLOB', async () => {
    await database.client.execute({
      sql: 'INSERT INTO library_body(user_id,entry_id,data) VALUES (?,?,?)',
      args: ['owner', id, JSON.stringify(body)],
    });
    expect((await database.db.select().from(libraryBody))[0]?.data).toEqual(
      body,
    );
    await database.db
      .update(libraryBody)
      .set({ data: body })
      .where(eq(libraryBody.entryId, id));
    expect(
      (
        await database.client.execute(
          'SELECT typeof(data) AS type FROM library_body',
        )
      ).rows[0]?.type,
    ).toBe('blob');
  });
  it('损坏／截断的压缩内容抛错，不能静默生成空文章', () => {
    const encoded = encodeBody(body);
    const corrupted = Buffer.from(encoded);
    corrupted[corrupted.length - 1] =
      (corrupted[corrupted.length - 1] ?? 0) ^ 255;
    expect(() => decodeBody(corrupted)).toThrow();
    expect(() => decodeBody(encoded.subarray(0, 8))).toThrow();
    expect(decodeBody(new Uint8Array(encoded).buffer)).toEqual(body);
  });
});
