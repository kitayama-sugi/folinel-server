import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { betterAuth } from 'better-auth';
import type { SqliteExecutor } from '../db/sqlite/client';
import * as schema from '../db/sqlite/schema';
import { createAuthOptions, type SessionCreateHook } from './options';

// SQLite 认证工厂；创建会话必须显式提供设备绑定 hook。
export function createSqliteAuth(
  database: SqliteExecutor,
  beforeSessionCreate: SessionCreateHook,
) {
  return betterAuth(
    createAuthOptions({
      database: drizzleAdapter(database, { provider: 'sqlite', schema }),
      beforeSessionCreate,
    }),
  );
}
