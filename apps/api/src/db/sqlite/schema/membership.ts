import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import {
  nowMilliseconds,
  validHash,
  validMilliseconds,
  validUuid,
} from './helpers';

// 存储枚举保留历史方案；当前业务使用 Pro／Pro+，Max／Lifetime 不再授权或核销。
export const membershipPlans = ['pro', 'pro_plus', 'max', 'lifetime'] as const;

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
