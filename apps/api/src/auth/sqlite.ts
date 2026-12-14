import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { betterAuth } from 'better-auth';
import type { SqliteExecutor } from '../db/sqlite/client';
import * as schema from '../db/sqlite/schema';
import { createAuthOptions, type SessionCreateHook } from './options';

// SQLite 认证工厂；读写复用调用方的连接或事务。
export function createSqliteAuth(
  database: SqliteExecutor,
  beforeSessionCreate?: SessionCreateHook,
) {
  return betterAuth(
    createAuthOptions({
      database: drizzleAdapter(database, { provider: 'sqlite', schema }),
      ...(beforeSessionCreate ? { beforeSessionCreate } : {}),
    }),
  );
}
