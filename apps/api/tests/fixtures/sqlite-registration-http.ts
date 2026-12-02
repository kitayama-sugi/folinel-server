import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import nodemailer from 'nodemailer';
import { createSqliteAuth } from '../../src/auth/sqlite';
import { createSqliteRegistrationService } from '../../src/auth/sqlite-registration';
import { openSqliteDatabase } from '../../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import {
  account,
  auditEvent,
  loginDevice,
  session,
  user,
  verification,
} from '../../src/db/sqlite/schema';
import { openSqliteStore } from '../../src/db/sqlite/store';
import { createRegistrationRoutes } from '../../src/routes/auth-registration/routes';

// 本脚本自行创建并清理文件；即使继承外部配置也不访问真实库或 SMTP。
const directory = mkdtempSync(
  join(tmpdir(), 'folinel-sqlite-registration-bun-test-'),
);
const originalTransport = nodemailer.createTransport;
let code: string | undefined;
let deliveries = 0;
let rejectMail = false;
nodemailer.createTransport = (() => ({
  sendMail: async (message: { text: string }) => {
    deliveries += 1;
    if (rejectMail) throw new Error('隔离SMTP失败');
    code = /验证码是 ([0-9]{6})/.exec(message.text)?.[1];
    assert.ok(code);
    return {};
  },
})) as typeof nodemailer.createTransport;
Object.assign(process.env, {
  SMTP_HOST: '127.0.0.1',
  SMTP_PORT: '465',
  SMTP_SECURE: 'true',
  SMTP_USER: 'isolated',
  SMTP_PASSWORD: 'isolated',
  SMTP_FROM: 'noreply@whispera.ink',
});
let database: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined;
let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
const createApp = (current: Awaited<ReturnType<typeof openSqliteStore>>) =>
  new Elysia().use(
    createRegistrationRoutes(createSqliteRegistrationService(current)),
  );
let app: ReturnType<typeof createApp> | undefined;
try {
  const path = join(directory, 'registration.sqlite');
  await initializeSqliteDatabase(path);
  database = await openSqliteDatabase(path);
  store = await openSqliteStore(path);
  app = createApp(store).listen({ hostname: '127.0.0.1', port: 0 });
  assert.ok(app.server);
  const origin = `http://127.0.0.1:${app.server.port}`;
  const post = (endpoint: string, body: unknown) =>
    fetch(`${origin}/api/v1/auth/${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const email = 'bun-registration@example.test';
  const password = 'IsolatedRegistration123!';
  rejectMail = true;
  const failed = await post('register', { email, password });
  assert.equal(failed.status, 503);
  assert.equal(failed.headers.get('set-auth-token'), null);
  assert.equal((await database.db.select().from(verification)).length, 0);
  rejectMail = false;
  assert.equal((await post('register', { email, password })).status, 200);
  assert.equal((await database.db.select().from(user)).length, 0);
  assert.equal(deliveries, 2);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal(
    (await post('verify-registration', { email, password, otp: wrong })).status,
    400,
  );
  const answers = await Promise.all([
    post('verify-registration', { email, password, otp: code }),
    post('verify-registration', { email, password, otp: code }),
  ]);
  assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
  const response = answers.find((answer) => answer.status === 200);
  assert.ok(response);
  const body = (await response.json()) as {
    data: { token: string; user: { id: string } };
  };
  assert.equal(response.headers.get('set-auth-token'), body.data.token);
  assert.match(
    response.headers.get('set-device-token') ?? '',
    /^DEV-[a-f0-9]{64}$/,
  );
  assert.equal(response.headers.get('set-cookie'), null);
  for (const table of [user, account, loginDevice, session])
    assert.equal((await database.db.select().from(table)).length, 1);
  assert.equal((await database.db.select().from(auditEvent)).length, 2);
  const auth = createSqliteAuth(database.db, async () => {
    throw new Error('只验证已建立会话');
  });
  assert.equal(
    (
      await auth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${body.data.token}` }),
      })
    )?.user.id,
    body.data.user.id,
  );
  assert.equal(
    (await fetch(`${origin}/api/auth/sign-in/email-otp`, { method: 'POST' }))
      .status,
    404,
  );
  console.info('Bun SQLite 注册 HTTP、SMTP 失败、并发确认与绑定会话通过。');
} finally {
  await app?.stop();
  await store?.close();
  database?.close();
  nodemailer.createTransport = originalTransport;
  rmSync(directory, { recursive: true, force: true });
}
