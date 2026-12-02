import { createApp } from '../../src/app';
import { authHandler } from '../../src/auth/config';
import { postgresPool } from '../../src/db/postgres/client';

const testUrl = process.env.SYNC_NOTIFICATION_TEST_DATABASE_URL;
if (!testUrl || process.env.DATABASE_URL !== testUrl)
  throw new Error('未指定独立同步通知测试库。');
const target = new URL(testUrl);
if (
  target.hostname !== '127.0.0.1' ||
  !/^\/folinel_sync_notification_test_[a-z0-9_]+$/.test(target.pathname) ||
  target.search
)
  throw new Error('独立同步通知服务器拒绝该数据库。');
// 发送前配置校验失败，独立 HTTP 测试不触发真实 SMTP。
process.env.SMTP_FROM = 'invalid@example.test';
const app = createApp(authHandler, { docsEnabled: false }).listen({
  hostname: '127.0.0.1',
  port: 0,
});
if (!app.server) throw new Error('同步通知测试服务器未启动。');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  await app.stop();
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
