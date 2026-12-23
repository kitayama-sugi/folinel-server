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
  dimensions,
  docParams,
  evidenceModel,
  failures,
  resultFields,
  searchBody,
  VectorError,
  vectorCostInput,
  vectorUsageQuery,
  vectorUsageReport,
} from './model';
import {
  getVectorUsage,
  manageProviders,
  saveVectorCost,
  testProvider,
} from './providers';
import {
  indexLibraryArticle,
  removeDocument,
  retrieveLibraryEvidence,
} from './service';

const admin = '/api/v1/admin/vector-providers';
const account = '/api/v1/account/vectors';
const documentPath = `${account}/documents/:documentId`;
const detail = (
  operationId: string,
  description: string,
  management = false,
) => ({
  operationId,
  description,
  summary: description,
  tags: [management ? '管理' : '会员'],
  security: [{ bearerAuth: [] }],
});
const errors = {
  ...membershipErrors,
  400: errorResponseModel(t.Literal('INVALID_JSON')),
  409: errorResponseModel(
    t.UnionEnum([
      'VECTOR_CONFIG_CONFLICT',
      'VECTOR_DOCUMENT_BUSY',
      'VECTOR_REQUEST_CONFLICT',
      'VECTOR_SOURCE_CHANGED',
    ]),
  ),
  422: errorResponseModel(
    t.UnionEnum(['INVALID_REQUEST', 'VECTOR_KEY_REQUIRED']),
  ),
  503: errorResponseModel(
    t.UnionEnum(['VECTOR_NOT_CONFIGURED', 'VECTOR_UNAVAILABLE']),
  ),
};
const paid = {
  ...errors,
  404: errorResponseModel(t.Literal('VECTOR_ARTICLE_NOT_FOUND')),
  402: errorResponseModel(t.Literal('AI_POINTS_INSUFFICIENT')),
  403: errorResponseModel(
    t.UnionEnum(['PRO_PLUS_REQUIRED', 'FORBIDDEN', 'EMAIL_NOT_VERIFIED']),
  ),
  429: membershipLimitModel,
};
const settings = { ...errors, 200: z.object({ data: configOutput }) };
const token = (request: Request) => request.headers.get('authorization') ?? '';
const actor = (request: Request, actorUserId: string) => ({
  authorization: token(request),
  actorUserId,
});
async function respond(work: () => Promise<unknown>) {
  try {
    return membershipResponse({ status: 'ok', data: await work() });
  } catch (error) {
    const code = error instanceof VectorError ? error.code : null;
    if (!code) return membershipResponse(membershipFailure(error));
    const [status, message] = failures[code];
    return Response.json(
      { error: { code, message } },
      { status, headers: { 'cache-control': 'no-store' } },
    );
  }
}
export const vectorRoutes = new Elysia({ name: 'vectors' })
  .put(
    documentPath,
    {
      params: docParams,
      response: {
        ...paid,
        200: z.object({
          data: z.object({ ...resultFields, indexed: z.number().int() }),
        }),
      },
      detail: detail(
        'indexVectorDocument',
        'Pro+ 从本人已同步的文章读取正文并更新索引；不接受客户端分块。',
      ),
    },
    ({ request, params, server }) => {
      server?.timeout(request, 60);
      return respond(async () => {
        if (request.body !== null) throw new VectorError('INVALID_REQUEST');
        return indexLibraryArticle(
          token(request),
          params.documentId,
          request.signal,
        );
      });
    },
  )
  .delete(
    documentPath,
    {
      params: docParams,
      response: {
        ...errors,
        200: z.object({ data: z.object({ deleted: z.number().int() }) }),
      },
      detail: detail(
        'deleteVectorDocument',
        '免费删除本人指定文档的全部向量。',
      ),
    },
    ({ request, params }) =>
      respond(() => removeDocument(token(request), params.documentId)),
  )
  .post(
    `${account}/search`,
    {
      body: searchBody,
      response: {
        ...paid,
        200: z.object({
          data: z.object({
            chargedUnits: z.number().int(),
            evidence: evidenceModel,
          }),
        }),
      },
      detail: detail(
        'searchVectors',
        'Pro+ 按查询输入扣点，仅返回本人已同步文章的限量证据。',
      ),
    },
    ({ request, body, server }) => {
      server?.timeout(request, 60);
      // 显式选择字段，内部生成免重复扣点选项不能从网络传入。
      return respond(() =>
        retrieveLibraryEvidence(
          token(request),
          { ...body, billing: 'retrieval' },
          request.signal,
        ),
      );
    },
  )
  .use(adminAccess)
  .get(
    admin,
    {
      response: settings,
      detail: detail(
        'getVectorProviders',
        '超管读取向量站点和冷却状态，密钥不回传。',
        true,
      ),
    },
    ({ request, adminUser }) =>
      respond(() => manageProviders(actor(request, adminUser.id))),
  )
  .put(
    admin,
    {
      body: configInput,
      response: settings,
      detail: detail(
        'publishVectorProviders',
        '超管整体更新向量配置，原址不传密钥即保留。',
        true,
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => manageProviders(actor(request, adminUser.id), body)),
  )
  .get(
    '/api/v1/admin/vector-usage',
    {
      query: vectorUsageQuery,
      response: {
        ...membershipErrors,
        200: z.object({ data: vectorUsageReport }),
      },
      detail: detail(
        'getVectorUsage',
        '超管按上海自然月查询向量站点调用和人工核账成本。',
        true,
      ),
    },
    ({ request, adminUser, query }) =>
      respond(() => getVectorUsage(actor(request, adminUser.id), query.month)),
  )
  .put(
    '/api/v1/admin/vector-usage/cost',
    {
      body: vectorCostInput,
      response: {
        ...membershipErrors,
        200: z.object({ data: vectorCostInput }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        404: errorResponseModel(t.Literal('VECTOR_PROVIDER_MISSING')),
        409: errorResponseModel(t.Literal('VECTOR_CONFIG_CONFLICT')),
      },
      detail: detail(
        'saveVectorCost',
        '超管按站点、月份、修订号录入向量站人民币账单（分），null 恢复待核账。',
        true,
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveVectorCost(actor(request, adminUser.id), body)),
  )
  .post(
    `${admin}/:id/test`,
    {
      params: z.object({ id: z.uuid() }),
      response: {
        ...errors,
        429: membershipLimitModel,
        200: z.object({
          data: z.object({
            latencyMs: z.number(),
            dimensions: z.literal(dimensions),
          }),
        }),
      },
      detail: detail(
        'testVectorProvider',
        '超管使用固定文本测试已保存的单个站点，可能产生上游费用，每人每分钟最多 20 次。',
        true,
      ),
    },
    ({ request, adminUser, params, server }) => {
      server?.timeout(request, 60);
      return respond(() =>
        testProvider(actor(request, adminUser.id), params.id, request.signal),
      );
    },
  );
