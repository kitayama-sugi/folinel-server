import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess } from '../../plugins/admin-access';
import { AiRejected } from '../ai-points/policy';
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
  failures,
  generateBody,
  indexBody,
  matches,
  resultFields,
  searchBody,
  VectorError,
} from './model';
import { manageProviders, testProvider } from './providers';
import { removeDocument, runVector } from './service';

const admin = '/api/admin/v1/vector-providers';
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
    const code =
      error instanceof VectorError
        ? error.code
        : error instanceof AiRejected && error.reason === 'not_configured'
          ? 'VECTOR_NOT_CONFIGURED'
          : null;
    if (!code) return membershipResponse(membershipFailure(error));
    const [status, message] = failures[code];
    return Response.json(
      { error: { code, message } },
      { status, headers: { 'cache-control': 'no-store' } },
    );
  }
}
export const vectorRoutes = new Elysia({ name: 'vectors' })
  .post(
    account,
    {
      body: generateBody,
      response: {
        ...paid,
        200: z.object({
          data: z.object({
            ...resultFields,
            vectors: z.array(z.array(z.number()).length(dimensions)),
          }),
        }),
      },
      detail: detail(
        'generateVectors',
        'Pro+ 按输入扣点，返回原顺序的 1024 维向量。',
      ),
    },
    ({ request, body, server }) => {
      server?.timeout(request, 60);
      return respond(() =>
        runVector(
          token(request),
          { operation: 'generate', ...body },
          request.signal,
        ),
      );
    },
  )
  .put(
    documentPath,
    {
      params: docParams,
      body: indexBody,
      response: {
        ...paid,
        200: z.object({
          data: z.object({ ...resultFields, indexed: z.number().int() }),
        }),
      },
      detail: detail(
        'indexVectorDocument',
        'Pro+ 整篇替换本人的文档向量，不保存原文。',
      ),
    },
    ({ request, body, params, server }) => {
      server?.timeout(request, 60);
      return respond(() =>
        runVector(
          token(request),
          { operation: 'index', documentId: params.documentId, ...body },
          request.signal,
        ),
      );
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
        200: z.object({ data: z.object({ ...resultFields, matches }) }),
      },
      detail: detail(
        'searchVectors',
        'Pro+ 按查询输入扣点，在本人索引中按余弦相似度降序检索。',
      ),
    },
    ({ request, body, server }) => {
      server?.timeout(request, 60);
      return respond(() =>
        runVector(
          token(request),
          { operation: 'search', ...body },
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
        '超管读取向量站点、价格和冷却状态，密钥不回传。',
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
  .post(
    `${admin}/:id/test`,
    {
      params: z.object({ id: z.uuid() }),
      response: {
        ...errors,
        200: z.object({
          data: z.object({
            latencyMs: z.number(),
            dimensions: z.literal(dimensions),
          }),
        }),
      },
      detail: detail(
        'testVectorProvider',
        '超管使用固定文本测试已保存的单个站点，可能产生上游费用。',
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
