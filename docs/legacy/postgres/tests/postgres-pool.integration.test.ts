import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../src/app';
import { db, postgresPool } from '../src/db/postgres/client';

const testUrl = process.env.DATABASE_POOL_TEST_DATABASE_URL;
let control: Pool | undefined;
let validated = false;
const failure = {
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    message: '服务暂时不可用，请稍后重试。',
  },
};

// 本组使用专用空库，不复用任何业务库，也不依赖业务迁移。
describe.skipIf(!testUrl)('业务连接池故障恢复（独立 PostgreSQL）', () => {
  beforeAll(async () => {
    if (!testUrl) throw new Error('请显式配置连接池独立测试库。');
    const target = new URL(testUrl);
    if (
      process.env.DATABASE_URL !== testUrl ||
      target.hostname !== '127.0.0.1' ||
      !/^\/folinel_pool_test_[a-z0-9_]+$/.test(target.pathname) ||
      target.search ||
      process.env.DATABASE_SSL !== 'false' ||
      process.env.DATABASE_POOL_MAX !== '1' ||
      process.env.DATABASE_CONNECTION_TIMEOUT_MS !== '200' ||
      process.env.DATABASE_STATEMENT_TIMEOUT_MS !== '200'
    )
      throw new Error('仅允许本机连接池专用空库、单连接和 200ms 测试期限。');
    control = new Pool({
      connectionString: testUrl,
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    control.on('error', () => {});
    const tables = await control.query(
      "select tablename from pg_tables where schemaname = 'public'",
    );
    expect(tables.rows).toEqual([]);
    await control.query(
      'create table pool_timeout_probe (id integer primary key, value integer not null)',
    );
    validated = true;
    await control.query('insert into pool_timeout_probe values (1, 0)');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (validated) {
      expect(postgresPool.waitingCount).toBe(0);
      await control?.query('update pool_timeout_probe set value = 0');
    }
  });
  afterAll(async () => {
    await postgresPool.end();
    try {
      if (validated) await control?.query('drop table pool_timeout_probe');
    } finally {
      await control?.end();
    }
  });

  it('实际连接采用服务端 SQL 期限，不额外限制等待外部服务的事务', async () => {
    const timeout = await postgresPool.query('show statement_timeout');
    expect(timeout.rows).toEqual([{ statement_timeout: '200ms' }]);
    const idle = await postgresPool.query(
      'show idle_in_transaction_session_timeout',
    );
    expect(idle.rows).toEqual([{ idle_in_transaction_session_timeout: '0' }]);
  });

  it('池满时等待超时并移除排队项，释放后可继续查询', async () => {
    const held = await postgresPool.connect();
    try {
      await expect(postgresPool.query('select 1')).rejects.toThrow(/timeout/i);
      expect(postgresPool.waitingCount).toBe(0);
      expect(postgresPool.totalCount).toBe(1);
    } finally {
      held.release();
    }
    expect((await postgresPool.query('select 1 as ok')).rows).toEqual([
      { ok: 1 },
    ]);
  });

  it('长 SQL 由 PostgreSQL 取消，错误码为 57014 且后续请求可用', async () => {
    await expect(
      postgresPool.query('select pg_sleep(2)'),
    ).rejects.toMatchObject({ code: '57014' });
    expect((await postgresPool.query('select 1 as ok')).rows).toEqual([
      { ok: 1 },
    ]);
  });

  it('锁等待中的写入被服务端取消，释放锁后不会迟到提交', async () => {
    if (!control) throw new Error('隔离控制连接尚未初始化。');
    const blocker = await control.connect();
    try {
      await blocker.query('begin');
      await blocker.query(
        'update pool_timeout_probe set value = 3 where id = 1',
      );
      await expect(
        postgresPool.query(
          'update pool_timeout_probe set value = 9 where id = 1',
        ),
      ).rejects.toMatchObject({ code: '57014' });
    } finally {
      await blocker.query('rollback');
      blocker.release();
    }
    expect(
      (await postgresPool.query('select value from pool_timeout_probe')).rows,
    ).toEqual([{ value: 0 }]);
  });

  it('事务中超时回滚先前写入，并能安全复用同一个连接', async () => {
    const before = (await postgresPool.query('select pg_backend_pid() as pid'))
      .rows[0]?.pid;
    await expect(
      db.transaction(async (transaction) => {
        await transaction.execute(
          sql`update pool_timeout_probe set value = 1 where id = 1`,
        );
        await transaction.execute(sql`select pg_sleep(2)`);
      }),
    ).rejects.toMatchObject({ cause: { code: '57014' } });
    const result = await postgresPool.query(
      'select value, pg_backend_pid() as pid from pool_timeout_probe where id = 1',
    );
    expect(result.rows).toEqual([{ value: 0, pid: before }]);
  });

  it('事务两条 SQL 之间的外部等待可以超过单条 SQL 期限', async () => {
    await db.transaction(async (transaction) => {
      await transaction.execute(
        sql`update pool_timeout_probe set value = 1 where id = 1`,
      );
      // 模拟显式等待邮件发送，不访问真实 SMTP。
      await delay(450);
      await transaction.execute(
        sql`update pool_timeout_probe set value = 2 where id = 1`,
      );
    });
    expect(
      (await postgresPool.query('select value from pool_timeout_probe')).rows,
    ).toEqual([{ value: 2 }]);
  });

  it('真实终止空闲连接后仅打印脱敏提示，并自动建立新连接', async () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = (await postgresPool.query('select pg_backend_pid() as pid'))
      .rows[0]?.pid;
    expect(Number.isInteger(before)).toBe(true);
    expect(postgresPool.listenerCount('error')).toBe(1);
    const broken = once(postgresPool, 'error', {
      signal: AbortSignal.timeout(3000),
    });
    await control?.query('select pg_terminate_backend($1)', [before]);
    await broken;
    expect(output.mock.calls).toEqual([
      [
        '[DATABASE_POOL_IDLE_ERROR] PostgreSQL 业务池空闲连接异常，驱动已移除该连接。',
      ],
    ]);
    const after = (await postgresPool.query('select pg_backend_pid() as pid'))
      .rows[0]?.pid;
    expect(after).not.toBe(before);
    expect(postgresPool.totalCount).toBe(1);
  });

  it('SQL 超时经过现有 HTTP 边界返回固定 500，不暴露 SQL 或连接信息', async () => {
    const app = createApp().get('/pool-query', async () => {
      await db.execute(sql`select pg_sleep(2), ${'SENSITIVE_SQL_PARAMETER'}`);
      return { data: true };
    });
    const response = await app.handle(
      new Request('http://localhost/pool-query'),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual(failure);
  });

  it('获取连接超时同样返回固定 500，失败请求不会在释放连接后补执行', async () => {
    const app = createApp().get('/pool-wait', async () => {
      await db.execute(
        sql`update pool_timeout_probe set value = 9 where id = 1`,
      );
      return { data: true };
    });
    const held = await postgresPool.connect();
    try {
      const response = await app.handle(
        new Request('http://localhost/pool-wait'),
      );
      expect(response.status).toBe(500);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual(failure);
    } finally {
      held.release();
    }
    expect(
      (await postgresPool.query('select value from pool_timeout_probe')).rows,
    ).toEqual([{ value: 0 }]);
  });
});
