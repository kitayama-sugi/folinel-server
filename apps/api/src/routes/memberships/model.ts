import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import type { MembershipResult } from './access';

export const membershipPlanModel = t.Union([
  t.Literal('pro'),
  t.Literal('max'),
  t.Literal('lifetime'),
]);
export const nullableDateModel = t.Nullable(t.String({ format: 'date-time' }));
export const membershipProfileModel = t.Object({
  userId: t.String(),
  memberships: t.Array(
    t.Object({
      plan: membershipPlanModel,
      active: t.Boolean(),
      expiresAt: nullableDateModel,
    }),
    { minItems: 3, maxItems: 3 },
  ),
  giftedPoints: t.Integer({
    minimum: 0,
    maximum: 1_000_000,
    description: '一次买断赠点总额；本轮没有实现AI扣点或充值。',
  }),
});

export const membershipErrors = {
  401: errorResponseModel(t.UnionEnum(['UNAUTHORIZED'])),
  403: errorResponseModel(t.UnionEnum(['FORBIDDEN', 'EMAIL_NOT_VERIFIED'])),
  422: errorResponseModel(t.UnionEnum(['INVALID_REQUEST'])),
  500: errorResponseModel(t.UnionEnum(['INTERNAL_SERVER_ERROR'])),
};
export const membershipLimitModel = withHeaders(
  errorResponseModel(t.UnionEnum(['RATE_LIMITED'])),
  { 'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }) },
);
const failures = {
  invalid: [422, 'INVALID_REQUEST', '请求参数无效。'],
  unauthorized: [401, 'UNAUTHORIZED', '请先登录账号。'],
  forbidden: [403, 'FORBIDDEN', '当前账号无权执行此操作。'],
  unverified: [403, 'EMAIL_NOT_VERIFIED', '请先完成邮箱验证。'],
  missing: [404, 'USER_NOT_FOUND', '目标账号不存在。'],
  code_missing: [404, 'REDEMPTION_CODE_NOT_FOUND', '兑换码记录不存在。'],
  unavailable: [
    409,
    'REDEMPTION_CODE_UNAVAILABLE',
    '兑换码不可用，请检查输入或联系发放者。',
  ],
  already_redeemed: [
    409,
    'REDEMPTION_CODE_ALREADY_REDEEMED',
    '已核销的兑换码不能停用。',
  ],
  lifetime_owned: [
    409,
    'LIFETIME_ALREADY_OWNED',
    '当前账号已拥有终身买断，不能重复核销买断码。',
  ],
  limited: [429, 'RATE_LIMITED', '请求过于频繁，请稍后重试。'],
} as const;
export function membershipResponse<T>(
  result: MembershipResult<T>,
  successStatus = 200,
) {
  if (result.status === 'ok')
    return Response.json(
      { data: result.data },
      { status: successStatus, headers: { 'cache-control': 'no-store' } },
    );
  const [status, code, message] = failures[result.status];
  return Response.json(
    { error: { code, message } },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        ...(result.status === 'limited'
          ? { 'retry-after': String(result.retryAfter ?? 1) }
          : {}),
      },
    },
  );
}
