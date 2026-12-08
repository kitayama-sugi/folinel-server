import { openSqliteDatabase } from '../src/db/sqlite/client';
import { assertSqliteSchemaCurrent } from '../src/db/sqlite/migrate';
import { clearSyncHistory } from '../src/maintenance/clear-sync-history';

// 须先停止 API；默认只预览计数，只有 --apply 才删除历史。
const [path, mode] = process.argv.slice(2);
if (
  !path ||
  (mode !== undefined && mode !== '--apply') ||
  process.argv.length > 4
)
  throw new Error(
    '用法：clear-sync-history.ts 绝对数据库路径 [--apply]（执行前停服）',
  );
const connection = await openSqliteDatabase(path);
try {
  await assertSqliteSchemaCurrent(connection.db);
  console.info(
    JSON.stringify(await clearSyncHistory(connection.db, mode === '--apply')),
  );
} finally {
  connection.close();
}
