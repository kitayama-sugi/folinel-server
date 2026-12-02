import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAuth } from '../../src/auth/sqlite';
import { openSqliteDatabase } from '../../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import { session, user, verification } from '../../src/db/sqlite/schema';
import { openSqliteStore } from '../../src/db/sqlite/store';

const directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-queue-bun-test-'));
let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined;
let external: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined;
const release = Promise.withResolvers<void>();
try {
  const path = join(directory, 'auth.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  const current = store;
  const started = Promise.withResolvers<void>();
  let active = 0;
  const order: number[] = [];
  const first = store.transaction(async (tx) => {
    active++;
    started.resolve();
    await release.promise;
    await tx
      .insert(user)
      .values({ id: 'first', email: 'first@example.test', name: '首项' });
    order.push(1);
    active--;
    await assert.rejects(
      current.transaction(async () => {}),
      { code: 'SQLITE_REENTRANT' },
    );
  });
  await started.promise;
  const controller = new AbortController();
  const cancelled = store.transaction(
    async () => {
      throw new Error('取消项不能执行');
    },
    { signal: controller.signal },
  );
  const rejected = assert.rejects(cancelled, { code: 'SQLITE_CANCELLED' });
  controller.abort();
  await rejected;
  const second = store.transaction(async (tx) => {
    assert.equal(active, 0);
    assert.equal((await tx.select().from(user)).length, 1);
    order.push(2);
  });
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, [1, 2]);

  external = await openSqliteDatabase(path);
  const lock = await external.client.transaction();
  let entered = false;
  try {
    await assert.rejects(
      store.transaction(async () => {
        entered = true;
      }),
      { code: 'SQLITE_TRANSACTION_FAILED' },
    );
  } finally {
    await lock.rollback();
  }
  assert.equal(entered, false);
  const email = 'bun-queue@example.test';
  const otp = await store.transaction((tx) =>
    createSqliteAuth(tx, async () => {}).api.createVerificationOTP({
      body: { email, type: 'sign-in' },
    }),
  );
  const confirm = (fail: boolean) =>
    current.transaction(async (tx) => {
      const auth = createSqliteAuth(tx, async (_record, context) => {
        if (context?.request) throw new Error('只允许隔离内部调用');
      });
      const signed = await auth.api.signInEmailOTP({
        body: { email, otp },
        returnHeaders: true,
      });
      const headers = new Headers({
        authorization: `Bearer ${signed.headers.get('set-auth-token')}`,
      });
      await auth.api.setPassword({
        headers,
        body: { newPassword: 'queue-bun-test-password' },
      });
      if (fail) throw new Error('故障回滚');
      return headers;
    });
  await assert.rejects(confirm(true), /故障回滚/);
  assert.equal(
    await store.transaction(
      async (tx) => (await tx.select().from(verification)).length,
    ),
    1,
  );
  const headers = await confirm(false);
  await store.transaction(async (tx) => {
    const auth = createSqliteAuth(tx, async () => {});
    assert.equal((await auth.api.getSession({ headers }))?.user.email, email);
    assert.equal((await tx.select().from(session)).length, 1);
  });
  await store.close();
  await assert.rejects(
    store.transaction(async () => {}),
    { code: 'SQLITE_CLOSED' },
  );
  console.info('Bun SQLite 队列、取消、写锁恢复与认证事务通过。');
} finally {
  release.resolve();
  await store?.close();
  external?.close();
  rmSync(directory, { recursive: true, force: true });
}
