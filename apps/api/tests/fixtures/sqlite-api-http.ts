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
const abort = new AbortController();
try {
  await initializeSqliteDatabase(process.env.SQLITE_DATABASE_PATH);
  await runtime.openDatabase();
  app = createApp(authHandler, { docsEnabled: false }).listen({
    hostname: '127.0.0.1',
    port: 0,
  });
  const origin = `http://127.0.0.1:${app.server?.port}`;
  const send = (
    path: string,
    method = 'GET',
    body?: unknown,
    token?: string,
    deviceToken?: string,
  ) =>
    fetch(origin + path, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(deviceToken ? { 'x-device-token': deviceToken } : {}),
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
  const device = registered.headers.get('set-device-token') ?? undefined;
  const login = await send(
    '/api/auth/sign-in/email',
    'POST',
    { email, password },
    undefined,
    device,
  );
  assert.equal(login.status, 200);
  const token = login.headers.get('set-auth-token') ?? undefined;
  assert.ok(token);
  for (const path of [
    '/api/auth/get-session',
    '/api/v1/account/devices',
    '/api/v1/account/sessions',
    '/api/v1/account/memberships',
    '/api/v1/account/sync-notifications',
  ])
    assert.equal((await send(path, 'GET', undefined, token)).status, 200);
  // 手机通过扫码授权第二台桌面；真实 Bun HTTP 验证领取后可收 SSE／补拉内容。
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
  assert.match(
    desktop.headers.get('set-device-token') ?? '',
    /^DEV-[a-f0-9]{64}$/,
  );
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
  assert.equal(third.status, 409);
  assert.equal(third.headers.get('set-auth-token'), null);
  assert.equal(third.headers.get('set-device-token'), null);
  const stream = await fetch(
    `${origin}/api/v1/account/sync-notifications/stream`,
    {
      headers: { authorization: `Bearer ${desktopToken}` },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    },
  );
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.ok(stream.body);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (!text.includes('"version":"0"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value);
  }
  const published = await send(
    '/api/v1/account/sync-notifications',
    'POST',
    undefined,
    token,
  );
  assert.equal(published.status, 200);
  while (!text.includes('"version":"1"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value);
  }
  const folders = '/api/v1/account/library/folders';
  const folderId = crypto.randomUUID();
  const created = await send(
    folders,
    'POST',
    { id: folderId, name: '待读' },
    token,
  );
  assert.equal(created.status, 200);
  while (!text.includes('"version":"2"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value);
  }
  const changed = await send(
    `${folders}/${folderId}`,
    'PATCH',
    { name: '本周', baseVersion: '2' },
    token,
  );
  assert.equal(changed.status, 200);
  const snapshot = (await (
    await send(folders, 'GET', undefined, token)
  ).json()) as { data: { version: string; folders: { name: string }[] } };
  assert.equal(snapshot.data.version, '3');
  assert.equal(snapshot.data.folders[0]?.name, '本周');
  assert.equal(
    (
      await send(
        `${folders}/${folderId}`,
        'PATCH',
        { name: '过时', baseVersion: '2' },
        token,
      )
    ).status,
    409,
  );
  const tagId = crypto.randomUUID();
  const mutation = {
    operationId: crypto.randomUUID(),
    client: { id: crypto.randomUUID(), sequence: '1' },
    change: { type: 'tag.create', id: tagId, name: '同步标签' },
  };
  const base = '/api/v1/account/library';
  const tagResponse = await send(`${base}/mutations`, 'POST', mutation, token);
  assert.equal(tagResponse.status, 200);
  while (!text.includes('"version":"4"')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    text += decoder.decode(chunk.value);
  }
  const changes = await (
    await send(`${base}/changes?afterVersion=3`, 'GET', undefined, desktopToken)
  ).json();
  assert.deepEqual(changes, {
    data: {
      changes: [
        {
          resource: 'tag',
          id: tagId,
          entryId: null,
          deleted: false,
          version: '4',
        },
      ],
      untilVersion: '4',
      nextVersion: '4',
      hasMore: false,
    },
  });
  const tag = (await (
    await send(`${base}/tags/${tagId}`, 'GET', undefined, desktopToken)
  ).json()) as { data: { id: string; name: string } };
  assert.equal(tag.data.name, '同步标签');
  assert.equal(tag.data.id, tagId);
  abort.abort();
  await reader.cancel().catch(() => {});
  assert.equal(
    (await send('/api/auth/sign-out', 'POST', {}, token)).status,
    200,
  );
  assert.equal(
    (await send('/api/v1/account/sessions', 'GET', undefined, token)).status,
    401,
  );
  console.info(
    'Bun SQLite 完整入口、密码登录、账户查询、持久版本、SSE 和退出通过。',
  );
} finally {
  abort.abort();
  await app?.stop(true);
  await runtime.closeDatabase();
  nodemailer.createTransport = originalTransport;
  rmSync(directory, { recursive: true, force: true });
}
