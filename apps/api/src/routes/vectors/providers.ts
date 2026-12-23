import { and, eq, sql } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { z } from 'zod';
import {
  type ManagementInput,
  requireSuperAdminPermission,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import {
  auditEvent,
  vectorProvider,
  vectorProviderUsage,
  vectorSettings,
} from '../../db/sqlite/schema';
import { countAiCharacters } from '../../libs/ai-character-units';
import { providerKeys } from '../../libs/provider-keys';
import { consumeMembershipLimit } from '../memberships/access';
import {
  canonicalUrl,
  dimensions,
  type VectorDraft,
  VectorError,
  type VectorUsageReport,
  type vectorCostInput,
} from './model';
import { postEmbeddings, VectorUpstreamError } from './transport';

type Provider = typeof vectorProvider.$inferSelect;
const { seal, open } = providerKeys(
  'vector-provider-v1',
  () => new VectorError('VECTOR_NOT_CONFIGURED'),
);
const testLimit = new RateLimiterMemory({
  keyPrefix: 'vector-provider-test',
  points: 20,
  duration: 60,
});

export function manageProviders(actor: ManagementInput, draft?: VectorDraft) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, {
      vectorProvider: [draft ? 'publish' : 'read'],
    });
    const [stored] = await tx.select().from(vectorSettings);
    const old = await tx
      .select()
      .from(vectorProvider)
      .orderBy(vectorProvider.priority);
    const revision = stored?.revision ?? 0;
    if (draft) {
      if (draft.revision !== revision)
        throw new VectorError('VECTOR_CONFIG_CONFLICT');
      const now = new Date();
      const rows = draft.providers.map(({ apiKey, ...raw }) => {
        const item = {
          ...raw,
          id: raw.id.toLowerCase(),
          baseUrl: canonicalUrl(raw.baseUrl),
        };
        const previous = old.find(
          (p) => p.id === item.id && p.baseUrl === item.baseUrl,
        );
        const encryptedApiKey = apiKey
          ? seal(item, apiKey)
          : previous?.encryptedApiKey;
        if (!encryptedApiKey) throw new VectorError('VECTOR_KEY_REQUIRED');
        const retain = previous && !apiKey && previous.model === item.model;
        return {
          ...item,
          encryptedApiKey,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          paused: retain ? previous.paused : false,
          cooldownUntil: retain ? previous.cooldownUntil : null,
        };
      });
      await tx.delete(vectorProvider);
      if (rows.length) await tx.insert(vectorProvider).values(rows);
      const settings = { revision: revision + 1 };
      await tx
        .insert(vectorSettings)
        .values({ id: 1, ...settings })
        .onConflictDoUpdate({ target: vectorSettings.id, set: settings });
      await tx.insert(auditEvent).values({
        actorUserId: actor.actorUserId,
        eventType: 'vector_provider.updated',
        target: `revision:${settings.revision}`,
      });
    }
    const rows = draft
      ? await tx.select().from(vectorProvider).orderBy(vectorProvider.priority)
      : old;
    return {
      revision: draft ? revision + 1 : revision,
      providers: rows.map(
        ({
          id,
          name,
          baseUrl,
          model,
          priority,
          enabled,
          timeoutMs,
          paused,
          cooldownUntil,
        }) => ({
          id,
          name,
          baseUrl,
          model,
          priority,
          enabled,
          timeoutMs,
          paused,
          cooldownUntil: cooldownUntil?.toISOString() ?? null,
          apiKeyConfigured: true,
        }),
      ),
    };
  });
}

const upstream = z.object({
  data: z.array(
    z.object({ index: z.number().int(), embedding: z.array(z.number()) }),
  ),
});
export function normalize(payload: unknown, count: number) {
  const { data } = upstream.parse(payload);
  if (data.length !== count) throw new VectorError('VECTOR_UNAVAILABLE');
  return data
    .sort((a, b) => a.index - b.index)
    .map(({ index, embedding }, i) => {
      if (index !== i || ![dimensions, 4096].includes(embedding.length))
        throw new VectorError('VECTOR_UNAVAILABLE');
      const head = embedding.slice(0, dimensions);
      let sumSq = 0;
      for (let j = 0; j < dimensions; j++) {
        const value = head[j] ?? 0;
        sumSq += value * value;
      }
      const norm = Math.sqrt(sumSq);
      if (!norm || !Number.isFinite(norm))
        throw new VectorError('VECTOR_UNAVAILABLE');
      return head.map((n) => n / norm);
    });
}

async function recordVectorAttempt(
  attempt: {
    providerId: string;
    name: string;
    tests: number;
    failed: number;
    cancelled: number;
    inputCharacters: number;
    latencyMs: number;
  },
  startedAt: number,
) {
  const values = {
    ...attempt,
    month: new Date(startedAt + 8 * 3600000).toISOString().slice(0, 7),
    calls: 1,
  };
  await db.transaction((tx) =>
    tx
      .insert(vectorProviderUsage)
      .values(values)
      .onConflictDoUpdate({
        target: [vectorProviderUsage.month, vectorProviderUsage.providerId],
        set: {
          name: values.name,
          calls: sql`${vectorProviderUsage.calls} + 1`,
          tests: sql`${vectorProviderUsage.tests} + ${values.tests}`,
          failed: sql`${vectorProviderUsage.failed} + ${values.failed}`,
          cancelled: sql`${vectorProviderUsage.cancelled} + ${values.cancelled}`,
          inputCharacters: sql`${vectorProviderUsage.inputCharacters} + ${values.inputCharacters}`,
          latencyMs: sql`${vectorProviderUsage.latencyMs} + ${values.latencyMs}`,
        },
      }),
  );
}

export function getVectorUsage(actor: ManagementInput, month: string) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, { vectorProvider: ['read'] });
    const providers = await tx
      .select()
      .from(vectorProviderUsage)
      .where(eq(vectorProviderUsage.month, month))
      .orderBy(vectorProviderUsage.name, vectorProviderUsage.providerId);
    return { month, providers } satisfies VectorUsageReport;
  });
}

export function saveVectorCost(
  actor: ManagementInput,
  input: z.infer<typeof vectorCostInput>,
) {
  return db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, {
      vectorProvider: ['publish'],
    });
    const { month, providerId, costFen, revision } = input;
    const id = providerId.toLowerCase();
    const where = and(
      eq(vectorProviderUsage.month, month),
      eq(vectorProviderUsage.providerId, id),
    );
    const [row] = await tx.select().from(vectorProviderUsage).where(where);
    if (!row) throw new VectorError('VECTOR_PROVIDER_MISSING');
    if (row.revision !== revision)
      throw new VectorError('VECTOR_CONFIG_CONFLICT');
    await tx
      .update(vectorProviderUsage)
      .set({ costFen, revision: revision + 1 })
      .where(where);
    await tx.insert(auditEvent).values({
      actorUserId: actor.actorUserId,
      eventType: 'vector_provider.cost_updated',
      target: `${month}:${id}:${revision + 1}`,
    });
    return { ...input, providerId: id, revision: revision + 1 };
  });
}

async function attempt(
  row: Provider,
  input: string[],
  parent: AbortSignal,
  onAccepted?: () => void,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(row.timeoutMs)]);
  signal.throwIfAborted();
  const stop = new Promise<never>((_, reject) =>
    signal.addEventListener(
      'abort',
      () => reject(new VectorError('VECTOR_UNAVAILABLE')),
      { once: true },
    ),
  );
  const output = await Promise.race([
    postEmbeddings(
      `${row.baseUrl.replace(/\/$/, '')}/embeddings`,
      open(row),
      row.model,
      input,
      signal,
      onAccepted,
    ),
    stop,
  ]);
  if (signal.aborted) throw new VectorError('VECTOR_UNAVAILABLE');
  const vectors = normalize(output, input.length);
  onAccepted?.();
  return vectors;
}

async function updateHealth(
  row: Provider,
  state: 'pause' | 'cooldown' | 'restore',
) {
  await db.transaction((tx) =>
    tx
      .update(vectorProvider)
      .set(
        state === 'cooldown'
          ? { cooldownUntil: new Date(Date.now() + 60000) }
          : { paused: state === 'pause', cooldownUntil: null },
      )
      .where(
        and(
          eq(vectorProvider.id, row.id),
          eq(vectorProvider.updatedAt, row.updatedAt),
        ),
      ),
  );
}

export async function embed(
  rows: Provider[],
  input: string[],
  signal: AbortSignal,
  onAccepted?: () => void,
) {
  const inputCharacters = input.reduce(
    (sum, item) => sum + countAiCharacters(item),
    0,
  );
  for (const row of rows) {
    if (signal.aborted) break;
    const startedAt = Date.now();
    try {
      const vectors = await attempt(row, input, signal, onAccepted);
      await recordVectorAttempt(
        {
          providerId: row.id,
          name: row.name,
          tests: 0,
          failed: 0,
          cancelled: 0,
          inputCharacters,
          latencyMs: Date.now() - startedAt,
        },
        startedAt,
      ).catch(() => {});
      return vectors;
    } catch (error) {
      const cancelled = signal.aborted;
      await recordVectorAttempt(
        {
          providerId: row.id,
          name: row.name,
          tests: 0,
          failed: cancelled ? 0 : 1,
          cancelled: cancelled ? 1 : 0,
          inputCharacters,
          latencyMs: Date.now() - startedAt,
        },
        startedAt,
      ).catch(() => {});
      if (cancelled) break;
      // 文本长度或批次限制由站点决定；单个输入被拒绝不应导致全站冷却。
      if (error instanceof VectorError && error.code === 'INVALID_REQUEST')
        continue;
      const healthState =
        error instanceof VectorUpstreamError && error.pause
          ? 'pause'
          : 'cooldown';
      await updateHealth(row, healthState).catch(() => {});
    }
  }
  throw new VectorError('VECTOR_UNAVAILABLE');
}

export async function testProvider(
  actor: ManagementInput,
  id: string,
  signal: AbortSignal,
) {
  const row = await db.transaction(async (tx) => {
    await requireSuperAdminPermission(tx, actor, {
      vectorProvider: ['publish'],
    });
    const [found] = await tx
      .select()
      .from(vectorProvider)
      .where(eq(vectorProvider.id, id.toLowerCase()));
    if (!found) throw new VectorError('INVALID_REQUEST');
    await consumeMembershipLimit(testLimit, actor.actorUserId);
    await tx.insert(auditEvent).values({
      actorUserId: actor.actorUserId,
      eventType: 'vector_provider.test_requested',
      target: found.id,
    });
    return found;
  });
  const sample = ['Vector connection test'];
  const inputCharacters = countAiCharacters(sample[0] ?? '');
  const start = Date.now();
  try {
    await attempt(row, sample, signal);
  } catch {
    const cancelled = signal.aborted;
    await recordVectorAttempt(
      {
        providerId: row.id,
        name: row.name,
        tests: 1,
        failed: cancelled ? 0 : 1,
        cancelled: cancelled ? 1 : 0,
        inputCharacters,
        latencyMs: Date.now() - start,
      },
      start,
    ).catch(() => {});
    throw new VectorError('VECTOR_UNAVAILABLE');
  }
  const latencyMs = Date.now() - start;
  await recordVectorAttempt(
    {
      providerId: row.id,
      name: row.name,
      tests: 1,
      failed: 0,
      cancelled: 0,
      inputCharacters,
      latencyMs,
    },
    start,
  ).catch(() => {});
  await updateHealth(row, 'restore').catch(() => {});
  return { latencyMs, dimensions };
}
