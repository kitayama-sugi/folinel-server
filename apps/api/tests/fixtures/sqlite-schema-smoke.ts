import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteAuth } from '../../src/auth/sqlite';
import { openSqliteDatabase } from '../../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../../src/db/sqlite/migrate';
import {
  auditEvent,
  loginDevice,
  membership,
  session,
  user,
} from '../../src/db/sqlite/schema';

// 只验证存储和 adapter 组合，不挂载业务 API，不模拟真实 SMTP。
const directory = mkdtempSync(
  join(tmpdir(), 'folinel-sqlite-schema-bun-test-'),
);
let opened: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined;
try {
  const path = join(directory, 'business.sqlite');
  await initializeSqliteDatabase(path);
  opened = await openSqliteDatabase(path);
  const { db, client } = opened;
  const email = 'schema@example.test';
  const createAccount = (fail: boolean) =>
    db.transaction(async (tx) => {
      const auth = createSqliteAuth(tx, async () => {});
      const otp = await auth.api.createVerificationOTP({
        body: { email, type: 'sign-in' },
      });
      const signed = await auth.api.signInEmailOTP({
        body: { email, otp },
        returnHeaders: true,
      });
      const token = signed.headers.get('set-auth-token');
      assert.ok(token);
      await auth.api.setPassword({
        headers: new Headers({ authorization: `Bearer ${token}` }),
        body: { newPassword: 'isolated-sqlite-password' },
      });
      const [createdUser] = await tx.select().from(user);
      assert.ok(createdUser);
      const [device] = await tx
        .insert(loginDevice)
        .values({ userId: createdUser.id, credentialHash: 'a'.repeat(64) })
        .returning();
      assert.ok(device);
      await tx.update(session).set({ deviceId: device.id });
      await tx
        .insert(membership)
        .values({ userId: createdUser.id, plan: 'lifetime' });
      await tx.insert(auditEvent).values({
        actorUserId: createdUser.id,
        eventType: 'test.registration',
        target: createdUser.id,
        createdAt: '2026-12-01T01:02:03.123456Z',
      });
      if (fail) throw new Error('模拟整体失败');
    });
  await assert.rejects(createAccount(true), /模拟整体失败/);
  for (const table of [
    'user',
    'account',
    'session',
    'verification',
    'login_device',
    'membership',
    'audit_event',
  ]) {
    assert.equal(
      (await client.execute(`select count(*) as n from "${table}"`)).rows[0]?.n,
      0,
    );
  }
  await createAccount(false);
  assert.equal(
    (await db.select().from(auditEvent))[0]?.createdAt,
    '2026-12-01T01:02:03.123456Z',
  );
  await assert.rejects(
    client.execute({
      sql: 'update session set device_id=?',
      args: [randomUUID()],
    }),
  );
  await assert.rejects(
    client.execute({
      sql: 'update login_device set credential_hash=?',
      args: [`${'a'.repeat(63)}\0`],
    }),
  );
  assert.deepEqual((await client.execute('pragma foreign_key_check')).rows, []);
  assert.equal((await client.execute('pragma foreign_keys')).rows[0]?.[0], 1);
  console.info('Bun SQLite 业务约束、微秒保存与认证整体回滚通过。');
} finally {
  opened?.close();
  rmSync(directory, { recursive: true, force: true });
}
