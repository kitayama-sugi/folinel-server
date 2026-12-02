import { readFileSync } from 'node:fs';
import { defineConfig } from 'drizzle-kit';
import { connectionString } from './src/db/postgres/config';

const databaseUrl = new URL(connectionString);
const sslSetting = process.env.DATABASE_SSL ?? 'false';
const caPath = process.env.DATABASE_CA_CERT;

if (sslSetting !== 'true' && sslSetting !== 'false') {
  throw new Error('DATABASE_SSL 只能设置为 true 或 false。');
}

if (sslSetting === 'true' && !caPath) {
  throw new Error('启用 DATABASE_SSL 时必须配置 DATABASE_CA_CERT。');
}

const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 5);

if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 100) {
  throw new Error('DATABASE_POOL_MAX 必须是 1 到 100 之间的整数。');
}

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/postgres/schema.ts',
  out: './drizzle',
  dbCredentials: {
    host: databaseUrl.hostname,
    port: Number(databaseUrl.port || 5432),
    user: decodeURIComponent(databaseUrl.username),
    password: decodeURIComponent(databaseUrl.password),
    database: databaseUrl.pathname.slice(1),
    ssl:
      sslSetting === 'true' && caPath
        ? { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true }
        : false,
    max: poolMax,
  },
});
