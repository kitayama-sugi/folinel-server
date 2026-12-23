import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Client, createClient } from '@libsql/client';
import { drizzle, type LibSQLDatabase } from 'drizzle-orm/libsql';
import * as schema from './schema';

export type SqliteDatabase = LibSQLDatabase<typeof schema>;
export type SqliteTransaction = Parameters<
  Parameters<SqliteDatabase['transaction']>[0]
>[0];
export type SqliteExecutor = SqliteDatabase | SqliteTransaction;
export function requireSqlitePath(path: string): void {
  if (!isAbsolute(path) || path.includes('\0'))
    throw new Error('SQLite 必须配置本地文件的绝对路径。');
}

// 运行时只打开已存在文件，建库／迁移由独立显式命令负责。
// 底层驱动只供迁移／隔离测试使用；业务入口使用 store.ts 的队列与失败连接恢复。
export async function openSqliteDatabase(path: string) {
  requireSqlitePath(path);
  try {
    if (!lstatSync(path).isFile()) throw new Error();
  } catch {
    throw new Error('SQLite 文件必须是已存在的普通文件。');
  }
  let client: Client | undefined;
  try {
    client = createClient({
      url: pathToFileURL(path).href,
      // Date 列需 number；驱动遇到超出安全整数的值会拒绝，不能静默截断版本号。
      intMode: 'number',
      concurrency: 1,
      timeout: 1000,
    });
    await client.execute('PRAGMA journal_mode = WAL');
    await client.execute('PRAGMA foreign_keys = ON');
    await client.execute('PRAGMA synchronous = FULL');
    await client.execute('PRAGMA busy_timeout = 1000');
    return {
      client,
      db: drizzle({ client, schema }),
      close: () => client?.close(),
    };
  } catch {
    client?.close();
    throw new Error('SQLite 初始化连接设置失败。');
  }
}

// 仅用于 WAL 并发只读查询（如向量相似度扫描），通过 query_only 防止意外写入。
export async function openSqliteReadDatabase(path: string) {
  requireSqlitePath(path);
  try {
    if (!lstatSync(path).isFile()) throw new Error();
  } catch {
    throw new Error('SQLite 文件必须是已存在的普通文件。');
  }
  let client: Client | undefined;
  try {
    client = createClient({
      url: pathToFileURL(path).href,
      intMode: 'number',
      // 单连接确保 query_only / busy_timeout 对该句柄所有查询确定性生效；并发由 store 只读池提供。
      concurrency: 1,
      timeout: 5000,
    });
    await client.execute('PRAGMA query_only = ON');
    await client.execute('PRAGMA busy_timeout = 1000');
    return {
      client,
      db: drizzle({ client, schema }),
      close: () => client?.close(),
    };
  } catch {
    client?.close();
    throw new Error('SQLite 只读连接初始化失败。');
  }
}
