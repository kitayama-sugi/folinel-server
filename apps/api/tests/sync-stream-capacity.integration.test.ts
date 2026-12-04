import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReadableStreamDefaultReader } from 'node:stream/web';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { createTransactionAuth } from '../src/auth/config';
import { createDeviceLoginAttempt } from '../src/auth/device-policy';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import { session, syncNotificationState, user } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { syncNotificationSignalKey } from '../src/routes/sync-notifications/channel';
import {
  createSyncNotificationStreamHub,
  type SyncNotificationSsePayload,
} from '../src/routes/sync-notifications/stream-hub';
import { publishSyncSignal } from '../src/routes/sync-notifications/stream-runtime';

async function nextSignal(
  reader: ReadableStreamDefaultReader<SyncNotificationSsePayload>,
) {
  while (true) {
    const result = await reader.read();
    if (result.done || result.value.event !== 'heartbeat') return result;
  }
}

it('默认 SQLite 队列承载一百账号双设备复核、通知与会话撤销', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'folinel-sync-capacity-'));
  const path = join(directory, 'capacity.sqlite');
  await initializeSqliteDatabase(path);
  // 使用生产默认 32 个等待位，不能用扩大测试队列掩盖通知并发问题。
  const store = await openSqliteStore(path);
  const transaction = vi
    .spyOn(db, 'transaction')
    .mockImplementation(store.transaction);
  const hub = createSyncNotificationStreamHub();
  const identities: { userId: string; token: string; sessionId: string }[] = [];
  const readers: ReadableStreamDefaultReader<SyncNotificationSsePayload>[] = [];
  try {
    for (let index = 0; index < 100; index++) {
      await store.transaction(async (tx) => {
        const userId = randomUUID();
        const email = `${userId}@example.test`;
        await tx.insert(user).values({
          id: userId,
          name: 'Notification capacity fixture',
          email,
          emailVerified: true,
          role: 'user',
        });
        for (let device = 0; device < 2; device++) {
          const auth = createTransactionAuth(tx, {
            disableVerificationCleanup: true,
            deviceLogin: createDeviceLoginAttempt(),
          });
          // 官方仅服务端创建验证码，不调用发信入口。
          const otp = await auth.api.createVerificationOTP({
            body: { email, type: 'sign-in' },
          });
          const signed = await auth.api.signInEmailOTP({
            body: { email, otp },
            returnHeaders: true,
          });
          const token = signed.headers.get('set-auth-token');
          assert.ok(token);
          const current = await auth.api.getSession({
            headers: new Headers({ authorization: `Bearer ${token}` }),
            query: { disableCookieCache: true, disableRefresh: true },
          });
          assert.ok(current?.session.deviceId);
          identities.push({ userId, token, sessionId: current.session.id });
        }
      });
    }
    const opened = await Promise.all(
      identities.map((identity) =>
        hub.open({
          authorization: `Bearer ${identity.token}`,
          afterVersion: '0',
          signal: new AbortController().signal,
        }),
      ),
    );
    expect(opened.filter((result) => result.status === 'opened')).toHaveLength(
      200,
    );
    for (const result of opened) {
      assert.equal(result.status, 'opened');
      if (result.status === 'opened') readers.push(result.stream.getReader());
    }
    for (const first of await Promise.all(readers.map(nextSignal)))
      expect(first.value).toMatchObject({
        event: 'sync-notification',
        data: { data: { version: '0' } },
      });

    const refresh = hub.refresh();
    // 通知复核期间的业务事务必须能继续进入原来的数据库队列。
    const users = await store.transaction((tx) =>
      tx.select({ id: user.id }).from(user),
    );
    expect(users).toHaveLength(100);
    await refresh;
    expect(hub.stats().connections).toBe(200);
    await store.transaction(async (tx) => {
      await tx.insert(syncNotificationState).values(
        users.map(({ id }) => ({
          userId: id,
          version: 1n,
          changedAt: new Date(),
        })),
      );
    });
    const updates = readers.map(nextSignal);
    for (const { id } of users)
      publishSyncSignal(syncNotificationSignalKey(id));
    for (const update of await Promise.all(updates))
      expect(update.value).toMatchObject({
        event: 'sync-notification',
        data: { data: { version: '1' } },
      });
    expect(hub.stats().connections).toBe(200);

    const revoked = identities[0];
    const revokedReader = readers[0];
    assert.ok(revoked && revokedReader);
    await store.transaction((tx) =>
      tx.delete(session).where(eq(session.id, revoked.sessionId)),
    );
    await hub.refresh();
    expect((await nextSignal(revokedReader)).value).toMatchObject({
      event: 'sync-error',
      data: { error: { code: 'UNAUTHORIZED' } },
    });
    expect(hub.stats().connections).toBe(199);
  } finally {
    await Promise.all(readers.map((reader) => reader.cancel()));
    await hub.stop();
    transaction.mockRestore();
    await store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);
