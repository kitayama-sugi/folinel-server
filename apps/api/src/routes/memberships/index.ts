import { Elysia, t } from 'elysia';
import { auth } from '../../auth/config';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess, forbidden } from '../../plugins/admin-access';
import { userParams } from '../admin/user-model';
import {
  membershipErrors,
  membershipProfileModel,
  membershipResponse,
} from './model';
import { getAdminUserMemberships, getOwnMemberships } from './service';

export const accountMembershipRoutes = new Elysia({
  name: 'account-memberships',
}).get(
  '/memberships',
  {
    response: {
      200: t.Object({ data: membershipProfileModel }),
      ...membershipErrors,
    },
    detail: {
      operationId: 'getOwnMemberships',
      summary: 'GET /api/v1/account/memberships',
      tags: ['会员'],
      security: [{ bearerAuth: [] }],
      description:
        '有效、已验证且未停用的本人Bearer，只读查询Pro／Pro+各自状态与到期时间，数组固定两项。有效Pro+包含Pro权益；均无效即为Free，最多两台设备；有效Pro／Pro+不限。设备限制由登录／认证流程执行，不刷新会话。',
    },
  },
  async ({ request }) =>
    membershipResponse(
      await getOwnMemberships({
        authorization: request.headers.get('authorization') ?? '',
      }),
    ),
);

export const adminMembershipRoutes = new Elysia({ name: 'admin-memberships' })
  .use(adminAccess)
  .get(
    '/users/:userId/memberships',
    {
      params: userParams,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { membership: ['get'] } },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({ data: membershipProfileModel }),
        404: errorResponseModel(t.UnionEnum(['USER_NOT_FOUND'])),
        ...membershipErrors,
      },
      detail: {
        operationId: 'getAdminUserMemberships',
        summary: 'GET /api/admin/v1/users/{userId}/memberships',
        tags: ['管理', '会员'],
        security: [{ bearerAuth: [] }],
        description:
          '管理员仅普通目标，超管只读三角色。会员与角色独立，查询同一只读快照、无有效Pro／Pro+即为Free；不修改会员或现有十一字段用户详情，不刷新会话。',
      },
    },
    async ({ params, adminUser, request }) =>
      membershipResponse(
        await getAdminUserMemberships({
          actorUserId: adminUser.id,
          targetUserId: params.userId,
          authorization: request.headers.get('authorization') ?? '',
        }),
      ),
  );
