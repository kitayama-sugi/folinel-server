import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';

const path = process.env.SQLITE_DATABASE_PATH;
if (!path) {
  console.error('请显式设置 SQLITE_DATABASE_PATH 为新 SQLite 文件的绝对路径。');
  process.exitCode = 1;
} else {
  try {
    await initializeSqliteDatabase(path);
    console.info(
      '全新 SQLite 数据库初始化完成；可启动 API 或交互初始化超级管理员。',
    );
  } catch {
    // 不把驱动 SQL、参数、完整路径或环境值写入命令输出。
    console.error(
      'SQLite 初始化失败。请确认路径有效、目录可写且目标文件尚不存在；失败文件请检查后自行处理。',
    );
    process.exitCode = 1;
  }
}
