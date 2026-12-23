import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { AiRejected } from '../ai-points/policy';
import { membershipFailure } from '../memberships/access';
import { membershipErrors, membershipResponse } from '../memberships/model';
import { ChatError, chatBody, errors } from './model';
import { chat } from './service';

const reasons = {
  not_configured: 'AI_NOT_CONFIGURED',
  membership_required: 'PRO_PLUS_REQUIRED',
  insufficient: 'AI_POINTS_INSUFFICIENT',
  conflict: 'AI_REQUEST_CONFLICT',
  invalid: 'INVALID_REQUEST',
  missing: 'AI_UNAVAILABLE',
} as const;
// OpenAPI RC 的 response 自动映射只支持 JSON 和纯文本。混合 SSE 与 JSON 时统一在 detail 声明。
const jsonErrors = Object.fromEntries(
  Object.entries({
    ...membershipErrors,
    400: errorResponseModel(t.Literal('INVALID_JSON')),
    402: errorResponseModel(t.Literal('AI_POINTS_INSUFFICIENT')),
    403: errorResponseModel(
      t.UnionEnum(['PRO_PLUS_REQUIRED', 'EMAIL_NOT_VERIFIED', 'FORBIDDEN']),
    ),
    409: errorResponseModel(t.Literal('AI_REQUEST_CONFLICT')),
    429: errorResponseModel(t.Literal('RATE_LIMITED')),
    503: errorResponseModel(
      t.UnionEnum(['AI_NOT_CONFIGURED', 'AI_UNAVAILABLE']),
    ),
  }).map(([status, schema]) => [
    status,
    {
      description: `HTTP ${status}`,
      content: { 'application/json': { schema } },
      ...(status === '429'
        ? {
            headers: {
              'Retry-After': {
                schema: { type: 'string', pattern: '^[1-9][0-9]*$' },
              },
            },
          }
        : {}),
    },
  ]),
);
export const chatRoutes = new Elysia({ name: 'ai-chat' }).post(
  '/api/v1/account/ai/chat',
  {
    body: chatBody,
    detail: {
      operationId: 'streamAiChat',
      summary: 'Pro+ 官方 AI 流式问答',
      tags: ['会员'],
      security: [{ bearerAuth: [] }],
      description:
        '使用全新 UUID，按历史、问题和实际输出的非空白字符计费。首字前可切换站点，开始输出后不可重试。中途取消按已输出结算。',
      responses: {
        ...jsonErrors,
        200: {
          description:
            'SSE：delta {text}，结算成功后 done {chargedUnits,remainingUnits,truncated}，中断时 error {code,message}。',
          content: { 'text/event-stream': { schema: { type: 'string' } } },
        },
      },
    },
  },
  async ({ body, request, server }) => {
    server?.timeout(request, 210);
    try {
      return await chat(
        request.headers.get('authorization') ?? '',
        body,
        request.signal,
      );
    } catch (error) {
      const code =
        error instanceof ChatError
          ? error.code
          : error instanceof AiRejected
            ? reasons[error.reason]
            : null;
      if (!code) return membershipResponse(membershipFailure(error));
      const [status, message] = errors[code];
      return Response.json(
        { error: { code, message } },
        { status, headers: { 'cache-control': 'no-store' } },
      );
    }
  },
);
