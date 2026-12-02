import { createServer, type Socket } from 'node:net';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pools: Pool[] = [];
async function loadPool() {
  const { postgresPool } = await import('../src/db/postgres/client');
  pools.push(postgresPool);
  return postgresPool;
}

describe('普通 PostgreSQL 连接池故障与配置', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', 'postgres://test:test@127.0.0.1:1/test');
    vi.stubEnv('DATABASE_SSL', 'false');
    vi.stubEnv('DATABASE_POOL_MAX', undefined);
    vi.stubEnv('DATABASE_CONNECTION_TIMEOUT_MS', undefined);
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', undefined);
  });
  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.end()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('默认配置提供连接与服务端 SQL 期限，构造时不连接数据库', async () => {
    const pool = await loadPool();
    expect(pool.options).toMatchObject({
      max: 5,
      connectionTimeoutMillis: 5000,
      statement_timeout: 15000,
      keepAlive: true,
    });
    expect(pool.options.query_timeout).toBeUndefined();
    expect(pool.options.idle_in_transaction_session_timeout).toBeUndefined();
    expect(pool.totalCount).toBe(0);
  });

  it('接受自定义期限及原有连接数，保留毫秒单位', async () => {
    vi.stubEnv('DATABASE_POOL_MAX', '2');
    vi.stubEnv('DATABASE_CONNECTION_TIMEOUT_MS', '1200');
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', '2300');
    expect((await loadPool()).options).toMatchObject({
      max: 2,
      connectionTimeoutMillis: 1200,
      statement_timeout: 2300,
    });
  });

  it.each([
    ['DATABASE_CONNECTION_TIMEOUT_MS', '0'],
    ['DATABASE_CONNECTION_TIMEOUT_MS', '-1'],
    ['DATABASE_CONNECTION_TIMEOUT_MS', '0.5'],
    ['DATABASE_CONNECTION_TIMEOUT_MS', '60001'],
    ['DATABASE_CONNECTION_TIMEOUT_MS', 'Infinity'],
    ['DATABASE_CONNECTION_TIMEOUT_MS', ''],
    ['DATABASE_CONNECTION_TIMEOUT_MS', 'SECRET_CONFIGURATION_VALUE'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', '0'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', '-1'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', '1.5'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', '120001'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', 'NaN'],
    ['DATABASE_STATEMENT_TIMEOUT_MS', ''],
    ['DATABASE_STATEMENT_TIMEOUT_MS', 'SECRET_CONFIGURATION_VALUE'],
  ])('拒绝非法 %s 配置值 %s，并使用固定脱敏错误', async (key, value) => {
    vi.stubEnv(key, value);
    const maximum = key === 'DATABASE_CONNECTION_TIMEOUT_MS' ? 60000 : 120000;
    await expect(loadPool()).rejects.toThrow(
      `${key} 必须是 1 到 ${maximum} 之间的整数。`,
    );
  });

  it.each([
    ['1', '1'],
    ['60000', '120000'],
  ])('接受期限边界 %s／%s', async (connection, statement) => {
    vi.stubEnv('DATABASE_CONNECTION_TIMEOUT_MS', connection);
    vi.stubEnv('DATABASE_STATEMENT_TIMEOUT_MS', statement);
    expect((await loadPool()).options).toMatchObject({
      connectionTimeoutMillis: Number(connection),
      statement_timeout: Number(statement),
    });
  });

  it('空闲连接错误不会逃逸，日志不包含异常或连接对象', async () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pool = await loadPool();
    const secret = 'SENSITIVE_PASSWORD_TOKEN_SQL';
    expect(() =>
      pool.emit('error', new Error(secret), { connectionString: secret }),
    ).not.toThrow();
    expect(output.mock.calls).toEqual([
      [
        '[DATABASE_POOL_IDLE_ERROR] PostgreSQL 业务池空闲连接异常，驱动已移除该连接。',
      ],
    ]);
    expect(JSON.stringify(output.mock.calls)).not.toContain(secret);
  });

  it('对只接受 TCP 但不响应 PostgreSQL 握手的服务也会超时', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('测试监听失败。');
      vi.stubEnv(
        'DATABASE_URL',
        `postgres://test:test@127.0.0.1:${address.port}/test`,
      );
      vi.stubEnv('DATABASE_CONNECTION_TIMEOUT_MS', '100');
      const pool = await loadPool();
      await expect(pool.query('select 1')).rejects.toThrow(/timeout/i);
      expect(pool.totalCount).toBe(0);
      expect(pool.waitingCount).toBe(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
