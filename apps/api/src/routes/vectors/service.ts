import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { AccessRejected } from '../../auth/management-policy';
import type { SqliteExecutor, SqliteTransaction } from '../../db/sqlite/client';
import { db, readDatabase } from '../../db/sqlite/runtime';
import {
  aiVectorIndex,
  vectorDocument,
  vectorProvider,
} from '../../db/sqlite/schema';
import { countAiCharacters } from '../../libs/ai-character-units';
import { withAiOwner } from '../ai-wallet/owner';
import {
  finishWalletRequestInTransaction,
  reserveWalletInTransaction,
  WalletServiceError,
  walletConfig,
  walletEligibility,
} from '../ai-wallet/service';
import {
  type CrdtArticleSource,
  isCrdtArticleSnapshotCurrent,
  readCrdtArticleBodies,
  readCrdtArticleSnapshot,
} from '../library/crdt-read';
import { LibraryError } from '../library/errors';
import { consumeMembershipLimit } from '../memberships/access';
import {
  dimensions,
  maxEvidenceItems,
  modelName,
  queryText,
  VectorError,
} from './model';
import { embed } from './providers';

const indexVersion = 2;
const chunkSize = 1500;
const chunkOverlap = 200;
const embedBatch = 12;
const embedConcurrency = 3;
export const libraryEvidenceBudget = 6000;
const evidenceTitleLimit = 160;
const limiter = new RateLimiterMemory({ points: 60, duration: 60 });
// 单实例文档级锁：同账号同文档写入与清除串行，不同文档可并行索引。
const updatingDocs = new Set<string>();
const userUpdatingCount = new Map<string, number>();
const docLockKey = (userId: string, documentId: string) =>
  `${userId}:${documentId}`;
function acquireDocLock(userId: string, documentId: string) {
  const key = docLockKey(userId, documentId);
  if (updatingDocs.has(key)) return false;
  updatingDocs.add(key);
  userUpdatingCount.set(userId, (userUpdatingCount.get(userId) ?? 0) + 1);
  return true;
}
function releaseDocLock(userId: string, documentId: string) {
  const key = docLockKey(userId, documentId);
  if (!updatingDocs.delete(key)) return;
  const next = (userUpdatingCount.get(userId) ?? 1) - 1;
  if (next <= 0) userUpdatingCount.delete(userId);
  else userUpdatingCount.set(userId, next);
}
const hasActiveUserUpdates = (userId: string) =>
  (userUpdatingCount.get(userId) ?? 0) > 0;

const documentScope = (userId: string, documentId: string) =>
  and(
    eq(vectorDocument.userId, userId),
    eq(vectorDocument.documentId, documentId),
  );
const indexScope = (userId: string, documentId: string) =>
  and(
    eq(aiVectorIndex.userId, userId),
    eq(aiVectorIndex.documentId, documentId),
  );

function sourceFingerprint(source: CrdtArticleSource) {
  // Dart 正文键为不可变内容地址，包含标题与版本化分块协议，但不受其他文章变更影响。
  return createHash('sha256')
    .update(
      JSON.stringify([
        indexVersion,
        modelName,
        dimensions,
        source.id,
        source.bodyKey,
        source.title,
      ]),
    )
    .digest('hex');
}

function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function takeCodePoints(text: string, limit: number) {
  if (limit <= 0) return { text: '', count: 0 };
  let count = 0;
  let i = 0;
  while (i < text.length && count < limit) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    i++;
    count++;
  }
  return { text: text.slice(0, i), count };
}

function tailCodePoints(text: string, max: number): string {
  if (max <= 0 || !text) return '';
  let count = 0;
  let i = text.length;
  while (i > 0 && count < max) {
    i--;
    const code = text.charCodeAt(i);
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) i--;
    }
    count++;
  }
  let tail = text.slice(i);
  // 尽量在重叠区前 40% 内对齐到段落/句末/空白边界，避免从半词或半句开始。
  const snapLimit = Math.floor(tail.length * 0.4);
  const boundary = tail
    .slice(0, snapLimit)
    .search(/(?:[。！？!?\n]|(?:\.\s))\s*/u);
  if (boundary >= 0) {
    const match = tail
      .slice(boundary)
      .match(/^(?:[。！？!?\n]|(?:\.\s))\s*/u)?.[0];
    if (match && boundary + match.length < tail.length)
      tail = tail.slice(boundary + match.length);
  }
  return tail.trim();
}

function splitMarkdownBlocks(body: string): string[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const blocks: string[] = [];
  let buffer: string[] = [];
  let inFence = false;
  const flush = () => {
    const text = buffer.join('\n').trim();
    if (text) blocks.push(text);
    buffer = [];
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```|^~~~/.test(trimmed)) {
      if (!inFence && buffer.length) flush();
      inFence = !inFence;
      buffer.push(line);
      if (!inFence) flush();
      continue;
    }
    if (inFence) {
      buffer.push(line);
      continue;
    }
    if (!trimmed) {
      flush();
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      flush();
      blocks.push(trimmed);
      continue;
    }
    buffer.push(line);
  }
  flush();
  return blocks;
}

function splitOversizedBlock(block: string, maxLen: number): string[] {
  if (codePointLength(block) <= maxLen) return [block];
  // 先按句子边界切分，再按字符边界兜底，始终不拆分代理对。
  const sentences = block
    .split(/(?<=[。！？!?]|\.\s+|\n)/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const parts: string[] = [];
  let current = '';
  let currentLen = 0;
  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    current = '';
    currentLen = 0;
  };
  for (const sentence of sentences) {
    const len = codePointLength(sentence);
    if (len > maxLen) {
      pushCurrent();
      let rest = sentence;
      while (rest.length > 0) {
        const slice = takeCodePoints(rest, maxLen);
        const trimmed = slice.text.trim();
        if (trimmed) parts.push(trimmed);
        rest = rest.slice(slice.text.length);
      }
      continue;
    }
    const joiner = current ? (/\s$/.test(current) ? '' : ' ') : '';
    if (current && currentLen + joiner.length + len > maxLen) {
      pushCurrent();
    }
    current = current ? `${current}${joiner}${sentence}` : sentence;
    currentLen = codePointLength(current);
  }
  pushCurrent();
  return parts;
}

export function chunksFor(body: string) {
  const rawBlocks = splitMarkdownBlocks(body);
  if (!rawBlocks.length) return [];
  // 将 Markdown 标题尽量与其紧邻的下一段合并，避免孤立标题成为独立分块。
  const blocks: string[] = [];
  for (let i = 0; i < rawBlocks.length; i++) {
    const current = rawBlocks[i] ?? '';
    const next = rawBlocks[i + 1];
    if (
      /^#{1,6}\s+/.test(current) &&
      next &&
      !/^#{1,6}\s+/.test(next) &&
      codePointLength(current) + 2 + codePointLength(next) <= chunkSize
    ) {
      blocks.push(`${current}\n\n${next}`);
      i++;
    } else {
      blocks.push(current);
    }
  }
  const units = blocks.flatMap((block) =>
    splitOversizedBlock(block, chunkSize),
  );
  const coreChunks: string[] = [];
  let current = '';
  let currentLen = 0;
  for (const unit of units) {
    const unitLen = codePointLength(unit);
    if (current && currentLen + 2 + unitLen > chunkSize) {
      coreChunks.push(current.trim());
      current = unit;
      currentLen = unitLen;
    } else {
      current = current ? `${current}\n\n${unit}` : unit;
      currentLen = codePointLength(current);
    }
  }
  if (current.trim()) coreChunks.push(current.trim());

  const chunks: { id: string; text: string }[] = [];
  for (let i = 0; i < coreChunks.length; i++) {
    const core = coreChunks[i] ?? '';
    if (!core) continue;
    let text = core;
    if (i > 0 && chunkOverlap > 0) {
      const prev = coreChunks[i - 1] ?? '';
      const budget = Math.min(
        chunkOverlap,
        Math.max(0, chunkSize - codePointLength(core) - 1),
      );
      const overlap = budget > 0 ? tailCodePoints(prev, budget) : '';
      if (overlap && !core.startsWith(overlap)) {
        text = `${overlap}\n${core}`;
      }
    }
    chunks.push({ id: `chunk-${chunks.length + 1}`, text });
  }
  return chunks;
}

function embeddingInput(title: string, chunkText: string) {
  const cleanTitle = title.trim();
  if (!cleanTitle) return chunkText;
  const shortTitle = takeCodePoints(cleanTitle, evidenceTitleLimit).text;
  return `${shortTitle}\n\n${chunkText}`;
}

function encode(vector: number[] | undefined) {
  if (!vector || vector.length !== dimensions)
    throw new VectorError('VECTOR_UNAVAILABLE');
  const bytes = Buffer.alloc(dimensions * 4);
  vector.forEach((v, i) => {
    bytes.writeFloatLE(v, i * 4);
  });
  return bytes;
}

function requestSignal(client?: AbortSignal) {
  const timeout = AbortSignal.timeout(45_000);
  return client ? AbortSignal.any([client, timeout]) : timeout;
}
function active(signal: AbortSignal) {
  if (signal.aborted) throw new VectorError('VECTOR_UNAVAILABLE');
}
async function requireProPlus(tx: SqliteTransaction, userId: string) {
  if (!(await walletEligibility(tx, userId, new Date())))
    throw new VectorError('PRO_PLUS_REQUIRED');
}
async function authorizedOwner(authorization: string, signal: AbortSignal) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    active(signal);
    await requireProPlus(tx, actor.id);
    await consumeMembershipLimit(limiter, actor.id);
    return actor.id;
  });
}
function withVerifiedOwner<T>(
  authorization: string,
  userId: string,
  signal: AbortSignal,
  work: (tx: SqliteTransaction) => Promise<T>,
) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    if (actor.id !== userId) throw new AccessRejected('forbidden');
    active(signal);
    await requireProPlus(tx, userId);
    const result = await work(tx);
    active(signal);
    return result;
  });
}
async function crdt<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof LibraryError)
      throw new AccessRejected(
        error.code === 'UNAUTHORIZED' ? 'unauthorized' : 'forbidden',
      );
    throw new VectorError('VECTOR_UNAVAILABLE');
  }
}
async function assertCurrent(
  authorization: string,
  version: string,
  signal: AbortSignal,
) {
  if (
    !(await crdt(() =>
      isCrdtArticleSnapshotCurrent(authorization, version, {
        signal,
        skipOwnerCheck: true,
      }),
    ))
  )
    throw new VectorError('VECTOR_SOURCE_CHANGED');
}
async function providers(executor: SqliteExecutor) {
  const now = new Date();
  const enabled = await executor
    .select()
    .from(vectorProvider)
    .where(eq(vectorProvider.enabled, true))
    .orderBy(vectorProvider.priority);
  if (!enabled.length) throw new VectorError('VECTOR_NOT_CONFIGURED');
  const available = enabled.filter(
    (row) => !row.paused && (!row.cooldownUntil || row.cooldownUntil <= now),
  );
  if (!available.length) throw new VectorError('VECTOR_UNAVAILABLE');
  return available;
}
async function reserve(
  tx: SqliteTransaction,
  userId: string,
  key: string,
  inputUnits: number,
  category: 'embedding_index' | 'embedding_query',
) {
  let config: ReturnType<typeof walletConfig>;
  try {
    config = walletConfig();
  } catch {
    throw new VectorError('VECTOR_NOT_CONFIGURED');
  }
  try {
    const receipt = await reserveWalletInTransaction(
      tx,
      {
        userId,
        idempotencyKey: key,
        inputUnits,
        outputLimitUnits: 0,
        category,
      },
      new Date(),
      config,
    );
    if (receipt.replayed) throw new VectorError('VECTOR_REQUEST_CONFLICT');
  } catch (error) {
    if (error instanceof WalletServiceError) {
      if (error.code === 'INSUFFICIENT_BALANCE')
        throw new VectorError('AI_POINTS_INSUFFICIENT');
      if (error.code === 'IDEMPOTENCY_CONFLICT')
        throw new VectorError('VECTOR_REQUEST_CONFLICT');
      if (error.code === 'PRO_PLUS_REQUIRED')
        throw new VectorError('PRO_PLUS_REQUIRED');
      if (error.code === 'AI_NOT_CONFIGURED')
        throw new VectorError('VECTOR_NOT_CONFIGURED');
    }
    throw error;
  }
}
function finish(
  tx: SqliteTransaction,
  userId: string,
  key: string,
  outcome: 'settle' | 'release',
  actualInputUnits?: number,
) {
  return finishWalletRequestInTransaction(
    tx,
    userId,
    key,
    outcome,
    0,
    new Date(),
    actualInputUnits,
  );
}

async function pruneDeleted(
  tx: SqliteTransaction,
  userId: string,
  articles: readonly CrdtArticleSource[],
) {
  const live = articles.map(({ id }) => id);
  await tx
    .delete(vectorDocument)
    .where(
      and(
        eq(vectorDocument.userId, userId),
        live.length ? notInArray(vectorDocument.documentId, live) : undefined,
      ),
    );
  await tx
    .delete(aiVectorIndex)
    .where(
      and(
        eq(aiVectorIndex.userId, userId),
        live.length ? notInArray(aiVectorIndex.documentId, live) : undefined,
      ),
    );
}

export async function indexLibraryArticle(
  authorization: string,
  articleId: string,
  client?: AbortSignal,
) {
  const signal = requestSignal(client);
  const userId = await authorizedOwner(authorization, signal);
  if (!acquireDocLock(userId, articleId))
    throw new VectorError('VECTOR_DOCUMENT_BUSY');
  const key = `vector:index:${randomUUID()}`;
  let reserved = false;
  let acceptedUnits = 0;
  try {
    const snapshot = await crdt(() =>
      readCrdtArticleSnapshot(authorization, { signal, skipOwnerCheck: true }),
    );
    const source = snapshot.articles.find(({ id }) => id === articleId);
    if (!source) {
      await assertCurrent(authorization, snapshot.version, signal);
      await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        if ((userUpdatingCount.get(userId) ?? 0) === 1)
          await pruneDeleted(tx, userId, snapshot.articles);
      });
      throw new VectorError('VECTOR_ARTICLE_NOT_FOUND');
    }
    const fingerprint = sourceFingerprint(source);
    const current = await withVerifiedOwner(
      authorization,
      userId,
      signal,
      async (tx) => {
        const [row] = await tx
          .select()
          .from(aiVectorIndex)
          .where(indexScope(userId, articleId));
        return row?.state === 'ready' &&
          row.indexVersion === indexVersion &&
          row.sourceVersion === fingerprint
          ? row
          : undefined;
      },
    );
    const result = { model: modelName, dimensions };
    if (current) {
      await assertCurrent(authorization, snapshot.version, signal);
      await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        if ((userUpdatingCount.get(userId) ?? 0) === 1)
          await pruneDeleted(tx, userId, snapshot.articles);
      });
      return { ...result, indexed: current.chunkCount, chargedUnits: 0 };
    }
    const bodies = await crdt(() =>
      readCrdtArticleBodies(authorization, [source], {
        signal,
        skipOwnerCheck: true,
      }),
    );
    const body = bodies.get(source.bodyKey);
    if (body === undefined) throw new VectorError('VECTOR_UNAVAILABLE');
    const chunks = chunksFor(body);
    const embeddings: Buffer[] = new Array<Buffer>(chunks.length);
    // 仅按分块正文计费，标题上下文不重复扣点。
    const chargedUnits = chunks.reduce(
      (total, { text }) => total + countAiCharacters(text),
      0,
    );
    if (chargedUnits) {
      await assertCurrent(authorization, snapshot.version, signal);
      const available = await withVerifiedOwner(
        authorization,
        userId,
        signal,
        async (tx) => {
          const rows = await providers(tx);
          await reserve(tx, userId, key, chargedUnits, 'embedding_index');
          return rows;
        },
      );
      reserved = true;
      const batches: {
        start: number;
        inputs: string[];
        units: number;
      }[] = [];
      for (let i = 0; i < chunks.length; i += embedBatch) {
        const slice = chunks.slice(i, i + embedBatch);
        batches.push({
          start: i,
          inputs: slice.map(({ text }) => embeddingInput(source.title, text)),
          units: slice.reduce(
            (total, { text }) => total + countAiCharacters(text),
            0,
          ),
        });
      }
      const batchAbort = new AbortController();
      const batchSignal = AbortSignal.any([signal, batchAbort.signal]);
      const workerCount = Math.min(embedConcurrency, batches.length);
      let cursor = 0;
      const workerResults = await Promise.allSettled(
        Array.from({ length: workerCount }, async () => {
          while (cursor < batches.length) {
            if (batchSignal.aborted) break;
            const batch = batches[cursor++];
            if (!batch) break;
            active(signal);
            let batchAccepted = false;
            try {
              const vectors = await embed(
                available,
                batch.inputs,
                batchSignal,
                () => {
                  if (batchAccepted) return;
                  batchAccepted = true;
                  acceptedUnits += batch.units;
                },
              );
              for (let j = 0; j < vectors.length; j++) {
                embeddings[batch.start + j] = encode(vectors[j]);
              }
            } catch (error) {
              batchAbort.abort(error);
              throw error;
            }
          }
        }),
      );
      const failed = workerResults.find(
        (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
      );
      if (failed) throw failed.reason;
      active(signal);
    }
    await assertCurrent(authorization, snapshot.version, signal);
    await withVerifiedOwner(authorization, userId, signal, async (tx) => {
      if ((userUpdatingCount.get(userId) ?? 0) === 1)
        await pruneDeleted(tx, userId, snapshot.articles);
      await tx.delete(vectorDocument).where(documentScope(userId, articleId));
      for (let i = 0; i < chunks.length; i += embedBatch) {
        await tx.insert(vectorDocument).values(
          chunks.slice(i, i + embedBatch).map(({ id }, offset) => {
            const embedding = embeddings[i + offset];
            if (!embedding) throw new VectorError('VECTOR_UNAVAILABLE');
            return { userId, documentId: articleId, chunkId: id, embedding };
          }),
        );
      }
      const state = {
        sourceVersion: fingerprint,
        indexVersion,
        chunkCount: chunks.length,
        state: 'ready' as const,
        updatedAt: new Date(),
      };
      await tx
        .insert(aiVectorIndex)
        .values({ userId, documentId: articleId, ...state })
        .onConflictDoUpdate({
          target: [aiVectorIndex.userId, aiVectorIndex.documentId],
          set: state,
        });
      if (reserved) await finish(tx, userId, key, 'settle');
    });
    reserved = false;
    return { ...result, indexed: chunks.length, chargedUnits };
  } finally {
    try {
      if (reserved) {
        const charge =
          client?.aborted &&
          signal.reason === client.reason &&
          acceptedUnits > 0;
        await db
          .transaction((tx) =>
            charge
              ? finish(tx, userId, key, 'settle', acceptedUnits)
              : finish(tx, userId, key, 'release'),
          )
          .catch(() => {});
      }
    } finally {
      releaseDocLock(userId, articleId);
    }
  }
}

export function removeDocument(authorization: string, documentId: string) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    if (updatingDocs.has(docLockKey(actor.id, documentId)))
      throw new VectorError('VECTOR_DOCUMENT_BUSY');
    const deleted = await tx
      .delete(vectorDocument)
      .where(documentScope(actor.id, documentId))
      .returning({ id: vectorDocument.id });
    await tx.delete(aiVectorIndex).where(indexScope(actor.id, documentId));
    return { deleted: deleted.length };
  });
}

type Evidence = {
  articleId: string;
  chunkId: string;
  title: string;
  text: string;
  score: number;
};
type SearchInput = {
  query: string;
  articleId?: string | undefined;
  limit?: number | undefined;
  requestId?: string;
  billing?: 'retrieval' | 'generation';
  verifiedUserId?: string;
  onQueryAccepted?: () => void;
};

/** generation 仅供已预留生成用量的服务端调用，检索不得重复扣同一次 query。 */
export async function retrieveLibraryEvidence(
  authorization: string,
  input: SearchInput,
  client?: AbortSignal,
): Promise<{ evidence: Evidence[]; chargedUnits: number }> {
  const maxItems = input.limit ?? maxEvidenceItems;
  if (
    !queryText.safeParse(input.query).success ||
    !Number.isInteger(maxItems) ||
    maxItems < 1 ||
    maxItems > maxEvidenceItems
  )
    throw new VectorError('INVALID_REQUEST');
  const signal = requestSignal(client);
  const userId =
    input.verifiedUserId ?? (await authorizedOwner(authorization, signal));
  const snapshot = await crdt(() =>
    readCrdtArticleSnapshot(authorization, { signal, skipOwnerCheck: true }),
  );
  const liveIds = new Set(snapshot.articles.map(({ id }) => id));
  const sources = new Map(
    snapshot.articles
      .filter(
        ({ id }) => input.articleId === undefined || id === input.articleId,
      )
      .map((source) => [
        source.id,
        { source, fingerprint: sourceFingerprint(source) },
      ]),
  );
  const chargedUnits =
    input.billing === 'generation' ? 0 : countAiCharacters(input.query);
  const key = `vector:query:${input.requestId ?? randomUUID()}`;
  const loadPrepared = async (executor: SqliteExecutor) => {
    const rows = await executor
      .select()
      .from(aiVectorIndex)
      .where(
        and(
          eq(aiVectorIndex.userId, userId),
          eq(aiVectorIndex.state, 'ready'),
          eq(aiVectorIndex.indexVersion, indexVersion),
        ),
      );
    const hasStale = rows.some((row) => !liveIds.has(row.documentId));
    const candidates = rows.filter(
      (row) =>
        row.chunkCount > 0 &&
        sources.get(row.documentId)?.fingerprint === row.sourceVersion,
    );
    if (!candidates.length) return { prepared: undefined, hasStale };
    const available = await providers(executor);
    return {
      prepared: {
        ids: candidates.map(({ documentId }) => documentId),
        available,
      },
      hasStale,
    };
  };
  const { prepared, hasStale } = chargedUnits
    ? await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        const state = await loadPrepared(tx);
        if (state.prepared)
          await reserve(tx, userId, key, chargedUnits, 'embedding_query');
        return state;
      })
    : await readDatabase(db, (ro) => loadPrepared(ro));
  let reserved = Boolean(prepared && chargedUnits);
  let accepted = false;
  try {
    const evidence: Evidence[] = [];
    if (prepared) {
      const vector = (
        await embed(
          prepared.available,
          [
            `Instruct: Given a search query, retrieve relevant passages from the user's reading library\nQuery:${input.query}`,
          ],
          signal,
          () => {
            accepted = true;
            input.onQueryAccepted?.();
          },
        )
      )[0];
      await assertCurrent(authorization, snapshot.version, signal);
      const score = sql<number>`1 - vector_distance_cos(${vectorDocument.embedding}, ${encode(vector)})`;
      // 重型向量相似度全表扫描走 WAL 只读通道，避免阻塞单并发写队列。
      const matches = await readDatabase(db, (ro) =>
        ro
          .select({
            articleId: vectorDocument.documentId,
            chunkId: vectorDocument.chunkId,
            fingerprint: aiVectorIndex.sourceVersion,
            score,
          })
          .from(vectorDocument)
          .innerJoin(
            aiVectorIndex,
            and(
              eq(aiVectorIndex.userId, vectorDocument.userId),
              eq(aiVectorIndex.documentId, vectorDocument.documentId),
              eq(aiVectorIndex.state, 'ready'),
              eq(aiVectorIndex.indexVersion, indexVersion),
            ),
          )
          .where(
            and(
              eq(vectorDocument.userId, userId),
              inArray(vectorDocument.documentId, prepared.ids),
            ),
          )
          .orderBy(
            desc(score),
            vectorDocument.documentId,
            vectorDocument.chunkId,
          )
          .limit(maxItems * 3),
      );
      const selected = new Map<string, CrdtArticleSource>();
      for (const { articleId, fingerprint } of matches) {
        const entry = sources.get(articleId);
        if (
          entry?.fingerprint === fingerprint &&
          selected.size < maxEvidenceItems
        )
          selected.set(articleId, entry.source);
      }
      if (selected.size) {
        const bodies = await crdt(() =>
          readCrdtArticleBodies(authorization, [...selected.values()], {
            signal,
            skipOwnerCheck: true,
          }),
        );
        const parts = new Map<string, Map<string, string>>();
        const seen = new Set<string>();
        let remaining = libraryEvidenceBudget;
        for (const { articleId, chunkId, fingerprint, score } of matches) {
          const source = selected.get(articleId);
          if (
            !source ||
            sources.get(articleId)?.fingerprint !== fingerprint ||
            !Number.isFinite(score)
          )
            continue;
          let chunks = parts.get(source.bodyKey);
          if (!chunks) {
            const body = bodies.get(source.bodyKey);
            if (body === undefined) throw new VectorError('VECTOR_UNAVAILABLE');
            chunks = new Map(chunksFor(body).map(({ id, text }) => [id, text]));
            parts.set(source.bodyKey, chunks);
          }
          const text = chunks.get(chunkId);
          if (!text || seen.has(text)) continue;
          seen.add(text);
          const title = takeCodePoints(source.title, evidenceTitleLimit);
          if (remaining <= title.count) break;
          const passage = takeCodePoints(text, remaining - title.count);
          evidence.push({
            articleId,
            chunkId,
            title: title.text,
            text: passage.text,
            score,
          });
          remaining -= title.count + passage.count;
          if (evidence.length >= maxItems || remaining <= 0) break;
        }
      }
    }
    await assertCurrent(authorization, snapshot.version, signal);
    const shouldPrune = hasStale && !hasActiveUserUpdates(userId);
    if (reserved || shouldPrune || !input.verifiedUserId) {
      await withVerifiedOwner(authorization, userId, signal, async (tx) => {
        if (shouldPrune && !hasActiveUserUpdates(userId))
          await pruneDeleted(tx, userId, snapshot.articles);
        if (reserved) await finish(tx, userId, key, 'settle');
      });
    }
    reserved = false;
    return { evidence, chargedUnits: prepared ? chargedUnits : 0 };
  } finally {
    if (reserved) {
      const charge =
        client?.aborted && signal.reason === client.reason && accepted;
      await db
        .transaction((tx) =>
          finish(tx, userId, key, charge ? 'settle' : 'release'),
        )
        .catch(() => {});
    }
  }
}
