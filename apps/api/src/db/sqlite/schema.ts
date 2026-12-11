import { randomUUID } from 'node:crypto';
import { relations, sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  check,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

import { compressedBody } from './body-codec';
import { compactDigest } from './digest-codec';
import { compressedJson } from './json-codec';

// 存储枚举保留历史方案；当前业务使用 Pro／Pro+，Max／Lifetime 不再授权或核销。
export const membershipPlans = ['pro', 'pro_plus', 'max', 'lifetime'] as const;

// SQLite 的类型亲和性不拒绝小数／文本；时间还须能安全映射为 Date。
const nowMilliseconds = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;
function validMilliseconds(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'integer' and ${column} between -8640000000000000 and 8640000000000000`;
}
function validUuid(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'text' and length(cast(${column} as blob)) = 36
    and substr(${column}, 9, 1) = '-' and substr(${column}, 14, 1) = '-'
    and substr(${column}, 19, 1) = '-' and substr(${column}, 24, 1) = '-'
    and length(replace(${column}, '-', '')) = 32
    and replace(${column}, '-', '') not glob '*[^0-9a-f]*'`;
}
function validHash(column: AnySQLiteColumn) {
  return sql`typeof(${column}) = 'text' and length(cast(${column} as blob)) = 64 and length(${column}) = 64 and ${column} not glob '*[^0-9a-f]*'`;
}

export const blockedEmailDomain = sqliteTable('blocked_email_domain', {
  domain: text('domain').notNull().primaryKey(),
});

// 由 auth@1.7.18 官方 CLI 生成 SQLite 基线，再补项目角色和数据库值域约束。
export const user = sqliteTable(
  'user',
  {
    id: text('id').notNull().primaryKey(),
    name: text('name').notNull(),
    email: text('email').notNull().unique(),
    emailVerified: integer('email_verified', { mode: 'boolean' })
      .default(false)
      .notNull(),
    image: text('image'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    role: text('role', { enum: ['user', 'admin', 'super_admin'] })
      .default('user')
      .notNull(),
    banned: integer('banned', { mode: 'boolean' }).default(false),
    banReason: text('ban_reason'),
    banExpires: integer('ban_expires', { mode: 'timestamp_ms' }),
  },
  (table) => [
    check(
      'user_role_check',
      sql`${table.role} in ('user', 'admin', 'super_admin')`,
    ),
    check('user_email_verified_check', sql`${table.emailVerified} in (0, 1)`),
    check(
      'user_banned_check',
      sql`${table.banned} is null or ${table.banned} in (0, 1)`,
    ),
  ],
);

export const loginDevice = sqliteTable(
  'login_device',
  {
    // 运行时默认，不是数据库函数；直接 SQL 写入须显式提供 UUID。
    id: text('id').notNull().primaryKey().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    credentialHash: text('credential_hash').notNull().unique(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
    lastLoggedInAt: integer('last_logged_in_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
  },
  (table) => [
    unique('login_device_id_user_unique').on(table.id, table.userId),
    index('login_device_user_login_idx').on(
      table.userId,
      sql`${table.lastLoggedInAt} desc`,
      table.id,
    ),
    check('login_device_id_shape', validUuid(table.id)),
    check('login_device_credential_shape', validHash(table.credentialHash)),
    check(
      'login_device_time_shape',
      sql`${validMilliseconds(table.createdAt)} and ${validMilliseconds(table.lastLoggedInAt)} and ${table.lastLoggedInAt} >= ${table.createdAt}`,
    ),
  ],
);

export const session = sqliteTable(
  'session',
  {
    id: text('id').notNull().primaryKey(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    token: text('token').notNull().unique(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    impersonatedBy: text('impersonated_by'),
    deviceId: text('device_id'),
  },
  (table) => [
    index('session_userId_idx').on(table.userId),
    index('session_expiry_idx').on(table.expiresAt, table.id),
    index('session_user_device_expiry_idx').on(
      table.userId,
      table.deviceId,
      table.expiresAt,
    ),
    foreignKey({
      name: 'session_device_user_fk',
      columns: [table.deviceId, table.userId],
      foreignColumns: [loginDevice.id, loginDevice.userId],
    }).onDelete('cascade'),
  ],
);

// auth@1.7.18 官方 CLI 生成的 deviceAuthorization 表；批准会话为项目复核字段。
export const deviceCode = sqliteTable(
  'device_code',
  {
    id: text('id').notNull().primaryKey(),
    deviceCode: text('device_code').notNull(),
    userCode: text('user_code').notNull(),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    status: text('status', {
      enum: ['pending', 'approved', 'denied'],
    }).notNull(),
    lastPolledAt: integer('last_polled_at', { mode: 'timestamp_ms' }),
    pollingInterval: integer('polling_interval'),
    clientId: text('client_id'),
    scope: text('scope'),
    approvalSessionId: text('approval_session_id').references(
      () => session.id,
      { onDelete: 'cascade' },
    ),
  },
  (table) => [
    uniqueIndex('deviceCode_deviceCode_uidx').on(table.deviceCode),
    uniqueIndex('deviceCode_userCode_uidx').on(table.userCode),
    index('device_code_expiry_idx').on(table.expiresAt),
    index('device_code_user_idx').on(table.userId),
    index('device_code_approval_session_idx').on(table.approvalSessionId),
    check(
      'device_code_status_check',
      sql`${table.status} in ('pending', 'approved', 'denied')`,
    ),
    check('device_code_expiry_check', validMilliseconds(table.expiresAt)),
  ],
);

export const account = sqliteTable(
  'account',
  {
    id: text('id').notNull().primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: integer('access_token_expires_at', {
      mode: 'timestamp_ms',
    }),
    refreshTokenExpiresAt: integer('refresh_token_expires_at', {
      mode: 'timestamp_ms',
    }),
    scope: text('scope'),
    password: text('password'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('account_userId_idx').on(table.userId)],
);

export const verification = sqliteTable(
  'verification',
  {
    id: text('id').notNull().primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .default(sql`(cast(unixepoch('subsecond') * 1000 as integer))`)
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index('verification_identifier_idx').on(table.identifier),
    index('verification_expiry_idx').on(table.expiresAt, table.id),
  ],
);

export const membership = sqliteTable(
  'membership',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    plan: text('plan', { enum: membershipPlans }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.plan] }),
    check(
      'membership_plan_check',
      sql`${table.plan} in ('pro', 'pro_plus', 'max', 'lifetime')`,
    ),
    check(
      'membership_expiry_shape',
      sql`(${table.plan} = 'lifetime' and ${table.expiresAt} is null) or (${table.plan} in ('pro', 'pro_plus', 'max') and ${validMilliseconds(table.expiresAt)})`,
    ),
    check(
      'membership_time_shape',
      sql`${validMilliseconds(table.createdAt)} and ${validMilliseconds(table.updatedAt)} and ${table.updatedAt} >= ${table.createdAt}`,
    ),
  ],
);

export const redemptionCode = sqliteTable(
  'redemption_code',
  {
    id: text('id').notNull().primaryKey().$defaultFn(randomUUID),
    batchId: text('batch_id').notNull(),
    codeHash: text('code_hash').notNull().unique(),
    codeSuffix: text('code_suffix').notNull(),
    plan: text('plan', { enum: membershipPlans }).notNull(),
    durationDays: integer('duration_days'),
    giftPoints: integer('gift_points'),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    disabledAt: integer('disabled_at', { mode: 'timestamp_ms' }),
    disabledByUserId: text('disabled_by_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    disableReason: text('disable_reason'),
    redeemedAt: integer('redeemed_at', { mode: 'timestamp_ms' }),
    redeemedByUserId: text('redeemed_by_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    redeemedExpiresAt: integer('redeemed_expires_at', { mode: 'timestamp_ms' }),
  },
  (table) => [
    index('redemption_code_created_idx').on(
      sql`${table.createdAt} desc`,
      table.id,
    ),
    index('redemption_code_batch_idx').on(table.batchId),
    check(
      'redemption_code_id_shape',
      sql`${validUuid(table.id)} and ${validUuid(table.batchId)}`,
    ),
    check(
      'redemption_code_plan_check',
      sql`${table.plan} in ('pro', 'pro_plus', 'max', 'lifetime')`,
    ),
    check(
      'redemption_code_secret_shape',
      sql`${validHash(table.codeHash)} and typeof(${table.codeSuffix}) = 'text' and length(cast(${table.codeSuffix} as blob)) = 4 and length(${table.codeSuffix}) = 4 and ${table.codeSuffix} not glob '*[^0-9A-F]*'`,
    ),
    check(
      'redemption_code_benefit_shape',
      sql`(${table.plan} in ('pro', 'pro_plus', 'max') and typeof(${table.durationDays}) = 'integer' and ${table.durationDays} between 1 and 3650 and ${table.giftPoints} is null) or (${table.plan} = 'lifetime' and ${table.durationDays} is null and typeof(${table.giftPoints}) = 'integer' and ${table.giftPoints} between 1 and 1000000)`,
    ),
    check(
      'redemption_code_disable_shape',
      sql`(${table.disabledAt} is null and ${table.disabledByUserId} is null and ${table.disableReason} is null) or (${table.disabledAt} is not null and ${table.disabledByUserId} is not null and ${table.disableReason} is not null and length(trim(${table.disableReason})) between 1 and 500 and instr(${table.disableReason}, char(0)) = 0 and ${table.redeemedAt} is null)`,
    ),
    check(
      'redemption_code_redeem_shape',
      sql`(${table.redeemedAt} is null and ${table.redeemedByUserId} is null and ${table.redeemedExpiresAt} is null) or (${table.redeemedAt} is not null and ${table.redeemedByUserId} is not null and ${table.disabledAt} is null and ((${table.plan} = 'lifetime' and ${table.redeemedExpiresAt} is null) or (${table.plan} in ('pro', 'pro_plus', 'max') and ${validMilliseconds(table.redeemedExpiresAt)})))`,
    ),
    check(
      'redemption_code_time_shape',
      sql`${validMilliseconds(table.createdAt)} and (${table.expiresAt} is null or (${validMilliseconds(table.expiresAt)})) and (${table.disabledAt} is null or (${validMilliseconds(table.disabledAt)} and ${table.disabledAt} >= ${table.createdAt})) and (${table.redeemedAt} is null or (${validMilliseconds(table.redeemedAt)} and ${table.redeemedAt} >= ${table.createdAt}))`,
    ),
  ],
);

// 历史赠点存储保留；当前 Free／Pro 业务不再读取或写入此表。
export const membershipPointGrant = sqliteTable(
  'membership_point_grant',
  {
    id: text('id').notNull().primaryKey().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: 'restrict' }),
    codeId: text('code_id')
      .notNull()
      .unique()
      .references(() => redemptionCode.id, { onDelete: 'restrict' }),
    points: integer('points').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .default(nowMilliseconds)
      .notNull(),
  },
  (table) => [
    check('membership_point_grant_id_shape', validUuid(table.id)),
    check(
      'membership_point_grant_value',
      sql`typeof(${table.points}) = 'integer' and ${table.points} between 1 and 1000000 and ${validMilliseconds(table.createdAt)}`,
    ),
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

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

// TEXT 传输避免驱动 number 模式截断 int64；写事务内用 BigInt 计算。
const decimalBigInt = customType<{ data: bigint; driverData: string }>({
  dataType: () => 'text',
  toDriver: (value) => value.toString(),
  fromDriver: (value) => BigInt(value),
});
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

export const libraryFolder = sqliteTable(
  'library_folder',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    version: decimalBigInt('version').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (folder) => [
    primaryKey({ columns: [folder.userId, folder.id] }),
    foreignKey({
      columns: [folder.userId, folder.parentId],
      foreignColumns: [folder.userId, folder.id],
    }).onDelete('cascade'),
    uniqueIndex('library_folder_root_name')
      .on(folder.userId, folder.nameKey)
      .where(sql`${folder.parentId} is null`),
    uniqueIndex('library_folder_child_name')
      .on(folder.userId, folder.parentId, folder.nameKey)
      .where(sql`${folder.parentId} is not null`),
    check('library_folder_id', validUuid(folder.id)),
    check(
      'library_folder_parent',
      sql`${folder.parentId} is null or ${folder.parentId} <> ${folder.id}`,
    ),
    check(
      'library_folder_name_length',
      sql`length(${folder.name}) between 1 and 128 and instr(${folder.name}, char(0)) = 0`,
    ),
  ],
);

const libraryOwner = () =>
  text('user_id')
    .notNull()
    .references(() => user.id, { onDelete: 'cascade' });
const libraryId = () => text('id').notNull();
const libraryVersion = () => decimalBigInt('version').notNull();
export const libraryTag = sqliteTable(
  'library_tag',
  {
    userId: libraryOwner(),
    id: libraryId(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    createdAt: text('created_at').notNull(),
    version: libraryVersion(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    unique().on(t.userId, t.nameKey),
  ],
);
export const libraryEntry = sqliteTable(
  'library_entry',
  {
    userId: libraryOwner(),
    id: libraryId(),
    canonicalUrl: text('canonical_url').notNull(),
    sourceIdentity: text('source_identity'),
    meta: text('meta', { mode: 'json' })
      .$type<import('../../routes/library/model').EntryMeta>()
      .notNull(),
    isRead: integer('is_read', { mode: 'boolean' }).default(false).notNull(),
    isStarred: integer('is_starred', { mode: 'boolean' })
      .default(false)
      .notNull(),
    isArchived: integer('is_archived', { mode: 'boolean' })
      .default(false)
      .notNull(),
    folderId: text('folder_id'),
    savedAt: text('saved_at').notNull(),
    updatedAt: text('updated_at').notNull(),
    version: libraryVersion(),
    clocks: text('clocks', { mode: 'json' })
      .$type<Record<string, string>>()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    unique().on(t.userId, t.canonicalUrl),
    unique().on(t.userId, t.sourceIdentity),
    foreignKey({
      columns: [t.userId, t.folderId],
      foreignColumns: [libraryFolder.userId, libraryFolder.id],
    }),
    index('library_entry_folder').on(t.userId, t.folderId),
  ],
);
export const libraryBody = sqliteTable(
  'library_body',
  {
    userId: libraryOwner(),
    entryId: text('entry_id').notNull(),
    data: compressedBody('data').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.entryId] }),
    foreignKey({
      columns: [t.userId, t.entryId],
      foreignColumns: [libraryEntry.userId, libraryEntry.id],
    }).onDelete('cascade'),
  ],
);
export const libraryEntryTag = sqliteTable(
  'library_entry_tag',
  {
    userId: libraryOwner(),
    entryId: text('entry_id').notNull(),
    tagId: text('tag_id').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    version: libraryVersion(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.entryId, t.tagId] }),
    foreignKey({
      columns: [t.userId, t.entryId],
      foreignColumns: [libraryEntry.userId, libraryEntry.id],
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.userId, t.tagId],
      foreignColumns: [libraryTag.userId, libraryTag.id],
    }).onDelete('cascade'),
    index('library_entry_tag_by_tag').on(t.userId, t.tagId),
  ],
);
export const libraryAnnotation = sqliteTable(
  'library_annotation',
  {
    userId: libraryOwner(),
    id: libraryId(),
    entryId: text('entry_id').notNull(),
    data: compressedJson<import('../../routes/library/model').AnnotationData>()(
      'data',
    ).notNull(),
    createdAt: text('created_at').notNull(),
    version: libraryVersion(),
    clocks: text('clocks', { mode: 'json' })
      .$type<Record<string, string>>()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.id] }),
    foreignKey({
      columns: [t.userId, t.entryId],
      foreignColumns: [libraryEntry.userId, libraryEntry.id],
    }).onDelete('cascade'),
    index('library_annotation_entry').on(t.userId, t.entryId, t.id),
  ],
);
export const libraryPosition = sqliteTable(
  'library_position',
  {
    userId: libraryOwner(),
    entryId: text('entry_id').notNull(),
    data: compressedJson<import('../../routes/library/model').Position>()(
      'data',
    ).notNull(),
    updatedAt: text('updated_at').notNull(),
    version: libraryVersion(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.entryId] }),
    foreignKey({
      columns: [t.userId, t.entryId],
      foreignColumns: [libraryEntry.userId, libraryEntry.id],
    }).onDelete('cascade'),
  ],
);
// 固定宽度使 SQLite 按文本排序与完整 int64 顺序一致，每次提交一个变更。
export const libraryChange = sqliteTable(
  'library_change',
  {
    userId: libraryOwner(),
    cursor: text('cursor').notNull(),
    resource: text('resource', {
      enum: ['folder', 'tag', 'entry', 'annotation', 'position'],
    }).notNull(),
    id: libraryId(),
    entryId: text('entry_id'),
    deleted: integer('deleted', { mode: 'boolean' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.cursor] })],
);
export const libraryReceipt = sqliteTable(
  'library_receipt',
  {
    userId: libraryOwner(),
    operationId: text('operation_id').notNull(),
    digest: compactDigest('digest').notNull(),
    id: libraryId(),
    version: libraryVersion(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.operationId] })],
);

// 串行上传客户端只保留最后一条回执；sequence 是永久拒绝更旧请求的水位。
export const libraryUploadState = sqliteTable(
  'library_upload_state',
  {
    userId: libraryOwner(),
    clientId: text('client_id').notNull(),
    sequence: decimalBigInt('sequence').notNull(),
    operationId: text('operation_id').notNull(),
    digest: compactDigest('digest').notNull(),
    id: libraryId(),
    version: libraryVersion(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);

export const libraryRetention = sqliteTable('library_retention', {
  userId: libraryOwner().primaryKey(),
  changeFloor: decimalBigInt('change_floor').notNull().default(sql`'0'`),
  legacyReceiptsExpireAt: integer('legacy_receipts_expire_at', {
    mode: 'timestamp_ms',
  }).notNull(),
});

// 月度额度与调用独立于历史一次赠点；业务写入全部使用共享事务队列。
export const aiSubscription = sqliteTable(
  'ai_subscription',
  {
    userId: text('user_id')
      .primaryKey()
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    anchorAt: integer('anchor_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [check('ai_subscription_time', validMilliseconds(t.anchorAt))],
);

export const aiPeriod = sqliteTable(
  'ai_period',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    anchorAt: integer('anchor_at', { mode: 'timestamp_ms' }).notNull(),
    startsAt: integer('starts_at', { mode: 'timestamp_ms' }).notNull(),
    endsAt: integer('ends_at', { mode: 'timestamp_ms' }).notNull(),
    grantedUnits: integer('granted_units').notNull(),
    reservedUnits: integer('reserved_units').notNull().default(0),
    spentUnits: integer('spent_units').notNull().default(0),
  },
  (t) => [
    unique().on(t.userId, t.anchorAt, t.startsAt),
    unique().on(t.userId, t.id),
    check(
      'ai_period_time',
      sql`${validMilliseconds(t.anchorAt)} and ${validMilliseconds(t.startsAt)} and ${validMilliseconds(t.endsAt)} and ${t.startsAt} >= ${t.anchorAt} and ${t.endsAt} > ${t.startsAt}`,
    ),
    check(
      'ai_period_balance',
      sql`typeof(${t.grantedUnits}) = 'integer' and ${t.grantedUnits} between 1 and 1000000000000 and typeof(${t.reservedUnits}) = 'integer' and ${t.reservedUnits} >= 0 and typeof(${t.spentUnits}) = 'integer' and ${t.spentUnits} >= 0 and ${t.reservedUnits} + ${t.spentUnits} <= ${t.grantedUnits}`,
    ),
  ],
);

export const aiRequest = sqliteTable(
  'ai_request',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    requestId: text('request_id').notNull(),
    digest: text('digest').notNull(),
    periodId: text('period_id').notNull(),
    state: text('state', {
      enum: ['reserved', 'settled', 'released'],
    }).notNull(),
    inputCharacters: integer('input_characters').notNull(),
    outputLimit: integer('output_limit').notNull(),
    outputCharacters: integer('output_characters').notNull().default(0),
    inputRate: integer('input_rate').notNull(),
    outputRate: integer('output_rate').notNull(),
    priceVersion: text('price_version').notNull(),
    reservedUnits: integer('reserved_units').notNull(),
    chargedUnits: integer('charged_units').notNull().default(0),
    outcome: text('outcome', { enum: ['completed', 'cancelled', 'failed'] }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    unique().on(t.userId, t.requestId),
    unique().on(t.userId, t.periodId, t.id),
    foreignKey({
      columns: [t.userId, t.periodId],
      foreignColumns: [aiPeriod.userId, aiPeriod.id],
    }),
    index('ai_request_user_created').on(t.userId, t.createdAt, t.id),
    check('ai_request_digest', validHash(t.digest)),
    check(
      'ai_request_characters',
      sql`typeof(${t.inputCharacters}) = 'integer' and ${t.inputCharacters} between 1 and 1000000 and typeof(${t.outputLimit}) = 'integer' and ${t.outputLimit} between 1 and 100000 and typeof(${t.outputCharacters}) = 'integer' and ${t.outputCharacters} between 0 and ${t.outputLimit}`,
    ),
    check(
      'ai_request_rates',
      sql`typeof(${t.inputRate}) = 'integer' and ${t.inputRate} between 1 and 1000000 and typeof(${t.outputRate}) = 'integer' and ${t.outputRate} between 1 and 1000000`,
    ),
    check(
      'ai_request_amount',
      sql`typeof(${t.reservedUnits}) = 'integer' and ${t.reservedUnits} = ${t.inputCharacters} * ${t.inputRate} + ${t.outputLimit} * ${t.outputRate} and typeof(${t.chargedUnits}) = 'integer' and ${t.chargedUnits} between 0 and ${t.reservedUnits}`,
    ),
    check(
      'ai_request_state',
      sql`(${t.state} = 'reserved' and ${t.finishedAt} is null and ${t.outcome} is null and ${t.chargedUnits} = 0 and ${t.outputCharacters} = 0) or (${t.state} = 'settled' and ${t.finishedAt} is not null and ${t.outcome} is not null and ${t.outcome} in ('completed', 'cancelled') and ${t.chargedUnits} = ${t.inputCharacters} * ${t.inputRate} + ${t.outputCharacters} * ${t.outputRate}) or (${t.state} = 'released' and ${t.finishedAt} is not null and ${t.outcome} is not null and ${t.outcome} in ('failed', 'cancelled') and ${t.chargedUnits} = 0)`,
    ),
    check(
      'ai_request_time',
      sql`${validMilliseconds(t.createdAt)} and (${t.finishedAt} is null or (${validMilliseconds(t.finishedAt)} and ${t.finishedAt} >= ${t.createdAt}))`,
    ),
  ],
);

export const aiLedger = sqliteTable(
  'ai_ledger',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id').notNull(),
    periodId: text('period_id').notNull(),
    requestId: text('request_id').notNull(),
    phase: text('phase', { enum: ['reserve', 'finish'] }).notNull(),
    reservedDelta: integer('reserved_delta').notNull(),
    spentDelta: integer('spent_delta').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    unique().on(t.requestId, t.phase),
    foreignKey({
      columns: [t.userId, t.periodId, t.requestId],
      foreignColumns: [aiRequest.userId, aiRequest.periodId, aiRequest.id],
    }),
    check(
      'ai_ledger_delta',
      sql`typeof(${t.reservedDelta}) = 'integer' and typeof(${t.spentDelta}) = 'integer' and ((${t.phase} = 'reserve' and ${t.reservedDelta} > 0 and ${t.spentDelta} = 0) or (${t.phase} = 'finish' and ${t.reservedDelta} < 0 and ${t.spentDelta} between 0 and -${t.reservedDelta}))`,
    ),
    check('ai_ledger_time', validMilliseconds(t.createdAt)),
  ],
);
