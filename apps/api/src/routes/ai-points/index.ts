import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { membershipFailure } from '../memberships/access';
import { membershipErrors, membershipResponse } from '../memberships/model';
import { AiRejected } from './policy';
import { getOwnAiPoints } from './service';

const units = t.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const aiPointsRoutes = new Elysia({ name: 'account-ai-points' }).get(
  '/api/v1/account/ai-points',
  {
    response: {
      200: t.Object({
        data: t.Object({
          eligible: t.Boolean(),
          membershipExpiresAt: t.Nullable(t.String({ format: 'date-time' })),
          unitScale: t.Literal(1000),
          pricing: t.Object({
            version: t.String(),
            inputUnitsPerCharacter: units,
            outputUnitsPerCharacter: units,
          }),
          period: t.Nullable(
            t.Object({
              id: t.String({ format: 'uuid' }),
              startsAt: t.String({ format: 'date-time' }),
              endsAt: t.String({ format: 'date-time' }),
              grantedUnits: units,
              reservedUnits: units,
              spentUnits: units,
              availableUnits: units,
            }),
          ),
        }),
      }),
      ...membershipErrors,
      503: errorResponseModel(t.Literal('AI_NOT_CONFIGURED')),
    },
    detail: {
      operationId: 'getOwnAiPoints',
      summary: 'GET /api/v1/account/ai-points',
      tags: ['会员'],
      security: [{ bearerAuth: [] }],
      description:
        '查询本人官方AI资格与当前月度点数；有效Pro+按开通日上海日历月懒创建额度，不结转。内部1000单位等于1点。未配置额度及输入／输出单价返回503；Free／Pro不发点。此接口不调用AI、不接受充值或扣费参数。',
    },
  },
  async ({ request }) => {
    try {
      return Response.json(
        {
          data: await getOwnAiPoints(
            request.headers.get('authorization') ?? '',
          ),
        },
        { headers: { 'cache-control': 'no-store' } },
      );
    } catch (error) {
      if (error instanceof AiRejected && error.reason === 'not_configured')
        return Response.json(
          {
            error: {
              code: 'AI_NOT_CONFIGURED',
              message: '官方 AI 点数尚未配置。',
            },
          },
          { status: 503, headers: { 'cache-control': 'no-store' } },
        );
      return membershipResponse(membershipFailure(error));
    }
  },
);
