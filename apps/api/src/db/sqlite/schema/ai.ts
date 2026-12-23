import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import {
  blob,
  check,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from 'drizzle-orm/sqlite-core';
import { user } from './auth';
import { nowMilliseconds, validMilliseconds, validUuid } from './helpers';

export const aiSettings = sqliteTable(
  'ai_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull(),
    model: text('model').notNull(),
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
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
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
    unique().on(t.baseUrl),
    check('vector_provider_id', validUuid(t.id)),
    check('vector_provider_url', sql`${t.baseUrl} glob 'https://*'`),
    check(
      'vector_provider_priority',
      sql`${t.priority} >= 1 and ${t.priority} <= 1000`,
    ),
    check(
      'vector_provider_timeout',
      sql`${t.timeoutMs} between 1000 and 30000`,
    ),
    check('vector_provider_enabled', sql`${t.enabled} in (0,1)`),
    check('vector_provider_paused', sql`${t.paused} in (0,1)`),
  ],
);

// 向量站点月度调用统计，按上海自然月聚合，不保存请求内容或账号关联。
export const vectorProviderUsage = sqliteTable(
  'vector_provider_usage',
  {
    month: text('month').notNull(),
    providerId: text('provider_id').notNull(),
    name: text('name').notNull(),
    calls: integer('calls').notNull(),
    tests: integer('tests').notNull(),
    failed: integer('failed').notNull(),
    cancelled: integer('cancelled').notNull(),
    inputCharacters: integer('input_characters').notNull(),
    latencyMs: integer('latency_ms').notNull(),
    costFen: integer('cost_fen'),
    revision: integer('revision').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.month, t.providerId] }),
    check('vector_usage_provider', validUuid(t.providerId)),
    check(
      'vector_usage_cost',
      sql`${t.costFen} is null or (typeof(${t.costFen})='integer' and ${t.costFen} between 0 and 99999999999)`,
    ),
  ],
);

export const vectorSettings = sqliteTable(
  'vector_settings',
  {
    id: integer('id').primaryKey(),
    revision: integer('revision').notNull(),
  },
  (t) => [
    check('vector_settings_singleton', sql`${t.id} = 1`),
    check(
      'vector_settings_revision',
      sql`typeof(${t.revision}) = 'integer' and ${t.revision} > 0`,
    ),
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
