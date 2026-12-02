import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSqliteAuth } from '../src/auth/sqlite';
import type { SqliteTransaction } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { account, session, user, verification } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';

vi.mock('../src/email/smtp', () => ({ sendRegistrationCode: vi.fn() }));
let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const gates: (() => void)[] = [];
const email = 'queue-auth@example.test';
const password = 'queue-test-password';
const authFor = (tx: SqliteTransaction) =>
  createSqliteAuth(tx, async (_record, context) => {
    if (context?.request) throw new Error('队列基础测试不能创建 HTTP 会话。');
  });
function gate() {
  const value = Promise.withResolvers<void>();
  gates.push(() => value.resolve());
  return { promise: value.promise, release: () => value.resolve() };
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-queue-auth-test-'));
  const path = join(directory, 'auth.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
});
afterEach(async () => {
  for (const release of gates.splice(0)) release();
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});
function issue() {
  return store.transaction((tx) =>
    authFor(tx).api.createVerificationOTP({ body: { email, type: 'sign-in' } }),
  );
}
async function confirm(tx: SqliteTransaction, otp: string) {
  const auth = authFor(tx);
  const result = await auth.api.signInEmailOTP({
    body: { email, otp },
    returnHeaders: true,
  });
  const headers = new Headers({
    authorization: `Bearer ${result.headers.get('set-auth-token')}`,
  });
  await auth.api.setPassword({ headers, body: { newPassword: password } });
  return headers;
}

describe('SQLite 队列中的认证与邮件等待', () => {
  it('等待 SMTP 替身期间保持独占，提交后下一请求才看到验证码', async () => {
    const sent = gate();
    const response = gate();
    const mail = vi.fn(async () => {
      sent.release();
      await response.promise;
    });
    const first = store.transaction(async (tx) => {
      await authFor(tx).api.createVerificationOTP({
        body: { email, type: 'sign-in' },
      });
      await mail();
    });
    await sent.promise;
    const query = vi.fn(async (tx: SqliteTransaction) =>
      tx.select().from(verification),
    );
    const second = store.transaction(query);
    expect(query).not.toHaveBeenCalled();
    response.release();
    await first;
    expect(await second).toHaveLength(1);
    expect(mail).toHaveBeenCalledOnce();
  });
  it('SMTP 替身失败回滚轮换、释放队列并重开连接，不重发邮件', async () => {
    const otp = await issue();
    const previous = await store.transaction((tx) =>
      tx.select().from(verification),
    );
    const sent = gate();
    const response = gate();
    const mail = vi.fn(async () => {
      sent.release();
      await response.promise;
      throw new Error('投递失败');
    });
    const first = store.transaction(async (tx) => {
      await authFor(tx).api.createVerificationOTP({
        body: { email, type: 'sign-in' },
      });
      await mail();
    });
    const failure = expect(first).rejects.toThrow('投递失败');
    await sent.promise;
    const second = store.transaction((tx) => tx.select().from(verification));
    response.release();
    await failure;
    expect(await second).toEqual(previous);
    expect(mail).toHaveBeenCalledOnce();
    const headers = await store.transaction((tx) => confirm(tx, otp));
    expect(
      (await store.transaction((tx) => authFor(tx).api.getSession({ headers })))
        ?.user.email,
    ).toBe(email);
  });
  it('确认失败后排队中的同码重试成功，不留下多余账号、凭据或会话', async () => {
    const otp = await issue();
    const ready = gate();
    const release = gate();
    const first = store.transaction(async (tx) => {
      await confirm(tx, otp);
      ready.release();
      await release.promise;
      throw new Error('后续业务失败');
    });
    const failure = expect(first).rejects.toThrow('后续业务失败');
    await ready.promise;
    const second = store.transaction((tx) => confirm(tx, otp));
    release.release();
    await failure;
    const headers = await second;
    await store.transaction(async (tx) => {
      expect(await tx.select().from(user)).toHaveLength(1);
      expect(await tx.select().from(account)).toHaveLength(1);
      expect(await tx.select().from(session)).toHaveLength(1);
      expect(await tx.select().from(verification)).toEqual([]);
      expect((await authFor(tx).api.getSession({ headers }))?.user.role).toBe(
        'user',
      );
    });
  });
  it('同码并发确认只能成功一次，失败后的后续查询仍可用', async () => {
    const otp = await issue();
    const results = await Promise.allSettled([
      store.transaction((tx) => confirm(tx, otp)),
      store.transaction((tx) => confirm(tx, otp)),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      await store.transaction(async (tx) => tx.select().from(session)),
    ).toHaveLength(1);
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toHaveLength(1);
  });
});
