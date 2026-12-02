import { t } from 'elysia';
import { membershipPlanModel, nullableDateModel } from '../memberships/model';
import { codePattern } from './state';

export const codeParams = t.Object({ codeId: t.String({ format: 'uuid' }) });
const options = {
  count: t.Optional(t.Integer({ minimum: 1, maximum: 100, default: 1 })),
  expiresAt: t.Optional(nullableDateModel),
};
export const createCodesModel = t.Union([
  t.Object(
    {
      ...options,
      plan: t.Union([t.Literal('pro'), t.Literal('max')]),
      durationDays: t.Integer({ minimum: 1, maximum: 3650 }),
    },
    { additionalProperties: false },
  ),
  t.Object(
    {
      ...options,
      plan: t.Literal('lifetime'),
      giftPoints: t.Integer({ minimum: 1, maximum: 1_000_000 }),
    },
    { additionalProperties: false },
  ),
]);
export const codeStatusModel = t.Union([
  t.Literal('available'),
  t.Literal('expired'),
  t.Literal('disabled'),
  t.Literal('redeemed'),
]);
export const codeQueryModel = t.Object({
  limit: t.Optional(t.Integer({ minimum: 1, maximum: 100, default: 20 })),
  offset: t.Optional(t.Integer({ minimum: 0, maximum: 1_000_000, default: 0 })),
  plan: t.Optional(membershipPlanModel),
  status: t.Optional(codeStatusModel),
  batchId: t.Optional(t.String({ format: 'uuid' })),
});
export const createdCodesModel = t.Object({
  data: t.Object({
    batchId: t.String({ format: 'uuid' }),
    codes: t.Array(
      t.Object({
        id: t.String({ format: 'uuid' }),
        code: t.String({
          pattern: codePattern,
          description:
            '完整秘密码仅生成成功时返回，请安全保存；后续无法查询原文。',
        }),
      }),
      { minItems: 1, maxItems: 100 },
    ),
  }),
});
export const codeViewModel = t.Object({
  id: t.String({ format: 'uuid' }),
  batchId: t.String({ format: 'uuid' }),
  codeSuffix: t.String({ pattern: '^[A-F0-9]{4}$' }),
  plan: membershipPlanModel,
  durationDays: t.Nullable(t.Integer({ minimum: 1, maximum: 3650 })),
  giftPoints: t.Nullable(t.Integer({ minimum: 1, maximum: 1_000_000 })),
  expiresAt: nullableDateModel,
  createdAt: t.String({ format: 'date-time' }),
  createdByUserId: t.String(),
  disabledAt: nullableDateModel,
  disableReason: t.Nullable(t.String()),
  redeemedAt: nullableDateModel,
  redeemedByUserId: t.Nullable(t.String()),
  status: codeStatusModel,
});
export const codePageModel = t.Object({
  data: t.Object({
    codes: t.Array(codeViewModel, { maxItems: 100 }),
    total: t.Integer({ minimum: 0 }),
    limit: t.Integer({ minimum: 1, maximum: 100 }),
    offset: t.Integer({ minimum: 0, maximum: 1_000_000 }),
  }),
});
export const disableCodeModel = t.Object(
  {
    disabled: t.Literal(true),
    reason: t.String({ minLength: 1, maxLength: 500 }),
  },
  { additionalProperties: false },
);
export const disabledCodeModel = t.Object({
  data: t.Object({
    id: t.String({ format: 'uuid' }),
    disabled: t.Literal(true),
  }),
});
export const redeemCodeModel = t.Object({
  code: t.String({
    minLength: 1,
    maxLength: 128,
    writeOnly: true,
    description: '完整兑换码只进正文；去首尾空白并转大写后校验，不能放到URL。',
  }),
});
