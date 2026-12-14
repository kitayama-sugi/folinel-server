import { AsyncLocalStorage } from 'node:async_hooks';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { drizzle } from 'drizzle-orm/libsql';
import type { SqliteTransaction } from '../db/sqlite/client';
import * as schema from '../db/sqlite/schema';
import type { createAuthOptions } from './options';

// 只复用认证实例与 schema；每次检查仍由官方 adapter 读取调用方的事务。
// 不缓存会话结果，也不让并发请求或另一个 SQLite 库借用当前事务。
export function createTransactionSessionReader(
  options: ReturnType<typeof createAuthOptions>,
) {
  const currentOptions: BetterAuthOptions = options;
  const context = new AsyncLocalStorage<SqliteTransaction>();
  const reference = drizzleAdapter(drizzle.mock({ schema }), {
    provider: 'sqlite',
    schema,
  });
  const rejectWrite = () => {
    throw new Error('只读会话检查不能写入数据库。');
  };
  const reader = betterAuth({
    ...options,
    logger: { disabled: true },
    session: {
      ...options.session,
      cookieCache: { enabled: false },
      disableSessionRefresh: true,
      deferSessionRefresh: true,
    },
    verification: { ...currentOptions.verification, disableCleanup: true },
    database: (
      normalized: Parameters<typeof reference>[0],
    ): ReturnType<typeof reference> => {
      const adapters = new WeakMap<
        SqliteTransaction,
        ReturnType<typeof reference>
      >();
      const current = () => {
        const transaction = context.getStore();
        if (!transaction) throw new Error('会话检查缺少 SQLite 事务。');
        let adapter = adapters.get(transaction);
        if (!adapter) {
          adapter = drizzleAdapter(transaction, {
            provider: 'sqlite',
            schema,
          })(normalized);
          adapters.set(transaction, adapter);
        }
        return adapter;
      };
      return {
        ...reference(normalized),
        findOne: (input) => current().findOne(input),
        findMany: (input) => current().findMany(input),
        count: (input) => current().count(input),
        create: rejectWrite,
        update: rejectWrite,
        updateMany: rejectWrite,
        delete: rejectWrite,
        deleteMany: rejectWrite,
        transaction: rejectWrite,
      };
    },
  });
  return (transaction: SqliteTransaction, authorization: string | Headers) =>
    context.run(transaction, () =>
      reader.api.getSession({
        headers:
          typeof authorization === 'string'
            ? new Headers({ authorization })
            : authorization,
        query: { disableCookieCache: true, disableRefresh: true },
      }),
    );
}
