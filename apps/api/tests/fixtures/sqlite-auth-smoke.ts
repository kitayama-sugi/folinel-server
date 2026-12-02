import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAuth } from '../../src/auth/sqlite';
import {
  openSqliteDatabase,
  type SqliteExecutor,
} from '../../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import {
  account,
  session,
  user,
  verification,
} from '../../src/db/sqlite/schema';

// Bun 子进程只在自己创建的临时目录工作，忽略任何外部数据库路径。
const directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-bun-test-'));
let opened: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined;
try {
  const path = join(directory, 'auth.sqlite');
  await initializeSqliteDatabase(path);
  opened = await openSqliteDatabase(path);
  const { db } = opened;
  const authFor = (database: SqliteExecutor) =>
    createSqliteAuth(database, async (_record, context) => {
      if (context?.request) throw new Error('测试夹具不接受 HTTP 请求。');
    });
  const email = 'bun-sqlite@example.test';
  const otp = await db.transaction((tx) =>
    authFor(tx).api.createVerificationOTP({ body: { email, type: 'sign-in' } }),
  );
  const before = await db.select().from(verification);
  const confirm = (fail: boolean) =>
    db.transaction(async (tx) => {
      const auth = authFor(tx);
      const signed = await auth.api.signInEmailOTP({
        body: { email, otp },
        returnHeaders: true,
      });
      const token = signed.headers.get('set-auth-token');
      assert.ok(token, '确认成功必须产生 Bearer');
      const headers = new Headers({ authorization: `Bearer ${token}` });
      await auth.api.setPassword({
        headers,
        body: { newPassword: 'sqlite-bun-test-password' },
      });
      if (fail) throw new Error('Bun 异步事务故障');
      return headers;
    });
  await assert.rejects(confirm(true), /Bun 异步事务故障/);
  assert.equal((await db.select().from(user)).length, 0);
  assert.equal((await db.select().from(account)).length, 0);
  assert.equal((await db.select().from(session)).length, 0);
  assert.deepEqual(await db.select().from(verification), before);
  const headers = await confirm(false);
  assert.equal(
    (await authFor(db).api.getSession({ headers }))?.user.email,
    email,
  );
  assert.equal((await db.select().from(account)).length, 1);
  assert.equal((await db.select().from(session)).length, 1);
  assert.equal((await db.select().from(verification)).length, 0);
  console.info('Bun SQLite 认证提交与回滚通过。');
} finally {
  opened?.close();
  rmSync(directory, { recursive: true, force: true });
}
