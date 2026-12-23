import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { initializeSqliteDatabase } from '../src/db/sqlite/migrate';
import { db } from '../src/db/sqlite/runtime';
import { session, user } from '../src/db/sqlite/schema';
import { openSqliteStore } from '../src/db/sqlite/store';
import { RUNTIME_MONITOR_HISTORY_FILE } from '../src/libs/ops-runtime';
import type { OpsMetricsOutput } from '../src/routes/ops-metrics/model';

let directory: string;
let runtimeDir: string;
let store: Awaited<ReturnType<typeof openSqliteStore>>;
let app: ReturnType<typeof createApp>;

const BASE = '/api/v1/admin/ops/metrics';

function call(owner: string | null = 'root', url = BASE) {
  const headers: Record<string, string> = {};
  if (owner) headers.authorization = `Bearer ${owner}-test`;
  return app.handle(
    new Request(`http://localhost${url}`, { method: 'GET', headers }),
  );
}

function makePoint(ts: number, cpuTotal: number, dbWriteP95Ms = 2.5) {
  return {
    ts,
    cpuTotal,
    cpuUser: Number((cpuTotal * 0.6).toFixed(2)),
    cpuSystem: Number((cpuTotal * 0.3).toFixed(2)),
    cpuIowait: Number((cpuTotal * 0.1).toFixed(2)),
    cpuSteal: 0,
    load1: 0.45,
    load5: 0.35,
    load15: 0.25,
    memUsedBytes: 1_200_000_000,
    memAvailableBytes: 2_800_000_000,
    memCachedBytes: 900_000_000,
    memUsedPercent: 30,
    swapUsedBytes: 0,
    swapUsedPercent: 0,
    diskUsedBytes: 5_000_000_000,
    diskUsedPercent: 2.1,
    inodeUsedPercent: 1.2,
    diskReadBps: 10240,
    diskWriteBps: 20480,
    diskReadIops: 4,
    diskWriteIops: 8,
    netRxBps: 30720,
    netTxBps: 61440,
    tcpEstablished: 42,
    tcpTimeWait: 12,
    tcpCloseWait: 0,
    tcpListen: 8,
    sysFdAllocated: 1280,
    sysFdMax: 655360,
    apiRssBytes: 120_000_000,
    crdtRssBytes: 45_000_000,
    caddyRssBytes: 35_000_000,
    apiCpuPercent: 1.5,
    crdtCpuPercent: 0.8,
    caddyCpuPercent: 0.5,
    apiFdCount: 38,
    crdtFdCount: 24,
    caddyFdCount: 31,
    libraryDbBytes: 1_500_000,
    libraryWalBytes: 64_000,
    accountDbBytes: 450_000,
    accountWalBytes: 32_000,
    http1mTotal: 120,
    http1m429: 0,
    http1m502: 0,
    http1m5xx: 0,
    sseActive: 18,
    sseMaxGlobal: 3500,
    sseRatio: 0.0051,
    dbWriteCount: 25,
    dbWriteSlowCount: 0,
    dbWriteP95Ms,
    dbWriteMaxMs: dbWriteP95Ms * 2,
  };
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'ops-metrics-'));
  runtimeDir = join(directory, 'runtime');
  const file = join(directory, 'isolated.sqlite');
  await initializeSqliteDatabase(file);
  store = await openSqliteStore(file);
  vi.spyOn(db, 'transaction').mockImplementation(store.transaction);
  vi.stubEnv('FOLINEL_OPS_RUNTIME_DIR', runtimeDir);

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 86_400_000);
  await store.transaction(async (tx) => {
    await tx.insert(user).values([
      {
        id: 'root-user',
        name: '超管',
        email: 'root@example.com',
        emailVerified: true,
        role: 'super_admin',
        banned: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'admin-user',
        name: '普通管理员',
        email: 'admin@example.com',
        emailVerified: true,
        role: 'admin',
        banned: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'normal-user',
        name: '普通用户',
        email: 'user@example.com',
        emailVerified: true,
        role: 'user',
        banned: false,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await tx.insert(session).values([
      {
        id: 'sess-root',
        userId: 'root-user',
        token: 'root-test',
        expiresAt,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sess-admin',
        userId: 'admin-user',
        token: 'admin-test',
        expiresAt,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'sess-user',
        userId: 'normal-user',
        token: 'user-test',
        expiresAt,
        createdAt: now,
        updatedAt: now,
      },
    ]);
  });
  app = createApp();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await store.close();
  rmSync(directory, { recursive: true, force: true });
});

describe('全维度资源占用监控 API（/api/v1/admin/ops/metrics）', () => {
  it('仅允许 super_admin 访问，且缺失历史文件时优雅返回 available=false', async () => {
    expect((await call(null)).status).toBe(401);
    expect((await call('user')).status).toBe(403);
    expect((await call('admin')).status).toBe(403);

    const ok = await call('root');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { data: OpsMetricsOutput };
    expect(body.data).toEqual({
      available: false,
      range: '1h',
      updatedAt: null,
      host: null,
      latest: null,
      points: [],
    });

    const invalid = await call('root', `${BASE}?range=30d`);
    expect(invalid.status).toBe(422);
  });

  it('按 1h / 6h / 24h / 7d 切片并降采样至 <=360 点，同时保留峰值延迟与 CPU 峰值', async () => {
    const nowSec = 1_798_100_000;
    const raw1m = [];
    // 生成 1200 分钟（20 小时）的分钟级点，验证 1h/6h 原样与 24h 降采样
    for (let i = 1199; i >= 0; i -= 1) {
      const ts = nowSec - i * 60;
      const spike = i === 500 ? 92.5 : 15.0;
      const latency = i === 500 ? 180.0 : 4.0;
      raw1m.push(makePoint(ts, spike, latency));
    }
    const rollup5m = [];
    for (let i = 1800; i >= 0; i -= 1) {
      rollup5m.push(makePoint(nowSec - i * 300, i === 100 ? 88.0 : 12.0, 3.0));
    }

    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(
      join(runtimeDir, RUNTIME_MONITOR_HISTORY_FILE),
      JSON.stringify({
        version: 1,
        updatedAt: nowSec,
        host: {
          hostname: 'prod-node',
          kernel: '6.12.0',
          cpuCores: 4,
          uptimeSeconds: 86400,
          memTotalBytes: 4_000_000_000,
          swapTotalBytes: 0,
          diskTotalBytes: 300_000_000_000,
          diskPath: '/var/lib/folinel-crdt',
        },
        latest: {
          time: nowSec,
          level: 'ok',
          alerts: [],
          point: raw1m[raw1m.length - 1],
          services: {
            'lateron.service': {
              activeState: 'active',
              mainPid: 1001,
              rssBytes: 120_000_000,
              cpuPercent: 1.5,
              threads: 12,
              fdCount: 38,
            },
          },
          storage: {
            diskTotalBytes: 300_000_000_000,
            diskUsedBytes: 5_000_000_000,
            diskFreeBytes: 295_000_000_000,
            diskUsedPercent: 2.1,
            inodeTotal: 19_000_000,
            inodeUsed: 200_000,
            inodeUsedPercent: 1.05,
          },
          caddyWindow5m: {
            total: 600,
            status429: 1,
            status502: 0,
            status503: 0,
            status5xx: 0,
          },
        },
        raw1m,
        rollup5m,
      }),
    );

    const res1h = (await (await call('root', `${BASE}?range=1h`)).json()) as {
      data: OpsMetricsOutput;
    };
    expect(res1h.data.available).toBe(true);
    expect(res1h.data.host?.hostname).toBe('prod-node');
    expect(res1h.data.points.length).toBe(61);

    const res6h = (await (await call('root', `${BASE}?range=6h`)).json()) as {
      data: OpsMetricsOutput;
    };
    expect(res6h.data.points.length).toBeLessThanOrEqual(360);

    const res24h = (await (await call('root', `${BASE}?range=24h`)).json()) as {
      data: OpsMetricsOutput;
    };
    expect(res24h.data.points.length).toBeLessThanOrEqual(360);
    // 峰值聚合确保 92.5% CPU 与 180ms 延迟毛刺不会被降采样抹平
    expect(Math.max(...res24h.data.points.map((p) => p.cpuTotal))).toBe(92.5);
    expect(Math.max(...res24h.data.points.map((p) => p.dbWriteP95Ms))).toBe(
      180,
    );

    const res7d = (await (await call('root', `${BASE}?range=7d`)).json()) as {
      data: OpsMetricsOutput;
    };
    expect(res7d.data.points.length).toBeLessThanOrEqual(360);
    expect(Math.max(...res7d.data.points.map((p) => p.cpuTotal))).toBe(88);
  });
});
