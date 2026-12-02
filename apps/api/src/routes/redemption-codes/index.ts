import { Elysia, t } from 'elysia';
import { auth } from '../../auth/config';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess, forbidden } from '../../plugins/admin-access';
import {
  membershipErrors,
  membershipLimitModel,
  membershipProfileModel,
  membershipResponse,
} from '../memberships/model';
import {
  codePageModel,
  codeParams,
  codeQueryModel,
  codeViewModel,
  createCodesModel,
  createdCodesModel,
  disableCodeModel,
  disabledCodeModel,
  redeemCodeModel,
} from './model';
import {
  createRedemptionCodes,
  disableRedemptionCode,
  getRedemptionCode,
  listRedemptionCodes,
  redeemMembershipCode,
} from './service';

const jsonError = errorResponseModel(t.UnionEnum(['INVALID_JSON']));
export const accountRedemptionRoutes = new Elysia({
  name: 'account-redemptions',
}).post(
  '/memberships/redeem',
  {
    body: redeemCodeModel,
    response: {
      200: t.Object({
        data: t.Object({
          ...membershipProfileModel.properties,
          codeId: t.String({ format: 'uuid' }),
          replayed: t.Boolean(),
        }),
      }),
      400: jsonError,
      409: errorResponseModel(
        t.UnionEnum(['REDEMPTION_CODE_UNAVAILABLE', 'LIFETIME_ALREADY_OWNED']),
      ),
      429: membershipLimitModel,
      ...membershipErrors,
    },
    detail: {
      operationId: 'redeemMembershipCode',
      summary: 'POST /api/v1/account/memberships/redeem',
      tags: ['会员'],
      security: [{ bearerAuth: [] }],
      description:
        '三角色仅给登录本人核销，不信客户端用户ID／方案／额度。Pro／Max各自按固定24小时天数叠加，买断可共存且只赠一次点数；已有买断不能消费另一张买断码。同码本人重试幂等并返回当前会员信息，他人已用／未知／停用／过期统一409。核销、会员、赠点、成功审计同事务，失败回滚；每用户每进程60秒最多10次格式有效且符合资格尝试，429带Retry-After。无密码／近期登录要求，不修改角色或会话，不实现AI消费／设备限制／同步。',
    },
  },
  async ({ body, request }) =>
    membershipResponse(
      await redeemMembershipCode({
        code: body.code,
        authorization: request.headers.get('authorization') ?? '',
      }),
    ),
);

export const adminRedemptionRoutes = new Elysia({ name: 'admin-redemptions' })
  .use(adminAccess)
  .post(
    '/redemption-codes',
    {
      body: createCodesModel,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { redemptionCode: ['create'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        201: createdCodesModel,
        400: jsonError,
        429: membershipLimitModel,
        ...membershipErrors,
      },
      detail: {
        operationId: 'createRedemptionCodes',
        summary: 'POST /api/admin/v1/redemption-codes',
        tags: ['管理', '会员'],
        security: [{ bearerAuth: [] }],
        description:
          '仅超管批量生成1–100张随机单次码。Pro／Max输入1–3650天，买断输入1–1000000赠点；码期限可选且需晚于当前时间。整批码与创建审计同事务，原文只在成功提交后返回，数据库仅存哈希及末四位。每超管每进程60秒最多3次有效且符合资格尝试；响应丢失不能重查原文，不开放自定义码或支付。',
      },
    },
    async ({ body, adminUser, request }) =>
      membershipResponse(
        await createRedemptionCodes({
          actorUserId: adminUser.id,
          authorization: request.headers.get('authorization') ?? '',
          benefit: body,
        }),
        201,
      ),
  )
  .get(
    '/redemption-codes',
    {
      query: codeQueryModel,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { redemptionCode: ['list'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: { 200: codePageModel, ...membershipErrors },
      detail: {
        operationId: 'listRedemptionCodes',
        summary: 'GET /api/admin/v1/redemption-codes',
        tags: ['管理', '会员'],
        security: [{ bearerAuth: [] }],
        description:
          '仅超管只读查询码元数据，不返回原文／哈希。limit默认20最多100，offset默认0最多1000000；plan／status／batchId组合AND。创建时间降序／ID升序，本页与total同一只读快照，过期状态动态计算，不刷新会话或删除记录。',
      },
    },
    async ({ query, adminUser, request }) =>
      membershipResponse(
        await listRedemptionCodes({
          actorUserId: adminUser.id,
          authorization: request.headers.get('authorization') ?? '',
          limit: query.limit ?? 20,
          offset: query.offset ?? 0,
          ...('plan' in query ? { plan: query.plan } : {}),
          ...('status' in query ? { status: query.status } : {}),
          ...('batchId' in query ? { batchId: query.batchId } : {}),
        }),
      ),
  )
  .get(
    '/redemption-codes/:codeId',
    {
      params: codeParams,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { redemptionCode: ['get'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: t.Object({ data: codeViewModel }),
        404: errorResponseModel(t.UnionEnum(['REDEMPTION_CODE_NOT_FOUND'])),
        ...membershipErrors,
      },
      detail: {
        operationId: 'getRedemptionCode',
        summary: 'GET /api/admin/v1/redemption-codes/{codeId}',
        tags: ['管理', '会员'],
        security: [{ bearerAuth: [] }],
        description:
          '仅超管按UUID记录ID读取规则／状态／核销及停用元数据，不以秘密码作为路径，不返回原文或哈希，不修改会员或会话。',
      },
    },
    async ({ params, adminUser, request }) =>
      membershipResponse(
        await getRedemptionCode({
          codeId: params.codeId,
          actorUserId: adminUser.id,
          authorization: request.headers.get('authorization') ?? '',
        }),
      ),
  )
  .patch(
    '/redemption-codes/:codeId/status',
    {
      params: codeParams,
      body: disableCodeModel,
      beforeHandle: async ({ adminUser, status }) => {
        const permission = await auth.api.userHasPermission({
          body: {
            role: adminUser.role,
            permissions: { redemptionCode: ['disable'] },
          },
        });
        if (!permission.success) return status(403, forbidden);
      },
      response: {
        200: disabledCodeModel,
        400: jsonError,
        404: errorResponseModel(t.UnionEnum(['REDEMPTION_CODE_NOT_FOUND'])),
        409: errorResponseModel(
          t.UnionEnum(['REDEMPTION_CODE_ALREADY_REDEEMED']),
        ),
        ...membershipErrors,
      },
      detail: {
        operationId: 'disableRedemptionCode',
        summary: 'PATCH /api/admin/v1/redemption-codes/{codeId}/status',
        tags: ['管理', '会员'],
        security: [{ bearerAuth: [] }],
        description:
          '仅超管停用未使用的码（包括过期），需原因且只接受disabled:true。重复停用幂等，不覆盖原原因或重复审计；已用码409，停用不追溯撤销会员／赠点。不开放恢复／删除／改额度，停用与审计同事务。',
      },
    },
    async ({ params, body, adminUser, request }) =>
      membershipResponse(
        await disableRedemptionCode({
          codeId: params.codeId,
          disabled: body.disabled,
          reason: body.reason,
          actorUserId: adminUser.id,
          authorization: request.headers.get('authorization') ?? '',
        }),
      ),
  );
