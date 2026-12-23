import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import { nowMilliseconds, validMilliseconds, validUuid } from './helpers';

// 管理端按任务整体发布模板；revision 用于乐观并发控制。
export const aiPromptSettings = sqliteTable(
  'ai_prompt_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    check('ai_prompt_settings_singleton', sql`${t.id} = 1`),
    check(
      'ai_prompt_settings_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
    check('ai_prompt_settings_time', validMilliseconds(t.updatedAt)),
  ],
);

export const aiPromptTemplate = sqliteTable(
  'ai_prompt_template',
  {
    task: text('task').primaryKey().notNull(),
    template: text('template').notNull(),
    revision: integer('revision').notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    check('ai_prompt_template_task', sql`length(${t.task}) between 1 and 64`),
    check(
      'ai_prompt_template_length',
      sql`length(${t.template}) between 1 and 20000`,
    ),
    check(
      'ai_prompt_template_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
    check('ai_prompt_template_time', validMilliseconds(t.updatedAt)),
  ],
);

// 每账号、文章一条索引版本，正文与向量本身不重复存入版本表。
export const aiVectorIndex = sqliteTable(
  'ai_vector_index',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    documentId: text('document_id').notNull(),
    sourceVersion: text('source_version').notNull(),
    indexVersion: integer('index_version').notNull(),
    chunkCount: integer('chunk_count').notNull(),
    state: text('state', { enum: ['pending', 'ready', 'failed'] })
      .notNull()
      .default('pending'),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.documentId] }),
    index('ai_vector_index_state_updated').on(t.state, t.updatedAt),
    check('ai_vector_index_version', sql`${t.indexVersion} >= 1`),
    check('ai_vector_index_chunks', sql`${t.chunkCount} >= 0`),
    check(
      'ai_vector_index_source_version',
      sql`length(${t.sourceVersion}) between 1 and 256`,
    ),
    check('ai_vector_index_time', validMilliseconds(t.updatedAt)),
  ],
);

// 余额、预留和流水全用 character_units（1/500 点），不使用浮点数。
export const aiWallet = sqliteTable(
  'ai_wallet',
  {
    userId: text('user_id')
      .primaryKey()
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    giftUnits: integer('gift_units').notNull().default(0),
    purchasedUnits: integer('purchased_units').notNull().default(0),
    reservedGiftUnits: integer('reserved_gift_units').notNull().default(0),
    reservedPurchasedUnits: integer('reserved_purchased_units')
      .notNull()
      .default(0),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    check(
      'ai_wallet_units',
      sql`typeof(${t.giftUnits}) = 'integer' and ${t.giftUnits} >= 0 and typeof(${t.purchasedUnits}) = 'integer' and ${t.purchasedUnits} >= 0 and typeof(${t.reservedGiftUnits}) = 'integer' and ${t.reservedGiftUnits} >= 0 and ${t.reservedGiftUnits} <= ${t.giftUnits} and typeof(${t.reservedPurchasedUnits}) = 'integer' and ${t.reservedPurchasedUnits} >= 0 and ${t.reservedPurchasedUnits} <= ${t.purchasedUnits}`,
    ),
    check('ai_wallet_time', validMilliseconds(t.updatedAt)),
  ],
);

export const aiGiftPeriod = sqliteTable(
  'ai_gift_period',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    startsAt: integer('starts_at', { mode: 'timestamp_ms' }).notNull(),
    endsAt: integer('ends_at', { mode: 'timestamp_ms' }).notNull(),
    grantedUnits: integer('granted_units').notNull(),
    remainingUnits: integer('remaining_units').notNull(),
  },
  (t) => [
    unique().on(t.userId, t.startsAt),
    check('ai_gift_period_id', validUuid(t.id)),
    check(
      'ai_gift_period_bounds',
      sql`${validMilliseconds(t.startsAt)} and ${validMilliseconds(t.endsAt)} and ${t.endsAt} > ${t.startsAt}`,
    ),
    check(
      'ai_gift_period_units',
      sql`typeof(${t.grantedUnits}) = 'integer' and ${t.grantedUnits} > 0 and typeof(${t.remainingUnits}) = 'integer' and ${t.remainingUnits} between 0 and ${t.grantedUnits}`,
    ),
  ],
);

export const aiWalletRequest = sqliteTable(
  'ai_wallet_request',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key').notNull(),
    inputUnits: integer('input_units').notNull(),
    outputLimitUnits: integer('output_limit_units').notNull(),
    reservedGiftUnits: integer('reserved_gift_units').notNull(),
    reservedPurchasedUnits: integer('reserved_purchased_units').notNull(),
    chargedGiftUnits: integer('charged_gift_units').notNull().default(0),
    chargedPurchasedUnits: integer('charged_purchased_units')
      .notNull()
      .default(0),
    category: text('category', {
      enum: ['generation', 'embedding_index', 'embedding_query'],
    }).notNull(),
    state: text('state', { enum: ['reserved', 'settled', 'released'] })
      .notNull()
      .default('reserved'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    unique().on(t.userId, t.idempotencyKey),
    index('ai_wallet_request_created').on(t.userId, t.createdAt),
    index('ai_wallet_request_active')
      .on(t.createdAt)
      .where(sql`${t.state} = 'reserved'`),
    index('ai_wallet_request_active_user')
      .on(t.userId, t.category)
      .where(sql`${t.state} = 'reserved'`),
    index('ai_wallet_request_month').on(t.createdAt, t.category),
    check('ai_wallet_request_id', validUuid(t.id)),
    check(
      'ai_wallet_request_key',
      sql`length(${t.idempotencyKey}) between 1 and 128`,
    ),
    check(
      'ai_wallet_request_units',
      sql`typeof(${t.inputUnits}) = 'integer' and ${t.inputUnits} >= 0 and typeof(${t.outputLimitUnits}) = 'integer' and ${t.outputLimitUnits} >= 0 and typeof(${t.reservedGiftUnits}) = 'integer' and ${t.reservedGiftUnits} >= 0 and typeof(${t.reservedPurchasedUnits}) = 'integer' and ${t.reservedPurchasedUnits} >= 0 and typeof(${t.chargedGiftUnits}) = 'integer' and ${t.chargedGiftUnits} >= 0 and typeof(${t.chargedPurchasedUnits}) = 'integer' and ${t.chargedPurchasedUnits} >= 0`,
    ),
    check(
      'ai_wallet_request_state',
      sql`(${t.state} = 'reserved' and ${t.finishedAt} is null and ${t.chargedGiftUnits} = 0 and ${t.chargedPurchasedUnits} = 0) or (${t.state} in ('settled', 'released') and ${t.finishedAt} is not null)`,
    ),
    check(
      'ai_wallet_request_time',
      sql`${validMilliseconds(t.createdAt)} and (${t.finishedAt} is null or ${validMilliseconds(t.finishedAt)})`,
    ),
  ],
);

export const aiWalletLedger = sqliteTable(
  'ai_wallet_ledger',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    requestId: text('request_id').references(() => aiWalletRequest.id, {
      onDelete: 'restrict',
    }),
    idempotencyKey: text('idempotency_key').notNull(),
    entryType: text('entry_type', {
      enum: [
        'gift_grant',
        'purchase_grant',
        'reserve',
        'settle',
        'release',
        'adjustment',
      ],
    }).notNull(),
    giftDelta: integer('gift_delta').notNull().default(0),
    purchasedDelta: integer('purchased_delta').notNull().default(0),
    category: text('category', {
      enum: [
        'generation',
        'embedding_index',
        'embedding_query',
        'grant',
        'adjustment',
      ],
    }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    unique().on(t.userId, t.idempotencyKey),
    index('ai_wallet_ledger_user_created').on(t.userId, t.createdAt, t.id),
    check('ai_wallet_ledger_id', validUuid(t.id)),
    check(
      'ai_wallet_ledger_delta',
      sql`typeof(${t.giftDelta}) = 'integer' and typeof(${t.purchasedDelta}) = 'integer' and (${t.giftDelta} != 0 or ${t.purchasedDelta} != 0)`,
    ),
    check('ai_wallet_ledger_time', validMilliseconds(t.createdAt)),
  ],
);

export const aiWalletRedemption = sqliteTable(
  'ai_wallet_redemption',
  {
    codeId: text('code_id').primaryKey().notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'restrict' }),
    units: integer('units').notNull(),
    ledgerId: text('ledger_id')
      .notNull()
      .references(() => aiWalletLedger.id, { onDelete: 'restrict' }),
    redeemedAt: integer('redeemed_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
  },
  (t) => [
    check(
      'ai_wallet_redemption_units',
      sql`typeof(${t.units}) = 'integer' and ${t.units} > 0`,
    ),
    check('ai_wallet_redemption_time', validMilliseconds(t.redeemedAt)),
  ],
);

export const aiPurchaseCode = sqliteTable(
  'ai_purchase_code',
  {
    id: text('id').primaryKey().notNull().$defaultFn(randomUUID),
    digest: text('digest').notNull().unique(),
    suffix: text('suffix').notNull(),
    units: integer('units').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .notNull()
      .default(nowMilliseconds),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
    disabledAt: integer('disabled_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    check('ai_purchase_code_id', validUuid(t.id)),
    check(
      'ai_purchase_code_units',
      sql`typeof(${t.units}) = 'integer' and ${t.units} between 500 and 500000000 and ${t.units} % 500 = 0`,
    ),
  ],
);
