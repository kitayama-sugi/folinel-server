import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSqliteDatabase } from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { user } from '../src/db/sqlite/schema';

let directory: string;
const opened: Awaited<ReturnType<typeof openSqliteDatabase>>[] = [];
async function open(path: string) {
  const value = await openSqliteDatabase(path);
  opened.push(value);
  return value;
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-foundation-test-'));
});
afterEach(() => {
  for (const value of opened.splice(0)) value.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 基础层（逐测试隔离文件）', () => {
  it('显式初始化新空库，生成认证及业务表且没有业务账号', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { client, db } = await open(path);
    const tables = await client.execute(
      "select name from sqlite_schema where type='table' and name not like 'sqlite_%' order by name",
    );
    expect(tables.rows.map((x) => x.name)).toEqual([
      '__drizzle_migrations',
      'account',
      'ai_gift_period',
      'ai_prompt_settings',
      'ai_prompt_template',
      'ai_provider',
      'ai_provider_usage',
      'ai_purchase_code',
      'ai_settings',
      'ai_subscription',
      'ai_vector_index',
      'ai_wallet',
      'ai_wallet_ledger',
      'ai_wallet_redemption',
      'ai_wallet_request',
      'alert_channel',
      'alert_settings',
      'audit_event',
      'backup_settings',
      'blocked_email_domain',
      'device_code',
      'membership',
      'membership_point_grant',
      'redemption_code',
      'session',
      'site_settings',
      'sync_notification_state',
      'user',
      'vector_document',
      'vector_provider',
      'vector_provider_usage',
      'vector_settings',
      'verification',
    ]);
    expect(await db.select().from(user)).toEqual([]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
  it('已存在文件拒绝初始化，不能覆盖旧数据', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const before = readFileSync(path);
    await expect(initializeSqliteDatabase(path)).rejects.toThrow('已存在');
    expect(readFileSync(path)).toEqual(before);
  });
  it('运行时不自动建库或建表', async () => {
    const path = join(directory, 'empty.sqlite');
    await expect(openSqliteDatabase(path)).rejects.toThrow();
    expect(readdirSync(directory)).toEqual([]);
    closeSync(openSync(path, 'wx', 0o600));
    const { client } = await open(path);
    expect(
      (
        await client.execute(
          "select name from sqlite_schema where type='table'",
        )
      ).rows,
    ).toEqual([]);
  });
  it.each([
    'relative.sqlite',
    'file:/tmp/test.sqlite',
    'https://example.test/db',
    'libsql://example.test/db',
  ])('拒绝非本地绝对文件路径 %s', async (path) => {
    await expect(openSqliteDatabase(path)).rejects.toThrow('绝对路径');
    await expect(initializeSqliteDatabase(path)).rejects.toThrow('绝对路径');
  });
  it('拒绝目录或符号链接，错误不包含文件路径', async () => {
    await expect(openSqliteDatabase(directory)).rejects.toThrow('普通文件');
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const link = join(directory, 'alias.sqlite');
    symlinkSync(path, link);
    await expect(openSqliteDatabase(link)).rejects.toThrow('普通文件');
    try {
      await openSqliteDatabase(link);
    } catch (error) {
      expect(String(error)).not.toContain(directory);
    }
  });
  it('每次打开都启用 WAL、外键、FULL 同步和有限锁等待', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    for (let i = 0; i < 2; i++) {
      const value = await open(path);
      for (const [name, expected] of [
        ['journal_mode', 'wal'],
        ['foreign_keys', 1],
        ['synchronous', 2],
        ['busy_timeout', 1000],
      ] as const) {
        expect(
          (await value.client.execute(`pragma ${name}`)).rows[0]?.[0],
        ).toBe(expected);
      }
      value.close();
    }
  });
  it('事务外查询不能进入已经打开的事务，拒绝后原事务可回滚', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { db, client } = await open(path);
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(user).values({
          id: 'isolated',
          email: 'isolated@example.test',
          name: '测试',
        });
        await expect(client.execute('select 1')).rejects.toMatchObject({
          code: 'TRANSACTION_ACTIVE',
        });
        await expect(db.transaction(async () => {})).rejects.toMatchObject({
          code: 'TRANSACTION_ACTIVE',
        });
        throw new Error('隔离回滚');
      }),
    ).rejects.toThrow('隔离回滚');
    expect(await db.select().from(user)).toEqual([]);
  });
  it('日期／布尔值可往返，角色和邮箱唯一性由数据库限制', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { db } = await open(path);
    const createdAt = new Date('2026-12-01T01:02:03.123Z');
    await db.insert(user).values({
      id: 'one',
      email: 'one@example.test',
      name: '测试',
      emailVerified: true,
      createdAt,
    });
    expect((await db.select().from(user))[0]).toMatchObject({
      role: 'user',
      emailVerified: true,
      createdAt,
    });
    await expect(
      db
        .insert(user)
        .values({ id: 'two', email: 'one@example.test', name: '重复' }),
    ).rejects.toThrow();
    await expect(
      db.run(sql`update user set role='owner' where id='one'`),
    ).rejects.toThrow();
  });
  it('超出安全整数不静默截断，字符串投影保持精确', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { client } = await open(path);
    await expect(
      client.execute('select 9007199254740993 as version'),
    ).rejects.toThrow();
    expect(
      (await client.execute('select cast(9007199254740993 as text) as version'))
        .rows[0]?.version,
    ).toBe('9007199254740993');
  });
  it('关闭连接后不能继续查询，重复关闭安全', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const value = await open(path);
    value.close();
    value.close();
    await expect(value.client.execute('select 1')).rejects.toThrow();
  });
  it('不存在的父目录和损坏文件给出脱敏错误，不留下运行时新文件', async () => {
    await expect(
      initializeSqliteDatabase(join(directory, 'missing', 'auth.sqlite')),
    ).rejects.toThrow('目录');
    const path = join(directory, 'invalid.sqlite');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path, 'invalid sqlite database file');
    await expect(openSqliteDatabase(path)).rejects.toThrow(
      '初始化连接设置失败',
    );
    expect(readFileSync(path, 'utf8')).toBe('invalid sqlite database file');
  });
  it('数据库直接拒绝非法布尔值或空主键', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { db } = await open(path);
    await db
      .insert(user)
      .values({ id: 'one', email: 'one@example.test', name: '测试' });
    await expect(
      db.run(sql`update user set email_verified=2 where id='one'`),
    ).rejects.toThrow();
    await expect(
      db.run(sql`update user set banned=2 where id='one'`),
    ).rejects.toThrow();
    await expect(
      db.run(sql`update user set id=null where id='one'`),
    ).rejects.toThrow();
  });
  it('嵌套事务失败只回滚内部写入，外层仍可提交', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { db } = await open(path);
    await db.transaction(async (tx) => {
      await tx
        .insert(user)
        .values({ id: 'outer', email: 'outer@example.test', name: '外层' });
      await expect(
        tx.transaction(async (nested) => {
          await nested
            .insert(user)
            .values({ id: 'inner', email: 'inner@example.test', name: '内层' });
          throw new Error('内部回滚');
        }),
      ).rejects.toThrow('内部回滚');
      expect((await tx.select().from(user)).map((row) => row.id)).toEqual([
        'outer',
      ]);
    });
    expect((await db.select().from(user)).map((row) => row.id)).toEqual([
      'outer',
    ]);
  });
  it('提交时外键检查失败也整笔回滚，并释放连接供下一事务使用', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const { db, client } = await open(path);
    await client.execute(
      'create table deferred_child (user_id text references user(id) deferrable initially deferred)',
    );
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(user).values({
          id: 'rolled-back',
          email: 'rollback@example.test',
          name: '回滚',
        });
        await tx.run(sql`insert into deferred_child values ('missing')`);
      }),
    ).rejects.toThrow();
    expect(await db.select().from(user)).toEqual([]);
    expect((await client.execute('select * from deferred_child')).rows).toEqual(
      [],
    );
    await db.transaction(async (tx) => {
      await tx
        .insert(user)
        .values({ id: 'next', email: 'next@example.test', name: '后续' });
    });
    expect((await db.select().from(user)).map((row) => row.id)).toEqual([
      'next',
    ]);
    expect((await client.execute('pragma foreign_keys')).rows[0]?.[0]).toBe(1);
  });
  it('两个客户端争用写锁时失败有界且无部分写入，关闭重开后可重试', async () => {
    const path = join(directory, 'auth.sqlite');
    await initializeSqliteDatabase(path);
    const first = await open(path);
    const second = await open(path);
    const start = Date.now();
    await first.db.transaction(async (tx) => {
      await tx
        .insert(user)
        .values({ id: 'first', email: 'first@example.test', name: '第一连接' });
      await expect(
        second.db.transaction(async (other) => {
          await other.insert(user).values({
            id: 'second',
            email: 'second@example.test',
            name: '第二连接',
          });
        }),
      ).rejects.toMatchObject({ code: 'SQLITE_BUSY' });
    });
    expect(Date.now() - start).toBeLessThan(4000);
    expect((await second.db.select().from(user)).map((row) => row.id)).toEqual([
      'first',
    ]);
    // 锁定驱动在 BEGIN 遇到 SQLITE_BUSY 后可能保留失败语句，不能原连接直接重试。
    second.close();
    const reopened = await open(path);
    await reopened.db.transaction(async (tx) => {
      await tx
        .insert(user)
        .values({ id: 'retry', email: 'retry@example.test', name: '重试' });
    });
    expect(await first.db.select().from(user)).toHaveLength(2);
  });
  it('openSqliteStore 只读通道启用 query_only，支持并发读并拒绝写入', async () => {
    const { openSqliteStore } = await import('../src/db/sqlite/store');
    const path = join(directory, 'wal-read.sqlite');
    await initializeSqliteDatabase(path);
    const store = await openSqliteStore(path);
    try {
      await store.transaction(async (tx) => {
        await tx
          .insert(user)
          .values({ id: 'reader-1', email: 'r1@example.test', name: '读测试' });
      });
      const [first, second] = await Promise.all([
        store.read((ro) => ro.select().from(user)),
        store.read((ro) => ro.select().from(user)),
      ]);
      expect(first.map((row) => row.id)).toEqual(['reader-1']);
      expect(second.map((row) => row.id)).toEqual(['reader-1']);
      await expect(
        store.read((ro) =>
          ro
            .insert(user)
            .values({ id: 'bad', email: 'bad@example.test', name: '禁写' }),
        ),
      ).rejects.toThrow();
    } finally {
      await store.close();
    }
  });
});
