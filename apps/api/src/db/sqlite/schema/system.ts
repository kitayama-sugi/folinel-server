import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import {
  decimalBigInt,
  nowMilliseconds,
  validMilliseconds,
  validUuid,
} from './helpers';

export const blockedEmailDomain = sqliteTable('blocked_email_domain', {
  domain: text('domain').notNull().primaryKey(),
});

// 官网只保留当前发布的两份配置，修订号用于防止并发编辑互相覆盖。
export const siteSettings = sqliteTable(
  'site_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    releases: text('releases', { mode: 'json' }).notNull(),
    pricing: text('pricing', { mode: 'json' }).notNull(),
  },
  (table) => [
    check('site_settings_singleton', sql`${table.id} = 1`),
    check(
      'site_settings_revision',
      sql`typeof(${table.revision}) = 'integer' and ${table.revision} > 0`,
    ),
    check(
      'site_settings_releases',
      sql`json_type(${table.releases}) = 'object'`,
    ),
    check('site_settings_pricing', sql`json_type(${table.pricing}) = 'object'`),
  ],
);

export const auditEvent = sqliteTable(
  'audit_event',
  {
    id: text('id').notNull().primaryKey().$defaultFn(randomUUID),
    actorUserId: text('actor_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    eventType: text('event_type').notNull(),
    target: text('target').notNull(),
    outcome: text('outcome').default('success').notNull(),
    // 固定 UTC 文本保留微秒游标；默认时钟仅毫秒精度，末三位补零。
    createdAt: text('created_at')
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%f', 'now') || '000Z')`)
      .notNull(),
  },
  (table) => [
    index('audit_event_created_id_idx').on(
      sql`${table.createdAt} desc`,
      sql`${table.id} desc`,
    ),
    index('audit_event_actor_created_id_idx').on(
      table.actorUserId,
      sql`${table.createdAt} desc`,
      sql`${table.id} desc`,
    ),
    index('audit_event_type_created_id_idx').on(
      table.eventType,
      sql`${table.createdAt} desc`,
      sql`${table.id} desc`,
    ),
    check('audit_event_id_shape', validUuid(table.id)),
    // 用 IS 比较日期规范化结果，避免无效日期返回 NULL 令 CHECK 放行。
    check(
      'audit_event_time_shape',
      sql`typeof(${table.createdAt}) = 'text'
      and length(cast(${table.createdAt} as blob)) = 27
      and ${table.createdAt} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9][0-9][0-9][0-9]Z'
      and substr(${table.createdAt}, 1, 4) between '0001' and '9999'
      and date(substr(${table.createdAt}, 1, 10), '+0 days') is substr(${table.createdAt}, 1, 10)
      and substr(${table.createdAt}, 12, 2) between '00' and '23'
      and substr(${table.createdAt}, 15, 2) between '00' and '59'
      and substr(${table.createdAt}, 18, 2) between '00' and '59'`,
    ),
  ],
);

export const syncNotificationState = sqliteTable(
  'sync_notification_state',
  {
    userId: text('user_id')
      .notNull()
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    version: decimalBigInt('version').notNull(),
    changedAt: integer('changed_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (table) => [
    check(
      'sync_version_positive_int64',
      sql`typeof(${table.version}) = 'text' and length(${table.version}) between 1 and 19 and length(cast(${table.version} as blob)) = length(${table.version}) and substr(${table.version}, 1, 1) between '1' and '9' and ${table.version} not glob '*[^0-9]*' and (length(${table.version}) < 19 or ${table.version} <= '9223372036854775807')`,
    ),
    check(
      'sync_changed_at_valid',
      sql`${validMilliseconds(table.changedAt)} and ${table.changedAt} between -62167219200000 and 253402300799999`,
    ),
  ],
);
