import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { upgradeSqliteDatabase } from '../src/db/sqlite/migrate';

it('显式移除设备结构，保留账号、密码、基础会话和扫码授权记录', async () => {
  const directory = mkdtempSync(
    join(tmpdir(), 'folinel-device-removal-migration-'),
  );
  const path = join(directory, 'previous.sqlite');
  closeSync(openSync(path, 'wx', 0o600));
  const previous = await openSqliteDatabase(path);
  const migrationsFolder = fileURLToPath(
    new URL('../drizzle-sqlite/', import.meta.url),
  );
  const migrations = readMigrationFiles({ migrationsFolder });
  try {
    // 仅在临时文件中重放官方历史 SQL，并记录与官方文件一致的历史前缀。
    await previous.client.execute(
      'create table __drizzle_migrations(id integer primary key autoincrement, hash text not null, created_at numeric)',
    );
    for (const migration of migrations.slice(0, -1)) {
      for (const query of migration.sql) await previous.client.execute(query);
      await previous.client.execute({
        sql: 'insert into __drizzle_migrations(hash,created_at) values(?,?)',
        args: [migration.hash, migration.folderMillis],
      });
    }
    const deviceId = '11111111-1111-1111-1111-111111111111';
    await previous.client.execute(
      "insert into user(id,name,email) values('owner','隔离账号','migration@example.test')",
    );
    await previous.client.execute(
      "insert into account(id,account_id,provider_id,user_id,password,updated_at) values('account','owner','credential','owner','isolated-hash',1000)",
    );
    await previous.client.execute({
      sql: 'insert into login_device(id,user_id,credential_hash) values(?,?,?)',
      args: [deviceId, 'owner', 'a'.repeat(64)],
    });
    for (const id of ['bound', 'unbound'])
      await previous.client.execute({
        sql: 'insert into session(id,token,user_id,device_id,expires_at,updated_at) values(?,?,?,?,?,?)',
        args: [
          id,
          `isolated-${id}`,
          'owner',
          id === 'bound' ? deviceId : null,
          Date.now() + 3600000,
          Date.now(),
        ],
      });
    await previous.client.execute({
      sql: 'insert into device_code(id,device_code,user_code,user_id,expires_at,status,approval_session_id) values(?,?,?,?,?,?,?)',
      args: [
        'qr',
        'private-isolated-code',
        'public-isolated-code',
        'owner',
        Date.now() + 300000,
        'approved',
        'bound',
      ],
    });
    const protectedTables = ['user', 'account', 'device_code'];
    const before = await Promise.all(
      protectedTables.map(
        async (table) =>
          (await previous.client.execute(`select * from "${table}"`)).rows,
      ),
    );
    const sessions = (
      await previous.client.execute(
        'select id,token,user_id,expires_at,created_at,updated_at,ip_address,user_agent,impersonated_by from session order by id',
      )
    ).rows;
    await previous.client.execute(
      "create trigger reject_qr_restore before insert on device_code begin select raise(abort,'isolated migration failure'); end",
    );
    await expect(upgradeSqliteDatabase(path)).rejects.toThrow();
    expect(
      await Promise.all(
        protectedTables.map(
          async (table) =>
            (await previous.client.execute(`select * from "${table}"`)).rows,
        ),
      ),
    ).toEqual(before);
    expect(
      (await previous.client.execute('select id from login_device')).rows,
    ).toEqual([{ id: deviceId }]);
    await previous.client.execute('drop trigger reject_qr_restore');
    expect(await upgradeSqliteDatabase(path)).toBe(true);
    expect(
      await Promise.all(
        protectedTables.map(
          async (table) =>
            (await previous.client.execute(`select * from "${table}"`)).rows,
        ),
      ),
    ).toEqual(before);
    expect(
      (await previous.client.execute('select * from session order by id')).rows,
    ).toEqual(sessions);
    expect(
      (
        await previous.client.execute(
          "select name from sqlite_master where type='table' and name='login_device'",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await previous.client.execute('pragma table_info(session)')).rows.map(
        (row) => row.name,
      ),
    ).not.toContain('device_id');
    expect(
      (await previous.client.execute('pragma foreign_key_check')).rows,
    ).toEqual([]);
    expect(await upgradeSqliteDatabase(path)).toBe(false);
  } finally {
    previous.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
