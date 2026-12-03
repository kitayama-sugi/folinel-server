import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDeviceLoginAttempt,
  hashDeviceToken,
} from '../src/auth/device-policy';
import {
  assertDeviceLoginSaved,
  bindLoginDevice,
  enforceDevicePolicy,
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
  vi.restoreAllMocks();
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 登录与注册共用的设备 hook 存储规则', () => {
  it.each(['user', 'admin', 'super_admin'] as const)(
    '%s 免费允许两个有效安装，第三个失败并保留已有会话',
    async (role) => {
      await store.transaction(async (tx) => {
        await tx.update(user).set({ role }).where(eq(user.id, owner));
      });
      const first = await bind();
      const second = await bind();
      await expect(bind()).rejects.toMatchObject({ reason: 'limit' });
      const rows = await store.transaction(async (tx) =>
        tx.select().from(session),
      );
      expect(rows.map((row) => row.id).sort()).toEqual(
        [first.id, second.id].sort(),
      );
    },
  );
  it('满额时同设备重登只替换本设备会话，另一台保留', async () => {
    const first = await bind();
    const second = await bind();
    const next = await bind(first.binding?.token);
    expect(next.binding?.deviceId).toBe(first.binding?.deviceId);
    await store.transaction(async (tx) => {
      expect(
        (await tx.select().from(session)).map((row) => row.id).sort(),
      ).toEqual([next.id, second.id].sort());
      expect(await tx.select().from(loginDevice)).toHaveLength(2);
    });
  });
  it('有设备凭据但已退出的安装仍需占名额，不能绕过两台上限', async () => {
    const first = await bind();
    await store.transaction((tx) =>
      tx.delete(session).where(eq(session.id, first.id)),
    );
    await bind();
    await bind();
    await expect(bind(first.binding?.token)).rejects.toMatchObject({
      reason: 'limit',
    });
    expect(
      await store.transaction((tx) => tx.select().from(session)),
    ).toHaveLength(2);
  });
  it.each(['pro'] as const)('有效 %s 允许多个安装', async (plan) => {
    await store.transaction(async (tx) => {
      await tx.insert(membership).values({
        userId: owner,
        plan,
        expiresAt: plan === 'pro' ? new Date(Date.now() + 86400000) : null,
      });
    });
    const first = await bind();
    const second = await bind();
    const third = await bind();
    expect(
      new Set([first, second, third].map((entry) => entry.binding?.deviceId))
        .size,
    ).toBe(3);
    expect(
      await store.transaction(async (tx) => tx.select().from(session)),
    ).toHaveLength(3);
  });
  it.each(['max', 'lifetime', 'expired-pro'] as const)(
    '%s 不提供额外设备额度',
    async (kind) => {
      await store.transaction(async (tx) => {
        await tx.insert(membership).values({
          userId: owner,
          plan: kind === 'expired-pro' ? 'pro' : kind,
          expiresAt:
            kind === 'lifetime'
              ? null
              : new Date(Date.now() + (kind === 'max' ? 86400000 : -1000)),
        });
      });
      await bind();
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
    await bind();
    await expect(bind()).rejects.toMatchObject({ reason: 'limit' });
    expect(
      await store.transaction(async (tx) => tx.select().from(loginDevice)),
    ).toHaveLength(3);
  });
  it('超过一百台旧设备在同一事务完整缩减并记录审计，不删登记', async () => {
    const token = `DEV-${'a'.repeat(64)}`;
    const keepId = randomUUID();
    const secondKeepId = randomUUID();
    const now = Date.now();
    await store.transaction(async (tx) => {
      const entries = Array.from({ length: 110 }, (_, index) => ({
        id: index === 0 ? keepId : index === 1 ? secondKeepId : randomUUID(),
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
      const sessions = await tx.select().from(session);
      expect(sessions).toHaveLength(2);
      expect(sessions.map((row) => row.deviceId).sort()).toEqual(
        [keepId, secondKeepId].sort(),
      );
      expect(sessions.some((row) => row.id === current.id)).toBe(true);
      expect(await tx.select().from(loginDevice)).toHaveLength(110);
      expect(
        (await tx.select().from(auditEvent)).map((row) => row.eventType),
      ).toEqual(['session.device_policy_enforced', 'session.device_logged_in']);
    });
  });
  it('到期缩减在登录时间相同时按设备 ID 保留前两台', async () => {
    await store.transaction(async (tx) => {
      const now = new Date();
      const ids = [
        '00000000-0000-4000-8000-000000000003',
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ];
      await tx.insert(loginDevice).values(
        ids.map((id, index) => ({
          id,
          userId: owner,
          credentialHash: hashDeviceToken(
            `DEV-${index.toString(16).padStart(64, '0')}`,
          ),
          createdAt: now,
          lastLoggedInAt: now,
        })),
      );
      await tx.insert(session).values(
        ids.map((id) => ({
          id: randomUUID(),
          userId: owner,
          token: randomUUID(),
          deviceId: id,
          expiresAt: new Date(now.getTime() + 3600000),
        })),
      );
      const result = await enforceDevicePolicy(tx, owner);
      expect(result.limit).toBe(2);
      expect(result.activeDeviceIds).toEqual([...ids].sort().slice(0, 2));
      expect(result.removed.size).toBe(1);
    });
  });
  it.each([1, 2])(
    'Pro 在新会话创建后到期，已有 %i 台时按两台上限最终复核',
    async (existingCount) => {
      await store.transaction((tx) =>
        tx.insert(membership).values({
          userId: owner,
          plan: 'pro',
          expiresAt: new Date(Date.now() + 86400000),
        }),
      );
      for (let index = 0; index < existingCount; index++) await bind();
      const before = await store.transaction((tx) => tx.select().from(session));
      const now = Date.now();
      const attempt = createDeviceLoginAttempt();
      const pending = store.transaction(async (tx) => {
        const deviceId = await bindLoginDevice(tx, owner, attempt);
        const id = randomUUID();
        await tx.insert(session).values({
          id,
          token: randomUUID(),
          userId: owner,
          deviceId,
          expiresAt: new Date(now + 3600000),
        });
        await tx.update(membership).set({ expiresAt: new Date(now + 1000) });
        vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
        await assertDeviceLoginSaved(tx, attempt, id);
      });
      if (existingCount === 1) {
        await pending;
        expect(
          await store.transaction((tx) => tx.select().from(session)),
        ).toHaveLength(2);
      } else {
        await expect(pending).rejects.toMatchObject({ reason: 'limit' });
        expect(
          await store.transaction((tx) => tx.select().from(session)),
        ).toEqual(before);
        expect(
          await store.transaction((tx) => tx.select().from(loginDevice)),
        ).toHaveLength(2);
      }
    },
  );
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
