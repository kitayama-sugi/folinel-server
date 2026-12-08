import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { decodeDigest, encodeDigest } from '../src/db/sqlite/digest-codec';
import {
  decodeJson,
  encodeJson,
  type JsonStorage,
} from '../src/db/sqlite/json-codec';
import { assertSqliteSchemaCurrent } from '../src/db/sqlite/migrate';

// 已停服后显式执行。正文沿用独立维护命令，本命令只处理批注、位置、回执摘要。
const path = process.argv[2];
const mode = process.argv[3] ?? 'optimize';
if (!path || !['optimize', '--restore-text'].includes(mode))
  throw new Error(
    '用法：optimize-library-storage.ts 绝对路径 [--restore-text]',
  );
const restore = mode === '--restore-text';
const database = await openSqliteDatabase(path);
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytes = (value: JsonStorage) =>
  typeof value === 'string' ? Buffer.byteLength(value) : value.byteLength;
try {
  await assertSqliteSchemaCurrent(database.db);
  const tx = await database.client.transaction('write');
  const results = [];
  try {
    for (const table of [
      'library_annotation',
      'library_position',
      'library_receipt',
    ]) {
      const column = table === 'library_receipt' ? 'digest' : 'data';
      const decode = table === 'library_receipt' ? decodeDigest : decodeJson;
      let after = 0,
        converted = 0,
        skipped = 0,
        beforeBytes = 0,
        afterBytes = 0;
      while (true) {
        const row = (
          await tx.execute({
            sql: `SELECT rowid,${column} AS value FROM ${table} WHERE rowid>? AND typeof(${column})=? ORDER BY rowid LIMIT 1`,
            args: [after, restore ? 'blob' : 'text'],
          })
        ).rows[0];
        if (!row) break;
        after = Number(row.rowid);
        const original = row.value as JsonStorage;
        const value = decode(original);
        const encoded = restore
          ? table === 'library_receipt'
            ? String(value)
            : JSON.stringify(value)
          : table === 'library_receipt'
            ? encodeDigest(String(value))
            : encodeJson(value);
        if (!restore && typeof encoded === 'string') {
          skipped++;
          continue;
        }
        assert.equal(hash(decode(encoded)), hash(value));
        await tx.execute({
          sql: `UPDATE ${table} SET ${column}=? WHERE rowid=?`,
          args: [encoded, after],
        });
        const saved = (
          await tx.execute({
            sql: `SELECT ${column} AS value FROM ${table} WHERE rowid=?`,
            args: [after],
          })
        ).rows[0];
        assert.equal(hash(decode(saved?.value as JsonStorage)), hash(value));
        converted++;
        beforeBytes += bytes(original);
        afterBytes += bytes(encoded);
      }
      results.push({ table, converted, skipped, beforeBytes, afterBytes });
    }
    await tx.commit();
  } catch (error) {
    await tx.rollback();
    throw error;
  } finally {
    tx.close();
  }
  console.info(JSON.stringify({ mode, results }));
} finally {
  database.close();
}
