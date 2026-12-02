import { Elysia, t } from 'elysia';
import {
  listOwnSessions,
  revokeOwnOtherSessions,
  revokeOwnSession,
} from '../../auth/session-management';
import { errorResponseModel } from '../../libs/error-model';
import {
  sessionErrors,
  sessionIdModel,
  sessionListModel,
  sessionRevokeModel,
} from '../session-model';

const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
} as const;
const forbidden = {
  error: { code: 'FORBIDDEN', message: '当前账号不能管理会话。' },
} as const;
const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;
const internal = {
  error: {
    code: 'INTERNAL_SERVER_ERROR',
    message: '服务暂时不可用，请稍后重试。',
  },
} as const;

export const accountSessionRoutes = new Elysia({ name: 'account-sessions' })
  .onBeforeHandle(({ request, set, status }) => {
    set.headers['cache-control'] = 'no-store';
    if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
      return status(401, unauthorized);
  })
  .get(
    '/sessions',
    {
      response: { 200: sessionListModel, ...sessionErrors },
      detail: {
        operationId: 'listOwnSessions',
        summary: 'GET /api/v1/account/sessions',
        description:
          '三角色以有效 Bearer 查询自己的全部有效会话；不要求近期登录或密码，禁止停用／代登录。不刷新／清理会话，固定六字段，不返回 token，IP／User-Agent 只是线索。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, status }) => {
      const result = await listOwnSessions({
        authorization: request.headers.get('authorization') ?? '',
      });
      switch (result.status) {
        case 'listed':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
        case 'missing':
          return status(500, internal);
      }
    },
  )
  .delete(
    '/sessions/:sessionId',
    {
      params: t.Object({ sessionId: sessionIdModel }),
      response: {
        200: sessionRevokeModel,
        404: errorResponseModel(t.Literal('SESSION_NOT_FOUND')),
        ...sessionErrors,
      },
      detail: {
        operationId: 'revokeOwnSession',
        summary: 'DELETE /api/v1/account/sessions/:sessionId',
        description:
          '按 ID 撤销自己一条有效会话，也可撤销当前会话；外部／不存在／过期统一 404。只要求有效 Bearer，撤销和审计同事务，不返回 Cookie 或新 token；撤销当前后下一请求 401。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, request, status }) => {
      const result = await revokeOwnSession({
        authorization: request.headers.get('authorization') ?? '',
        sessionId: params.sessionId,
      });
      switch (result.status) {
        case 'revoked':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
        case 'session_missing':
          return status(404, {
            error: {
              code: 'SESSION_NOT_FOUND',
              message: '目标有效会话不存在。',
            },
          });
        case 'missing':
          return status(500, internal);
      }
    },
  )
  .post(
    '/sessions/revoke-others',
    {
      response: { 200: sessionRevokeModel, ...sessionErrors },
      detail: {
        operationId: 'revokeOwnOtherSessions',
        summary: 'POST /api/v1/account/sessions/revoke-others',
        description:
          '撤销自己除当前会话外全部会话，无正文；只要求有效 Bearer，不要求近期登录或密码。完整清理过期残留，保留原 Bearer，撤销和审计同事务；零条幂等成功不重复审计。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, status }) => {
      const result = await revokeOwnOtherSessions({
        authorization: request.headers.get('authorization') ?? '',
      });
      switch (result.status) {
        case 'revoked':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
        case 'missing':
        case 'session_missing':
          return status(500, internal);
      }
    },
  );
