import { Elysia, t } from 'elysia';
import {
  adminAccess,
  forbiddenModel,
  unauthorizedModel,
} from '../../plugins/admin-access';
import { auditRoutes } from '../audit';
import { adminMembershipRoutes } from '../memberships';
import { adminRedemptionRoutes } from '../redemption-codes';
import { adminBlockedDomainRoutes } from './blocked-domains';
import { adminRoleRoutes } from './roles';
import { adminUserRoutes } from './users';

export const adminRoutes = new Elysia({ prefix: '/api/v1/admin' })
  .use(adminAccess)
  .use(auditRoutes)
  .use(adminUserRoutes)
  .use(adminMembershipRoutes)
  .use(adminRedemptionRoutes)
  .use(adminBlockedDomainRoutes)
  .use(adminRoleRoutes)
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
        summary: 'GET /api/v1/admin/me',
        description: '使用 Bearer 凭据查询当前管理账号的用户 ID 和角色。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    ({ adminUser }) => ({ data: adminUser }),
  );
