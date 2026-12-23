import type { IncomingMessage } from 'node:http';
import { createParser } from 'eventsource-parser';
import { z } from 'zod';
import type { aiProvider } from '../../db/sqlite/schema';
import { postProviderJson } from '../../libs/provider-http';
import { countAiCharacters } from '../ai-points/policy';
import { ProviderError } from './model';
import { recordAttempt } from './usage';

const chunk = z.object({
  error: z.never().optional(),
  choices: z.array(
    z.object({
      delta: z.object({ content: z.string().nullish() }),
      finish_reason: z.string().nullish(),
    }),
  ),
});
const unavailable = () => new ProviderError('AI_PROVIDER_UNAVAILABLE');
export class UpstreamError extends Error {
  constructor(readonly action: 'invalid' | 'pause' | 'cooldown') {
    super('上游调用失败。');
  }
}
type Completion = {
  test?: boolean;
  messages: { role: 'user' | 'assistant' | 'system'; content: string }[];
  maxTokens: number;
  onText: (text: string) => boolean;
};

// 429 也可能表示额度耗尽。只检查结构化错误码，不记录或转发上游错误正文。
async function quotaExhausted(res: IncomingMessage) {
  if (
    !res.headers['content-type']?.toLowerCase().startsWith('application/json')
  )
    return false;
  const buffers: Buffer[] = [];
  let bytes = 0;
  for await (const part of res) {
    bytes += part.length;
    if (bytes > 16384) return false;
    buffers.push(part);
  }
  const payload = JSON.parse(Buffer.concat(buffers).toString('utf8'));
  return (
    payload?.error?.code === 'insufficient_quota' ||
    payload?.error?.type === 'insufficient_quota'
  );
}

export async function probeStream(
  row: typeof aiProvider.$inferSelect,
  key: string,
  parent: AbortSignal,
) {
  try {
    const { firstTextMs, latencyMs } = await streamCompletion(
      row,
      key,
      AbortSignal.any([parent, AbortSignal.timeout(45000)]),
      {
        messages: [{ role: 'user', content: '请只回复 OK。' }],
        test: true,
        maxTokens: 32,
        onText: () => true,
      },
      256 * 1024,
    );
    return { firstTextMs, latencyMs };
  } catch {
    throw unavailable();
  }
}

// 角色、思考过程、心跳和用量块都不能代替首字。
export async function streamCompletion(
  row: typeof aiProvider.$inferSelect,
  key: string,
  parent: AbortSignal,
  completion: Completion,
  maxBytes = 16 * 1024 * 1024,
) {
  const start = performance.now();
  const startedAt = Date.now();
  let outputCharacters = 0;
  let success = false;
  const elapsed = () => Math.round(performance.now() - start);
  const firstText = new AbortController();
  const timer = setTimeout(() => firstText.abort(), row.timeoutMs);
  const signal = AbortSignal.any([parent, firstText.signal]);
  let firstTextMs: number | undefined;
  let done = false;
  let truncated = false;
  let stopped = false;
  let leading = '';
  const parser = createParser({
    maxBufferSize: 256 * 1024,
    onError() {
      throw unavailable();
    },
    onEvent({ data, event }) {
      if (stopped) return;
      if (done || event === 'error') throw unavailable();
      if (data === '[DONE]') {
        done = true;
        return;
      }
      const part = chunk.parse(JSON.parse(data));
      const selected = part.choices[0];
      if (selected?.finish_reason === 'length') truncated = true;
      if (selected?.finish_reason === 'content_filter')
        throw new UpstreamError('invalid');
      let text = selected?.delta.content;
      if (!text) return;
      if (firstTextMs === undefined) {
        if (!text.trim()) {
          if (leading.length + text.length > 4096) throw unavailable();
          leading += text;
          return;
        }
        text = leading + text;
        clearTimeout(timer);
        firstTextMs = elapsed();
      }
      outputCharacters += countAiCharacters(text);
      if (!completion.onText(text)) stopped = true;
    },
  });
  async function send() {
    const res = await postProviderJson(
      `${row.baseUrl}/chat/completions`,
      key,
      {
        model: row.model,
        stream: true,
        max_tokens: completion.maxTokens,
        messages: completion.messages,
      },
      signal,
    );
    const stop = () => res.destroy();
    signal.addEventListener('abort', stop, { once: true });
    try {
      signal.throwIfAborted();
      const status = res.statusCode ?? 0;
      if ([400, 413, 422].includes(status)) throw new UpstreamError('invalid');
      if ([401, 402, 403].includes(status)) throw new UpstreamError('pause');
      if (status === 429 && (await quotaExhausted(res)))
        throw new UpstreamError('pause');
      if (
        res.statusCode !== 200 ||
        res.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !==
          'text/event-stream'
      )
        throw unavailable();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0;
      for await (const buffer of res) {
        signal.throwIfAborted();
        bytes += buffer.length;
        if (bytes > maxBytes) throw unavailable();
        parser.feed(decoder.decode(buffer, { stream: true }));
        if (done || stopped) break;
      }
      if ((!done && !stopped) || firstTextMs === undefined) throw unavailable();
      return {
        firstTextMs,
        latencyMs: elapsed(),
        truncated: truncated || stopped,
      };
    } finally {
      signal.removeEventListener('abort', stop);
      res.destroy();
    }
  }
  try {
    signal.throwIfAborted();
    // DNS 查询可能晚于取消才完成；连接前还会复核 signal。
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(unavailable()), {
        once: true,
      });
    });
    const result = await Promise.race([send(), cancelled]);
    success = true;
    return result;
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError('cooldown');
  } finally {
    clearTimeout(timer);
    firstText.abort();
    const cancelled =
      !success && parent.aborted && parent.reason?.name !== 'TimeoutError';
    // 统计失败不触发重试；先结束统计事务，避免与本次会员结算争用队列名额。
    await recordAttempt(
      {
        providerId: row.id,
        name: row.name,
        tests: Number(!!completion.test),
        failed: Number(!success && !cancelled),
        cancelled: Number(cancelled),
        inputCharacters: countAiCharacters(
          completion.messages.map((m) => m.content).join('\n'),
        ),
        outputCharacters,
        firstTextCount: Number(firstTextMs !== undefined),
        firstTextMs: firstTextMs ?? 0,
        latencyMs: elapsed(),
      },
      startedAt,
    ).catch(() => console.error('AI 站点用量写入失败。'));
  }
}
