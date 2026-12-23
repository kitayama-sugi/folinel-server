import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { nowMilliseconds, validMilliseconds, validUuid } from './helpers';

// 多平台运维告警与 S3 异地热备份配置仅超级管理员读写，敏感字段全部加密落库。
export const alertChannelKinds = [
  'feishu',
  'dingtalk',
  'wecom',
  'telegram',
  'discord',
  'slack',
  'webhook',
  'email',
] as const;
export const alertMinLevels = ['warn', 'crit'] as const;
export const backupProviders = [
  'r2',
  'oss',
  'cos',
  's3',
  'minio',
  'custom',
] as const;

export const alertSettings = sqliteTable(
  'alert_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    cooldownSeconds: integer('cooldown_seconds').notNull().default(900),
    notifyRecovery: integer('notify_recovery', { mode: 'boolean' })
      .notNull()
      .default(true),
  },
  (t) => [
    check('alert_settings_singleton', sql`${t.id} = 1`),
    check(
      'alert_settings_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
    check('alert_settings_enabled', sql`${t.enabled} in (0,1)`),
    check(
      'alert_settings_cooldown',
      sql`typeof(${t.cooldownSeconds}) = 'integer' and ${t.cooldownSeconds} between 60 and 86400`,
    ),
    check('alert_settings_recovery', sql`${t.notifyRecovery} in (0,1)`),
  ],
);

export const alertChannel = sqliteTable(
  'alert_channel',
  {
    id: text('id').primaryKey().notNull(),
    name: text('name').notNull(),
    kind: text('kind', { enum: alertChannelKinds }).notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    minLevel: text('min_level', { enum: alertMinLevels }).notNull(),
    configJson: text('config_json').notNull(),
    encryptedSecret: text('encrypted_secret').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
  },
  (t) => [
    check('alert_channel_id', validUuid(t.id)),
    check('alert_channel_name', sql`length(trim(${t.name})) between 1 and 80`),
    check(
      'alert_channel_kind',
      sql`${t.kind} in ('feishu','dingtalk','wecom','telegram','discord','slack','webhook','email')`,
    ),
    check('alert_channel_enabled', sql`${t.enabled} in (0,1)`),
    check('alert_channel_min_level', sql`${t.minLevel} in ('warn','crit')`),
    check('alert_channel_config', sql`json_type(${t.configJson}) = 'object'`),
    check(
      'alert_channel_time',
      sql`${validMilliseconds(t.createdAt)} and ${validMilliseconds(t.updatedAt)} and ${t.updatedAt} >= ${t.createdAt}`,
    ),
  ],
);

export const backupSettings = sqliteTable(
  'backup_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    provider: text('provider', { enum: backupProviders }).notNull(),
    endpoint: text('endpoint').notNull(),
    region: text('region').notNull(),
    bucket: text('bucket').notNull(),
    prefix: text('prefix').notNull(),
    forcePathStyle: integer('force_path_style', { mode: 'boolean' })
      .notNull()
      .default(true),
    encryptedAccessKeyId: text('encrypted_access_key_id').notNull(),
    encryptedSecretAccessKey: text('encrypted_secret_access_key').notNull(),
    accessKeyHint: text('access_key_hint').notNull().default(''),
    encryptionEnabled: integer('encryption_enabled', { mode: 'boolean' })
      .notNull()
      .default(false),
    encryptedPassphrase: text('encrypted_passphrase'),
    intervalHours: integer('interval_hours').notNull().default(24),
    retentionDays: integer('retention_days').notNull().default(14),
    retentionMaxCount: integer('retention_max_count').notNull().default(30),
  },
  (t) => [
    check('backup_settings_singleton', sql`${t.id} = 1`),
    check(
      'backup_settings_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
    check('backup_settings_enabled', sql`${t.enabled} in (0,1)`),
    check(
      'backup_settings_provider',
      sql`${t.provider} in ('r2','oss','cos','s3','minio','custom')`,
    ),
    check('backup_settings_endpoint', sql`${t.endpoint} glob 'https://*'`),
    check('backup_settings_path_style', sql`${t.forcePathStyle} in (0,1)`),
    check('backup_settings_encryption', sql`${t.encryptionEnabled} in (0,1)`),
    check(
      'backup_settings_interval',
      sql`typeof(${t.intervalHours}) = 'integer' and ${t.intervalHours} between 1 and 168`,
    ),
    check(
      'backup_settings_retention_days',
      sql`typeof(${t.retentionDays}) = 'integer' and ${t.retentionDays} between 1 and 365`,
    ),
    check(
      'backup_settings_retention_count',
      sql`typeof(${t.retentionMaxCount}) = 'integer' and ${t.retentionMaxCount} between 1 and 200`,
    ),
  ],
);
