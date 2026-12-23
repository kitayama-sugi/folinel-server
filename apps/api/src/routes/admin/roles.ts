import { Elysia, t } from 'elysia';
import { changeAdminRole } from '../../auth/admin-roles';
import { auth } from '../../auth/config';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  forbiddenModel,
  unauthorized,
  unauthorizedModel,
} from '../../plugins/admin-access';

export const adminRoleRoutes = new Elysia({ name: 'admin-roles' })
  .use(adminAccess)
  .patch(
    '/users/:userId/role',
    {
      params: t.Object({
        userId: t.String({
          minLength: 1,
          maxLength: 128,
          description:
            '目标用户的内部 ID，保留大小写精确匹配，不使用邮箱作为标识。',
        }),
      }),
      body: t.Object({
        role: t.Union([t.Literal('admin'), t.Literal('user')], {
          description:
            'admin 表示任命管理员，user 表示撤销管理员；不允许设置超级管理员或多角色。',
        }),
      }),
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { user: ['set-role'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({
          data: t.Object({
            id: t.String({ description: '已变更角色的目标用户 ID。' }),
            role: t.Union([t.Literal('admin'), t.Literal('user')], {
              description: '已提交的目标用户角色。',
            }),
          }),
        }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        401: unauthorizedModel,
        403: forbiddenModel,
        404: errorResponseModel(t.Literal('USER_NOT_FOUND')),
        409: errorResponseModel(
          t.Union([
            t.Literal('USER_ALREADY_ADMIN'),
            t.Literal('USER_NOT_ADMIN'),
            t.Literal('TARGET_USER_BANNED'),
            t.Literal('TARGET_EMAIL_NOT_VERIFIED'),
          ]),
        ),
        422: errorResponseModel(t.Literal('INVALID_REQUEST')),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'changeAdminRole',
        summary: 'PATCH /api/v1/admin/users/:userId/role',
        description:
          '仅超级管理员可任命或撤销管理员，不能操作自己或任何超级管理员。任命要求普通目标已验证且未停用；撤销允许停用或未验证的管理员，不恢复账号状态。角色更新与成功审计同事务提交，重复任命或目标已不是管理员时返回 409。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ body, params, adminUser, request, status }) => {
      const result = await changeAdminRole({
        actorUserId: adminUser.id,
        targetUserId: params.userId,
        role: body.role,
        authorization: request.headers.get('authorization') ?? '',
      });
      switch (result.status) {
        case 'changed':
          return { data: { id: result.id, role: result.role } };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'missing':
          return status(404, {
            error: { code: 'USER_NOT_FOUND', message: '目标账号不存在。' },
          });
        case 'already_admin':
          return status(409, {
            error: {
              code: 'USER_ALREADY_ADMIN',
              message: '目标账号已是管理员。',
            },
          });
        case 'not_admin':
          return status(409, {
            error: {
              code: 'USER_NOT_ADMIN',
              message: '目标账号不是管理员，无需撤销。',
            },
          });
        case 'banned':
          return status(409, {
            error: {
              code: 'TARGET_USER_BANNED',
              message: '目标账号已被停用，不能任命为管理员。',
            },
          });
        case 'unverified':
          return status(409, {
            error: {
              code: 'TARGET_EMAIL_NOT_VERIFIED',
              message: '目标账号尚未验证邮箱，不能任命为管理员。',
            },
          });
      }
    },
  );
