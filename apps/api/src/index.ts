import { createApp } from './app';
import { authHandler } from './auth/config';
import { closeDatabase, db, openDatabase } from './db/sqlite/runtime';
import { StorageMaintenance } from './maintenance/storage';

const port = Number(process.env.API_PORT ?? 8787);
const hostname = process.env.API_HOST ?? '127.0.0.1';
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('API_PORT 配置无效。');

const maintenance = new StorageMaintenance(db);
try {
  const database = await openDatabase();
  const metrics = setInterval(() => {
    console.info(
      JSON.stringify({
        event: 'sqlite_metrics',
        rssBytes: process.memoryUsage.rss(),
        ...database.metrics(),
      }),
    );
  }, 60000).unref();
  const app = createApp(authHandler)
    .onStop(async () => {
      clearInterval(metrics);
      await maintenance.stop();
      await closeDatabase();
    })
    .listen({ hostname, port });
  maintenance.start();
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await app.stop(true);
      await closeDatabase();
    } catch {
      process.stderr.write('服务资源关闭失败。\n');
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  await maintenance.stop();
  await closeDatabase().catch(() => {});
  const errorTag =
    error instanceof Error ? error.name || 'Error' : 'UnknownError';
  process.stderr.write(
    `SQLite 服务启动失败（${errorTag}），请检查数据库文件、显式初始化及服务配置。\n`,
  );
  process.exitCode = 1;
}
