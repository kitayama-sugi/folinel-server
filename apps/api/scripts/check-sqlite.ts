import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { requireSqlitePath } from '../src/db/sqlite/client';
import { migrationState } from '../src/db/sqlite/migrate';

// 部署时只读打开，避免在线预检改变日志模式或抢占业务写事务。
try {
  const path = process.env.SQLITE_DATABASE_PATH;
  if (!path || !lstatSync(path).isFile()) throw new Error();
  requireSqlitePath(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (
      db.prepare('pragma quick_check(1)').get()?.quick_check !== 'ok' ||
      db.prepare('pragma foreign_key_check').get()
    )
      throw new Error();
    const history = db
      .prepare(
        'select hash, created_at from __drizzle_migrations order by created_at',
      )
      .all();
    const { tables, pending } = migrationState(
      history as { hash: string; created_at: number }[],
      true,
    );
    for (const table of tables) {
      if (
        !db
          .prepare(
            "select 1 from sqlite_schema where type = 'table' and name = ?",
          )
          .get(table)
      )
        throw new Error();
    }
    console.info(pending ? 'pending' : 'current');
  } finally {
    db.close();
  }
} catch {
  console.error('账号库预检失败，请检查文件、结构和迁移记录。');
  process.exitCode = 1;
}
