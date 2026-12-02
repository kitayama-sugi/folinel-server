import { Elysia, t } from 'elysia';
import { changeAdminUserStatus } from '../../auth/admin-user-status';
import { getAdminUser, listAdminUsers } from '../../auth/admin-users';
import { auth } from '../../auth/config';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  unauthorized,
} from '../../plugins/admin-access';
import {
  readErrors,
  userDetailModel,
  userPageModel,
  userParams,
  userQuery,
  userStatusBody,
} from './user-model';

export const adminUserRoutes = new Elysia({ name: 'admin-users' })
  .use(adminAccess)
  .get(
    '/users',
    {
      query: userQuery,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { user: ['list'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: { 200: userPageModel, ...readErrors },
      detail: {
        operationId: 'listAdminUsers',
        summary: 'GET /api/admin/v1/users',
        description:
          '管理员只查普通用户，超级管理员可只读查三角色。保留完整邮箱精确查询，角色、验证、停用、注册时间与字面关键词条件同时满足，关键词为姓名 OR 邮箱；授权范围同时约束本页和 total，同一只读快照，固定 ID 升序及五字段，不转发任意操作符或排序。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ query, adminUser, request, status }) => {
      const result = await listAdminUsers({
        actorUserId: adminUser.id,
        authorization: request.headers.get('authorization') ?? '',
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
        email: query.email,
        role: query.role,
        createdFrom: query.createdFrom,
        createdTo: query.createdTo,
        keyword: query.keyword,
        emailVerified:
          query.emailVerified === undefined
            ? undefined
            : query.emailVerified === 'true',
        banned:
          query.banned === undefined ? undefined : query.banned === 'true',
      });
      switch (result.status) {
        case 'listed':
          return { data: result.data };
        case 'invalid':
          return status(422, {
            error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
          });
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  )
  .get(
    '/users/:userId',
    {
      params: userParams,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { user: ['get'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: userDetailModel,
        404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
        ...readErrors,
      },
      detail: {
        operationId: 'getAdminUser',
        summary: 'GET /api/admin/v1/users/:userId',
        description:
          '获准目标的只读十一字段详情；管理员仅普通目标，超级管理员可只读查三角色。理由仅此授权详情披露，不返回凭据、token 或正文，不开放编辑／删除，不写审计或刷新会话。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, adminUser, request, status }) => {
      const result = await getAdminUser({
        actorUserId: adminUser.id,
        authorization: request.headers.get('authorization') ?? '',
        targetUserId: params.userId,
      });
      switch (result.status) {
        case 'found':
          return { data: result.data };
        case 'invalid':
          return status(422, {
            error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
          });
        case 'missing':
          return status(404, {
            error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
          });
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  )
  .patch(
    '/users/:userId/status',
    {
      params: userParams,
      body: userStatusBody,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { user: ['ban'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({
          data: t.Object({ id: t.String(), banned: t.Boolean() }),
        }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
        409: errorResponseModel(
          t.Union([
            t.Literal('USER_ALREADY_BANNED'),
            t.Literal('USER_NOT_BANNED'),
          ]),
        ),
        ...readErrors,
      },
      detail: {
        operationId: 'changeAdminUserStatus',
        summary: 'PATCH /api/admin/v1/users/:userId/status',
        description:
          '停用必须给理由且只手动恢复；保护自己及任何超管，管理员仅普通目标、超管可处理普通用户和管理员。状态、全部会话清理与成功审计同事务；恢复不改变密码／角色／验证状态或复活旧 Bearer。重复状态 409，无到期或代设密码选项。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ body, params, adminUser, request, status }) => {
      const result = await changeAdminUserStatus({
        actorUserId: adminUser.id,
        authorization: request.headers.get('authorization') ?? '',
        targetUserId: params.userId,
        banned: body.banned,
        ...(body.banned ? { reason: body.reason } : {}),
      });
      switch (result.status) {
        case 'changed':
          return { data: result.data };
        case 'invalid':
          return status(422, {
            error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
          });
        case 'missing':
          return status(404, {
            error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
          });
        case 'already_banned':
          return status(409, {
            error: { code: 'USER_ALREADY_BANNED', message: '目标账号已停用。' },
          });
        case 'not_banned':
          return status(409, {
            error: {
              code: 'USER_NOT_BANNED',
              message: '目标账号未停用，无需恢复。',
            },
          });
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  );
