import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as clients from '../src/db/sqlite/client';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { user } from '../src/db/sqlite/schema';
import { openSqliteStore, SqliteStoreError } from '../src/db/sqlite/store';

let directory: string;
let path: string;
const stores: Awaited<ReturnType<typeof openSqliteStore>>[] = [];
const connections: Awaited<ReturnType<typeof clients.openSqliteDatabase>>[] =
  [];
const releases: (() => void)[] = [];
function gate() {
  const deferred = Promise.withResolvers<void>();
  releases.push(() => deferred.resolve());
  return { promise: deferred.promise, release: () => deferred.resolve() };
}
function row(id: string) {
  return { id, email: `${id}@example.test`, name: '隔离测试账号' };
}
async function open(options: Parameters<typeof openSqliteStore>[1] = {}) {
  const store = await openSqliteStore(path, options);
  stores.push(store);
  return store;
}
async function inspect() {
  const client = await clients.openSqliteDatabase(path);
  connections.push(client);
  return client;
}
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'folinel-sqlite-queue-test-'));
  path = join(directory, 'auth.sqlite');
  await initializeSqliteDatabase(path);
});
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  for (const client of connections.splice(0)) client.close();
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

describe('SQLite 单实例事务队列与恢复', () => {
  it('FIFO 串行等待真实提交，后续读取看见之前的写入', async () => {
    const store = await open();
    const started = gate();
    const release = gate();
    const order: string[] = [];
    const first = store.transaction(async (tx) => {
      order.push('first-start');
      await tx.insert(user).values(row('one'));
      started.release();
      await release.promise;
      order.push('first-end');
      return 1;
    });
    await started.promise;
    const second = store.transaction(async (tx) => {
      order.push('second');
      expect(await tx.select().from(user)).toHaveLength(1);
      await tx.insert(user).values(row('two'));
      return 2;
    });
    const third = store.transaction(async (tx) => {
      order.push('third');
      return (await tx.select().from(user)).length;
    });
    expect(order).toEqual(['first-start']);
    expect(store.metrics()).toMatchObject({ pending: 2, started: 1 });
    release.release();
    expect(await Promise.all([first, second, third])).toEqual([1, 2, 2]);
    expect(order).toEqual(['first-start', 'first-end', 'second', 'third']);
    expect(store.metrics()).toEqual({
      pending: 0,
      started: 3,
      rejected: 0,
      waitUs: expect.any(Number),
    });
    expect(store.metrics().waitUs).toBeGreaterThan(0);
  });
  it('队列满立即拒绝且回调永不执行，完成后容量恢复', async () => {
    const store = await open({ maxPending: 1 });
    const started = gate();
    const release = gate();
    const first = store.transaction(async () => {
      started.release();
      await release.promise;
    });
    await started.promise;
    const second = store.transaction(async (tx) =>
      tx.insert(user).values(row('queued')),
    );
    const rejected = vi.fn();
    await expect(store.transaction(rejected)).rejects.toMatchObject({
      code: 'SQLITE_QUEUE_FULL',
    });
    expect(store.metrics().rejected).toBe(1);
    release.release();
    await Promise.all([first, second]);
    expect(
      await store.transaction(
        async (tx) => (await tx.select().from(user)).length,
      ),
    ).toBe(1);
    expect(rejected).not.toHaveBeenCalled();
  });
  it('等待到期立即移出队列并释放容量，之后也不执行旧回调', async () => {
    const store = await open({ maxPending: 1, waitTimeoutMs: 50 });
    const started = gate();
    const release = gate();
    const first = store.transaction(async () => {
      started.release();
      await release.promise;
    });
    await started.promise;
    const expired = vi.fn();
    await expect(store.transaction(expired)).rejects.toMatchObject({
      code: 'SQLITE_WAIT_TIMEOUT',
    });
    const next = store.transaction(async (tx) =>
      tx.insert(user).values(row('next')),
    );
    release.release();
    await Promise.all([first, next]);
    expect(expired).not.toHaveBeenCalled();
  });
  it('已经取消的请求不入队，等待中的取消移除任务且不传播私有 reason', async () => {
    const store = await open({ maxPending: 1 });
    const started = gate();
    const release = gate();
    const first = store.transaction(async () => {
      started.release();
      await release.promise;
    });
    await started.promise;
    const cancelled = vi.fn();
    const controller = new AbortController();
    const pending = store.transaction(cancelled, { signal: controller.signal });
    controller.abort(new Error('private-token-that-must-not-leak'));
    await expect(pending).rejects.toMatchObject({
      code: 'SQLITE_CANCELLED',
      message: 'SQLite 排队操作已取消。',
    });
    await expect(
      store.transaction(cancelled, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'SQLITE_CANCELLED' });
    const next = store.transaction(async () => 7);
    release.release();
    await first;
    expect(await next).toBe(7);
    expect(cancelled).not.toHaveBeenCalled();
  });
  it('事务开始后取消及超过排队期限均不提前释放槽位', async () => {
    const store = await open({ waitTimeoutMs: 50 });
    const started = gate();
    const release = gate();
    const controller = new AbortController();
    const first = store.transaction(
      async (tx) => {
        await tx.insert(user).values(row('active'));
        started.release();
        await release.promise;
        return 'committed';
      },
      { signal: controller.signal },
    );
    await started.promise;
    controller.abort();
    await delay(80);
    const next = vi.fn(async () => 'next');
    const second = store.transaction(next);
    expect(next).not.toHaveBeenCalled();
    release.release();
    expect(await first).toBe('committed');
    expect(await second).toBe('next');
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toHaveLength(1);
  });
  it('事件循环被占用超过排队期限时，出队仍拒绝过期任务', async () => {
    const store = await open({ waitTimeoutMs: 20 });
    const started = gate();
    const release = gate();
    const first = store.transaction(async () => {
      started.release();
      await release.promise;
    });
    await started.promise;
    const callback = vi.fn();
    const queued = store.transaction(callback);
    const result = expect(queued).rejects.toMatchObject({
      code: 'SQLITE_WAIT_TIMEOUT',
    });
    const until = performance.now() + 30;
    while (performance.now() < until) {
      /* 模拟同步原生驱动占用，计时器尚未得到调度。 */
    }
    release.release();
    await first;
    await result;
    expect(callback).not.toHaveBeenCalled();
  });
  it('业务异常保留，已写数据回滚且只执行一次，正常回滚后复用连接不重开', async () => {
    const opened = vi.spyOn(clients, 'openSqliteDatabase');
    const store = await open();
    const reason = new Error('业务拒绝');
    const callback = vi.fn(async (tx: clients.SqliteTransaction) => {
      await tx.insert(user).values(row('rollback'));
      throw reason;
    });
    await expect(store.transaction(callback)).rejects.toBe(reason);
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toEqual([]);
    expect(callback).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledOnce();
  });
  it('SQL 失败被脱敏，失败事务重开连接且与后续任务互不污染', async () => {
    const opened = vi.spyOn(clients, 'openSqliteDatabase');
    const store = await open();
    const callback = vi.fn(async (tx: clients.SqliteTransaction) => {
      await tx.insert(user).values(row('private-sql-value'));
      await tx.insert(user).values(row('private-sql-value'));
    });
    let caught: unknown;
    try {
      await store.transaction(callback);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SqliteStoreError);
    expect(caught).toMatchObject({ code: 'SQLITE_TRANSACTION_FAILED' });
    expect(String(caught)).not.toContain('private-sql-value');
    expect(caught).not.toHaveProperty('cause');
    expect(caught).not.toHaveProperty('query');
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toEqual([]);
    expect(callback).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledTimes(2);
  });
  it('COMMIT 失败完整回滚，重开连接后外键和同步设置仍有效', async () => {
    const external = await inspect();
    await external.client.execute(
      'create table deferred_child (user_id text references user(id) deferrable initially deferred)',
    );
    const store = await open();
    await expect(
      store.transaction(async (tx) => {
        await tx.insert(user).values(row('rollback'));
        await tx.run(sql`insert into deferred_child values ('missing')`);
      }),
    ).rejects.toMatchObject({ code: 'SQLITE_TRANSACTION_FAILED' });
    await store.transaction(async (tx) => {
      expect(await tx.select().from(user)).toEqual([]);
      expect(
        (await tx.get<{ foreign_keys: number }>(sql`pragma foreign_keys`))
          ?.foreign_keys,
      ).toBe(1);
      expect(
        (await tx.get<{ synchronous: number }>(sql`pragma synchronous`))
          ?.synchronous,
      ).toBe(2);
      expect(
        (await tx.get<{ journal_mode: string }>(sql`pragma journal_mode`))
          ?.journal_mode,
      ).toBe('wal');
      await tx.insert(user).values(row('recovered'));
    });
    expect(
      (await external.client.execute('select * from deferred_child')).rows,
    ).toEqual([]);
  });
  it('外部写锁使 BEGIN 有界失败且回调未执行，锁释放后的新请求自动重开成功', async () => {
    const external = await inspect();
    const store = await open();
    const lock = await external.client.transaction();
    const callback = vi.fn(async (tx: clients.SqliteTransaction) =>
      tx.insert(user).values(row('later')),
    );
    try {
      await expect(store.transaction(callback)).rejects.toMatchObject({
        code: 'SQLITE_TRANSACTION_FAILED',
      });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await lock.rollback();
    }
    await store.transaction(callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(await external.db.select().from(user)).toHaveLength(1);
  });
  it('恢复时文件缺失不自动创建，回调不执行；文件恢复后新请求可以重开', async () => {
    const store = await open();
    await expect(
      store.transaction(async (tx) => {
        await tx.run(sql`select * from missing_table_for_retire`);
      }),
    ).rejects.toMatchObject({ code: 'SQLITE_TRANSACTION_FAILED' });
    const saved = join(directory, 'saved.sqlite');
    renameSync(path, saved);
    const callback = vi.fn(async () => 9);
    await expect(store.transaction(callback)).rejects.toMatchObject({
      code: 'SQLITE_UNAVAILABLE',
    });
    expect(callback).not.toHaveBeenCalled();
    renameSync(saved, path);
    expect(await store.transaction(callback)).toBe(9);
    expect(callback).toHaveBeenCalledOnce();
  });
  it('关闭取消等待与新任务，但等待正在执行的事务提交后才完成', async () => {
    const store = await open();
    const started = gate();
    const release = gate();
    const skipped = vi.fn();
    const first = store.transaction(async (tx) => {
      await tx.insert(user).values(row('committed'));
      started.release();
      await release.promise;
    });
    await started.promise;
    const pending = store.transaction(skipped);
    const rejected = expect(pending).rejects.toMatchObject({
      code: 'SQLITE_CLOSED',
    });
    let closed = false;
    const closing = store.close().then(() => {
      closed = true;
    });
    await rejected;
    await expect(store.transaction(skipped)).rejects.toMatchObject({
      code: 'SQLITE_CLOSED',
    });
    expect(closed).toBe(false);
    release.release();
    await first;
    await closing;
    await store.close();
    expect(skipped).not.toHaveBeenCalled();
    expect(await (await inspect()).db.select().from(user)).toHaveLength(1);
  });
  it('关闭等待中的业务失败回滚，不重开连接或执行排队项', async () => {
    const opened = vi.spyOn(clients, 'openSqliteDatabase');
    const store = await open();
    const started = gate();
    const release = gate();
    const first = store.transaction(async (tx) => {
      await tx.insert(user).values(row('rollback'));
      started.release();
      await release.promise;
      throw new Error('稍后失败');
    });
    const rejected = expect(first).rejects.toThrow('稍后失败');
    await started.promise;
    const closing = store.close();
    release.release();
    await rejected;
    await closing;
    expect(opened).toHaveBeenCalledOnce();
    expect(await (await inspect()).db.select().from(user)).toEqual([]);
  });
  it('拒绝在同一 store 内重入事务或关闭，嵌套 savepoint 仍可用', async () => {
    const store = await open();
    await store.transaction(async (tx) => {
      await expect(store.transaction(async () => {})).rejects.toMatchObject({
        code: 'SQLITE_REENTRANT',
      });
      await expect(store.close()).rejects.toMatchObject({
        code: 'SQLITE_REENTRANT',
      });
      await tx.transaction(async (nested) => {
        await nested.insert(user).values(row('nested'));
      });
    });
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toHaveLength(1);
  });
  it('并发读取修改同一值没有丢失更新', async () => {
    const store = await open();
    await store.transaction(async (tx) =>
      tx.insert(user).values({ ...row('counter'), name: '0' }),
    );
    await Promise.all(
      Array.from({ length: 20 }, () =>
        store.transaction(async (tx) => {
          const [current] = await tx
            .select()
            .from(user)
            .where(eq(user.id, 'counter'));
          await Promise.resolve();
          await tx
            .update(user)
            .set({ name: String(Number(current?.name) + 1) })
            .where(eq(user.id, 'counter'));
        }),
      ),
    );
    expect(
      await store.transaction(
        async (tx) => (await tx.select().from(user))[0]?.name,
      ),
    ).toBe('20');
  });
  it('事务已被回滚导致 Drizzle 再次 ROLLBACK 报错时，连接仍可恢复', async () => {
    const store = await open();
    await expect(
      store.transaction(async (tx) => {
        await tx.insert(user).values(row('uncommitted'));
        // 使用真实驱动制造事务提前结束，保留官方 rollback 的 finally 清理行为。
        await tx.run(sql`rollback`);
        throw new Error('业务失败');
      }),
    ).rejects.toMatchObject({ code: 'SQLITE_TRANSACTION_FAILED' });
    expect(
      await store.transaction(async (tx) => tx.select().from(user)),
    ).toEqual([]);
    await store.transaction(async (tx) =>
      tx.insert(user).values(row('recovered')),
    );
  });
  it('关闭失败时拒绝排队和新事务，显式 close 可完成资源收尾', async () => {
    const raw = await inspect();
    vi.spyOn(clients, 'openSqliteDatabase').mockResolvedValueOnce(raw);
    const store = await open();
    const started = gate();
    const release = gate();
    vi.spyOn(raw, 'close').mockImplementationOnce(() => {
      throw new Error('private close failure');
    });
    const first = store.transaction(async (tx) => {
      started.release();
      await release.promise;
      await tx.run(sql`select * from missing_table_for_retire`);
    });
    const rejected = expect(first).rejects.toMatchObject({
      code: 'SQLITE_UNAVAILABLE',
    });
    await started.promise;
    const callback = vi.fn();
    const second = store.transaction(callback);
    const skipped = expect(second).rejects.toMatchObject({
      code: 'SQLITE_UNAVAILABLE',
    });
    release.release();
    await rejected;
    await skipped;
    await expect(store.transaction(callback)).rejects.toMatchObject({
      code: 'SQLITE_UNAVAILABLE',
    });
    expect(callback).not.toHaveBeenCalled();
    await store.close();
    expect(raw.client.closed).toBe(true);
  });
  it('首次打开失败为固定错误，不自动创建文件或回退到 PostgreSQL', async () => {
    const missing = join(directory, 'missing.sqlite');
    const error = await openSqliteStore(missing).catch((value) => value);
    expect(error).toMatchObject({ code: 'SQLITE_UNAVAILABLE' });
    expect(String(error)).not.toContain(directory);
    expect(error).not.toHaveProperty('cause');
  });
  it.each([
    { maxPending: 0 },
    { maxPending: 1025 },
    { maxPending: 1.5 },
    { waitTimeoutMs: 0 },
    { waitTimeoutMs: Infinity },
    { waitTimeoutMs: 60001 },
  ])('配置越界直接拒绝 %j', async (options) => {
    await expect(openSqliteStore(path, options)).rejects.toThrow(
      'SQLite 队列配置无效',
    );
  });
});
