import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler, createTransactionAuth } from '../src/auth/config';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import { account, session, user } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const password = 'IsolatedPassword123!';
const email = 'session-removal@example.test';
let userId: string;
let token: string;

function request(path: string, method = 'GET', bearer = token, body?: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-session-removal-'));
  const path = join(directory, 'account.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  userId = randomUUID();
  token = randomUUID();
  await store.transaction(async (tx) => {
    await tx.insert(user).values({
      id: userId,
      email,
      name: '隔离账号',
      emailVerified: true,
      role: 'super_admin',
    });
    const context = await createTransactionAuth(tx).$context;
    await tx.insert(account).values({
      id: randomUUID(),
      userId,
      accountId: userId,
      providerId: 'credential',
      password: await context.password.hash(password),
    });
    await tx.insert(session).values({
      id: randomUUID(),
      userId,
      token,
      expiresAt: new Date(Date.now() + 3600000),
    });
  });
  app = createApp(authHandler, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('删除设备及会话管理，保留基础认证', () => {
  it('扩展在不携带站点 Cookie 时可使用邮箱登录和退出', async () => {
    const origin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const post = (path: string, body: object, bearer?: string) =>
      app.handle(
        new Request(`http://localhost/api/auth/${path}`, {
          method: 'POST',
          headers: {
            origin,
            'content-type': 'application/json',
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'cors',
            ...(bearer && { authorization: `Bearer ${bearer}` }),
          },
          body: JSON.stringify(body),
        }),
      );
    const response = await post('sign-in/email', { email, password });
    expect(response.status).toBe(200);
    const bearer = response.headers.get('set-auth-token');
    if (!bearer) throw new Error('未收到登录回执');
    expect((await post('sign-out', {}, bearer)).status).toBe(200);
  });

  it('普通基础会话无需设备关联即可查询和选库', async () => {
    const current = await request('/api/auth/get-session');
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({
      user: { id: userId },
      session: { userId },
    });
    expect((await request('/api/v1/account/library/crdt-access')).status).toBe(
      200,
    );
    expect(
      (await request('/api/v1/account/library/crdt-access', 'GET', '')).status,
    ).toBe(401);
  });

  it('有效会话也不能再读写旧通知或建立旧 SSE', async () => {
    const path = '/api/v1/account/sync-notifications';
    expect((await request(path)).status).toBe(404);
    expect((await request(path, 'POST')).status).toBe(404);
    expect((await request(`${path}/stream`)).status).toBe(404);
  });

  it('连续登录超过两次不受设备限额、不替换旧会话，退出只撤销当前会话', async () => {
    const tokens = [];
    for (let index = 0; index < 4; index++) {
      const response = await request('/api/auth/sign-in/email', 'POST', '', {
        email,
        password,
      });
      expect(response.status).toBe(200);
      expect(response.headers.has('set-device-token')).toBe(false);
      const bearer = response.headers.get('set-auth-token');
      expect(bearer).toBeTruthy();
      tokens.push(bearer as string);
    }
    expect(new Set(tokens).size).toBe(4);
    expect(
      (await request('/api/auth/sign-out', 'POST', tokens[0], {})).status,
    ).toBe(200);
    expect(
      (await request('/api/v1/account/library/crdt-access', 'GET', tokens[0]))
        .status,
    ).toBe(401);
    for (const bearer of tokens.slice(1))
      expect(
        (await request('/api/v1/account/library/crdt-access', 'GET', bearer))
          .status,
      ).toBe(200);
  });

  it('本人和后台设备/会话管理接口及原生绕过入口全部关闭', async () => {
    for (const path of [
      '/api/v1/account/devices',
      '/api/v1/account/sessions',
      `/api/v1/admin/users/${userId}/sessions`,
    ]) {
      for (const method of ['GET', 'DELETE'])
        expect((await request(path, method)).status).toBe(404);
      expect((await request(`${path}/${randomUUID()}`, 'DELETE')).status).toBe(
        404,
      );
    }
    for (const path of [
      '/api/auth/list-sessions',
      '/api/auth/revoke-session',
      '/api/auth/revoke-sessions',
      '/api/auth/admin/list-user-sessions',
      '/api/auth/admin/revoke-user-session',
    ])
      expect((await request(path, 'POST', token, {})).status).toBe(404);
  });
});
