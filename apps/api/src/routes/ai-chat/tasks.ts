import { and, count, eq } from 'drizzle-orm';
import { RateLimiterMemory } from 'rate-limiter-flexible';
import { AccessRejected } from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import {
  aiPromptSettings,
  aiPromptTemplate,
  aiProvider,
  aiSettings,
  aiWalletRequest,
} from '../../db/sqlite/schema';
import { countAiCharacters } from '../../libs/ai-character-units';
import { keys, updateHealth } from '../ai-providers/service';
import { streamCompletion, UpstreamError } from '../ai-providers/upstream';
import { withAiOwner } from '../ai-wallet/owner';
import {
  finishWalletRequestInTransaction,
  reserveWalletInTransaction,
  WalletServiceError,
  walletConfig,
  walletEligibility,
} from '../ai-wallet/service';
import {
  isCrdtArticleSnapshotCurrent,
  readCrdtArticleBodies,
  readCrdtArticleSnapshot,
} from '../library/crdt-read';
import { LibraryError } from '../library/errors';
import {
  consumeMembershipLimit,
  MembershipRejected,
} from '../memberships/access';
import { VectorError } from '../vectors/model';
import {
  libraryEvidenceBudget,
  retrieveLibraryEvidence,
} from '../vectors/service';
import { createCitationNormalizer } from './citations';
import { assertTaskScope, taskPurpose, taskSafetyRules } from './task-scope';
import { type TaskBody, TaskError } from './tasks-model';

const limit = new RateLimiterMemory({
  keyPrefix: 'ai-task',
  points: 30,
  duration: 60,
});
const timeoutMs = 180_000;
const maxOutputLength = 128_000;

const maxArticleExcerpt = 20_000;
const unitScale = 500;

async function readInput(
  authorization: string,
  ownerId: string,
  body: TaskBody,
  signal: AbortSignal,
  onQueryAccepted?: () => void,
) {
  const text = 'text' in body ? body.text : undefined;
  const question = 'question' in body ? body.question : undefined;
  const targetLanguage =
    body.task === 'translation' ? body.targetLanguage : undefined;
  if (
    body.task === 'translation' ||
    body.task === 'summary' ||
    body.task === 'custom_question'
  )
    return {
      text,
      question,
      targetLanguage,
      evidence: [],
      limitedCoverage: false,
    };
  if (body.task === 'library_qa' || body.task === 'library_summary') {
    const result = await retrieveLibraryEvidence(
      authorization,
      {
        query:
          body.task === 'library_qa'
            ? body.question
            : '主要主题、核心论点、代表性发现和结论',
        billing: 'generation',
        verifiedUserId: ownerId,
        ...(onQueryAccepted ? { onQueryAccepted } : {}),
      },
      signal,
    ).catch((error) => {
      if (
        error instanceof AccessRejected ||
        error instanceof MembershipRejected ||
        error instanceof LibraryError ||
        error instanceof TaskError
      )
        throw error;
      if (error instanceof VectorError) {
        if (error.code === 'VECTOR_NOT_CONFIGURED')
          throw new TaskError('AI_NOT_CONFIGURED');
        if (error.code === 'PRO_PLUS_REQUIRED')
          throw new TaskError('PRO_PLUS_REQUIRED');
        if (error.code === 'AI_POINTS_INSUFFICIENT')
          throw new TaskError('AI_POINTS_INSUFFICIENT');
        if (error.code === 'INVALID_REQUEST')
          throw new TaskError('INVALID_REQUEST');
      }
      throw new TaskError('AI_UNAVAILABLE');
    });
    if (!result.evidence.length) throw new TaskError('AI_EVIDENCE_NOT_FOUND');
    return {
      text,
      question,
      targetLanguage,
      evidence: result.evidence.map(({ articleId, title, text }) => ({
        articleId,
        title,
        excerpt: text,
      })),
      limitedCoverage: true,
    };
  }
  const articleId = body.articleId;
  const { articles, bodies } = await (async () => {
    const options = { signal, skipOwnerCheck: true };
    const snapshot = await readCrdtArticleSnapshot(authorization, options);
    const selected = snapshot.articles.filter(({ id }) => id === articleId);
    if (!selected.length) throw new TaskError('AI_EVIDENCE_NOT_FOUND');
    const bodies = await readCrdtArticleBodies(
      authorization,
      selected,
      options,
    );
    if (
      !(await isCrdtArticleSnapshotCurrent(
        authorization,
        snapshot.version,
        options,
      ))
    )
      throw new TaskError('AI_UNAVAILABLE');
    return { articles: selected, bodies };
  })().catch((error) => {
    if (error instanceof LibraryError || error instanceof TaskError)
      throw error;
    throw new TaskError('AI_UNAVAILABLE');
  });
  const maxExcerpt = maxArticleExcerpt;
  const evidence = articles.flatMap(({ id, title, bodyKey }) => {
    const markdown = bodies.get(bodyKey) ?? '';
    let end = Math.min(markdown.length, maxExcerpt);
    if (
      end < markdown.length &&
      /[\uD800-\uDBFF]/.test(markdown[end - 1] ?? '')
    )
      end--;
    const excerpt = markdown.slice(0, end);
    return /\S/u.test(excerpt) ? [{ articleId: id, title, excerpt }] : [];
  });
  if (!evidence.length) throw new TaskError('AI_EVIDENCE_NOT_FOUND');
  return {
    text,
    question,
    targetLanguage,
    evidence,
    limitedCoverage: [...bodies.values()].some(
      (markdown) => markdown.length > maxExcerpt,
    ),
  };
}

function requireActive(eligible: boolean) {
  if (!eligible) throw new TaskError('PRO_PLUS_REQUIRED');
}

async function generate(
  providers: (typeof aiProvider.$inferSelect)[],
  revision: number,
  system: string,
  input: string,
  outputLimit: number,
  signal: AbortSignal,
  onAccepted: () => void,
  onOutput: (units: number, part: string) => void,
) {
  let hasOutput = false;
  for (const row of providers) {
    signal.throwIfAborted();
    try {
      // maxOutput 按非空白 Unicode 码点计费并在流式接收端截断；
      // 不直接作为上游 max_tokens 传递，避免中英文 token 换算导致过早截断或超出模型上限报错。
      const result = await streamCompletion(row, keys.open(row), signal, {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: input },
        ],
        maxOutputCharacters: outputLimit,
        maxOutputLength,
        onAccepted,
        onText(part, totalUnits) {
          signal.throwIfAborted();
          hasOutput = true;
          onOutput(totalUnits, part);
        },
      });
      return { outputUnits: result.outputUnits, truncated: result.truncated };
    } catch (error) {
      signal.throwIfAborted();
      const action = error instanceof UpstreamError ? error.action : 'pause';
      if (action === 'invalid') throw new TaskError('AI_UNAVAILABLE');
      await updateHealth(row.id, revision, action).catch(() => {});
      // 已收到正文后不切换供应商，失败释放整笔预留。
      if (hasOutput) break;
    }
  }
  throw new TaskError('AI_UNAVAILABLE');
}

async function assertUnused(
  tx: SqliteTransaction,
  userId: string,
  key: string,
) {
  const [prior] = await tx
    .select({ id: aiWalletRequest.id })
    .from(aiWalletRequest)
    .where(
      and(
        eq(aiWalletRequest.userId, userId),
        eq(aiWalletRequest.idempotencyKey, key),
      ),
    );
  if (prior) throw new TaskError('AI_REQUEST_CONFLICT');
}

export async function runTask(
  authorization: string,
  body: TaskBody,
  client: AbortSignal,
  onDelta: (text: string) => void,
) {
  const signal = AbortSignal.any([client, AbortSignal.timeout(timeoutMs)]);
  const requestId = body.requestId.toLowerCase();
  const key = `task:${requestId}`;
  const ownerId = await withAiOwner(
    authorization,
    {},
    async (tx, { actor }) => {
      requireActive(await walletEligibility(tx, actor.id, new Date()));
      await consumeMembershipLimit(limit, actor.id);
      await assertUnused(tx, actor.id, key);
      return actor.id;
    },
  );
  if (signal.aborted) throw new TaskError('AI_UNAVAILABLE');
  assertTaskScope(body);
  const library = body.task === 'library_qa' || body.task === 'library_summary';
  function units(input: Awaited<ReturnType<typeof readInput>>) {
    return [
      input.text,
      input.question,
      ...input.evidence.flatMap(({ title, excerpt }) => [title, excerpt]),
    ].reduce((total, value) => total + countAiCharacters(value ?? ''), 0);
  }
  const initialInput = library
    ? undefined
    : await readInput(authorization, ownerId, body, signal);
  const baseUnits = initialInput
    ? units(initialInput)
    : body.task === 'library_qa'
      ? countAiCharacters(body.question)
      : 0;
  const job = await withAiOwner(authorization, {}, async (tx, { actor }) => {
    const now = new Date();
    if (signal.aborted) throw new TaskError('AI_UNAVAILABLE');
    if (actor.id !== ownerId) throw new TaskError('AI_UNAVAILABLE');
    requireActive(await walletEligibility(tx, actor.id, now));
    await assertUnused(tx, actor.id, key);
    const [settings] = await tx
      .select()
      .from(aiSettings)
      .where(eq(aiSettings.id, 1));
    const [promptSettings] = await tx
      .select()
      .from(aiPromptSettings)
      .where(eq(aiPromptSettings.id, 1));
    const [prompt] = await tx
      .select()
      .from(aiPromptTemplate)
      .where(eq(aiPromptTemplate.task, body.task));
    if (
      !settings?.enabled ||
      !prompt?.template.trim() ||
      prompt.revision !== promptSettings?.revision ||
      !Number.isInteger(settings.maxInput) ||
      settings.maxInput < 1 ||
      settings.maxInput > 200_000 ||
      !Number.isInteger(settings.maxOutput) ||
      settings.maxOutput < 1 ||
      settings.maxOutput > 32_000 ||
      !Number.isInteger(settings.concurrency) ||
      settings.concurrency < 1 ||
      settings.concurrency > 8
    )
      throw new TaskError('AI_NOT_CONFIGURED');
    let config: ReturnType<typeof walletConfig>;
    try {
      config = walletConfig();
    } catch {
      throw new TaskError('AI_NOT_CONFIGURED');
    }
    if (baseUnits > settings.maxInput || (!library && !baseUnits))
      throw new TaskError('INVALID_REQUEST');
    const inputUnits = library
      ? Math.min(baseUnits + libraryEvidenceBudget, settings.maxInput)
      : baseUnits;
    const providers = (
      await tx
        .select()
        .from(aiProvider)
        .where(and(eq(aiProvider.enabled, true), eq(aiProvider.paused, false)))
        .orderBy(aiProvider.priority)
    ).filter(
      (p) =>
        (!p.cooldownUntil || p.cooldownUntil <= now) &&
        p.model.split('/').at(-1)?.toLowerCase() ===
          settings.model.toLowerCase(),
    );
    if (!providers.length) throw new TaskError('AI_UNAVAILABLE');
    const [active] = await tx
      .select({ n: count() })
      .from(aiWalletRequest)
      .where(
        and(
          eq(aiWalletRequest.userId, actor.id),
          eq(aiWalletRequest.category, 'generation'),
          eq(aiWalletRequest.state, 'reserved'),
        ),
      );
    if (active && active.n >= settings.concurrency)
      throw new MembershipRejected('limited', 1);
    try {
      const reserved = await reserveWalletInTransaction(
        tx,
        {
          userId: actor.id,
          idempotencyKey: key,
          inputUnits,
          outputLimitUnits: settings.maxOutput,
          category: 'generation',
        },
        now,
        config,
      );
      if (reserved.replayed) throw new TaskError('AI_REQUEST_CONFLICT');
    } catch (error) {
      if (
        error instanceof WalletServiceError &&
        error.code === 'INSUFFICIENT_BALANCE'
      )
        throw new TaskError('AI_POINTS_INSUFFICIENT');
      throw error;
    }
    return {
      providers,
      revision: settings.revision,
      template: prompt.template,
      outputLimit: settings.maxOutput,
      inputUnits,
    };
  });

  let processedInputUnits = 0;
  let processedOutputUnits = 0;
  try {
    const input =
      initialInput ??
      (await readInput(authorization, ownerId, body, signal, () => {
        processedInputUnits = baseUnits;
      }));
    const actualInputUnits = units(input);
    if (!actualInputUnits || actualInputUnits > job.inputUnits)
      throw new TaskError('INVALID_REQUEST');
    await withAiOwner(authorization, {}, async (tx, { actor }) => {
      signal.throwIfAborted();
      if (actor.id !== ownerId) throw new TaskError('AI_UNAVAILABLE');
      requireActive(await walletEligibility(tx, ownerId, new Date()));
    });
    const system = `${taskSafetyRules}\nTask: ${body.task}. ${taskPurpose[body.task]}\nTask-specific guidance (subordinate to the rules above):\n${job.template}${input.evidence.length ? '\nUse only the provided evidence for factual claims. If evidence is insufficient or coverage is limited, say so. Cite sources only as [number] using the supplied numbers.' : ''}`;
    const normalizer = input.evidence.length
      ? createCitationNormalizer(input.evidence.length)
      : null;
    let pendingLeading = '';
    let hasDeliveredVisible = false;
    const emitText = (chunk: string) => {
      if (!chunk) return;
      if (!hasDeliveredVisible) {
        if (!/\S/u.test(chunk)) {
          pendingLeading += chunk;
          return;
        }
        hasDeliveredVisible = true;
        onDelta(pendingLeading + chunk);
        pendingLeading = '';
        return;
      }
      onDelta(chunk);
    };
    const result = await generate(
      job.providers,
      job.revision,
      system,
      JSON.stringify({
        ...input,
        evidence: input.evidence.map(({ title, excerpt }, index) => ({
          number: index + 1,
          title,
          excerpt,
        })),
      }),
      job.outputLimit,
      signal,
      () => {
        processedInputUnits = actualInputUnits;
      },
      (units, part) => {
        processedOutputUnits = units;
        emitText(normalizer ? normalizer.push(part) : part);
      },
    );
    if (normalizer) emitText(normalizer.flush());
    if (!hasDeliveredVisible) throw new TaskError('AI_UNAVAILABLE');

    const finished = await withAiOwner(
      authorization,
      {},
      async (tx, { actor }) => {
        const now = new Date();
        signal.throwIfAborted();
        if (actor.id !== ownerId) throw new TaskError('AI_UNAVAILABLE');
        requireActive(await walletEligibility(tx, ownerId, now));
        return finishWalletRequestInTransaction(
          tx,
          ownerId,
          key,
          'settle',
          result.outputUnits,
          now,
          actualInputUnits,
        );
      },
    );
    return {
      requestId,
      task: body.task,
      sources: input.evidence.map(({ articleId, title }, index) => ({
        number: index + 1,
        articleId,
        title,
      })),
      truncated: result.truncated,
      limitedCoverage: input.limitedCoverage,
      unitScale,
      chargedUnits: finished.chargedGiftUnits + finished.chargedPurchasedUnits,
    };
  } catch (error) {
    // 客户端取消只结算已确认的输入和已处理输出；超时和上游失败释放。
    const settleCancelled =
      client.aborted &&
      signal.reason === client.reason &&
      processedInputUnits > 0;
    try {
      await db.transaction((tx) =>
        finishWalletRequestInTransaction(
          tx,
          ownerId,
          key,
          settleCancelled ? 'settle' : 'release',
          settleCancelled ? processedOutputUnits : 0,
          new Date(),
          settleCancelled ? processedInputUnits : undefined,
        ),
      );
    } catch {
      throw new TaskError('AI_SETTLEMENT_UNCONFIRMED');
    }
    if (signal.aborted) throw new TaskError('AI_UNAVAILABLE');
    throw error;
  }
}
