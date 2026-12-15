import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodemailer from 'nodemailer';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';

const directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-full-bun-test-'));
process.env.SQLITE_DATABASE_PATH = join(directory, 'api.sqlite');
Object.assign(process.env, {
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '465',
  SMTP_SECURE: 'true',
  SMTP_USER: 'isolated',
  SMTP_PASSWORD: 'isolated',
  SMTP_FROM: 'noreply@whispera.ink',
});
const originalTransport = nodemailer.createTransport;
let otp = '';
nodemailer.createTransport = (() => ({
  sendMail: async (message: { text: string }) => {
    otp = /验证码是 ([0-9]{6})/.exec(message.text)?.[1] ?? '';
    assert.ok(otp);
    return {};
  },
})) as typeof nodemailer.createTransport;
const runtime = await import('../../src/db/sqlite/runtime');
const { createApp } = await import('../../src/app');
const { authHandler } = await import('../../src/auth/config');
let app: ReturnType<typeof createApp> | undefined;
try {
  await initializeSqliteDatabase(process.env.SQLITE_DATABASE_PATH);
  await runtime.openDatabase();
  app = createApp(authHandler, { docsEnabled: false }).listen({
    hostname: '127.0.0.1',
    port: 0,
  });
  const origin = `http://127.0.0.1:${app.server?.port}`;
  const send = (path: string, method = 'GET', body?: unknown, token?: string) =>
    fetch(origin + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const email = 'full-bun@example.test',
    password = 'FullBunPassword123!';
  assert.equal(
    (await send('/api/v1/auth/register', 'POST', { email, password })).status,
    200,
  );
  const registered = await send('/api/v1/auth/verify-registration', 'POST', {
    email,
    password,
    otp,
  });
  assert.equal(registered.status, 200);
  assert.equal(registered.headers.get('set-device-token'), null);
  const login = await send('/api/auth/sign-in/email', 'POST', {
    email,
    password,
  });
  assert.equal(login.status, 200);
  const token = login.headers.get('set-auth-token') ?? undefined;
  assert.ok(token);
  for (const path of [
    '/api/auth/get-session',
    '/api/v1/account/memberships',
    '/api/v1/account/library/crdt-access',
  ])
    assert.equal((await send(path, 'GET', undefined, token)).status, 200);
  // 手机通过扫码授权第二台桌面；真实 Bun HTTP 验证领取后可访问本人内容库。
  const requested = await send('/api/v1/auth/qr-login/requests', 'POST', {});
  assert.equal(requested.status, 200);
  const qr = (
    (await requested.json()) as {
      data: { userCode: string; deviceCode: string; verificationUri: string };
    }
  ).data;
  assert.equal(
    qr.verificationUri,
    `folinel://login/qr?user_code=${qr.userCode}`,
  );
  assert.ok(!qr.verificationUri.includes(qr.deviceCode));
  for (const action of ['review', 'approve'])
    assert.equal(
      (
        await send(
          `/api/v1/account/qr-login/${action}`,
          'POST',
          { userCode: qr.userCode },
          token,
        )
      ).status,
      200,
    );
  const desktop = await send('/api/v1/auth/qr-login/poll', 'POST', {
    deviceCode: qr.deviceCode,
  });
  assert.equal(desktop.status, 200);
  assert.equal(desktop.headers.get('set-device-token'), null);
  const desktopToken = ((await desktop.json()) as { data: { token: string } })
    .data.token;
  assert.ok(desktopToken && desktopToken !== token);
  assert.equal(
    (
      await send('/api/v1/auth/qr-login/poll', 'POST', {
        deviceCode: qr.deviceCode,
      })
    ).status,
    404,
  );
  const third = await send('/api/auth/sign-in/email', 'POST', {
    email,
    password,
  });
  assert.equal(third.status, 200);
  assert.ok(third.headers.get('set-auth-token'));
  assert.equal(third.headers.get('set-device-token'), null);
  assert.equal(
    (
      await send(
        '/api/v1/account/library/crdt-access',
        'GET',
        undefined,
        desktopToken,
      )
    ).status,
    200,
  );
  assert.equal(
    (await send('/api/v1/account/library/mutations', 'POST', {}, token)).status,
    404,
  );
  assert.equal(
    (await send('/api/auth/sign-out', 'POST', {}, token)).status,
    200,
  );
  assert.equal(
    (await send('/api/v1/account/memberships', 'GET', undefined, token)).status,
    401,
  );
  console.info(
    'Bun SQLite 完整入口、密码登录、账户查询、扫码授权、选库和退出通过。',
  );
} finally {
  await app?.stop(true);
  await runtime.closeDatabase();
  nodemailer.createTransport = originalTransport;
  rmSync(directory, { recursive: true, force: true });
}
