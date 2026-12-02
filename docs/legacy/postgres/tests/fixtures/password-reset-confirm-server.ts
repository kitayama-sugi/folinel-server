import { createApp } from '../../src/app';
import { authHandler } from '../../src/auth/config';
import { postgresPool } from '../../src/db/postgres/client';

const testUrl = process.env.PASSWORD_RESET_CONFIRM_TEST_DATABASE_URL;
if (!testUrl || process.env.DATABASE_URL !== testUrl)
  throw new Error('没有选择找回确认独立测试库。');
const target = new URL(testUrl);
if (
  target.hostname !== '127.0.0.1' ||
  !/^\/folinel_password_reset_confirm_test_[a-z0-9_]+$/.test(target.pathname) ||
  target.search
)
  throw new Error('测试服务器拒绝该数据库。');
// 在任何网络连接前拒绝真实 SMTP；确认本身不发邮件。
process.env.SMTP_FROM = 'invalid@example.test';
const app = createApp(authHandler, { docsEnabled: false }).listen({
  hostname: '127.0.0.1',
  port: 0,
});
if (!app.server) throw new Error('找回确认测试服务器未启动。');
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
// 只输出端口，不输出 OTP、账号凭据、Cookie 或数据库连接。
console.info(JSON.stringify({ port: app.server.port }));
