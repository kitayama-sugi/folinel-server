import { createApp } from '../../src/app';
import { authHandler } from '../../src/auth/config';
import { postgresPool } from '../../src/db/postgres/client';

const testUrl = process.env.SYNC_STREAM_TEST_DATABASE_URL;
if (!testUrl || process.env.DATABASE_URL !== testUrl)
  throw new Error('未指定 SSE 独立测试库。');
const target = new URL(testUrl);
if (
  target.hostname !== '127.0.0.1' ||
  !/^\/folinel_sync_stream_test_[a-z0-9_]+$/.test(target.pathname) ||
  target.search
)
  throw new Error('SSE HTTP 只允许本机明确隔离库。');
process.env.SMTP_FROM = 'invalid@example.test';
const app = createApp(authHandler, { docsEnabled: false }).listen({
  hostname: '127.0.0.1',
  port: 0,
});
if (!app.server) throw new Error('SSE HTTP 未启动。');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  // 先强制取消长请求，再让 Elysia onStop 关闭共享监听／查询池，不能等待无限优雅 drain。
  await app.stop(true);
  await postgresPool.end();
  process.exit(0);
}
process.once('SIGTERM', () => {
  void stop();
});
process.once('SIGINT', () => {
  void stop();
});
console.info(JSON.stringify({ port: app.server.port }));
