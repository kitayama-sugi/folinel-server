import {
  AccessRejected,
  type ManagementInput,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import {
  RUNTIME_MONITOR_HISTORY_FILE,
  readRuntimeJson,
} from '../../libs/ops-runtime';
import type {
  MetricsRange,
  MonitorHostInfo,
  MonitorLatestSnapshot,
  MonitorMetricPoint,
  OpsMetricsOutput,
} from './model';

interface RawMonitorHistoryFile {
  version?: number;
  updatedAt?: number;
  host?: MonitorHostInfo;
  latest?: MonitorLatestSnapshot;
  raw1m?: Array<Partial<MonitorMetricPoint>>;
  rollup5m?: Array<Partial<MonitorMetricPoint>>;
}

const RANGE_SECONDS: Record<MetricsRange, number> = {
  '1h': 3600,
  '6h': 6 * 3600,
  '24h': 24 * 3600,
  '7d': 7 * 86400,
};

const MAX_POINTS_PER_RESPONSE = 360;

const MAX_AGG_KEYS = new Set<keyof MonitorMetricPoint>([
  'cpuTotal',
  'memUsedPercent',
  'swapUsedPercent',
  'diskUsedPercent',
  'inodeUsedPercent',
  'dbWriteP95Ms',
  'dbWriteMaxMs',
  'sseActive',
  'sseRatio',
]);

const INT_KEYS = new Set<keyof MonitorMetricPoint>([
  'ts',
  'memUsedBytes',
  'memAvailableBytes',
  'memCachedBytes',
  'swapUsedBytes',
  'diskUsedBytes',
  'tcpEstablished',
  'tcpTimeWait',
  'tcpCloseWait',
  'tcpListen',
  'sysFdAllocated',
  'sysFdMax',
  'apiRssBytes',
  'crdtRssBytes',
  'caddyRssBytes',
  'apiFdCount',
  'crdtFdCount',
  'caddyFdCount',
  'libraryDbBytes',
  'libraryWalBytes',
  'accountDbBytes',
  'accountWalBytes',
  'http1mTotal',
  'http1m429',
  'http1m502',
  'http1m5xx',
  'sseActive',
  'sseMaxGlobal',
  'dbWriteCount',
  'dbWriteSlowCount',
]);

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function normalizePoint(
  raw: Partial<MonitorMetricPoint> | null | undefined,
): MonitorMetricPoint | null {
  if (!raw || typeof raw !== 'object' || typeof raw.ts !== 'number') {
    return null;
  }
  return {
    ts: Math.trunc(raw.ts),
    cpuTotal: num(raw.cpuTotal),
    cpuUser: num(raw.cpuUser),
    cpuSystem: num(raw.cpuSystem),
    cpuIowait: num(raw.cpuIowait),
    cpuSteal: num(raw.cpuSteal),
    load1: num(raw.load1),
    load5: num(raw.load5),
    load15: num(raw.load15),
    memUsedBytes: Math.trunc(num(raw.memUsedBytes)),
    memAvailableBytes: Math.trunc(num(raw.memAvailableBytes)),
    memCachedBytes: Math.trunc(num(raw.memCachedBytes)),
    memUsedPercent: num(raw.memUsedPercent),
    swapUsedBytes: Math.trunc(num(raw.swapUsedBytes)),
    swapUsedPercent: num(raw.swapUsedPercent),
    diskUsedBytes: Math.trunc(num(raw.diskUsedBytes)),
    diskUsedPercent: num(raw.diskUsedPercent),
    inodeUsedPercent: num(raw.inodeUsedPercent),
    diskReadBps: num(raw.diskReadBps),
    diskWriteBps: num(raw.diskWriteBps),
    diskReadIops: num(raw.diskReadIops),
    diskWriteIops: num(raw.diskWriteIops),
    netRxBps: num(raw.netRxBps),
    netTxBps: num(raw.netTxBps),
    tcpEstablished: Math.trunc(num(raw.tcpEstablished)),
    tcpTimeWait: Math.trunc(num(raw.tcpTimeWait)),
    tcpCloseWait: Math.trunc(num(raw.tcpCloseWait)),
    tcpListen: Math.trunc(num(raw.tcpListen)),
    sysFdAllocated: Math.trunc(num(raw.sysFdAllocated)),
    sysFdMax: Math.trunc(num(raw.sysFdMax)),
    apiRssBytes: Math.trunc(num(raw.apiRssBytes)),
    crdtRssBytes: Math.trunc(num(raw.crdtRssBytes)),
    caddyRssBytes: Math.trunc(num(raw.caddyRssBytes)),
    apiCpuPercent: num(raw.apiCpuPercent),
    crdtCpuPercent: num(raw.crdtCpuPercent),
    caddyCpuPercent: num(raw.caddyCpuPercent),
    apiFdCount: Math.trunc(num(raw.apiFdCount)),
    crdtFdCount: Math.trunc(num(raw.crdtFdCount)),
    caddyFdCount: Math.trunc(num(raw.caddyFdCount)),
    libraryDbBytes: Math.trunc(num(raw.libraryDbBytes)),
    libraryWalBytes: Math.trunc(num(raw.libraryWalBytes)),
    accountDbBytes: Math.trunc(num(raw.accountDbBytes)),
    accountWalBytes: Math.trunc(num(raw.accountWalBytes)),
    http1mTotal: Math.trunc(num(raw.http1mTotal)),
    http1m429: Math.trunc(num(raw.http1m429)),
    http1m502: Math.trunc(num(raw.http1m502)),
    http1m5xx: Math.trunc(num(raw.http1m5xx)),
    sseActive: Math.trunc(num(raw.sseActive)),
    sseMaxGlobal: Math.trunc(num(raw.sseMaxGlobal)),
    sseRatio: num(raw.sseRatio),
    dbWriteCount: Math.trunc(num(raw.dbWriteCount)),
    dbWriteSlowCount: Math.trunc(num(raw.dbWriteSlowCount)),
    dbWriteP95Ms: num(raw.dbWriteP95Ms),
    dbWriteMaxMs: num(raw.dbWriteMaxMs),
  };
}

function downsamplePoints(
  points: MonitorMetricPoint[],
  maxPoints: number,
): MonitorMetricPoint[] {
  if (points.length <= maxPoints) return points;
  const template = points[0];
  if (!template) return points;
  const bucketSize = Math.ceil(points.length / maxPoints);
  const out: MonitorMetricPoint[] = [];
  const keys = Object.keys(template) as Array<keyof MonitorMetricPoint>;

  for (let i = 0; i < points.length; i += bucketSize) {
    const slice = points.slice(i, i + bucketSize);
    const first = slice[0];
    const last = slice[slice.length - 1];
    if (!first || !last) continue;
    const merged: MonitorMetricPoint = { ...first, ts: last.ts };
    for (const key of keys) {
      if (key === 'ts') continue;
      if (MAX_AGG_KEYS.has(key)) {
        let maxVal = first[key];
        for (let j = 1; j < slice.length; j += 1) {
          const item = slice[j];
          if (item && item[key] > maxVal) maxVal = item[key];
        }
        merged[key] = INT_KEYS.has(key)
          ? Math.round(maxVal)
          : Math.round(maxVal * 100) / 100;
      } else {
        let sum = 0;
        for (const item of slice) sum += item[key];
        const avg = sum / slice.length;
        merged[key] = INT_KEYS.has(key)
          ? Math.round(avg)
          : Math.round(avg * 100) / 100;
      }
    }
    out.push(merged);
  }
  return out;
}

export async function readOpsMetrics(
  actor: ManagementInput,
  range: MetricsRange = '1h',
): Promise<OpsMetricsOutput | 'unauthorized' | 'forbidden'> {
  try {
    await db.transaction(async (tx) => {
      await requireSuperAdminPermission(tx, actor, { opsMetrics: ['read'] });
    });
  } catch (error) {
    if (error instanceof AccessRejected) return error.status;
    throw error;
  }

  const raw = readRuntimeJson<RawMonitorHistoryFile>(
    RUNTIME_MONITOR_HISTORY_FILE,
  );
  if (!raw || typeof raw !== 'object' || typeof raw.updatedAt !== 'number') {
    return {
      available: false,
      range,
      updatedAt: null,
      host: null,
      latest: null,
      points: [],
    };
  }

  const updatedSec = Math.trunc(raw.updatedAt);
  const cutoff = updatedSec - RANGE_SECONDS[range];
  const source = range === '7d' ? (raw.rollup5m ?? []) : (raw.raw1m ?? []);
  const filtered: MonitorMetricPoint[] = [];
  for (const item of source) {
    const normalized = normalizePoint(item);
    if (normalized && normalized.ts >= cutoff) {
      filtered.push(normalized);
    }
  }
  filtered.sort((a, b) => a.ts - b.ts);
  const points = downsamplePoints(filtered, MAX_POINTS_PER_RESPONSE);

  const latestPoint = raw.latest?.point
    ? normalizePoint(raw.latest.point)
    : (points[points.length - 1] ?? null);

  const latest: MonitorLatestSnapshot | null =
    raw.latest && latestPoint
      ? {
          time: Math.trunc(num(raw.latest.time)),
          level:
            raw.latest.level === 'crit' || raw.latest.level === 'warn'
              ? raw.latest.level
              : 'ok',
          alerts: Array.isArray(raw.latest.alerts) ? raw.latest.alerts : [],
          point: latestPoint,
          services: raw.latest.services ?? {},
          storage: raw.latest.storage ?? {
            diskTotalBytes: 0,
            diskUsedBytes: 0,
            diskFreeBytes: 0,
            diskUsedPercent: 0,
            inodeTotal: 0,
            inodeUsed: 0,
            inodeUsedPercent: 0,
          },
          caddyWindow5m: raw.latest.caddyWindow5m ?? {
            total: 0,
            status429: 0,
            status502: 0,
            status503: 0,
            status5xx: 0,
          },
        }
      : null;

  return {
    available: true,
    range,
    updatedAt: new Date(updatedSec * 1000).toISOString(),
    host: raw.host ?? null,
    latest,
    points,
  };
}
