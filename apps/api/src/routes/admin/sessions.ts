import { Elysia, t } from 'elysia';
import { auth } from '../../auth/config';
import {
  listAdminUserSessions,
  revokeAdminUserSession,
  revokeAdminUserSessions,
} from '../../auth/session-management';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  unauthorized,
} from '../../plugins/admin-access';
import {
  sessionErrors,
  sessionIdModel,
  sessionListModel,
  sessionRevokeModel,
} from '../session-model';
import { userParams } from './user-model';

const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;
const missing = {
  error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
} as const;

export const adminSessionRoutes = new Elysia({ name: 'admin-sessions' })
  .use(adminAccess)
  .get(
    '/users/:userId/sessions',
    {
      params: userParams,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { session: ['list'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: sessionListModel,
        404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
        ...sessionErrors,
      },
      detail: {
        operationId: 'listAdminUserSessions',
        summary: 'GET /api/admin/v1/users/:userId/sessions',
        description:
          '管理员仅普通目标，超管可普通／管理员；自己及超管使用本人接口。只列有效会话，不返回 token，停用目标为空；事务内重查具体权限和目标角色，不写审计或刷新会话。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, adminUser, request, status }) => {
      const result = await listAdminUserSessions({
        actorUserId: adminUser.id,
        targetUserId: params.userId,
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
          return status(404, missing);
      }
    },
  )
  .delete(
    '/users/:userId/sessions/:sessionId',
    {
      params: t.Object({ ...userParams.properties, sessionId: sessionIdModel }),
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { session: ['revoke'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: sessionRevokeModel,
        404: errorResponseModel(
          t.Union([
            t.Literal('USER_NOT_FOUND'),
            t.Literal('SESSION_NOT_FOUND'),
          ]),
        ),
        ...sessionErrors,
      },
      detail: {
        operationId: 'revokeAdminUserSession',
        summary: 'DELETE /api/admin/v1/users/:userId/sessions/:sessionId',
        description:
          '按路径用户 ID 和会话 ID 撤销获准目标的一条有效会话；管理员仅普通目标，超管仅普通／管理员，保护自己及超管。跨用户／不存在／过期会话统一 404，服务端内部解析 token；撤销与审计同事务。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, adminUser, request, status }) => {
      const result = await revokeAdminUserSession({
        actorUserId: adminUser.id,
        targetUserId: params.userId,
        sessionId: params.sessionId,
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
          return status(404, missing);
        case 'session_missing':
          return status(404, {
            error: {
              code: 'SESSION_NOT_FOUND',
              message: '目标有效会话不存在。',
            },
          });
      }
    },
  )
  .delete(
    '/users/:userId/sessions',
    {
      params: userParams,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { session: ['revoke'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: sessionRevokeModel,
        404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
        ...sessionErrors,
      },
      detail: {
        operationId: 'revokeAdminUserSessions',
        summary: 'DELETE /api/admin/v1/users/:userId/sessions',
        description:
          '清空获准目标全部会话，无正文；管理员仅普通目标，超管仅普通／管理员，保护自己及超管。清理包括过期残留，不改变账号、密码或角色；撤销与审计同事务，零条幂等成功不重复审计。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, adminUser, request, status }) => {
      const result = await revokeAdminUserSessions({
        actorUserId: adminUser.id,
        targetUserId: params.userId,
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
          return status(404, missing);
        case 'session_missing':
          return status(500, {
            error: {
              code: 'INTERNAL_SERVER_ERROR',
              message: '服务暂时不可用，请稍后重试。',
            },
          });
      }
    },
  );
