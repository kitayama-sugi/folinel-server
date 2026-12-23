import { and, count, eq } from 'drizzle-orm';
import { encode } from 'eventsource-encoder';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { aiProvider, aiRequest, aiSettings } from '../../db/sqlite/schema';
import {
  AiRejected,
  countAiCharacters,
  readAiPricing,
} from '../ai-points/policy';
import {
  finishAiRequest,
  readEntitlement,
  reserveInTransaction,
  withAiOwner,
} from '../ai-points/service';
import { keys, updateHealth } from '../ai-providers/service';
import { streamCompletion, UpstreamError } from '../ai-providers/upstream';
import {
  consumeMembershipLimit,
  MembershipRejected,
} from '../memberships/access';
import { type ChatBody, ChatError, upstreamMessages } from './model';

const limiter = new RateLimiterMemory({
  keyPrefix: 'ai-chat',
  points: 30,
  duration: 60,
});
const encoder = new TextEncoder();
function prepare(authorization: string, body: ChatBody) {
  const inputText = body.messages.map((m) => m.content).join('\n');
  return withAiOwner(authorization, {}, async (tx, { actor }) => {
    const now = new Date();
    if (!(await readEntitlement(tx, actor.id, now)).eligible)
      throw new AiRejected('membership_required');
    await consumeMembershipLimit(limiter, actor.id);
    const [settings] = await tx.select().from(aiSettings);
    if (!settings?.enabled) throw new ChatError('AI_NOT_CONFIGURED');
    if (countAiCharacters(inputText) > settings.maxInput)
      throw new AiRejected('invalid');
    const [prior] = await tx
      .select({ id: aiRequest.id })
      .from(aiRequest)
      .where(
        and(
          eq(aiRequest.userId, actor.id),
          eq(aiRequest.requestId, body.requestId.toLowerCase()),
        ),
      );
    if (prior) throw new AiRejected('conflict');
    const providers = (
      await tx
        .select()
        .from(aiProvider)
        .where(and(eq(aiProvider.enabled, true), eq(aiProvider.paused, false)))
        .orderBy(aiProvider.priority)
    ).filter((p) => !p.cooldownUntil || p.cooldownUntil <= now);
    if (!providers.length) throw new ChatError('AI_UNAVAILABLE');
    const [active] = await tx
      .select({ n: count() })
      .from(aiRequest)
      .where(
        and(eq(aiRequest.userId, actor.id), eq(aiRequest.state, 'reserved')),
      );
    if (active && active.n >= settings.concurrency)
      throw new MembershipRejected('limited', 1);
    const { request, replayed } = await reserveInTransaction(
      tx,
      actor.id,
      {
        requestId: body.requestId,
        inputText,
        maxOutputCharacters: settings.maxOutput,
      },
      now,
      readAiPricing(process.env, settings),
    );
    if (replayed) throw new AiRejected('conflict');
    return { request, providers, revision: settings.revision };
  });
}
type Job = Awaited<ReturnType<typeof prepare>>;

// 同一次预留在首字前可顺序切换；一旦输出，后续异常只能结束当前回答。
async function generate(
  job: Job,
  messages: ReturnType<typeof upstreamMessages>,
  signal: AbortSignal,
  onText: (text: string) => boolean,
) {
  let started = false;
  for (const row of job.providers) {
    signal.throwIfAborted();
    try {
      const key = keys.open(row);
      return await streamCompletion(row, key, signal, {
        messages,
        maxTokens: job.request.outputLimit,
        onText(text) {
          started = true;
          return onText(text);
        },
      });
    } catch (error) {
      signal.throwIfAborted();
      const action = error instanceof UpstreamError ? error.action : 'pause';
      if (action === 'invalid') throw new ChatError('INVALID_REQUEST');
      await updateHealth(row.id, job.revision, action);
      if (started) break;
    }
  }
  throw new ChatError('AI_UNAVAILABLE');
}

export async function chat(
  authorization: string,
  body: ChatBody,
  client: AbortSignal,
) {
  const job = await prepare(authorization, body);
  const { id, userId, outputLimit } = job.request;
  const cancel = new AbortController();
  const disconnected = AbortSignal.any([client, cancel.signal]);
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(180000)]);
  const ready = Promise.withResolvers<Response>();
  let outputText = '';
  let used = 0;
  let finished: Promise<void>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function emit(event: string, payload: unknown) {
        if (!disconnected.aborted)
          controller.enqueue(
            encoder.encode(encode({ event, data: JSON.stringify(payload) })),
          );
      }
      function onText(text: string) {
        signal.throwIfAborted();
        let end = 0;
        for (const char of text) {
          if (
            outputText.length + end + char.length > 400000 ||
            used === outputLimit
          )
            break;
          if (!/\s/u.test(char)) used++;
          end += char.length;
        }
        if (end) {
          const part = text.slice(0, end);
          if (!outputText)
            ready.resolve(
              new Response(stream, {
                headers: {
                  'content-type': 'text/event-stream; charset=utf-8',
                  'cache-control': 'no-store, no-transform',
                  'x-accel-buffering': 'no',
                },
              }),
            );
          emit('delta', { text: part });
          outputText += part;
        }
        return (
          used < outputLimit &&
          outputText.length < 400000 &&
          end === text.length
        );
      }
      async function run() {
        let result: Awaited<ReturnType<typeof generate>> | undefined;
        let failure = new ChatError('AI_UNAVAILABLE');
        try {
          result = await generate(job, upstreamMessages(body), signal, onText);
        } catch (error) {
          if (error instanceof ChatError) failure = error;
        }
        const outcome = disconnected.aborted
          ? 'cancelled'
          : result
            ? 'completed'
            : 'failed';
        // 只在结算事务提交后通知客户端完成；离线时仍在原周期结算。
        const saved = await finishAiRequest({
          id,
          userId,
          outputText,
          outcome,
        });
        if (disconnected.aborted || !result) {
          if (!outputText) ready.reject(failure);
          else
            emit('error', {
              code: 'AI_STREAM_INTERRUPTED',
              message: '回答中断，本次未扣点。',
            });
          return;
        }
        emit('done', {
          chargedUnits: saved.chargedUnits,
          remainingUnits: saved.remainingUnits,
          truncated: result.truncated,
        });
      }
      finished = run()
        .catch(() => {
          if (!outputText) ready.reject(new ChatError('AI_UNAVAILABLE'));
          else
            emit('error', {
              code: 'AI_SETTLEMENT_UNCONFIRMED',
              message: '结算结果未确认，请刷新点数。',
            });
        })
        .finally(() => {
          if (!cancel.signal.aborted) controller.close();
        });
    },
    cancel() {
      cancel.abort();
      return finished;
    },
  });
  return ready.promise;
}
