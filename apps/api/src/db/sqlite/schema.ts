import { randomUUID } from 'node:crypto';
import { relations, sql } from 'drizzle-orm';
import {
  type AnySQLiteColumn,
  blob,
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

export const aiSettings = sqliteTable(
  'ai_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    model: text('model').notNull(),
    inputRate: integer('input_rate'),
    outputRate: integer('output_rate'),
    maxInput: integer('max_input').notNull().default(50000),
    maxOutput: integer('max_output').notNull().default(8000),
    concurrency: integer('concurrency').notNull().default(2),
  },
  (t) => [
    check('ai_settings_singleton', sql`${t.id} = 1`),
    check(
      'ai_settings_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
    check('ai_settings_model', sql`length(${t.model}) between 1 and 128`),
    check('ai_settings_enabled', sql`${t.enabled} in (0,1)`),
  ],
);

export const aiProvider = sqliteTable(
  'ai_provider',
  {
    id: text('id').primaryKey().notNull(),
    name: text('name').notNull(),
    baseUrl: text('base_url').notNull().unique(),
    model: text('model').notNull(),
    encryptedApiKey: text('encrypted_api_key').notNull(),
    priority: integer('priority').notNull().unique(),
    timeoutMs: integer('timeout_ms').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    cooldownUntil: integer('cooldown_until', { mode: 'timestamp_ms' }),
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    check('ai_provider_id', validUuid(t.id)),
    check('ai_provider_url', sql`${t.baseUrl} glob 'https://*'`),
    check('ai_provider_priority', sql`${t.priority} between 1 and 1000`),
    check('ai_provider_timeout', sql`${t.timeoutMs} between 1000 and 30000`),
    check('ai_provider_enabled', sql`${t.enabled} in (0,1)`),
  ],
);

// 站点删除后仍可核账。按上海自然月聚合，不保存请求内容或账号关联。
export const aiProviderUsage = sqliteTable(
  'ai_provider_usage',
  {
    month: text('month').notNull(),
    providerId: text('provider_id').notNull(),
    name: text('name').notNull(),
    calls: integer('calls').notNull(),
    tests: integer('tests').notNull(),
    failed: integer('failed').notNull(),
    cancelled: integer('cancelled').notNull(),
    inputCharacters: integer('input_characters').notNull(),
    outputCharacters: integer('output_characters').notNull(),
    firstTextCount: integer('first_text_count').notNull(),
    firstTextMs: integer('first_text_ms').notNull(),
    latencyMs: integer('latency_ms').notNull(),
    costFen: integer('cost_fen'),
    revision: integer('revision').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.month, t.providerId] }),
    check('ai_usage_provider', validUuid(t.providerId)),
    check(
      'ai_usage_cost',
      sql`${t.costFen} is null or (typeof(${t.costFen})='integer' and ${t.costFen} between 0 and 99999999999)`,
    ),
  ],
);

export const vectorProvider = sqliteTable(
  'vector_provider',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    name: text('name').notNull(),
    baseUrl: text('base_url').notNull(),
    model: text('model').notNull().default('Qwen3-Embedding-8B'),
    encryptedApiKey: text('encrypted_api_key').notNull(),
    priority: integer('priority').notNull(),
    timeoutMs: integer('timeout_ms').notNull().default(8000),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    cooldownUntil: integer('cooldown_until', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    unique().on(t.priority),
    check('vector_provider_url', sql`${t.baseUrl} glob 'https://*'`),
    check(
      'vector_provider_priority',
      sql`${t.priority} >= 1 and ${t.priority} <= 1000`,
    ),
    check(
      'vector_provider_timeout',
      sql`${t.timeoutMs} between 1000 and 30000`,
    ),
  ],
);

export const vectorSettings = sqliteTable(
  'vector_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    inputRate: integer('input_rate').notNull(),
  },
  (t) => [
    check('vector_settings_singleton', sql`${t.id} = 1`),
    check('vector_settings_rate', sql`${t.inputRate} between 1 and 1000000`),
  ],
);

export const vectorDocument = sqliteTable(
  'vector_document',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    documentId: text('document_id').notNull(),
    chunkId: text('chunk_id').notNull(),
    embedding: blob('embedding', { mode: 'buffer' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    unique().on(t.userId, t.documentId, t.chunkId),
    check(
      'vector_document_embedding',
      sql`typeof(${t.embedding}) = 'blob' and length(${t.embedding}) = 4096`,
    ),
  ],
);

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
  },
  (table) => [
    index('session_userId_idx').on(table.userId),
    index('session_expiry_idx').on(table.expiresAt, table.id),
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
    index('ai_request_created').on(t.createdAt),
    index('ai_request_active')
      .on(t.createdAt, t.userId)
      .where(sql`${t.state} = 'reserved'`),
    index('ai_request_active_user')
      .on(t.userId)
      .where(sql`${t.state} = 'reserved'`),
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

// 向量生成只按输入扣点，独立请求流水复用 AI 月度余额。
export const vectorRequest = sqliteTable(
  'vector_request',
  {
    userId: text('user_id').notNull(),
    requestId: text('request_id').notNull(),
    periodId: text('period_id').notNull(),
    digest: text('digest').notNull(),
    operation: text('operation', {
      enum: ['generate', 'index', 'search'],
    }).notNull(),
    state: text('state', {
      enum: ['reserved', 'settled', 'released'],
    }).notNull(),
    inputCharacters: integer('input_characters').notNull(),
    inputRate: integer('input_rate').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.requestId] }),
    foreignKey({
      columns: [t.userId, t.periodId],
      foreignColumns: [aiPeriod.userId, aiPeriod.id],
    }),
    index('vector_request_state_time').on(t.state, t.createdAt),
    check('vector_request_digest', validHash(t.digest)),
    check(
      'vector_request_units',
      sql`${t.inputCharacters} between 1 and 1000000 and ${t.inputRate} between 1 and 1000000`,
    ),
    check(
      'vector_request_state',
      sql`(${t.state} = 'reserved' and ${t.finishedAt} is null) or (${t.state} in ('settled','released') and ${t.finishedAt} is not null)`,
    ),
  ],
);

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
