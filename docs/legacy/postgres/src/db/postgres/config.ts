import { readFileSync } from 'node:fs';
import type { PoolConfig } from 'pg';

export const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error('DATABASE_URL 环境变量未配置。');
}

const sslSetting = process.env.DATABASE_SSL ?? 'false';

if (sslSetting !== 'true' && sslSetting !== 'false') {
  throw new Error('DATABASE_SSL 只能设置为 true 或 false。');
}

const caPath = process.env.DATABASE_CA_CERT;

if (sslSetting === 'true' && !caPath) {
  throw new Error('启用 DATABASE_SSL 时必须配置 DATABASE_CA_CERT。');
}

const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 5);

if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 100) {
  throw new Error('DATABASE_POOL_MAX 必须是 1 到 100 之间的整数。');
}

function timeoutSetting(name: string, fallback: number, maximum: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} 必须是 1 到 ${maximum} 之间的整数。`);
  }
  return value;
}

export const postgresPoolConfig: Pick<
  PoolConfig,
  'max' | 'ssl' | 'connectionTimeoutMillis' | 'statement_timeout' | 'keepAlive'
> = {
  max: poolMax,
  connectionTimeoutMillis: timeoutSetting(
    'DATABASE_CONNECTION_TIMEOUT_MS',
    5_000,
    60_000,
  ),
  // 由 PostgreSQL 取消 SQL；不启用客户端 query_timeout 或限制事务中的 SMTP 等待。
  statement_timeout: timeoutSetting(
    'DATABASE_STATEMENT_TIMEOUT_MS',
    15_000,
    120_000,
  ),
  keepAlive: true,
  ...(sslSetting === 'true' && caPath
    ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } }
    : {}),
};
