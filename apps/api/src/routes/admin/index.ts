import { Elysia, t } from 'elysia';
import { changeAdminRole } from '../../auth/admin-roles';
import { auth } from '../../auth/config';
import {
  createBlockedEmailDomain,
  deleteBlockedEmailDomain,
  listBlockedEmailDomains,
} from '../../auth/email-domain-policy';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  forbiddenModel,
  unauthorized,
  unauthorizedModel,
} from '../../plugins/admin-access';
import { auditRoutes } from '../audit';
import { adminMembershipRoutes } from '../memberships';
import { adminRedemptionRoutes } from '../redemption-codes';
import { adminSessionRoutes } from './sessions';
import { adminUserRoutes } from './users';

export const adminRoutes = new Elysia({ prefix: '/api/admin/v1' })
  .use(adminAccess)
  .use(auditRoutes)
  .use(adminUserRoutes)
  .use(adminSessionRoutes)
  .use(adminMembershipRoutes)
  .use(adminRedemptionRoutes)
  .get(
    '/me',
    {
      response: {
        200: t.Object({
          data: t.Object({
            id: t.String({ description: '当前管理账号的用户 ID。' }),
            role: t.Union([t.Literal('admin'), t.Literal('super_admin')], {
              description: '当前管理账号的角色。',
            }),
          }),
        }),
        401: unauthorizedModel,
        403: forbiddenModel,
      },
      detail: {
        operationId: 'getAdminSession',
        summary: 'GET /api/admin/v1/me',
        description: '使用 Bearer 凭据查询当前管理账号的用户 ID 和角色。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    ({ adminUser }) => ({ data: adminUser }),
  )
  .get(
    '/blocked-email-domains',
    {
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { blockedEmailDomain: ['list'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({
          data: t.Array(
            t.Object({
              domain: t.String({
                description:
                  '数据库中配置的禁用邮箱域名，规则同时限制其子域名。',
              }),
            }),
            {
              description: '当前规则按域名升序排列；没有规则时为空数组。',
            },
          ),
        }),
        401: unauthorizedModel,
        403: forbiddenModel,
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'listBlockedEmailDomains',
        summary: 'GET /api/admin/v1/blocked-email-domains',
        description:
          '仅超级管理员可查询当前禁用邮箱域名规则。使用 Bearer 会话，每次请求从数据库读取；不展开子域名，不修改规则。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async () => ({ data: await listBlockedEmailDomains() }),
  )
  .post(
    '/blocked-email-domains',
    {
      body: t.Object({
        domain: t.String({
          maxLength: 1024,
          description:
            '新增的禁用邮箱域名；自动规范化大小写、IDNA 和 DNS 根点，不接受 URL、邮箱、IP 或通配符。',
        }),
      }),
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { blockedEmailDomain: ['create'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        201: t.Object({
          data: t.Object({
            domain: t.String({ description: '已提交的规范化禁用邮箱域名。' }),
          }),
        }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        401: unauthorizedModel,
        403: forbiddenModel,
        409: errorResponseModel(t.Literal('EMAIL_DOMAIN_ALREADY_BLOCKED')),
        422: errorResponseModel(
          t.Union([
            t.Literal('INVALID_REQUEST'),
            t.Literal('INVALID_EMAIL_DOMAIN'),
          ]),
        ),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'createBlockedEmailDomain',
        summary: 'POST /api/admin/v1/blocked-email-domains',
        description:
          '仅超级管理员可新增禁用邮箱域名；规则和配置审计在同一 SQLite 事务提交，重复规则返回 409。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ body, adminUser, status }) => {
      const result = await createBlockedEmailDomain({
        domain: body.domain,
        actorUserId: adminUser.id,
      });
      switch (result.status) {
        case 'created':
          return status(201, { data: { domain: result.domain } });
        case 'invalid':
          return status(422, {
            error: {
              code: 'INVALID_EMAIL_DOMAIN',
              message: '请输入有效的邮箱域名。',
            },
          });
        case 'duplicate':
          return status(409, {
            error: {
              code: 'EMAIL_DOMAIN_ALREADY_BLOCKED',
              message: '该邮箱域名已存在于禁用规则中。',
            },
          });
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  )
  .delete(
    '/blocked-email-domains/:domain',
    {
      params: t.Object({
        domain: t.String({
          maxLength: 1024,
          description:
            '要删除的禁用邮箱域名；路径段只编码一次，自动规范化大小写、IDNA 和 DNS 根点，只精确匹配一条规则。',
        }),
      }),
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { blockedEmailDomain: ['delete'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({
          data: t.Object({
            domain: t.String({
              description: '已删除且已记录审计的规范化域名。',
            }),
          }),
        }),
        401: unauthorizedModel,
        403: forbiddenModel,
        404: errorResponseModel(t.Literal('EMAIL_DOMAIN_NOT_BLOCKED')),
        422: errorResponseModel(
          t.Union([
            t.Literal('INVALID_REQUEST'),
            t.Literal('INVALID_EMAIL_DOMAIN'),
          ]),
        ),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'deleteBlockedEmailDomain',
        summary: 'DELETE /api/admin/v1/blocked-email-domains/:domain',
        description:
          '仅超级管理员可删除精确匹配的禁用邮箱域名；删除与成功审计在同一 SQLite 事务提交，不级联删除子域名规则。不存在或重复删除返回 404，不重复写审计。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, adminUser, status }) => {
      const result = await deleteBlockedEmailDomain({
        domain: params.domain,
        actorUserId: adminUser.id,
      });
      switch (result.status) {
        case 'deleted':
          return { data: { domain: result.domain } };
        case 'invalid':
          return status(422, {
            error: {
              code: 'INVALID_EMAIL_DOMAIN',
              message: '请输入有效的邮箱域名。',
            },
          });
        case 'missing':
          return status(404, {
            error: {
              code: 'EMAIL_DOMAIN_NOT_BLOCKED',
              message: '该邮箱域名不在禁用规则中。',
            },
          });
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  )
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
        summary: 'PATCH /api/admin/v1/users/:userId/role',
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
