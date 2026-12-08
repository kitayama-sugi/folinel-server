import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decodeBody, encodeBody } from '../src/db/sqlite/body-codec';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { assertSqliteSchemaCurrent } from '../src/db/sqlite/migrate';

// 仅在停服维护时显式执行，不在启动或查询路径批量改写已有内容。
const path = process.argv[2];
if (!path) throw new Error('请显式传入已停服的 SQLite 文件绝对路径。');
const mode = process.argv[3] ?? 'compress';
if (mode !== 'compress' && mode !== '--restore-text')
  throw new Error('仅支持 compress 或 --restore-text。');
const restore = mode === '--restore-text';
const database = await openSqliteDatabase(path);
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
try {
  await assertSqliteSchemaCurrent(database.db);
  const result = await database.client.transaction('write');
  let converted = 0;
  let beforeBytes = 0;
  let afterBytes = 0;
  try {
    // 每次只持有一行正文，避免把全部内容库加载到内存。
    let afterRowid = 0;
    while (true) {
      const row = (
        await result.execute({
          sql: 'SELECT rowid,data FROM library_body WHERE rowid>? AND typeof(data)=? ORDER BY rowid LIMIT 1',
          args: [afterRowid, restore ? 'blob' : 'text'],
        })
      ).rows[0];
      if (!row) break;
      afterRowid = Number(row.rowid);
      const original = decodeBody(row.data as string | ArrayBuffer);
      const compressed = restore
        ? JSON.stringify(original)
        : encodeBody(original);
      assert.equal(hash(decodeBody(compressed)), hash(original));
      await result.execute({
        sql: 'UPDATE library_body SET data=? WHERE rowid=?',
        args: [compressed, afterRowid],
      });
      const saved = (
        await result.execute({
          sql: 'SELECT data,typeof(data) AS storage_type FROM library_body WHERE rowid=?',
          args: [afterRowid],
        })
      ).rows[0];
      assert.equal(saved?.storage_type, restore ? 'text' : 'blob');
      assert.equal(hash(decodeBody(saved.data as ArrayBuffer)), hash(original));
      converted++;
      beforeBytes +=
        typeof row.data === 'string'
          ? Buffer.byteLength(row.data)
          : (row.data as ArrayBuffer).byteLength;
      afterBytes +=
        typeof compressed === 'string'
          ? Buffer.byteLength(compressed)
          : compressed.length;
    }
    await result.commit();
  } catch (error) {
    await result.rollback();
    throw error;
  } finally {
    result.close();
  }
  console.info(JSON.stringify({ mode, converted, beforeBytes, afterBytes }));
} finally {
  database.close();
}
