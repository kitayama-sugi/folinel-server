import { relations, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

export const blockedEmailDomain = pgTable('blocked_email_domain', {
  domain: text('domain').primaryKey(),
});

export const userRole = pgEnum('user_role', ['user', 'admin', 'super_admin']);

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  role: userRole('role').default('user').notNull(),
  banned: boolean('banned').default(false),
  banReason: text('ban_reason'),
  banExpires: timestamp('ban_expires'),
});

export const loginDevice = pgTable(
  'login_device',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    credentialHash: text('credential_hash').notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    lastLoggedInAt: timestamp('last_logged_in_at', {
      withTimezone: true,
      precision: 3,
    })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique('login_device_id_user_unique').on(table.id, table.userId),
    index('login_device_user_login_idx').on(
      table.userId,
      table.lastLoggedInAt.desc(),
      table.id,
    ),
    check(
      'login_device_credential_shape',
      sql`${table.credentialHash} ~ '^[a-f0-9]{64}$'`,
    ),
    check(
      'login_device_time_shape',
      sql`isfinite(${table.createdAt}) AND isfinite(${table.lastLoggedInAt}) AND ${table.lastLoggedInAt} >= ${table.createdAt}`,
    ),
  ],
).enableRLS();

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    impersonatedBy: text('impersonated_by'),
    // 可空只用于未绑定的旧会话过渡；公开新登录由创建前 hook 强制绑定。
    deviceId: uuid('device_id'),
  },
  (table) => [
    index('session_userId_idx').on(table.userId),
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

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('account_userId_idx').on(table.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
);

export const auditEvent = pgTable(
  'audit_event',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    actorUserId: text('actor_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    eventType: text('event_type').notNull(),
    target: text('target').notNull(),
    outcome: text('outcome').default('success').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('audit_event_created_id_idx').on(
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('audit_event_actor_created_id_idx').on(
      table.actorUserId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('audit_event_type_created_id_idx').on(
      table.eventType,
      table.createdAt.desc(),
      table.id.desc(),
    ),
  ],
).enableRLS();

// 单账号共享同步库只保存最新通知版本，不保存用户正文或逐对象事件历史。
export const syncNotificationState = pgTable(
  'sync_notification_state',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => user.id, { onDelete: 'cascade' }),
    version: bigint('version', { mode: 'bigint' }).notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true, precision: 3 })
      .default(sql`clock_timestamp()`)
      .notNull(),
  },
  (table) => [
    check('sync_notification_version_positive', sql`${table.version} > 0`),
    check('sync_notification_time_finite', sql`isfinite(${table.changedAt})`),
  ],
).enableRLS();

export const membershipPlan = pgEnum('membership_plan', [
  'pro',
  'max',
  'lifetime',
]);

export const membership = pgTable(
  'membership',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    plan: membershipPlan('plan').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, precision: 3 }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.plan] }),
    check(
      'membership_expiry_shape',
      sql`(${table.plan} = 'lifetime' AND ${table.expiresAt} IS NULL) OR (${table.plan} IN ('pro', 'max') AND ${table.expiresAt} IS NOT NULL AND isfinite(${table.expiresAt}))`,
    ),
    check(
      'membership_time_shape',
      sql`isfinite(${table.createdAt}) AND isfinite(${table.updatedAt}) AND ${table.updatedAt} >= ${table.createdAt}`,
    ),
  ],
).enableRLS();

export const redemptionCode = pgTable(
  'redemption_code',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    batchId: uuid('batch_id').notNull(),
    codeHash: text('code_hash').notNull().unique(),
    codeSuffix: text('code_suffix').notNull(),
    plan: membershipPlan('plan').notNull(),
    durationDays: integer('duration_days'),
    giftPoints: integer('gift_points'),
    expiresAt: timestamp('expires_at', { withTimezone: true, precision: 3 }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
    createdByUserId: text('created_by_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    disabledAt: timestamp('disabled_at', { withTimezone: true, precision: 3 }),
    disabledByUserId: text('disabled_by_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    disableReason: text('disable_reason'),
    redeemedAt: timestamp('redeemed_at', { withTimezone: true, precision: 3 }),
    redeemedByUserId: text('redeemed_by_user_id').references(() => user.id, {
      onDelete: 'restrict',
    }),
    redeemedExpiresAt: timestamp('redeemed_expires_at', {
      withTimezone: true,
      precision: 3,
    }),
  },
  (table) => [
    index('redemption_code_created_idx').on(table.createdAt.desc(), table.id),
    index('redemption_code_batch_idx').on(table.batchId),
    check(
      'redemption_code_secret_shape',
      sql`${table.codeHash} ~ '^[a-f0-9]{64}$' AND ${table.codeSuffix} ~ '^[A-F0-9]{4}$'`,
    ),
    check(
      'redemption_code_benefit_shape',
      sql`(${table.plan} IN ('pro', 'max') AND ${table.durationDays} IS NOT NULL AND ${table.durationDays} BETWEEN 1 AND 3650 AND ${table.giftPoints} IS NULL) OR (${table.plan} = 'lifetime' AND ${table.durationDays} IS NULL AND ${table.giftPoints} IS NOT NULL AND ${table.giftPoints} BETWEEN 1 AND 1000000)`,
    ),
    check(
      'redemption_code_disable_shape',
      sql`(${table.disabledAt} IS NULL AND ${table.disabledByUserId} IS NULL AND ${table.disableReason} IS NULL) OR (${table.disabledAt} IS NOT NULL AND ${table.disabledByUserId} IS NOT NULL AND ${table.disableReason} IS NOT NULL AND length(btrim(${table.disableReason})) BETWEEN 1 AND 500 AND ${table.redeemedAt} IS NULL)`,
    ),
    check(
      'redemption_code_redeem_shape',
      sql`(${table.redeemedAt} IS NULL AND ${table.redeemedByUserId} IS NULL AND ${table.redeemedExpiresAt} IS NULL) OR (${table.redeemedAt} IS NOT NULL AND ${table.redeemedByUserId} IS NOT NULL AND ${table.disabledAt} IS NULL AND ((${table.plan} = 'lifetime' AND ${table.redeemedExpiresAt} IS NULL) OR (${table.plan} IN ('pro', 'max') AND ${table.redeemedExpiresAt} IS NOT NULL AND isfinite(${table.redeemedExpiresAt}))))`,
    ),
    check(
      'redemption_code_time_shape',
      sql`isfinite(${table.createdAt}) AND (${table.expiresAt} IS NULL OR isfinite(${table.expiresAt})) AND (${table.disabledAt} IS NULL OR (isfinite(${table.disabledAt}) AND ${table.disabledAt} >= ${table.createdAt})) AND (${table.redeemedAt} IS NULL OR (isfinite(${table.redeemedAt}) AND ${table.redeemedAt} >= ${table.createdAt}))`,
    ),
  ],
).enableRLS();

// 本轮实际只记录买断的一次赠点；不是已实现扣点／充值的通用钱包。
export const membershipPointGrant = pgTable(
  'membership_point_grant',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: 'restrict' }),
    codeId: uuid('code_id')
      .notNull()
      .unique()
      .references(() => redemptionCode.id, { onDelete: 'restrict' }),
    points: integer('points').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check(
      'membership_point_grant_value',
      sql`${table.points} BETWEEN 1 AND 1000000 AND isfinite(${table.createdAt})`,
    ),
  ],
).enableRLS();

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
