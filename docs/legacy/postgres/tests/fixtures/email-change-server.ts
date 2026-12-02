import { createApp } from '../../src/app';
import { authHandler } from '../../src/auth/config';
import { postgresPool } from '../../src/db/postgres/client';

// 仅供隔离 PostgreSQL 集成测试启动独立 Bun 进程，不创建调试或绕过路由。
const testUrl = process.env.EMAIL_CHANGE_CONFIRM_TEST_DATABASE_URL;
if (!testUrl || process.env.DATABASE_URL !== testUrl)
  throw new Error('测试服务器没有选择独立数据库。');
const target = new URL(testUrl);
if (
  target.hostname !== '127.0.0.1' ||
  !/^\/folinel_email_change_confirm_test_[a-z0-9_]+$/.test(target.pathname) ||
  target.search
) {
  throw new Error('测试服务器拒绝该数据库。');
}

const app = createApp(authHandler, { docsEnabled: false }).listen({
  hostname: '127.0.0.1',
  port: 0,
});
const server = app.server;
if (!server) throw new Error('独立测试服务器未启动。');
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
// 启动信息只输出端口，不输出连接串、会话、验证码或数据库记录。
console.info(JSON.stringify({ port: server.port }));
