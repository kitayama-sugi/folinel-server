import { z } from 'zod';

export const metricsRangeValues = ['1h', '6h', '24h', '7d'] as const;
export type MetricsRange = (typeof metricsRangeValues)[number];

export const opsMetricsQuery = z.object({
  range: z.enum(metricsRangeValues).optional(),
});

export const monitorHostInfoOutput = z.object({
  hostname: z.string(),
  kernel: z.string(),
  cpuCores: z.number(),
  uptimeSeconds: z.number(),
  memTotalBytes: z.number(),
  swapTotalBytes: z.number(),
  diskTotalBytes: z.number(),
  diskPath: z.string(),
});

export const monitorServiceSnapshotOutput = z.object({
  activeState: z.string(),
  mainPid: z.number(),
  rssBytes: z.number().nullable(),
  cpuPercent: z.number(),
  threads: z.number().nullable(),
  fdCount: z.number().nullable(),
});

export const monitorAlertItemOutput = z.object({
  level: z.string(),
  code: z.string(),
  message: z.string(),
});

export const monitorMetricPointOutput = z.object({
  ts: z.number(),
  cpuTotal: z.number(),
  cpuUser: z.number(),
  cpuSystem: z.number(),
  cpuIowait: z.number(),
  cpuSteal: z.number(),
  load1: z.number(),
  load5: z.number(),
  load15: z.number(),
  memUsedBytes: z.number(),
  memAvailableBytes: z.number(),
  memCachedBytes: z.number(),
  memUsedPercent: z.number(),
  swapUsedBytes: z.number(),
  swapUsedPercent: z.number(),
  diskUsedBytes: z.number(),
  diskUsedPercent: z.number(),
  inodeUsedPercent: z.number(),
  diskReadBps: z.number(),
  diskWriteBps: z.number(),
  diskReadIops: z.number(),
  diskWriteIops: z.number(),
  netRxBps: z.number(),
  netTxBps: z.number(),
  tcpEstablished: z.number(),
  tcpTimeWait: z.number(),
  tcpCloseWait: z.number(),
  tcpListen: z.number(),
  sysFdAllocated: z.number(),
  sysFdMax: z.number(),
  apiRssBytes: z.number(),
  crdtRssBytes: z.number(),
  caddyRssBytes: z.number(),
  apiCpuPercent: z.number(),
  crdtCpuPercent: z.number(),
  caddyCpuPercent: z.number(),
  apiFdCount: z.number(),
  crdtFdCount: z.number(),
  caddyFdCount: z.number(),
  libraryDbBytes: z.number(),
  libraryWalBytes: z.number(),
  accountDbBytes: z.number(),
  accountWalBytes: z.number(),
  http1mTotal: z.number(),
  http1m429: z.number(),
  http1m502: z.number(),
  http1m5xx: z.number(),
  sseActive: z.number(),
  sseMaxGlobal: z.number(),
  sseRatio: z.number(),
  dbWriteCount: z.number(),
  dbWriteSlowCount: z.number(),
  dbWriteP95Ms: z.number(),
  dbWriteMaxMs: z.number(),
});

export const monitorLatestSnapshotOutput = z.object({
  time: z.number(),
  level: z.enum(['ok', 'warn', 'crit']),
  alerts: z.array(monitorAlertItemOutput),
  point: monitorMetricPointOutput,
  services: z.record(z.string(), monitorServiceSnapshotOutput),
  storage: z.object({
    diskTotalBytes: z.number(),
    diskUsedBytes: z.number(),
    diskFreeBytes: z.number(),
    diskUsedPercent: z.number(),
    inodeTotal: z.number(),
    inodeUsed: z.number(),
    inodeUsedPercent: z.number(),
  }),
  caddyWindow5m: z.object({
    total: z.number(),
    status429: z.number(),
    status502: z.number(),
    status503: z.number(),
    status5xx: z.number(),
  }),
});

export const opsMetricsOutput = z.object({
  available: z.boolean(),
  range: z.enum(metricsRangeValues),
  updatedAt: z.string().nullable(),
  host: monitorHostInfoOutput.nullable(),
  latest: monitorLatestSnapshotOutput.nullable(),
  points: z.array(monitorMetricPointOutput),
});

export type MonitorHostInfo = z.infer<typeof monitorHostInfoOutput>;
export type MonitorServiceSnapshot = z.infer<
  typeof monitorServiceSnapshotOutput
>;
export type MonitorMetricPoint = z.infer<typeof monitorMetricPointOutput>;
export type MonitorLatestSnapshot = z.infer<typeof monitorLatestSnapshotOutput>;
export type OpsMetricsOutput = z.infer<typeof opsMetricsOutput>;
