import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler } from '../src/auth/config';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import { auditEvent, deviceCode, session, user } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import {
  qrCreationLimiter,
  qrPollingLimiter,
  qrReviewLimiter,
} from '../src/routes/qr-login/access';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
const actors: Array<{ id: string; token: string }> = [];
const publicPath = '/api/v1/auth/extension-login';
const accountPath = '/api/v1/account/extension-login';
type Code = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: string;
  expiresIn: number;
  interval: number;
};
async function actor(role: 'user' | 'admin' | 'super_admin' = 'user') {
  const current = { id: randomUUID(), token: randomUUID() };
  await store.transaction(async (tx) => {
    await tx.insert(user).values({
      id: current.id,
      name: '官网授权测试',
      email: `${current.id}@example.test`,
      emailVerified: true,
      role,
    });
    await tx.insert(session).values({
      id: randomUUID(),
      userId: current.id,
      token: current.token,
      expiresAt: new Date(Date.now() + 3600000),
    });
  });
  actors.push(current);
  return current;
}
function post(path: string, body: unknown, token?: string) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}
async function create(path = publicPath): Promise<Code> {
  const response = await post(`${path}/requests`, {});
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return ((await response.json()) as { data: Code }).data;
}
function review(code: Code, token: string) {
  return post(`${accountPath}/review`, { userCode: code.userCode }, token);
}
async function approve(code: Code, token: string) {
  expect((await review(code, token)).status).toBe(200);
  const response = await post(
    `${accountPath}/approve`,
    { userCode: code.userCode },
    token,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ data: { status: 'approved' } });
}
function poll(code: Code, path = publicPath) {
  return post(`${path}/poll`, { deviceCode: code.deviceCode });
}
async function rejected(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) },
  });
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(response.headers.has('set-auth-token')).toBe(false);
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-extension-test-'));
  const path = join(directory, 'api.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path, { maxPending: 64 });
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  await qrCreationLimiter.delete('create');
  await qrPollingLimiter.delete('poll');
  app = createApp(authHandler, { docsEnabled: false });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    actors.map((current) => qrReviewLimiter.delete(current.id)),
  );
  actors.length = 0;
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('浏览器插件仅官网授权登录', () => {
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 官网批准后创建独立会话，保留官网且不发布凭据到URL或审计',
    async (role) => {
      const current = await actor(role);
      const code = await create();
      expect(code).toMatchObject({ interval: 5, expiresIn: 300 });
      expect(code.verificationUri).toBe(
        `https://whispera.ink/extension-authorize?user_code=${code.userCode}`,
      );
      expect(code.verificationUri).not.toContain(code.deviceCode);
      const inspected = await review(code, current.token);
      expect(await inspected.json()).toEqual({
        data: {
          userCode: code.userCode,
          clientName: 'Lateron 浏览器扩展',
          status: 'pending',
          expiresAt: code.expiresAt,
        },
      });
      await approve(code, current.token);
      const response = await poll(code);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.has('set-cookie')).toBe(false);
      const { data } = (await response.json()) as {
        data: { status: string; token: string };
      };
      expect(data).toMatchObject({
        status: 'authorized',
        token: expect.any(String),
      });
      expect(data.token).not.toBe(current.token);
      const state = await store.transaction(async (tx) => ({
        sessions: await tx.select().from(session),
        audits: await tx.select().from(auditEvent),
        codes: await tx.select().from(deviceCode),
      }));
      expect(state.sessions).toHaveLength(2);
      expect(state.sessions.every((entry) => entry.userId === current.id)).toBe(
        true,
      );
      expect(state.codes).toHaveLength(0);
      expect(state.audits.map((event) => event.eventType).sort()).toEqual([
        'session.extension_approved',
        'session.extension_logged_in',
      ]);
      for (const secret of [
        current.token,
        data.token,
        code.userCode,
        code.deviceCode,
      ])
        expect(JSON.stringify(state.audits)).not.toContain(secret);
      await rejected(await poll(code), 404, 'EXTENSION_LOGIN_INVALID');
    },
  );
  it('未查看不能直接批准；未登录不能查看或确认', async () => {
    const current = await actor();
    const code = await create();
    for (const action of ['review', 'approve', 'deny'])
      await rejected(
        await post(`${accountPath}/${action}`, { userCode: code.userCode }),
        401,
        'UNAUTHORIZED',
      );
    await rejected(
      await post(
        `${accountPath}/approve`,
        { userCode: code.userCode },
        current.token,
      ),
      409,
      'EXTENSION_LOGIN_PROCESSED',
    );
  });
  it('查看不自动批准，官方持久限制轮询频率', async () => {
    const current = await actor();
    const code = await create();
    expect((await review(code, current.token)).status).toBe(200);
    expect(await (await poll(code)).json()).toEqual({
      data: { status: 'pending', interval: 5 },
    });
    const limited = await poll(code);
    expect(limited.headers.get('retry-after')).toMatch(/^[1-9][0-9]*$/);
    await rejected(limited, 429, 'RATE_LIMITED');
  });
  it('其他账号不能接管已查看的请求', async () => {
    const owner = await actor(),
      other = await actor(),
      code = await create();
    expect((await review(code, owner.token)).status).toBe(200);
    for (const action of ['review', 'approve', 'deny'])
      await rejected(
        await post(
          `${accountPath}/${action}`,
          { userCode: code.userCode },
          other.token,
        ),
        403,
        'EXTENSION_LOGIN_CLAIMED',
      );
  });
  it('拒绝后不能创建插件会话', async () => {
    const current = await actor(),
      code = await create();
    await review(code, current.token);
    expect(
      (
        await post(
          `${accountPath}/deny`,
          { userCode: code.userCode },
          current.token,
        )
      ).status,
    ).toBe(200);
    await rejected(await poll(code), 403, 'EXTENSION_LOGIN_DENIED');
    expect(
      await store.transaction((tx) => tx.select().from(session)),
    ).toHaveLength(1);
  });
  it('批准官网会话被撤销后禁止领取', async () => {
    const current = await actor(),
      code = await create();
    await approve(code, current.token);
    await store.transaction((tx) =>
      tx.delete(session).where(eq(session.token, current.token)),
    );
    // 批准会话的外键级联清除请求，领取方只能得到不存在。
    await rejected(await poll(code), 404, 'EXTENSION_LOGIN_INVALID');
  });
  it('批准后账号停用仍禁止领取', async () => {
    const current = await actor(),
      code = await create();
    await approve(code, current.token);
    await store.transaction((tx) =>
      tx.update(user).set({ banned: true }).where(eq(user.id, current.id)),
    );
    await rejected(await poll(code), 403, 'EXTENSION_LOGIN_APPROVAL_INVALID');
  });
  it('过期请求不能查看或领取', async () => {
    const current = await actor(),
      code = await create();
    await store.transaction((tx) =>
      tx
        .update(deviceCode)
        .set({ expiresAt: new Date(0) })
        .where(eq(deviceCode.userCode, code.userCode)),
    );
    await rejected(
      await review(code, current.token),
      410,
      'EXTENSION_LOGIN_EXPIRED',
    );
    await rejected(await poll(code), 410, 'EXTENSION_LOGIN_EXPIRED');
  });
  it('桌面请求码与插件请求码双向隔离', async () => {
    const current = await actor(),
      extension = await create(),
      desktop = await create('/api/v1/auth/qr-login');
    await rejected(
      await review(desktop, current.token),
      404,
      'EXTENSION_LOGIN_INVALID',
    );
    await rejected(await poll(desktop), 404, 'EXTENSION_LOGIN_INVALID');
    await rejected(
      await post(
        '/api/v1/account/qr-login/review',
        { userCode: extension.userCode },
        current.token,
      ),
      404,
      'QR_LOGIN_INVALID',
    );
    await rejected(
      await poll(extension, '/api/v1/auth/qr-login'),
      404,
      'QR_LOGIN_INVALID',
    );
  });
  it('并发领取只创建一条插件会话', async () => {
    const current = await actor(),
      code = await create();
    await approve(code, current.token);
    const responses = await Promise.all([poll(code), poll(code)]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 404,
    ]);
    expect(
      await store.transaction((tx) => tx.select().from(session)),
    ).toHaveLength(2);
  });
  it('非法码与夹带账号、scope、回调地址均不能改写授权主体', async () => {
    await rejected(
      await post(`${publicPath}/poll`, { deviceCode: 'bad' }),
      422,
      'INVALID_REQUEST',
    );
    const response = await post(`${publicPath}/requests`, {
      clientId: 'attacker',
      userId: 'other',
      scope: 'admin',
      redirectUri: 'https://attacker.example',
    });
    // Elysia 可能拒绝或剥离额外字段，但不能让它们影响实际客户端与地址。
    if (response.status === 422) return;
    expect(response.status).toBe(200);
    const { data } = (await response.json()) as { data: Code };
    expect(data.verificationUri).toMatch(
      /^https:\/\/whispera\.ink\/extension-authorize\?user_code=/,
    );
    const [row] = await store.transaction((tx) => tx.select().from(deviceCode));
    expect(row?.clientId).toBe('folinel-extension');
    expect(row?.userId).toBeNull();
  });
});

it('插件授权契约公开五个入口，确认需Bearer且不开放原生路由', async () => {
  const response = await createApp(undefined, { docsEnabled: true }).handle(
    new Request('http://localhost/docs/json'),
  );
  const { paths } = (await response.json()) as {
    paths: Record<string, unknown>;
  };
  for (const action of ['review', 'approve', 'deny']) {
    expect(paths[`${accountPath}/${action}`]).toMatchObject({
      post: { security: [{ bearerAuth: [] }] },
    });
  }
  expect(paths[`${publicPath}/requests`]).toMatchObject({
    post: { responses: { 200: expect.any(Object), 429: expect.any(Object) } },
  });
  expect(paths[`${publicPath}/poll`]).toMatchObject({
    post: { responses: { 200: expect.any(Object), 410: expect.any(Object) } },
  });
  expect(
    Object.keys(paths).some((path) => path.startsWith('/api/auth/device')),
  ).toBe(false);
});
