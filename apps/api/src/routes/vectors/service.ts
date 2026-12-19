import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import type { z } from 'zod';
import { db } from '../../db/sqlite/runtime';
import {
  vectorDocument,
  vectorProvider,
  vectorSettings,
} from '../../db/sqlite/schema';
import { countAiCharacters } from '../ai-points/policy';
import { withAiOwner } from '../ai-points/service';
import { consumeMembershipLimit } from '../memberships/access';
import { requireProPlus, reserve, settle } from './billing';
import {
  dimensions,
  type generateBody,
  type indexBody,
  modelName,
  type searchBody,
  VectorError,
} from './model';
import { embed } from './providers';

type Job =
  | ({ operation: 'generate' } & z.infer<typeof generateBody>)
  | ({ operation: 'index'; documentId: string } & z.infer<typeof indexBody>)
  | ({ operation: 'search' } & z.infer<typeof searchBody>);
const limit = new RateLimiterMemory({ points: 60, duration: 60 });
// 单进程下，每篇文档一次只允许一个写入，避免删除后被较早发起的请求恢复。
const updating = new Set<string>();
const docKey = (userId: string, doc: string) => JSON.stringify([userId, doc]);
const scope = (userId: string, documentId: string) =>
  and(
    eq(vectorDocument.userId, userId),
    eq(vectorDocument.documentId, documentId),
  );
export function removeDocument(authorization: string, documentId: string) {
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    if (updating.has(docKey(actor.id, documentId)))
      throw new VectorError('VECTOR_DOCUMENT_BUSY');
    const deleted = await tx
      .delete(vectorDocument)
      .where(scope(actor.id, documentId))
      .returning({ id: vectorDocument.id });
    return { deleted: deleted.length };
  });
}
function encode(vector: number[] | undefined) {
  if (!vector) throw new VectorError('VECTOR_UNAVAILABLE');
  const bytes = Buffer.alloc(dimensions * 4);
  vector.forEach((v, i) => {
    bytes.writeFloatLE(v, i * 4);
  });
  return bytes;
}
export async function runVector(
  authorization: string,
  job: Job,
  client: AbortSignal,
) {
  const texts =
    job.operation === 'index'
      ? job.chunks.map((c) => c.text)
      : job.operation === 'search'
        ? [job.query]
        : typeof job.input === 'string'
          ? [job.input]
          : job.input;
  if (texts.join('').length > 32768) throw new VectorError('INVALID_REQUEST');
  const inputCharacters = texts.reduce(
    (total, text) => total + countAiCharacters(text),
    0,
  );
  const digest = createHash('sha256').update(JSON.stringify(job)).digest('hex');
  const signal = AbortSignal.any([client, AbortSignal.timeout(45000)]);
  let locked: string | undefined;
  try {
    const { receipt, rows } = await withAiOwner(
      authorization,
      {},
      async (tx, { actor }) => {
        const now = new Date();
        await requireProPlus(tx, actor.id, now);
        await consumeMembershipLimit(limit, actor.id);
        const [settings] = await tx.select().from(vectorSettings);
        const enabled = await tx
          .select()
          .from(vectorProvider)
          .where(eq(vectorProvider.enabled, true))
          .orderBy(vectorProvider.priority);
        if (!settings || !enabled.length)
          throw new VectorError('VECTOR_NOT_CONFIGURED');
        const rows = enabled.filter(
          (row) => !row.cooldownUntil || row.cooldownUntil <= now,
        );
        if (!rows.length) throw new VectorError('VECTOR_UNAVAILABLE');
        if (job.operation === 'index') {
          const key = docKey(actor.id, job.documentId);
          if (updating.has(key)) throw new VectorError('VECTOR_DOCUMENT_BUSY');
          updating.add(key);
          locked = key;
        }
        const receipt = await reserve(
          tx,
          {
            userId: actor.id,
            requestId: job.requestId,
            operation: job.operation,
            inputCharacters,
            inputRate: settings.inputRate,
            digest,
          },
          now,
        );
        return { receipt, rows };
      },
    );
    try {
      const query =
        job.operation === 'search' ||
        (job.operation === 'generate' && job.purpose === 'query');
      const input = query
        ? texts.map(
            (text) =>
              `Instruct: Given a search query, retrieve relevant passages from the user's reading library\nQuery:${text}`,
          )
        : texts;
      const vectors = await embed(rows, input, signal);
      return await withAiOwner(authorization, {}, async (tx, { actor }) => {
        if (actor.id !== receipt.userId || signal.aborted)
          throw new VectorError('VECTOR_UNAVAILABLE');
        await requireProPlus(tx, actor.id, new Date());
        const chargedUnits = await settle(tx, receipt, true);
        const base = { model: modelName, dimensions, chargedUnits };
        if (job.operation === 'generate') return { ...base, vectors };
        if (job.operation === 'index') {
          await tx
            .delete(vectorDocument)
            .where(scope(actor.id, job.documentId));
          await tx.insert(vectorDocument).values(
            job.chunks.map(({ chunkId }, i) => ({
              userId: actor.id,
              documentId: job.documentId,
              chunkId,
              embedding: encode(vectors[i]),
            })),
          );
          return { ...base, indexed: vectors.length };
        }
        const score = sql<number>`1 - vector_distance_cos(${vectorDocument.embedding},${encode(vectors[0])})`;
        const matches = await tx
          .select({
            documentId: vectorDocument.documentId,
            chunkId: vectorDocument.chunkId,
            score,
          })
          .from(vectorDocument)
          .where(eq(vectorDocument.userId, actor.id))
          .orderBy(
            desc(score),
            vectorDocument.documentId,
            vectorDocument.chunkId,
          )
          .limit(job.limit ?? 10);
        return { ...base, matches };
      });
    } catch (error) {
      await db.transaction((tx) => settle(tx, receipt, false));
      throw error;
    }
  } finally {
    if (locked) updating.delete(locked);
  }
}
