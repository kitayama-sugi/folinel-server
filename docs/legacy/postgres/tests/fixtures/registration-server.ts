import { createApp } from '../../src/app';
import { authHandler } from '../../src/auth/config';
import { postgresPool } from '../../src/db/postgres/client';

const testUrl = process.env.REGISTRATION_TEST_DATABASE_URL;
if (!testUrl || process.env.DATABASE_URL !== testUrl)
  throw new Error('没有选择注册独立测试库。');
const target = new URL(testUrl);
if (
  target.hostname !== '127.0.0.1' ||
  !/^\/folinel_registration_test_[a-z0-9_]+$/.test(target.pathname) ||
  target.search
)
  throw new Error('测试服务器拒绝该数据库。');
const app = createApp(authHandler, { docsEnabled: false }).listen({
  hostname: '127.0.0.1',
  port: 0,
});
if (!app.server) throw new Error('注册测试服务器未启动。');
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
// 只输出端口，不输出验证码、密码、会话或数据库连接。
console.info(JSON.stringify({ port: app.server.port }));
