import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import {
  assertSqliteSchemaCurrent,
  initializeSqliteDatabase,
  upgradeSqliteDatabase,
} from '../src/db/sqlite/migrate';
import { openSqliteStore } from '../src/db/sqlite/store';

let directory: string;
let path: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-startup-test-'));
  path = join(directory, 'api.sqlite');
});
afterEach(async () => {
  await store?.close();
  rmSync(directory, { recursive: true, force: true });
});
describe('SQLite 启动版本检查只读且不自动迁移', () => {
  beforeEach(async () => {
    await initializeSqliteDatabase(path);
    store = await openSqliteStore(path);
  });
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
    'drop table site_settings',
    'drop table vector_provider',
    'drop table vector_provider_usage',
    'drop table vector_document',
    'drop table vector_settings',
    'drop table ai_provider',
    'drop table ai_provider_usage',
    'drop table ai_settings',
    'drop table alert_settings',
    'drop table alert_channel',
    'drop table ai_wallet',
    'drop table backup_settings',
    'alter table ai_settings drop column max_output',
    'alter table ai_provider drop column paused',
    'alter table vector_provider drop column cooldown_until',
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
  it('拒绝来源不符的文件与缺失路径', async () => {
    await store.transaction((tx) =>
      tx.run(sql`update __drizzle_migrations set hash='invalid'`),
    );
    await expect(upgradeSqliteDatabase(path)).rejects.toThrow('迁移记录');
    await expect(
      upgradeSqliteDatabase(join(directory, 'missing.sqlite')),
    ).rejects.toThrow('已存在');
  });
});

// 用正式 SQL 的前缀建旧版本，避免从当前结构倒推一个从未真正发布过的库。
async function openPreviousVersion(lastIndex: number) {
  const source = fileURLToPath(new URL('../drizzle-sqlite/', import.meta.url));
  const baseline = join(directory, 'previous-migrations');
  const journal = JSON.parse(
    readFileSync(join(source, 'meta/_journal.json'), 'utf8'),
  ) as {
    entries: { tag: string }[];
  };
  journal.entries = journal.entries.slice(0, lastIndex + 1);
  mkdirSync(join(baseline, 'meta'), { recursive: true });
  writeFileSync(join(baseline, 'meta/_journal.json'), JSON.stringify(journal));
  for (const { tag } of journal.entries)
    copyFileSync(join(source, `${tag}.sql`), join(baseline, `${tag}.sql`));
  writeFileSync(path, '', { flag: 'wx' });
  const connection = await openSqliteDatabase(path);
  try {
    await migrate(connection.db, { migrationsFolder: baseline });
  } finally {
    connection.close();
  }
  store = await openSqliteStore(path);
}

const oldContentTables = () =>
  store.transaction((tx) =>
    tx.all(
      sql`select name from sqlite_schema where type='table' and name glob 'library_*'`,
    ),
  );

it('升级 0014 保留生成模型和站点，移除已废弃费率列并补齐向量暂停列', async () => {
  await openPreviousVersion(14);
  const id = randomUUID();
  await store.transaction(async (tx) => {
    await tx.run(
      sql`insert into ai_settings (id, revision, enabled, model) values (1, 3, 0, 'example')`,
    );
    await tx.run(
      sql`insert into ai_provider (id,name,base_url,model,encrypted_api_key,priority,timeout_ms,enabled) values (${id},'测试','https://example.test/v1','example','fixture',1,8000,1)`,
    );
  });
  expect(await upgradeSqliteDatabase(path)).toBe(true);
  await assertSqliteSchemaCurrent(store);
  expect(
    await store.transaction((tx) =>
      tx.all(sql`select revision,model,concurrency from ai_settings`),
    ),
  ).toEqual([
    {
      revision: 3,
      model: 'example',
      concurrency: 2,
    },
  ]);
  expect(
    await store.transaction((tx) =>
      tx.all(sql`select id,paused,cooldown_until from ai_provider`),
    ),
  ).toEqual([{ id, paused: 0, cooldown_until: null }]);
});

it.each([3, 4, 5, 6, 7, 8, 11, 13, 14, 15, 19])(
  '从迁移 %i 显式升级保留域名和账号的通知版本',
  async (version) => {
    await openPreviousVersion(version);
    await store.transaction(async (tx) => {
      await tx.run(
        sql`insert into blocked_email_domain values ('preserved.test')`,
      );
      await tx.run(
        sql`insert into user(id,name,email) values ('owner','测试','owner@example.test')`,
      );
      await tx.run(
        sql`insert into sync_notification_state(user_id,version) values ('owner','9007199254740993')`,
      );
    });
    await expect(assertSqliteSchemaCurrent(store)).rejects.toThrow();
    expect(await upgradeSqliteDatabase(path)).toBe(true);
    await assertSqliteSchemaCurrent(store);
    expect(await oldContentTables()).toEqual([]);
    expect(
      await store.transaction((tx) =>
        tx.all(
          sql`select domain from blocked_email_domain where domain='preserved.test'`,
        ),
      ),
    ).toEqual([{ domain: 'preserved.test' }]);
    expect(
      await store.transaction((tx) =>
        tx.all(
          sql`select version from sync_notification_state where user_id='owner'`,
        ),
      ),
    ).toEqual([{ version: '9007199254740993' }]);
  },
);

it('从 0009 删除旧内容与设备结构；账号、基础会话、会员、审计、AI 额度和通知保持原值', async () => {
  await openPreviousVersion(9);
  const device = randomUUID();
  const folder = randomUUID();
  await store.transaction(async (tx) => {
    await tx.run(
      sql`insert into user(id,name,email,email_verified) values ('owner','测试','owner@example.test',1)`,
    );
    await tx.run(
      sql`insert into account(id,user_id,account_id,provider_id,updated_at) values ('login','owner','owner','credential',1000)`,
    );
    await tx.run(
      sql`insert into login_device(id,user_id,credential_hash) values (${device},'owner',${'a'.repeat(64)})`,
    );
    await tx.run(
      sql`insert into session(id,user_id,device_id,token,expires_at,updated_at) values ('session','owner',${device},'test-only',2000000000000,1000)`,
    );
    await tx.run(
      sql`insert into membership(user_id,plan,expires_at) values ('owner','pro_plus',2000000000000)`,
    );
    await tx.run(
      sql`insert into audit_event(id,actor_user_id,event_type,target) values (${randomUUID()},'owner','test','owner')`,
    );
    await tx.run(
      sql`insert into ai_subscription(user_id,anchor_at) values ('owner',1000)`,
    );
    await tx.run(
      sql`insert into ai_period(id,user_id,anchor_at,starts_at,ends_at,granted_units,spent_units) values ('period','owner',1000,1000,2000,100,7)`,
    );
    await tx.run(
      sql`insert into sync_notification_state(user_id,version) values ('owner','9007199254740993')`,
    );
    await tx.run(
      sql`insert into library_folder(user_id,id,name,name_key,version) values ('owner',${folder},'旧','旧','1')`,
    );
    await tx.run(
      sql`insert into library_entry(user_id,id,canonical_url,meta,folder_id,saved_at,updated_at,version,clocks) values ('owner','article','https://example.test','{}',${folder},'t','t','2','{}')`,
    );
    await tx.run(
      sql`insert into library_body(user_id,entry_id,data) values ('owner','article',x'010203')`,
    );
    await tx.run(
      sql`insert into library_annotation(user_id,id,entry_id,data,created_at,version,clocks) values ('owner','note','article','{}','t','3','{}')`,
    );
    await tx.run(
      sql`insert into library_receipt(user_id,operation_id,digest,id,version) values ('owner','op',x'00','article','3')`,
    );
  });
  const accountRecords = () =>
    store.transaction(async (tx) => {
      const records: Record<string, unknown[]> = {};
      for (const table of [
        'user',
        'account',
        'session',
        'membership',
        'audit_event',
        'ai_subscription',
        'sync_notification_state',
      ])
        records[table] =
          table === 'session'
            ? await tx.all(
                sql`select id,user_id,token,expires_at,created_at,updated_at,ip_address,user_agent,impersonated_by from session`,
              )
            : await tx.all(sql`select * from ${sql.identifier(table)}`);
      return records;
    });
  const before = await accountRecords();
  await expect(assertSqliteSchemaCurrent(store)).rejects.toThrow();
  expect(await oldContentTables()).toHaveLength(11);
  expect(await upgradeSqliteDatabase(path)).toBe(true);
  expect(await upgradeSqliteDatabase(path)).toBe(false);
  await assertSqliteSchemaCurrent(store);
  expect(await oldContentTables()).toEqual([]);
  expect(await accountRecords()).toEqual(before);
  expect(
    await store.transaction((tx) =>
      tx.all(
        sql`select name from sqlite_schema where type='table' and name in ('ai_period','ai_request','ai_ledger','vector_request')`,
      ),
    ),
  ).toEqual([]);
});
