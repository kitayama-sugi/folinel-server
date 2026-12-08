import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import * as t from '../src/db/sqlite/schema';
import {
  cleanExpiredAuthentication,
  cleanLibraryOwner,
  StorageMaintenance,
} from '../src/maintenance/storage';
import { cursor } from '../src/routes/library/journal';

let directory: string;
let connection: Awaited<ReturnType<typeof openSqliteDatabase>>;
const now = new Date('2026-12-08T00:00:00Z');
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-maintenance-'));
  const path = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(path);
  connection = await openSqliteDatabase(path);
  await connection.db
    .insert(t.user)
    .values({ id: 'owner', name: 'test', email: 'test@example.test' });
});
afterEach(() => {
  connection?.close();
  rmSync(directory, { recursive: true, force: true });
});

it('过期认证记录按批次删除，保留有效会话和设备凭据', async () => {
  const deviceId = randomUUID();
  await connection.db.insert(t.loginDevice).values({
    id: deviceId,
    userId: 'owner',
    credentialHash: 'a'.repeat(64),
    createdAt: now,
    lastLoggedInAt: now,
  });
  for (const expired of [true, false]) {
    const id = expired ? 'old' : 'live',
      expiresAt = new Date(now.getTime() + (expired ? -1 : 86400000));
    await connection.db
      .insert(t.verification)
      .values({ id, identifier: id, value: 'test', expiresAt });
    await connection.db.insert(t.session).values({
      id,
      userId: 'owner',
      token: id,
      deviceId,
      expiresAt,
      updatedAt: now,
    });
  }
  expect(await cleanExpiredAuthentication(connection.db, now)).toEqual({
    verification: 1,
    session: 1,
    deviceCode: 0,
  });
  expect(
    (await connection.db.select().from(t.session)).map((row) => row.id),
  ).toEqual(['live']);
  expect(await connection.db.select().from(t.loginDevice)).toHaveLength(1);
  expect(await cleanExpiredAuthentication(connection.db, now)).toEqual({
    verification: 0,
    session: 0,
    deviceCode: 0,
  });
  expect(
    (await connection.client.execute('PRAGMA foreign_key_check')).rows,
  ).toEqual([]);
});

it('清理批次和游标下界同事务，失败回滚且不影响另一账号', async () => {
  await connection.db
    .insert(t.user)
    .values({ id: 'other', name: 'other', email: 'other@example.test' });
  await connection.db.transaction(async (tx) => {
    await tx.insert(t.libraryRetention).values({
      userId: 'owner',
      legacyReceiptsExpireAt: new Date('2027-03-08T00:00:00Z'),
    });
    for (let i = 1; i <= 650; i++)
      await tx.insert(t.libraryChange).values({
        userId: 'owner',
        cursor: cursor(BigInt(i)),
        resource: 'tag',
        id: randomUUID(),
        deleted: i % 2 === 0,
      });
    await tx.insert(t.libraryChange).values({
      userId: 'other',
      cursor: cursor(1n),
      resource: 'tag',
      id: randomUUID(),
      deleted: false,
    });
  });
  await connection.client.execute(
    "CREATE TRIGGER fail_floor BEFORE UPDATE ON library_retention BEGIN SELECT raise(abort,'injected'); END",
  );
  await expect(
    cleanLibraryOwner(connection.db, 'owner', 100),
  ).rejects.toThrow();
  expect(await connection.db.select().from(t.libraryChange)).toHaveLength(651);
  await connection.client.execute('DROP TRIGGER fail_floor');
  expect(await cleanLibraryOwner(connection.db, 'owner', 100)).toEqual({
    changes: 500,
    receipts: 0,
  });
  expect(
    (await connection.db.select().from(t.libraryRetention))[0]?.changeFloor,
  ).toBe(500n);
  expect(await cleanLibraryOwner(connection.db, 'owner', 100)).toEqual({
    changes: 50,
    receipts: 0,
  });
  expect(
    (await connection.db.select().from(t.libraryRetention))[0]?.changeFloor,
  ).toBe(550n);
  expect(
    await connection.db
      .select()
      .from(t.libraryChange)
      .where(eq(t.libraryChange.userId, 'other')),
  ).toHaveLength(1);
  expect(await cleanLibraryOwner(connection.db, 'missing')).toEqual({
    changes: 0,
    receipts: 0,
  });
});

it('新账号没有升级等待，维护重启不改变状态，删除账号级联清理', async () => {
  await new StorageMaintenance(connection.db).runOnce(now);
  const first = (await connection.db.select().from(t.libraryRetention))[0];
  expect(first?.legacyReceiptsExpireAt).toEqual(new Date(0));
  await new StorageMaintenance(connection.db).runOnce(
    new Date(now.getTime() + 86400000),
  );
  expect((await connection.db.select().from(t.libraryRetention))[0]).toEqual(
    first,
  );
  await connection.db.delete(t.user).where(eq(t.user.id, 'owner'));
  expect(await connection.db.select().from(t.libraryRetention)).toEqual([]);
  const plans = await connection.db.all<{ detail: string }>(
    sql`EXPLAIN QUERY PLAN SELECT id FROM session WHERE expires_at <= 0 ORDER BY expires_at,id LIMIT 500`,
  );
  expect(plans.map((p) => p.detail).join()).toContain('session_expiry_idx');
});
