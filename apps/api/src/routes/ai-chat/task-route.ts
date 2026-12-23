import { Elysia, t } from 'elysia';
import { encode } from 'eventsource-encoder';
import { errorResponseModel } from '../../libs/error-model';
import { publicErrorResponse } from '../../plugins/error-response';
import { membershipFailure } from '../memberships/access';
import {
  membershipErrors,
  membershipLimitModel,
  membershipResponse,
} from '../memberships/model';
import { runTask } from './tasks';
import { type TaskBody, TaskError, taskBody, taskErrors } from './tasks-model';

const encoder = new TextEncoder();
function streamTask(
  authorization: string,
  body: TaskBody,
  client: AbortSignal,
) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([client, cancel.signal]);
  const ready = Promise.withResolvers<Response>();
  let outputStarted = false;
  let finished: Promise<void>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: string, data: unknown) => {
        if (!signal.aborted)
          controller.enqueue(
            encoder.encode(encode({ event, data: JSON.stringify(data) })),
          );
      };
      finished = runTask(authorization, body, signal, (text) => {
        if (!outputStarted) {
          outputStarted = true;
          ready.resolve(
            new Response(stream, {
              headers: {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-store, no-transform',
                'x-accel-buffering': 'no',
              },
            }),
          );
        }
        emit('delta', { text });
      })
        .then((receipt) => emit('done', receipt))
        .catch((error: unknown) => {
          if (!outputStarted) ready.reject(error);
          else {
            const code =
              error instanceof TaskError ? error.code : 'AI_UNAVAILABLE';
            emit('error', { code, message: taskErrors[code][1] });
          }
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

const jsonErrors = Object.fromEntries(
  Object.entries({
    ...membershipErrors,
    400: errorResponseModel(t.Literal('INVALID_JSON')),
    402: errorResponseModel(t.Literal('AI_POINTS_INSUFFICIENT')),
    403: errorResponseModel(
      t.UnionEnum(['PRO_PLUS_REQUIRED', 'EMAIL_NOT_VERIFIED', 'FORBIDDEN']),
    ),
    404: errorResponseModel(t.Literal('AI_EVIDENCE_NOT_FOUND')),
    409: errorResponseModel(t.Literal('AI_REQUEST_CONFLICT')),
    422: errorResponseModel(
      t.UnionEnum(['INVALID_REQUEST', 'AI_TASK_OUT_OF_SCOPE']),
    ),
    429: membershipLimitModel,
    503: errorResponseModel(
      t.UnionEnum([
        'AI_NOT_CONFIGURED',
        'AI_UNAVAILABLE',
        'AI_SETTLEMENT_UNCONFIRMED',
      ]),
    ),
  }).map(([status, schema]) => [
    status,
    {
      description: `HTTP ${status}`,
      content: { 'application/json': { schema } },
      ...(status === '429'
        ? { headers: { 'Retry-After': { schema: { type: 'string' } } } }
        : {}),
    },
  ]),
);

export const aiTaskRoutes = new Elysia({ name: 'ai-tasks' })
  .onError(({ error }) => publicErrorResponse(error))
  .post(
    '/api/v1/account/ai/tasks',
    {
      body: taskBody,
      detail: {
        operationId: 'streamAiTask',
        summary: '执行固定官方 AI 任务',
        description:
          '仅 Pro+ 本人。文章与全库任务只使用本人已同步证据。每 500 个非空白 Unicode 码点折合 1 点；模板不计费。失败释放，客户端取消按实际已处理量结算。使用新 UUID，不可复用已预留过的编号。',
        tags: ['会员'],
        security: [{ bearerAuth: [] }],
        responses: {
          ...jsonErrors,
          200: {
            description:
              'SSE：delta {text}；结算成功后 done {requestId,task,sources,truncated,limitedCoverage,unitScale,chargedUnits}；中断则 error {code,message}。仅收到 done 才表示完成，证据任务流式规范化引用并过滤越界编号。',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
        },
      },
    },
    async ({ request, body, server }) => {
      server?.timeout(request, 210);
      try {
        return await streamTask(
          request.headers.get('authorization') ?? '',
          body,
          request.signal,
        );
      } catch (error) {
        if (!(error instanceof TaskError))
          return membershipResponse(membershipFailure(error));
        const [status, message] = taskErrors[error.code];
        return Response.json(
          { error: { code: error.code, message } },
          {
            status,
            headers: { 'cache-control': 'no-store' },
          },
        );
      }
    },
  );
