import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createDeviceLoginAttempt,
  hashDeviceToken,
} from '../src/auth/device-policy';
import {
  assertDeviceLoginSaved,
  bindLoginDevice,
  recordDeviceLogin,
} from '../src/auth/login-devices';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import {
  auditEvent,
  loginDevice,
  membership,
  session,
  user,
} from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
const owner = 'device-test-owner';
async function bind(token?: string) {
  const attempt = createDeviceLoginAttempt(token);
  return store.transaction(async (tx) => {
    const deviceId = await bindLoginDevice(tx, owner, attempt);
    const id = randomUUID();
    await tx.insert(session).values({
      id,
      token: randomUUID(),
      userId: owner,
      deviceId,
      expiresAt: new Date(Date.now() + 3600000),
    });
    await recordDeviceLogin(tx, attempt);
    await assertDeviceLoginSaved(tx, attempt, id);
    return { id, binding: attempt.binding };
  });
}
beforeEach(async () => {
  directory = mkdtempSync(
    join(tmpdir(), 'folinel-sqlite-registration-device-test-'),
  );
  const path = join(directory, 'devices.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
  await store.transaction(async (tx) => {
    await tx.insert(user).values({
      id: owner,
      email: 'device@example.test',
      name: '设备测试',
      emailVerified: true,
    });
  });
});
afterEach(async () => {
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 注册依赖的设备 hook 存储规则（不开放密码登录接口）', () => {
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 免费只容许一个有效安装，失败保留原会话',
    async (role) => {
      await store.transaction(async (tx) => {
        await tx.update(user).set({ role }).where(eq(user.id, owner));
      });
      const first = await bind();
      await expect(bind()).rejects.toMatchObject({ reason: 'limit' });
      const rows = await store.transaction(async (tx) =>
        tx.select().from(session),
      );
      expect(rows.map((row) => row.id)).toEqual([first.id]);
    },
  );
  it('同设备重登仅保留新会话，其他设备登记保留', async () => {
    const first = await bind();
    const next = await bind(first.binding?.token);
    expect(next.binding?.deviceId).toBe(first.binding?.deviceId);
    await store.transaction(async (tx) => {
      expect((await tx.select().from(session)).map((row) => row.id)).toEqual([
        next.id,
      ]);
      expect(await tx.select().from(loginDevice)).toHaveLength(1);
    });
  });
  it.each(['pro', 'lifetime'] as const)(
    '有效 %s 允许多个安装',
    async (plan) => {
      await store.transaction(async (tx) => {
        await tx.insert(membership).values({
          userId: owner,
          plan,
          expiresAt: plan === 'pro' ? new Date(Date.now() + 86400000) : null,
        });
      });
      const first = await bind();
      const second = await bind();
      expect(second.binding?.deviceId).not.toBe(first.binding?.deviceId);
      expect(
        await store.transaction(async (tx) => tx.select().from(session)),
      ).toHaveLength(2);
    },
  );
  it.each(['max', 'expired-pro'] as const)(
    '%s 不提供额外设备额度',
    async (kind) => {
      await store.transaction(async (tx) => {
        await tx.insert(membership).values({
          userId: owner,
          plan: kind === 'max' ? 'max' : 'pro',
          expiresAt: new Date(Date.now() + (kind === 'max' ? 86400000 : -1000)),
        });
      });
      await bind();
      await expect(bind()).rejects.toMatchObject({ reason: 'limit' });
    },
  );
  it('只有过期会话的旧设备不占免费名额，秘密仍保存', async () => {
    await bind();
    await store.transaction(async (tx) => {
      await tx.update(session).set({ expiresAt: new Date(Date.now() - 1000) });
    });
    await bind();
    expect(
      await store.transaction(async (tx) => tx.select().from(loginDevice)),
    ).toHaveLength(2);
  });
  it('超过一百台旧设备在同一事务完整缩减并记录审计，不删登记', async () => {
    const token = `DEV-${'a'.repeat(64)}`;
    const keepId = randomUUID();
    const now = Date.now();
    await store.transaction(async (tx) => {
      const entries = Array.from({ length: 110 }, (_, index) => ({
        id: index === 0 ? keepId : randomUUID(),
        userId: owner,
        credentialHash:
          index === 0
            ? hashDeviceToken(token)
            : hashDeviceToken(`DEV-${index.toString(16).padStart(64, '0')}`),
        createdAt: new Date(now - 2000),
        lastLoggedInAt: new Date(now - index),
      }));
      await tx.insert(loginDevice).values(entries);
      await tx.insert(session).values(
        entries.map((entry) => ({
          id: randomUUID(),
          userId: owner,
          token: randomUUID(),
          deviceId: entry.id,
          expiresAt: new Date(now + 3600000),
        })),
      );
    });
    const current = await bind(token);
    await store.transaction(async (tx) => {
      expect((await tx.select().from(session)).map((row) => row.id)).toEqual([
        current.id,
      ]);
      expect(await tx.select().from(loginDevice)).toHaveLength(110);
      expect(
        (await tx.select().from(auditEvent)).map((row) => row.eventType),
      ).toEqual(['session.device_policy_enforced', 'session.device_logged_in']);
    });
  });
  it.each(['unverified', 'banned'] as const)(
    '%s 账号即使直接进入 hook 也不能创建会话',
    async (state) => {
      await store.transaction(async (tx) => {
        await tx
          .update(user)
          .set(
            state === 'banned' ? { banned: true } : { emailVerified: false },
          );
      });
      await expect(bind()).rejects.toMatchObject({ statusCode: 403 });
      expect(
        await store.transaction(async (tx) => tx.select().from(loginDevice)),
      ).toEqual([]);
    },
  );
  it('一次尝试不能重复调用设备创建 hook', async () => {
    const attempt = createDeviceLoginAttempt();
    await expect(
      store.transaction(async (tx) => {
        await bindLoginDevice(tx, owner, attempt);
        await bindLoginDevice(tx, owner, attempt);
      }),
    ).rejects.toThrow('重复');
    expect(
      await store.transaction(async (tx) => tx.select().from(loginDevice)),
    ).toEqual([]);
  });
});
