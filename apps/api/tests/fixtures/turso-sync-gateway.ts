import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// 此验收程序在独立网络命名空间运行，四个回环端口只供本次测试。
const [tursodb, client] = process.argv.slice(2);
assert(
  tursodb && isAbsolute(tursodb) && client && isAbsolute(client),
  '需要 tursodb 和已构建 Dart 测试客户端的绝对路径',
);
const apiPort = 28161;
const gatewayPort = 28162;
const firstPort = 28163;
const secondPort = 28164;
const url = (port: number) => `http://127.0.0.1:${port}`;
const directory = mkdtempSync(join(tmpdir(), 'folinel-turso-check-'));
const databasePath = join(directory, 'accounts.sqlite');
Object.assign(process.env, {
  SQLITE_DATABASE_PATH: databasePath,
  BETTER_AUTH_URL: url(apiPort),
  BETTER_AUTH_SECRET: randomBytes(48).toString('base64url'),
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '465',
  SMTP_SECURE: 'true',
  SMTP_USER: 'test',
  SMTP_PASSWORD: 'unused',
  SMTP_FROM: 'noreply@whispera.ink',
});
const children: ChildProcess[] = [];
// 数据服务和代理不继承 API 的认证密钥；Caddy 的运行文件也只落在临时目录。
const childEnv = { PATH: process.env.PATH, HOME: directory, RUST_LOG: 'off' };
async function start(
  program: string,
  args: string[],
  port: number,
  extra: Record<string, string> = {},
) {
  const child = spawn(program, args, {
    cwd: directory,
    env: { ...childEnv, ...extra },
    stdio: 'ignore',
  });
  children.push(child);
  await once(child, 'spawn');
  for (let attempt = 0; attempt < 100; attempt++) {
    assert(
      child.exitCode === null && child.signalCode === null,
      '临时服务提前退出',
    );
    const response = await fetch(url(port), {
      signal: AbortSignal.timeout(500),
    }).catch(() => undefined);
    if (response) {
      await response.body?.cancel();
      return;
    }
    await delay(50);
  }
  throw new Error('临时服务启动超时');
}

const runtime = await import('../../src/db/sqlite/runtime');
const { initializeSqliteDatabase } = await import(
  '../../src/db/sqlite/migrate'
);
const { authHandler, createTransactionAuth } = await import(
  '../../src/auth/config'
);
const { createApp } = await import('../../src/app');
let app: ReturnType<typeof createApp> | undefined;
try {
  await initializeSqliteDatabase(databasePath);
  await runtime.openDatabase();
  app = createApp(authHandler, { docsEnabled: false }).listen({
    hostname: '127.0.0.1',
    port: apiPort,
  });
  async function account() {
    const email = `${randomUUID()}@example.test`;
    const password = randomBytes(24).toString('hex');
    const { user } = await runtime.db.transaction((tx) =>
      createTransactionAuth(tx).api.createUser({
        body: {
          email,
          password,
          name: '测试账号',
          role: 'user',
          data: { emailVerified: true },
        },
      }),
    );
    return {
      id: user.id,
      login: () =>
        fetch(`${url(apiPort)}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email, password }),
        }),
    };
  }
  async function session(actor: Awaited<ReturnType<typeof account>>) {
    const response = await actor.login();
    assert.equal(response.status, 200);
    const token = response.headers.get('set-auth-token');
    assert.ok(token, '登录没有返回会话');
    await response.body?.cancel();
    return token;
  }
  const first = await account();
  const second = await account();
  const phone = await session(first);
  const desktop = await session(first);
  const other = await session(second);
  const unassigned = await session(await account());
  assert.equal((await first.login()).status, 409);

  const config = fileURLToPath(
    new URL('../../../../deploy/turso-sync-test.Caddyfile', import.meta.url),
  );
  await start(
    'caddy',
    ['run', '--config', config, '--adapter', 'caddyfile'],
    gatewayPort,
    {
      TURSO_TEST_GATEWAY_PORT: String(gatewayPort),
      TURSO_TEST_API_PORT: String(apiPort),
      TURSO_TEST_PORT_A: String(firstPort),
      TURSO_TEST_PORT_B: String(secondPort),
      TURSO_TEST_OWNER_A: first.id,
      TURSO_TEST_OWNER_B: second.id,
    },
  );

  const pipeline = (headers: Record<string, string>) =>
    fetch(`${url(gatewayPort)}/v2/pipeline`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{"requests":[]}',
    });
  assert.equal(
    (await pipeline({ 'X-Folinel-Sync-Owner': first.id })).status,
    401,
  );
  const notAssigned = await pipeline({
    authorization: `Bearer ${unassigned}`,
    'X-Folinel-Sync-Owner': first.id,
  });
  assert.equal(notAssigned.status, 403);
  assert.equal(
    ((await notAssigned.json()) as { error: { code: string } }).error.code,
    'TURSO_DATABASE_NOT_ASSIGNED',
  );
  assert.equal((await fetch(`${url(gatewayPort)}/health`)).status, 404);
  console.info(
    '网关拒绝无会话（401）、未分库账号（403）及非同步路径（404）；Free 第三台登录被拒绝（409）。',
  );

  // 先用 HTTP 接收器核验凭据未到达数据服务；随后相同端口改由真正的 Turso 监听。
  const receiver = createServer((request, response) => {
    const privateHeaders = [
      'authorization',
      'proxy-authorization',
      'cookie',
      'x-device-token',
      'x-folinel-sync-owner',
    ];
    response.end(
      privateHeaders.some((name) => name in request.headers)
        ? 'unexpected-header'
        : 'clean',
    );
  });
  receiver.listen(firstPort, '127.0.0.1');
  await once(receiver, 'listening');
  try {
    const result = await pipeline({
      authorization: `Bearer ${phone}`,
      cookie: 'testing=true',
      'x-device-token': 'test-only',
      'proxy-authorization': 'test-only',
      'x-folinel-sync-owner': second.id,
    });
    assert.equal(result.status, 200);
    assert.ok((await result.text()) === 'clean', '选库或凭据剥离不符合预期');
  } finally {
    const closed = once(receiver, 'close');
    receiver.close();
    receiver.closeAllConnections();
    await closed;
  }
  console.info('客户端自报的库被忽略，测试上游没有收到登录或设备凭据。');
  await start(
    tursodb,
    ['first.db', '--sync-server', `127.0.0.1:${firstPort}`],
    firstPort,
  );
  await start(
    tursodb,
    ['second.db', '--sync-server', `127.0.0.1:${secondPort}`],
    secondPort,
  );

  async function runClient(phase: string, binary: string) {
    const child = spawn(binary, [phase], {
      cwd: directory,
      env: childEnv,
      stdio: ['pipe', 'inherit', 'ignore'],
      signal: AbortSignal.timeout(60_000),
    });
    const result = once(child, 'close');
    child.stdin.end(
      `${JSON.stringify({ port: gatewayPort, phone, desktop, other })}\n`,
    );
    assert.equal((await result)[0], 0, `Dart 验收失败：${phase}`);
  }
  await runClient('sync', client);
  const logout = await fetch(`${url(apiPort)}/api/auth/sign-out`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${desktop}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  assert.equal(logout.status, 200);
  assert.equal(
    (await pipeline({ authorization: `Bearer ${desktop}` })).status,
    401,
  );
  await runClient('revoked', client);
  assert.equal(
    (await pipeline({ authorization: `Bearer ${phone}` })).status,
    200,
  );
  console.info('同账号另一台设备在撤销后仍可使用网关。');
} finally {
  for (const child of children.reverse()) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      continue;
    const closed = once(child, 'close');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try {
      await closed;
    } finally {
      clearTimeout(timer);
    }
  }
  await app?.stop(true);
  await runtime.closeDatabase();
  rmSync(directory, { recursive: true, force: true });
}
