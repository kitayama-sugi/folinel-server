import { z } from 'zod';

export const backupProviders = [
  'r2',
  'oss',
  'cos',
  's3',
  'minio',
  'custom',
] as const;

export const backupFailures = {
  BACKUP_CONFIG_CONFLICT: [409, '备份配置已更新，请刷新页面后重试。'],
  BACKUP_SECRET_REQUIRED: [
    422,
    '首次配置、更换 Endpoint 或开启加密时，必须填写对应的密钥或加密口令。',
  ],
  BACKUP_NOT_CONFIGURED: [
    503,
    '请先保存完整的对象存储配置后再执行测试或备份。',
  ],
  BACKUP_KEY_UNAVAILABLE: [
    503,
    '备份密钥加密服务不可用，请核对服务端认证密钥。',
  ],
  BACKUP_CONNECTION_FAILED: [
    502,
    '对象存储连接测试失败，请检查 Endpoint、Bucket、Region 与访问密钥。',
  ],
  BACKUP_ALREADY_RUNNING: [409, '当前已有备份任务在排队或执行中，请稍候。'],
} as const;

export class BackupError extends Error {
  readonly code: keyof typeof backupFailures;
  readonly detail: string | undefined;
  constructor(code: keyof typeof backupFailures, detail?: string) {
    super(detail || backupFailures[code][1]);
    this.code = code;
    this.detail = detail;
  }
}
const httpsEndpoint = z
  .string()
  .trim()
  .max(512)
  .transform((value) => value.replace(/\/+$/, ''))
  .refine((value) => {
    if (!/^https:\/\/[^\s]+$/i.test(value) || !URL.canParse(value)) {
      return false;
    }
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.hostname.includes('.') &&
      !z.ipv4().safeParse(url.hostname).success &&
      !url.hostname.endsWith('.') &&
      !url.hostname.endsWith('.localhost')
    );
  }, 'Endpoint 必须为有效的公网 HTTPS 地址。');

const bucketName = z
  .string()
  .trim()
  .min(3)
  .max(63)
  .regex(
    /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
    'Bucket 名称仅支持小写字母、数字、连字符和点号（3–63 字符）。',
  );

const regionName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9_-]+$/, 'Region 仅支持字母、数字、下划线与连字符。');

const objectPrefix = z
  .string()
  .trim()
  .max(128)
  .refine(
    (value) =>
      !value.includes('..') &&
      !value.includes('\\') &&
      Array.from(value).every((ch) => ch.charCodeAt(0) >= 0x20),
    '路径前缀不能包含 ..、反斜杠或控制字符。',
  )
  .transform((value) => value.replace(/^\/+/, ''));

const secretField = z.string().trim().min(1).max(512).meta({ writeOnly: true });

export const backupConfigInput = z
  .strictObject({
    revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    provider: z.enum(backupProviders),
    endpoint: httpsEndpoint,
    region: regionName,
    bucket: bucketName,
    prefix: objectPrefix,
    forcePathStyle: z.boolean(),
    accessKeyId: secretField.optional(),
    secretAccessKey: secretField.optional(),
    encryptionEnabled: z.boolean(),
    passphrase: z.string().min(8).max(256).meta({ writeOnly: true }).optional(),
    clearPassphrase: z.boolean().optional(),
    intervalHours: z.number().int().min(1).max(168),
    retentionDays: z.number().int().min(1).max(365),
    retentionMaxCount: z.number().int().min(1).max(200),
  })
  .superRefine((data, ctx) => {
    if (data.encryptionEnabled && data.clearPassphrase && !data.passphrase) {
      ctx.addIssue({
        code: 'custom',
        path: ['passphrase'],
        message: '开启备份加密时不能清空加密口令。',
      });
    }
  });

export const backupDatabaseSnapshotOutput = z.object({
  name: z.string(),
  sourceBytes: z.number().int().nonnegative(),
  walBytes: z.number().int().nonnegative(),
  snapshotBytes: z.number().int().nonnegative(),
});

export const backupRunOutput = z.object({
  id: z.string(),
  trigger: z.enum(['scheduled', 'manual']),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  objectKey: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sha256: z.string().nullable(),
  encrypted: z.boolean(),
  databases: z.array(backupDatabaseSnapshotOutput),
  prunedCount: z.number().int().nonnegative(),
  error: z.string().nullable(),
});

export const backupPendingTriggerOutput = z
  .object({
    runId: z.string(),
    requestedAt: z.string(),
  })
  .nullable();

export const backupConfigOutput = z.object({
  configured: z.boolean(),
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  provider: z.enum(backupProviders),
  endpoint: z.string(),
  region: z.string(),
  bucket: z.string(),
  prefix: z.string(),
  forcePathStyle: z.boolean(),
  accessKeyHint: z.string(),
  secretConfigured: z.boolean(),
  encryptionEnabled: z.boolean(),
  passphraseConfigured: z.boolean(),
  intervalHours: z.number().int().min(1).max(168),
  retentionDays: z.number().int().min(1).max(365),
  retentionMaxCount: z.number().int().min(1).max(200),
  running: z.boolean(),
  pendingTrigger: backupPendingTriggerOutput,
  runs: z.array(backupRunOutput),
});

export const backupTestOutput = z.object({
  provider: z.enum(backupProviders),
  bucket: z.string(),
  latencyMs: z.number().int().nonnegative(),
  checkedAt: z.iso.datetime(),
  sampleObjectCount: z.number().int().nonnegative(),
});

export const backupTriggerOutput = z.object({
  runId: z.uuid(),
  queuedAt: z.iso.datetime(),
});

export type BackupProvider = (typeof backupProviders)[number];
export type BackupConfigDraft = z.infer<typeof backupConfigInput>;
export type BackupConfigView = z.infer<typeof backupConfigOutput>;
export type BackupRunView = z.infer<typeof backupRunOutput>;
