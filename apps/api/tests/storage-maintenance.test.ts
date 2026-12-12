import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import * as t from '../src/db/sqlite/schema';
import {
  cleanExpiredAuthentication,
  StorageMaintenance,
} from '../src/maintenance/storage';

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

it('维护在只有账号业务表的库上运行，过期会话使用专用索引', async () => {
  await new StorageMaintenance(connection.db).runOnce(now);
  const plans = await connection.db.all<{ detail: string }>(
    sql`EXPLAIN QUERY PLAN SELECT id FROM session WHERE expires_at <= 0 ORDER BY expires_at,id LIMIT 500`,
  );
  expect(plans.map((p) => p.detail).join()).toContain('session_expiry_idx');
});
