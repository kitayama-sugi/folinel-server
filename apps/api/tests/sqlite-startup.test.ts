import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SqliteTransaction } from '../src/db/sqlite/client';
import {
  assertSqliteSchemaCurrent,
  initializeSqliteDatabase,
  upgradeSqliteDatabase,
} from '../src/db/sqlite/migrate';
import { openSqliteStore } from '../src/db/sqlite/store';

let directory: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-startup-test-'));
  const path = join(directory, 'api.sqlite');
  await initializeSqliteDatabase(path);
  store = await openSqliteStore(path);
});
afterEach(async () => {
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});
describe('SQLite 启动版本检查只读且不自动迁移', () => {
  it('完整新库通过检查，不创建用户或会话', async () => {
    await assertSqliteSchemaCurrent(store);
    expect(
      await store.transaction((tx) => tx.all(sql`select * from user`)),
    ).toEqual([]);
  });
  it.each([
    'delete from __drizzle_migrations where created_at=(select max(created_at) from __drizzle_migrations)',
    "update __drizzle_migrations set hash='wrong'",
    'drop table sync_notification_state',
    'drop table device_code',
  ])('不完整结构明确拒绝：%s', async (statement) => {
    await store.transaction(async (tx) => {
      await tx.run(sql.raw(statement));
    });
    await expect(assertSqliteSchemaCurrent(store)).rejects.toBeDefined();
  });
  it('空文件拒绝，不由检查函数建表', async () => {
    await store.close();
    const path = join(directory, 'empty.sqlite');
    writeFileSync(path, '');
    store = await openSqliteStore(path);
    await expect(assertSqliteSchemaCurrent(store)).rejects.toBeDefined();
    expect(
      await store.transaction((tx) =>
        tx.all(sql`select name from sqlite_schema where type='table'`),
      ),
    ).toEqual([]);
  });
});

async function removeMaintenanceSchema(tx: SqliteTransaction) {
  for (const table of [
    'ai_ledger',
    'ai_request',
    'ai_period',
    'ai_subscription',
  ])
    await tx.run(sql`drop table ${sql.identifier(table)}`);
  await tx.run(sql`drop table library_upload_state`);
  await tx.run(sql`drop table library_retention`);
  await tx.run(sql`drop index session_expiry_idx`);
  await tx.run(sql`drop index verification_expiry_idx`);
}

describe('已有 SQLite 文件显式应用文件夹迁移', () => {
  it('保留原记录，支持重复运行，启动校验不会提前升级', async () => {
    const path = join(directory, 'api.sqlite');
    await store.transaction(async (tx) => {
      await tx.run(
        sql`insert into blocked_email_domain(domain) values ('preserved.test')`,
      );
      await removeMaintenanceSchema(tx);
      for (const table of [
        'device_code',
        'library_annotation',
        'library_body',
        'library_change',
        'library_entry_tag',
        'library_position',
        'library_receipt',
        'library_entry',
        'library_tag',
        'library_folder',
      ])
        await tx.run(sql`drop table ${sql.identifier(table)}`);
      await tx.run(
        sql`delete from __drizzle_migrations where created_at not in (select created_at from __drizzle_migrations order by created_at limit 4)`,
      );
    });
    await expect(assertSqliteSchemaCurrent(store)).rejects.toThrow();
    expect(await upgradeSqliteDatabase(path)).toBe(true);
    expect(await upgradeSqliteDatabase(path)).toBe(false);
    await assertSqliteSchemaCurrent(store);
    expect(
      await store.transaction((tx) =>
        tx.all(
          sql`select domain from blocked_email_domain where domain='preserved.test'`,
        ),
      ),
    ).toEqual([{ domain: 'preserved.test' }]);
  });
  it('拒绝来源不符的文件与缺失路径', async () => {
    await store.transaction((tx) =>
      tx.run(sql`update __drizzle_migrations set hash='invalid'`),
    );
    await expect(
      upgradeSqliteDatabase(join(directory, 'api.sqlite')),
    ).rejects.toThrow('迁移记录');
    await expect(
      upgradeSqliteDatabase(join(directory, 'missing.sqlite')),
    ).rejects.toThrow('已存在');
  });
});

it('从 0004 升级保留已有文件夹并为首次补拉建立记录', async () => {
  const path = join(directory, 'api.sqlite'),
    id = '12345678-1234-4123-8123-123456789012';
  await store.transaction(async (tx) => {
    await removeMaintenanceSchema(tx);
    for (const table of [
      'device_code',
      'library_annotation',
      'library_body',
      'library_change',
      'library_entry_tag',
      'library_position',
      'library_receipt',
      'library_entry',
      'library_tag',
    ])
      await tx.run(sql`drop table ${sql.identifier(table)}`);
    await tx.run(
      sql`delete from __drizzle_migrations where created_at not in (select created_at from __drizzle_migrations order by created_at limit 5)`,
    );
    await tx.run(
      sql`insert into user(id,name,email) values ('upgrade','测试','upgrade@example.test')`,
    );
    await tx.run(
      sql`insert into sync_notification_state(user_id,version) values ('upgrade','9007199254740993')`,
    );
    await tx.run(
      sql`insert into library_folder(user_id,id,name,name_key,version) values ('upgrade',${id},'已有','已有','9007199254740993')`,
    );
  });
  expect(await upgradeSqliteDatabase(path)).toBe(true);
  expect(
    await store.transaction((tx) =>
      tx.all(sql`select id,cursor,resource from library_change`),
    ),
  ).toEqual([{ id, cursor: '0009007199254740993', resource: 'folder' }]);
});

it('从 0005 显式升级扫码表，保留账号、会话、会员与内容库记录', async () => {
  const path = join(directory, 'api.sqlite');
  await store.transaction(async (tx) => {
    await removeMaintenanceSchema(tx);
    await tx.run(sql`drop table device_code`);
    await tx.run(
      sql`delete from __drizzle_migrations where created_at not in (select created_at from __drizzle_migrations order by created_at limit 6)`,
    );
    await tx.run(
      sql`insert into user(id,name,email,email_verified) values ('qr-upgrade','保留账号','qr-upgrade@example.test',1)`,
    );
    await tx.run(
      sql`insert into session(id,user_id,token,expires_at,updated_at) values ('preserved-session','qr-upgrade','test-only-token',2000000000000,1800000000000)`,
    );
    await tx.run(
      sql`insert into membership(user_id,plan,expires_at) values ('qr-upgrade','pro',2000000000000)`,
    );
    await tx.run(
      sql`insert into library_folder(user_id,id,name,name_key,version) values ('qr-upgrade','12345678-1234-4123-8123-123456789012','保留文件夹','保留文件夹','1')`,
    );
  });
  async function snapshot() {
    return store.transaction(async (tx) => ({
      users: await tx.all(sql`select * from user`),
      sessions: await tx.all(sql`select * from session`),
      memberships: await tx.all(sql`select * from membership`),
      folders: await tx.all(sql`select * from library_folder`),
    }));
  }
  const before = await snapshot();
  await expect(assertSqliteSchemaCurrent(store)).rejects.toThrow();
  expect(await snapshot()).toEqual(before);
  expect(await upgradeSqliteDatabase(path)).toBe(true);
  expect(await upgradeSqliteDatabase(path)).toBe(false);
  await assertSqliteSchemaCurrent(store);
  expect(await snapshot()).toEqual(before);
  expect(
    await store.transaction((tx) => tx.all(sql`select * from device_code`)),
  ).toEqual([]);
});

it('从当前0006正式版本显式升级维护表，保留已有回执和内容，重复升级无操作', async () => {
  const path = join(directory, 'api.sqlite');
  await store.transaction(async (tx) => {
    await removeMaintenanceSchema(tx);
    await tx.run(
      sql`delete from __drizzle_migrations where created_at not in (select created_at from __drizzle_migrations order by created_at limit 7)`,
    );
    await tx.run(
      sql`insert into user(id,name,email) values ('storage','preserved','storage@example.test')`,
    );
    await tx.run(
      sql`insert into library_receipt(user_id,operation_id,digest,id,version) values ('storage','op','digest','id','9223372036854775807')`,
    );
  });
  const before = await store.transaction((tx) =>
    tx.all(sql`select * from library_receipt`),
  );
  expect(await upgradeSqliteDatabase(path)).toBe(true);
  expect(await upgradeSqliteDatabase(path)).toBe(false);
  await assertSqliteSchemaCurrent(store);
  expect(
    await store.transaction((tx) => tx.all(sql`select * from library_receipt`)),
  ).toEqual(before);
  expect(
    await store.transaction((tx) =>
      tx.all(sql`select * from library_upload_state`),
    ),
  ).toEqual([]);
  expect(
    await store.transaction((tx) =>
      tx.all(sql`select * from library_retention`),
    ),
  ).toEqual([]);
});
