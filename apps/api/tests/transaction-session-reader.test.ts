import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  createTransactionAuth,
  enforceSessionDevicePolicy,
  readTransactionSession,
} from '../src/auth/config';
import { createDeviceLoginAttempt } from '../src/auth/device-policy';
import { requireTransactionAccountSession } from '../src/auth/management-policy';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { session, user } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';

let directory: string;
type Store = Awaited<ReturnType<typeof openSqliteStore>>;
const stores: Store[] = [];
async function fixture(name: string) {
  const path = join(directory, `${name}.sqlite`);
  await initializeSqliteDatabase(path);
  const store = await openSqliteStore(path);
  stores.push(store);
  const identity = await store.transaction(async (tx) => {
    const id = randomUUID();
    const email = `${id}@example.test`;
    await tx.insert(user).values({ id, email, name, emailVerified: true });
    const auth = createTransactionAuth(tx, {
      disableVerificationCleanup: true,
      deviceLogin: createDeviceLoginAttempt(),
    });
    const otp = await auth.api.createVerificationOTP({
      body: { email, type: 'sign-in' },
    });
    const signed = await auth.api.signInEmailOTP({
      body: { email, otp },
      returnHeaders: true,
    });
    const authorization = `Bearer ${signed.headers.get('set-auth-token')}`;
    const cookie = signed.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const current = await readTransactionSession(tx, authorization);
    expect(current?.user.id).toBe(id);
    return { id, authorization, cookie, sessionId: current?.session.id ?? '' };
  });
  return { store, ...identity };
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-session-reader-'));
});
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.close()));
  rmSync(directory, { recursive: true, force: true });
});

it('共享认证实例的并发读取使用各自事务和库，不能串用凭据', async () => {
  const a = await fixture('first');
  const b = await fixture('second');
  await Promise.all(
    [a, b].map((own, index) =>
      own.store.transaction(async (tx) => {
        const other = index === 0 ? b : a;
        for (let i = 0; i < 12; i++) {
          expect(
            (await readTransactionSession(tx, own.authorization))?.user.id,
          ).toBe(own.id);
          expect(
            await readTransactionSession(tx, other.authorization),
          ).toBeNull();
        }
      }),
    ),
  );
});

it('读取未提交状态，回滚后不复用旧结果或旧事务', async () => {
  const a = await fixture('rollback');
  await expect(
    a.store.transaction(async (tx) => {
      await tx
        .update(user)
        .set({ name: 'uncommitted' })
        .where(eq(user.id, a.id));
      expect(
        (await readTransactionSession(tx, a.authorization))?.user.name,
      ).toBe('uncommitted');
      throw new Error('rollback fixture');
    }),
  ).rejects.toThrow('rollback fixture');
  expect(
    await a.store.transaction(
      async (tx) =>
        (await readTransactionSession(tx, a.authorization))?.user.name,
    ),
  ).toBe('rollback');
});

it('撤销立即生效，同事务和后续事务都拒绝旧会话', async () => {
  const a = await fixture('revoked');
  await a.store.transaction(async (tx) => {
    expect(await readTransactionSession(tx, a.authorization)).not.toBeNull();
    await tx.delete(session).where(eq(session.id, a.sessionId));
    expect(await readTransactionSession(tx, a.authorization)).toBeNull();
  });
  expect(
    await a.store.transaction((tx) =>
      readTransactionSession(tx, a.authorization),
    ),
  ).toBeNull();
});

it('过期会话返回空，不清理或续期', async () => {
  const a = await fixture('expired');
  await a.store.transaction(async (tx) => {
    await tx
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(session.id, a.sessionId));
    const before = await tx.select().from(session);
    expect(await readTransactionSession(tx, a.authorization)).toBeNull();
    expect(await tx.select().from(session)).toEqual(before);
  });
});

it('即时读取角色与停用，过期停用也不会自动解除', async () => {
  const a = await fixture('banned');
  await a.store.transaction(async (tx) => {
    await tx.update(user).set({ role: 'admin' }).where(eq(user.id, a.id));
    expect(
      (await requireTransactionAccountSession(tx, a.authorization)).user.role,
    ).toBe('admin');
    await tx
      .update(user)
      .set({
        banned: true,
        banReason: 'fixture',
        banExpires: new Date(Date.now() - 1000),
      })
      .where(eq(user.id, a.id));
    const before = await tx.select().from(user);
    await expect(
      requireTransactionAccountSession(tx, a.authorization),
    ).rejects.toMatchObject({ status: 'forbidden' });
    expect(await tx.select().from(user)).toEqual(before);
  });
});

it('伪造 Bearer 或不匹配的用户身份不能通过检查', async () => {
  const a = await fixture('tampered');
  await a.store.transaction(async (tx) => {
    const token = a.authorization.slice(7);
    const changed = (token[0] === 'a' ? 'b' : 'a') + token.slice(1);
    expect(await readTransactionSession(tx, `Bearer ${changed}`)).toBeNull();
    await expect(
      requireTransactionAccountSession(tx, a.authorization, randomUUID()),
    ).rejects.toMatchObject({ status: 'forbidden' });
  });
});

it('原生 get-session 的 Cookie 会话继续执行设备策略，业务仍由 Bearer 调用', async () => {
  const a = await fixture('native-cookie');
  expect(a.cookie).not.toBe('');
  expect(
    await enforceSessionDevicePolicy(
      new Headers({ cookie: a.cookie }),
      a.store,
    ),
  ).toEqual({ checked: true, valid: true });
});
