import { AsyncLocalStorage } from 'node:async_hooks';
import { LibsqlError } from '@libsql/client';
import { DrizzleQueryError } from 'drizzle-orm';
import PQueue from 'p-queue';
import { openSqliteDatabase, type SqliteTransaction } from './client';

const messages = {
  SQLITE_QUEUE_FULL: 'SQLite 等待队列已满。',
  SQLITE_WAIT_TIMEOUT: 'SQLite 排队等待超时。',
  SQLITE_CANCELLED: 'SQLite 排队操作已取消。',
  SQLITE_CLOSED: 'SQLite 事务入口已关闭。',
  SQLITE_REENTRANT:
    '请使用当前事务，不要在事务内部重新进入或关闭 SQLite 入口。',
  SQLITE_UNAVAILABLE: 'SQLite 连接暂时不可用。',
  SQLITE_TRANSACTION_FAILED: 'SQLite 数据库事务未完成。',
} as const;
export class SqliteStoreError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'SqliteStoreError';
  }
}

type StoreOptions = { maxPending?: number; waitTimeoutMs?: number };
type TransactionOptions = { signal?: AbortSignal };

// 每个文件由服务共用一个实例；不提供跨进程锁或公开长期持有的连接。
export async function openSqliteStore(
  path: string,
  options: StoreOptions = {},
) {
  const maxPending = options.maxPending ?? 32;
  const waitTimeoutMs = options.waitTimeoutMs ?? 5000;
  if (
    !Number.isInteger(maxPending) ||
    maxPending < 1 ||
    maxPending > 1024 ||
    !Number.isInteger(waitTimeoutMs) ||
    waitTimeoutMs < 1 ||
    waitTimeoutMs > 60000
  )
    throw new Error('SQLite 队列配置无效。');

  let connection: Awaited<ReturnType<typeof openSqliteDatabase>> | undefined;
  async function connect() {
    try {
      return await openSqliteDatabase(path);
    } catch {
      throw new SqliteStoreError('SQLITE_UNAVAILABLE');
    }
  }
  connection = await connect();
  const queue = new PQueue({ concurrency: 1 });
  const context = new AsyncLocalStorage<{ active: boolean }>();
  const waiting = new Set<AbortController>();
  let started = 0;
  let waitUs = 0;
  let rejected = 0;
  const metrics = () => ({ pending: waiting.size, started, waitUs, rejected });
  let state: 'open' | 'closing' | 'closed' | 'failed' = 'open';
  let closing: Promise<void> | undefined;

  function cancelWaiting(code: 'SQLITE_CLOSED' | 'SQLITE_UNAVAILABLE') {
    queue.pause();
    for (const controller of waiting)
      controller.abort(new SqliteStoreError(code));
  }
  function retire() {
    try {
      connection?.close();
      connection = undefined;
    } catch {
      // 关闭未确认成功时保留引用供 close 收尾，禁止开启另一个写连接。
      state = 'failed';
      cancelWaiting('SQLITE_UNAVAILABLE');
      throw new SqliteStoreError('SQLITE_UNAVAILABLE');
    }
  }

  async function run<T>(
    work: (tx: SqliteTransaction) => Promise<T>,
  ): Promise<T> {
    connection ??= await connect();
    const current = connection;
    const scope = { active: true };
    return context.run(scope, async () => {
      let callbackFailed = false;
      let callbackError: unknown;
      try {
        return await current.db.transaction(async (tx) => {
          try {
            return await work(tx);
          } catch (error) {
            callbackFailed = true;
            callbackError = error;
            throw error;
          }
        });
      } catch (error) {
        // 即使外部业务抛错也重新打开连接，不复用可能残留失败语句的连接。
        retire();
        if (
          !callbackFailed ||
          error !== callbackError ||
          error instanceof LibsqlError ||
          error instanceof DrizzleQueryError
        )
          throw new SqliteStoreError('SQLITE_TRANSACTION_FAILED');
        throw error;
      } finally {
        scope.active = false;
      }
    });
  }

  async function transaction<T>(
    work: (tx: SqliteTransaction) => Promise<T>,
    input: TransactionOptions = {},
  ): Promise<T> {
    if (context.getStore()?.active)
      throw new SqliteStoreError('SQLITE_REENTRANT');
    if (state !== 'open')
      throw new SqliteStoreError(
        state === 'failed' ? 'SQLITE_UNAVAILABLE' : 'SQLITE_CLOSED',
      );
    if (input.signal?.aborted) throw new SqliteStoreError('SQLITE_CANCELLED');
    if (queue.size >= maxPending) {
      rejected++;
      throw new SqliteStoreError('SQLITE_QUEUE_FULL');
    }

    const controller = new AbortController();
    const enqueued = performance.now();
    const deadline = enqueued + waitTimeoutMs;
    const cancel = () =>
      controller.abort(new SqliteStoreError('SQLITE_CANCELLED'));
    const timer = setTimeout(
      () => controller.abort(new SqliteStoreError('SQLITE_WAIT_TIMEOUT')),
      waitTimeoutMs,
    );
    waiting.add(controller);
    input.signal?.addEventListener('abort', cancel, { once: true });
    const stopWaiting = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', cancel);
      waiting.delete(controller);
    };
    try {
      return await queue.add(
        async () => {
          // p-queue 的运行中取消会提前释放槽位；只能让它取消尚未运行的任务。
          stopWaiting();
          const now = performance.now();
          if (now >= deadline)
            throw new SqliteStoreError('SQLITE_WAIT_TIMEOUT');
          started++;
          waitUs += Math.round((now - enqueued) * 1000);
          return run(work);
        },
        { signal: controller.signal },
      );
    } finally {
      stopWaiting();
    }
  }

  function close(): Promise<void> {
    if (context.getStore()?.active)
      return Promise.reject(new SqliteStoreError('SQLITE_REENTRANT'));
    if (closing) return closing;
    state = 'closing';
    cancelWaiting('SQLITE_CLOSED');
    closing = (async () => {
      await queue.onIdle();
      try {
        retire();
        state = 'closed';
      } finally {
        context.disable();
      }
    })();
    return closing;
  }
  return { transaction, close, metrics };
}
