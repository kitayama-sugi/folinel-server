import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess } from '../../plugins/admin-access';
import { membershipFailure } from '../memberships/access';
import {
  membershipErrors,
  membershipLimitModel,
  membershipResponse,
} from '../memberships/model';
import {
  configInput,
  configOutput,
  costInput,
  failures,
  ProviderError,
  report,
  usageQuery,
} from './model';
import { manageProviders, testProvider } from './service';
import { getUsage, saveCost } from './usage';

const path = '/api/admin/v1/ai-providers';
const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  description: summary,
  tags: ['管理'],
  security: [{ bearerAuth: [] }],
});
const settings = { ...membershipErrors, 200: z.object({ data: configOutput }) };
const actor = (request: Request, actorUserId: string) => ({
  actorUserId,
  authorization: request.headers.get('authorization') ?? '',
});
async function respond(work: () => Promise<unknown>) {
  try {
    return membershipResponse({ status: 'ok', data: await work() });
  } catch (error) {
    if (!(error instanceof ProviderError))
      return membershipResponse(membershipFailure(error));
    const [status, message] = failures[error.code];
    return Response.json(
      { error: { code: error.code, message } },
      { status, headers: { 'cache-control': 'no-store' } },
    );
  }
}
export const aiProviderRoutes = new Elysia({ name: 'ai-providers' })
  .use(adminAccess)
  .get(
    '/api/admin/v1/ai-usage',
    {
      query: usageQuery,
      response: { ...membershipErrors, 200: z.object({ data: report }) },
      detail: detail(
        'getAiUsage',
        '超管按上海自然月查询官方生成请求、站点调用和人工核账成本。',
      ),
    },
    ({ request, adminUser, query }) =>
      respond(() => getUsage(actor(request, adminUser.id), query.month)),
  )
  .put(
    '/api/admin/v1/ai-usage/cost',
    {
      body: costInput,
      response: {
        ...membershipErrors,
        200: z.object({ data: costInput }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        404: errorResponseModel(t.Literal('AI_PROVIDER_MISSING')),
        409: errorResponseModel(t.Literal('AI_CONFIG_CONFLICT')),
      },
      detail: detail(
        'saveAiCost',
        '超管按站点、月份、修订号录入人民币账单（分），null 恢复待核账。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveCost(actor(request, adminUser.id), body)),
  )
  .get(
    path,
    {
      response: settings,
      detail: detail(
        'getAiProviders',
        '超管读取官方 AI 统一模型和站点配置，密钥不回传。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => manageProviders(actor(request, adminUser.id))),
  )
  .put(
    path,
    {
      body: configInput,
      response: {
        ...settings,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        409: errorResponseModel(t.Literal('AI_CONFIG_CONFLICT')),
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'AI_KEY_REQUIRED']),
        ),
        503: errorResponseModel(t.Literal('AI_NOT_CONFIGURED')),
      },
      detail: detail(
        'publishAiProviders',
        '超管按修订号整体更新最多十个站点。站点模型可加命名空间，原 ID 原址省略密钥即保留。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => manageProviders(actor(request, adminUser.id), body)),
  )
  .post(
    `${path}/:id/test`,
    {
      params: z.object({ id: z.uuid() }),
      response: {
        ...membershipErrors,
        200: z.object({
          data: z.object({
            latencyMs: z.number().int(),
            firstTextMs: z.number().int(),
          }),
        }),
        404: errorResponseModel(t.Literal('AI_PROVIDER_MISSING')),
        429: membershipLimitModel,
        503: errorResponseModel(
          t.UnionEnum(['AI_NOT_CONFIGURED', 'AI_PROVIDER_UNAVAILABLE']),
        ),
      },
      detail: detail(
        'testAiProvider',
        '超管使用固定短消息测试单个已保存站点，含停用站点。可能产生上游费用，每人每分钟最多 20 次。',
      ),
    },
    ({ request, adminUser, params, server }) => {
      server?.timeout(request, 60);
      return respond(() =>
        testProvider(actor(request, adminUser.id), params.id, request.signal),
      );
    },
  );
