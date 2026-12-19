import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import {
  auditEvent,
  vectorProvider,
  vectorSettings,
} from '../../db/sqlite/schema';
import { dimensions, type VectorDraft, VectorError } from './model';
import { postEmbeddings } from './transport';

type Provider = typeof vectorProvider.$inferSelect;
function secret() {
  const value = process.env.BETTER_AUTH_SECRET;
  if (!value || value.length < 32)
    throw new VectorError('VECTOR_NOT_CONFIGURED');
  return Buffer.from(
    hkdfSync('sha256', value, 'folinel', 'vector-provider-v1', 32),
  );
}
function identity(row: Pick<Provider, 'id' | 'baseUrl'>) {
  return Buffer.from(JSON.stringify([row.id, row.baseUrl]));
}
function seal(row: Pick<Provider, 'id' | 'baseUrl'>, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret(), iv);
  cipher.setAAD(identity(row));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}
function open(row: Provider) {
  const data = Buffer.from(row.encryptedApiKey, 'base64url');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secret(),
    data.subarray(0, 12),
  );
  decipher.setAAD(identity(row));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([
    decipher.update(data.subarray(28)),
    decipher.final(),
  ]).toString('utf8');
}
async function authorize(
  tx: SqliteTransaction,
  actor: ManagementInput,
  publish: boolean,
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, actor, {
    vectorProvider: [publish ? 'publish' : 'read'],
  });
  if (current.user.role !== 'super_admin')
    throw new AccessRejected('forbidden');
}
export function manageProviders(actor: ManagementInput, draft?: VectorDraft) {
  return db.transaction(async (tx) => {
    await authorize(tx, actor, !!draft);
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
      const rows = draft.providers.map(({ apiKey, ...item }) => {
        const previous = old.find((p) => p.id === item.id);
        const encryptedApiKey = apiKey
          ? seal(item, apiKey)
          : previous?.baseUrl === item.baseUrl
            ? previous.encryptedApiKey
            : undefined;
        if (!encryptedApiKey) throw new VectorError('VECTOR_KEY_REQUIRED');
        return {
          ...item,
          encryptedApiKey,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
          cooldownUntil: null,
        };
      });
      await tx.delete(vectorProvider);
      if (rows.length) await tx.insert(vectorProvider).values(rows);
      const settings = { revision: revision + 1, inputRate: draft.inputRate };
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
      inputRate: draft?.inputRate ?? stored?.inputRate ?? null,
      providers: rows.map(
        ({
          id,
          name,
          baseUrl,
          model,
          priority,
          enabled,
          timeoutMs,
          cooldownUntil,
        }) => ({
          id,
          name,
          baseUrl,
          model,
          priority,
          enabled,
          timeoutMs,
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
      const norm = Math.hypot(...head);
      if (!norm || !Number.isFinite(norm))
        throw new VectorError('VECTOR_UNAVAILABLE');
      return head.map((n) => n / norm);
    });
}
async function attempt(row: Provider, input: string[], parent: AbortSignal) {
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
    ),
    stop,
  ]);
  return normalize(output, input.length);
}
async function cooldown(row: Provider, until: Date | null) {
  await db.transaction((tx) =>
    tx
      .update(vectorProvider)
      .set({ cooldownUntil: until })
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
) {
  for (const row of rows) {
    if (signal.aborted) break;
    try {
      return await attempt(row, input, signal);
    } catch (error) {
      if (signal.aborted) break;
      // 文本长度或批次限制由站点决定；单个输入被拒绝不应导致全站冷却。
      if (error instanceof VectorError && error.code === 'INVALID_REQUEST')
        continue;
      await cooldown(row, new Date(Date.now() + 60000));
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
    await authorize(tx, actor, true);
    return (
      await tx.select().from(vectorProvider).where(eq(vectorProvider.id, id))
    )[0];
  });
  if (!row) throw new VectorError('INVALID_REQUEST');
  const start = Date.now();
  try {
    await attempt(row, ['Vector connection test'], signal);
  } catch {
    throw new VectorError('VECTOR_UNAVAILABLE');
  }
  await cooldown(row, null);
  return { latencyMs: Date.now() - start, dimensions };
}
