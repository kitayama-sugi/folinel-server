import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { authHandler } from '../src/auth/config';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import {
  auditEvent,
  deviceCode,
  membership,
  session,
  user,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import {
  qrCreationLimiter,
  qrPollingLimiter,
  qrReviewLimiter,
} from '../src/routes/qr-login/access';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;
type Actor = {
  id: string;
  token: string;
  sessionId: string;
};
type RequestCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: string;
  expiresIn: number;
  interval: number;
};
const actors: Actor[] = [];
const publicPath = '/api/v1/auth/qr-login';
const phonePath = '/api/v1/account/qr-login';
async function install(id: string): Promise<Actor> {
  return store.transaction(async (tx) => {
    const sessionId = randomUUID(),
      token = randomUUID();
    await tx.insert(session).values({
      id: sessionId,
      token,
      userId: id,
      expiresAt: new Date(Date.now() + 3600000),
    });
    return { id, sessionId, token };
  });
}
async function seed(
  role: 'user' | 'admin' | 'super_admin' = 'user',
  pro = false,
) {
  const id = randomUUID();
  await store.transaction(async (tx) => {
    await tx.insert(user).values({
      id,
      email: `${id}@example.test`,
      name: '扫码测试',
      emailVerified: true,
      role,
    });
    if (pro)
      await tx.insert(membership).values({
        userId: id,
        plan: 'pro',
        expiresAt: new Date(Date.now() + 86400000),
      });
  });
  const actor = await install(id);
  actors.push(actor);
  return actor;
}
function post(
  path: string,
  body: unknown,
  actor?: Actor,
  headers: Record<string, string> = {},
) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(actor ? { authorization: `Bearer ${actor.token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
}
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({
    error: { code, message: expect.any(String) },
  });
  expect(response.headers.get('set-device-token')).toBeNull();
  expect(response.headers.get('set-auth-token')).toBeNull();
  expect(response.headers.get('set-cookie')).toBeNull();
}
async function create(): Promise<RequestCode> {
  const response = await post(`${publicPath}/requests`, {});
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  return ((await response.json()) as { data: RequestCode }).data;
}
async function approve(actor: Actor, code: RequestCode) {
  const review = await post(
    `${phonePath}/review`,
    { userCode: code.userCode },
    actor,
  );
  expect(review.status).toBe(200);
  expect(await review.json()).toEqual({
    data: {
      userCode: code.userCode,
      clientName: 'Folinel 桌面端',
      status: 'pending',
      expiresAt: code.expiresAt,
    },
  });
  const approved = await post(
    `${phonePath}/approve`,
    { userCode: code.userCode },
    actor,
  );
  expect(approved.status).toBe(200);
  expect(await approved.json()).toEqual({ data: { status: 'approved' } });
}
function poll(code: RequestCode) {
  return post(`${publicPath}/poll`, { deviceCode: code.deviceCode }, undefined);
}
async function rows() {
  return store.transaction(async (tx) => ({
    sessions: await tx.select().from(session),
    codes: await tx.select().from(deviceCode),
    audits: await tx.select().from(auditEvent),
  }));
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-qr-test-'));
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
  await Promise.all(actors.map((actor) => qrReviewLimiter.delete(actor.id)));
  actors.length = 0;
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('手机扫码授权与桌面独立会话', () => {
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 完整流程保留手机，只在提交后返回桌面凭据',
    async (role) => {
      const actor = await seed(role),
        code = await create();
      expect(code).toMatchObject({ expiresIn: 300, interval: 5 });
      expect(code.deviceCode).toMatch(/^[a-zA-Z0-9]{40}$/);
      expect(code.userCode).toHaveLength(32);
      expect(code.verificationUri).toBe(
        `folinel://login/qr?user_code=${code.userCode}`,
      );
      expect(code.verificationUri).not.toContain(code.deviceCode);
      await approve(actor, code);
      const response = await poll(code),
        body = (await response.json()) as {
          data: { status: string; token: string; expiresIn: number };
        };
      expect(response.status).toBe(200);
      expect(body).toEqual({
        data: {
          status: 'authorized',
          token: expect.any(String),
          expiresIn: expect.any(Number),
        },
      });
      expect(response.headers.has('set-device-token')).toBe(false);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      const state = await rows();
      expect(state.codes).toHaveLength(0);
      expect(state.sessions).toHaveLength(2);
      expect(state.sessions.some((entry) => entry.token === actor.token)).toBe(
        true,
      );
      expect(
        state.sessions.find((entry) => entry.token === body.data.token)?.userId,
      ).toBe(actor.id);
      expect(state.audits.map((entry) => entry.eventType).sort()).toEqual([
        'session.qr_approved',
        'session.qr_logged_in',
      ]);
      const projected = JSON.stringify(state.audits);
      for (const secret of [
        actor.token,
        body.data.token,
        code.deviceCode,
        code.userCode,
      ]) {
        assert.ok(secret);
        expect(projected).not.toContain(secret);
      }
      await error(await poll(code), 404, 'QR_LOGIN_INVALID');
      const get = (path: string) =>
        app.handle(
          new Request(`http://localhost${path}`, {
            headers: { authorization: `Bearer ${body.data.token}` },
          }),
        );
      expect(await (await get('/api/auth/get-session')).json()).toMatchObject({
        user: { id: actor.id },
      });
      const access = await get('/api/v1/account/library/crdt-access');
      expect(await access.json()).toMatchObject({
        data: {
          ownerId: actor.id,
          libraryId: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      const business = await app.handle(
        new Request('http://localhost/api/v1/account/memberships', {
          headers: { authorization: `Bearer ${body.data.token}` },
        }),
      );
      expect(business.status).toBe(200);
      expect(
        ((await business.json()) as { data: { memberships: unknown[] } }).data
          .memberships,
      ).toHaveLength(2);
    },
  );
  it('未批准只返回等待，持久保存轮询时间并拒绝五秒内重试', async () => {
    const code = await create();
    expect(await (await poll(code)).json()).toEqual({
      data: { status: 'pending', interval: 5 },
    });
    expect((await rows()).codes[0]?.lastPolledAt).toBeInstanceOf(Date);
    const fast = await poll(code);
    expect(Number(fast.headers.get('retry-after'))).toBeGreaterThan(0);
    await error(fast, 429, 'RATE_LIMITED');
    await store.transaction((tx) =>
      tx.update(deviceCode).set({ lastPolledAt: new Date(Date.now() - 5001) }),
    );
    expect((await poll(code)).status).toBe(200);
    expect((await rows()).sessions).toEqual([]);
  });
  it('必须先查看，明确拒绝不可领取且不能再批准', async () => {
    const actor = await seed(),
      code = await create();
    await error(
      await post(`${phonePath}/approve`, { userCode: code.userCode }, actor),
      409,
      'QR_LOGIN_PROCESSED',
    );
    expect(
      (await post(`${phonePath}/review`, { userCode: code.userCode }, actor))
        .status,
    ).toBe(200);
    expect(
      (await post(`${phonePath}/deny`, { userCode: code.userCode }, actor))
        .status,
    ).toBe(200);
    await error(
      await post(`${phonePath}/approve`, { userCode: code.userCode }, actor),
      409,
      'QR_LOGIN_PROCESSED',
    );
    await error(await poll(code), 403, 'QR_LOGIN_DENIED');
    await error(await poll(code), 404, 'QR_LOGIN_INVALID');
    expect((await rows()).sessions).toHaveLength(1);
    expect((await rows()).audits.map((entry) => entry.eventType)).toEqual([
      'session.qr_denied',
    ]);
  });
  it('批准不能重放，也不能改为拒绝', async () => {
    const actor = await seed(),
      code = await create();
    await approve(actor, code);
    for (const operation of ['approve', 'deny'])
      await error(
        await post(
          `${phonePath}/${operation}`,
          { userCode: code.userCode },
          actor,
        ),
        409,
        'QR_LOGIN_PROCESSED',
      );
  });
  it('先查看的账号固定，其他账号不能查看、批准或拒绝', async () => {
    const actor = await seed(),
      other = await seed(),
      code = await create();
    expect(
      (await post(`${phonePath}/review`, { userCode: code.userCode }, actor))
        .status,
    ).toBe(200);
    for (const operation of ['review', 'approve', 'deny'])
      await error(
        await post(
          `${phonePath}/${operation}`,
          { userCode: code.userCode },
          other,
        ),
        403,
        'QR_LOGIN_CLAIMED',
      );
  });
  it('并发批准只产生一次审计，并发领取只创建一个桌面会话', async () => {
    const actor = await seed(),
      code = await create();
    await post(`${phonePath}/review`, { userCode: code.userCode }, actor);
    expect(
      (
        await Promise.all(
          [1, 2].map(() =>
            post(`${phonePath}/approve`, { userCode: code.userCode }, actor),
          ),
        )
      )
        .map((r) => r.status)
        .sort(),
    ).toEqual([200, 409]);
    expect(
      (await Promise.all([poll(code), poll(code)])).map((r) => r.status).sort(),
    ).toEqual([200, 404]);
    const state = await rows();
    expect(state.sessions).toHaveLength(2);
    expect(
      state.audits.filter(
        (entry) => entry.eventType === 'session.qr_logged_in',
      ),
    ).toHaveLength(1);
  });
});

describe('手机认证和授权失效', () => {
  it.each(['review', 'approve', 'deny'])(
    '%s 不接受匿名、Cookie 或错误 Bearer',
    async (operation) => {
      const actor = await seed(),
        code = await create();
      for (const headers of [
        {},
        { cookie: `better-auth.session_token=${actor.token}` },
        { authorization: 'Bearer wrong' },
      ]) {
        await error(
          await post(
            `${phonePath}/${operation}`,
            { userCode: code.userCode },
            undefined,
            headers,
          ),
          401,
          'UNAUTHORIZED',
        );
      }
    },
  );
  it.each(['expired', 'banned', 'unverified', 'impersonated'] as const)(
    '%s 手机不能查看请求',
    async (kind) => {
      const actor = await seed(),
        code = await create();
      await store.transaction(async (tx) => {
        if (kind === 'expired')
          await tx.update(session).set({ expiresAt: new Date(Date.now() - 1) });
        if (kind === 'banned') await tx.update(user).set({ banned: true });
        if (kind === 'unverified')
          await tx.update(user).set({ emailVerified: false });
        if (kind === 'impersonated')
          await tx.update(session).set({ impersonatedBy: actor.id });
      });
      const status = kind === 'expired' ? 401 : 403;
      await error(
        await post(`${phonePath}/review`, { userCode: code.userCode }, actor),
        status,
        status === 401
          ? 'UNAUTHORIZED'
          : kind === 'unverified'
            ? 'EMAIL_NOT_VERIFIED'
            : 'FORBIDDEN',
      );
      expect((await rows()).codes[0]?.userId).toBeNull();
    },
  );
  it.each([
    'revoked',
    'expired',
    'banned',
    'unverified',
    'impersonated',
  ] as const)('批准后手机 %s，桌面不能领取', async (kind) => {
    const actor = await seed(),
      code = await create();
    await approve(actor, code);
    await store.transaction(async (tx) => {
      if (kind === 'revoked') await tx.delete(session);
      if (kind === 'expired')
        await tx.update(session).set({ expiresAt: new Date(Date.now() - 1) });
      if (kind === 'banned') await tx.update(user).set({ banned: true });
      if (kind === 'unverified')
        await tx.update(user).set({ emailVerified: false });
      if (kind === 'impersonated')
        await tx.update(session).set({ impersonatedBy: actor.id });
    });
    await error(
      await poll(code),
      kind === 'revoked' ? 404 : 403,
      kind === 'revoked' ? 'QR_LOGIN_INVALID' : 'QR_LOGIN_APPROVAL_INVALID',
    );
    const state = await rows();
    expect(state.codes).toHaveLength(0);
    expect(state.sessions.length).toBeLessThanOrEqual(1);
  });
  it('过期请求不能查看或领取；清理后重放为不存在', async () => {
    const actor = await seed(),
      code = await create();
    await store.transaction((tx) =>
      tx.update(deviceCode).set({ expiresAt: new Date(Date.now() - 1) }),
    );
    await error(
      await post(`${phonePath}/review`, { userCode: code.userCode }, actor),
      410,
      'QR_LOGIN_EXPIRED',
    );
    await error(await poll(code), 410, 'QR_LOGIN_EXPIRED');
    await error(await poll(code), 404, 'QR_LOGIN_INVALID');
  });
});

describe('独立基础会话和事务回滚', () => {
  it('Free 已有两条会话仍能扫码登录，旧会话保持有效', async () => {
    const actor = await seed(),
      desktop = await install(actor.id),
      code = await create();
    await approve(actor, code);
    expect((await poll(code)).status).toBe(200);
    expect((await rows()).sessions).toHaveLength(3);
    expect(
      (await rows()).sessions.some((s) => s.id === desktop.sessionId),
    ).toBe(true);
  });
  it('新桌面登录不替换其他基础会话，手机保持原会话', async () => {
    const actor = await seed(),
      desktop = await install(actor.id),
      code = await create();
    await approve(actor, code);
    const response = await poll(code);
    expect(response.status).toBe(200);
    expect(response.headers.has('set-device-token')).toBe(false);
    const state = await rows();
    expect(state.sessions).toHaveLength(3);
    expect(state.sessions.some((s) => s.id === actor.sessionId)).toBe(true);
    expect(state.sessions.some((s) => s.id === desktop.sessionId)).toBe(true);
  });
  it('Pro 到期不撤销手机授权或已有基础会话', async () => {
    const actor = await seed('user', true);
    await install(actor.id);
    const code = await create();
    await approve(actor, code);
    expect((await poll(code)).status).toBe(200);
    expect((await rows()).sessions).toHaveLength(3);
    const next = await create();
    await approve(actor, next);
    await store.transaction((tx) =>
      tx.update(membership).set({ expiresAt: new Date(Date.now() - 1) }),
    );
    const response = await poll(next);
    expect(response.status).toBe(200);
    expect((await rows()).sessions).toHaveLength(4);
  });
  it('两个独立授权请求可并发领取，各消费一次', async () => {
    const actor = await seed(),
      first = await create(),
      second = await create();
    await approve(actor, first);
    await approve(actor, second);
    expect(
      (await Promise.all([poll(first), poll(second)]))
        .map((r) => r.status)
        .sort(),
    ).toEqual([200, 200]);
    expect((await rows()).sessions).toHaveLength(3);
    expect((await rows()).codes).toHaveLength(0);
  });
  it('旧设备请求头不能选择另一个账号或替换授权手机', async () => {
    const actor = await seed(),
      other = await seed(),
      code = await create();
    await approve(actor, code);
    const response = await post(
      `${publicPath}/poll`,
      { deviceCode: code.deviceCode },
      undefined,
      { 'x-device-token': other.id },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { token: string } };
    const state = await rows();
    expect(
      state.sessions.find((s) => s.token === body.data.token)?.userId,
    ).toBe(actor.id);
    expect(state.sessions.some((s) => s.id === actor.sessionId)).toBe(true);
  });
  it.each(['session', 'audit', 'commit'] as const)(
    '%s 保存失败不发布凭据，码／设备／会话／审计完整回滚',
    async (stage) => {
      const actor = await seed(),
        code = await create();
      await approve(actor, code);
      await store.transaction(async (tx) => {
        if (stage === 'session')
          await tx.run(
            sql`create trigger reject_qr before insert on session begin select raise(abort, 'injected'); end`,
          );
        if (stage === 'audit')
          await tx.run(
            sql`create trigger reject_qr before insert on audit_event when new.event_type='session.qr_logged_in' begin select raise(abort, 'injected'); end`,
          );
        if (stage === 'commit') {
          await tx.run(
            sql`create table deferred_qr(user_id text references user(id) deferrable initially deferred)`,
          );
          await tx.run(
            sql`create trigger reject_qr after insert on session begin insert into deferred_qr values ('missing'); end`,
          );
        }
      });
      const before = await rows();
      await error(await poll(code), 500, 'INTERNAL_SERVER_ERROR');
      expect(await rows()).toEqual(before);
      await store.transaction((tx) => tx.run(sql`drop trigger reject_qr`));
      expect((await poll(code)).status).toBe(200);
    },
  );
  it('批准审计失败回滚官方批准状态，允许之后重试', async () => {
    const actor = await seed(),
      code = await create();
    await post(`${phonePath}/review`, { userCode: code.userCode }, actor);
    await store.transaction((tx) =>
      tx.run(
        sql`create trigger reject_qr before insert on audit_event begin select raise(abort, 'injected'); end`,
      ),
    );
    const before = await rows();
    await error(
      await post(`${phonePath}/approve`, { userCode: code.userCode }, actor),
      500,
      'INTERNAL_SERVER_ERROR',
    );
    expect(await rows()).toEqual(before);
    await store.transaction((tx) => tx.run(sql`drop trigger reject_qr`));
    expect(
      (await post(`${phonePath}/approve`, { userCode: code.userCode }, actor))
        .status,
    ).toBe(200);
  });
});

describe('输入、原生绕过与资源边界', () => {
  it.each([
    '/device/code',
    '/device/token',
    '/device/approve',
    '/device/deny',
    '/device',
  ])('官方 %s 不开放为旁路', async (path) => {
    const response =
      path === '/device'
        ? await app.handle(
            new Request(`http://localhost/api/auth${path}?user_code=test`),
          )
        : await post(`/api/auth${path}`, {});
    await error(response, 404, 'NOT_FOUND');
  });
  it('非法码返回脱敏错误，不创建会话', async () => {
    await error(
      await post(`${publicPath}/poll`, { deviceCode: 'invalid' }),
      422,
      'INVALID_REQUEST',
    );
    await error(
      await post(`${phonePath}/review`, { userCode: 'invalid' }),
      422,
      'INVALID_REQUEST',
    );
    expect((await rows()).sessions).toEqual([]);
  });
  it('二维码中的公开 userCode 不能替代桌面秘密领取', async () => {
    const actor = await seed(),
      code = await create();
    await approve(actor, code);
    await error(
      await post(`${publicPath}/poll`, { deviceCode: code.userCode }),
      422,
      'INVALID_REQUEST',
    );
    await error(
      await post(`${publicPath}/poll`, { deviceCode: 'A'.repeat(40) }),
      404,
      'QR_LOGIN_INVALID',
    );
  });
  it('客户端不能预指定账号、scope 或 client_id', async () => {
    const response = await post(`${publicPath}/requests`, {
      userId: 'victim',
      client_id: 'other',
      scope: 'admin',
      role: 'super_admin',
    });
    await error(response, 422, 'INVALID_REQUEST');
    expect((await rows()).codes).toEqual([]);
  });
  it.each(['create', 'poll', 'review'] as const)(
    '%s 限流带 Retry-After，不写入额外状态',
    async (kind) => {
      const actor = await seed(),
        code = await create();
      const before = await rows();
      if (kind === 'create') await qrCreationLimiter.consume('create', 29);
      if (kind === 'poll') await qrPollingLimiter.consume('poll', 600);
      if (kind === 'review') await qrReviewLimiter.consume(actor.id, 30);
      const response =
        kind === 'create'
          ? await post(`${publicPath}/requests`, {})
          : kind === 'poll'
            ? await poll(code)
            : await post(
                `${phonePath}/review`,
                { userCode: code.userCode },
                actor,
              );
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
      await error(response, 429, 'RATE_LIMITED');
      expect(await rows()).toEqual(before);
    },
  );
  it('申请时清理过期记录，最多保存一千个有效请求', async () => {
    await store.transaction(async (tx) => {
      const now = Date.now();
      for (let start = 0; start < 1000; start += 100) {
        await tx.insert(deviceCode).values(
          Array.from({ length: 100 }, (_, offset) => ({
            id: `seed-${start + offset}`,
            deviceCode: `private-${start + offset}`,
            userCode: `public-${start + offset}`,
            expiresAt: new Date(now + 300000),
            status: 'pending' as const,
            clientId: 'folinel-desktop',
          })),
        );
      }
    });
    await error(await post(`${publicPath}/requests`, {}), 429, 'RATE_LIMITED');
    await store.transaction((tx) =>
      tx.update(deviceCode).set({ expiresAt: new Date(Date.now() - 1) }),
    );
    await create();
    expect((await rows()).codes).toHaveLength(1);
  });
});

describe('请求途中失效与真实退出入口', () => {
  it('建桌面会话期间手机到期，完整回滚后可以重新尝试', async () => {
    const actor = await seed(),
      code = await create();
    await approve(actor, code);
    await store.transaction((tx) =>
      tx.run(
        sql`create trigger expire_phone after insert on session begin update session set expires_at=1 where id<>new.id and user_id=new.user_id; end`,
      ),
    );
    const before = await rows();
    await error(await poll(code), 403, 'QR_LOGIN_APPROVAL_INVALID');
    expect(await rows()).toEqual(before);
    await store.transaction((tx) => tx.run(sql`drop trigger expire_phone`));
    expect((await poll(code)).status).toBe(200);
  });
  it('手机通过原生退出后，已批准请求不可领取', async () => {
    const actor = await seed(),
      code = await create();
    await approve(actor, code);
    expect((await post('/api/auth/sign-out', {}, actor)).status).toBe(200);
    await error(await poll(code), 404, 'QR_LOGIN_INVALID');
    expect((await rows()).sessions).toEqual([]);
  });
  it('损坏 JSON 返回 400，未知字段不能改变批准主体', async () => {
    const response = await app.handle(
      new Request(`http://localhost${publicPath}/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      }),
    );
    await error(response, 400, 'INVALID_JSON');
    const actor = await seed(),
      code = await create();
    await post(`${phonePath}/review`, { userCode: code.userCode }, actor);
    await error(
      await post(
        `${phonePath}/approve`,
        { userCode: code.userCode, userId: 'victim' },
        actor,
      ),
      422,
      'INVALID_REQUEST',
    );
    expect((await rows()).codes[0]).toMatchObject({
      userId: actor.id,
      status: 'pending',
      approvalSessionId: null,
    });
  });
});
