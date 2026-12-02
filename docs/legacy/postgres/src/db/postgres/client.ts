import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { connectionString, postgresPoolConfig } from './config';
import * as schema from './schema';

export const postgresPool = new Pool({
  connectionString,
  ...postgresPoolConfig,
});
// pg 已移除故障空闲连接；事件发生在 HTTP 请求之外，不能依赖路由错误边界。
// 不输出事件携带的 Error／client，避免 SQL、凭据或连接配置进入日志。
postgresPool.on('error', () => {
  console.error(
    '[DATABASE_POOL_IDLE_ERROR] PostgreSQL 业务池空闲连接异常，驱动已移除该连接。',
  );
});
export const db = drizzle({ client: postgresPool, schema });
