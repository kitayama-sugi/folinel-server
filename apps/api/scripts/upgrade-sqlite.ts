import { upgradeSqliteDatabase } from '../src/db/sqlite/migrate';

try {
  const path = process.env.SQLITE_DATABASE_PATH;
  if (!path) throw new Error();
  const changed = await upgradeSqliteDatabase(path);
  console.info(
    changed ? '已有 SQLite 数据库升级完成。' : 'SQLite 数据库已是当前版本。',
  );
} catch {
  console.error('SQLite 升级失败。请检查本地路径、写入权限和迁移历史。');
  process.exitCode = 1;
}
