import { drizzle } from 'drizzle-orm/sqlite-proxy';
import type { Database } from '../../src/db/sqlite/runtime';
import * as schema from '../../src/db/sqlite/schema';

// 使用官方 SQLite proxy 驱动保留 SQL 生成／字段映射；这些契约测试只替换 I/O。
type Query = (
  statement: unknown,
  values?: unknown[],
) => Promise<{ rows: unknown[][] }>;
const query: Query = async () => {
  throw new Error('测试未提供 SQLite 查询替身。');
};
export const sqliteDriver = {
  query,
  connect: async () => ({ query: sqliteDriver.query, release: () => {} }),
};
function createDatabase(run: Query) {
  return drizzle(
    async (sql, params, method) => {
      const result = await run({ text: sql, rowMode: 'array' }, params);
      const rows = result.rows.map((row) =>
        row.map((value) => {
          if (typeof value === 'boolean') return Number(value);
          if (value instanceof Date) return value.getTime();
          if (
            typeof value === 'string' &&
            /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
          )
            return Date.parse(value);
          return value;
        }),
      );
      return { rows: method === 'get' ? (rows[0] ?? []) : rows };
    },
    { schema },
  );
}
export const database: Database = {
  transaction: async (work) => {
    const connection = await sqliteDriver.connect();
    try {
      return await createDatabase(connection.query).transaction(work as never);
    } finally {
      connection.release();
    }
  },
};
