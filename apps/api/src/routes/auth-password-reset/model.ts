import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';

export const passwordResetRequestResponses = {
  200: t.Object({
    data: t.Object({
      expiresAt: t.String({
        format: 'date-time',
        description: '验证码保守的有效期截止时间；不代表密码已重置。',
      }),
      resendAfter: t.Literal(60, {
        description: '客户端保守等待的秒数；同一入口用于重发。',
      }),
    }),
  }),
  400: errorResponseModel(t.Union([t.Literal('INVALID_JSON')])),
  403: errorResponseModel(
    t.Union([t.Literal('EMAIL_NOT_VERIFIED'), t.Literal('USER_BANNED')]),
  ),
  404: errorResponseModel(t.Union([t.Literal('EMAIL_NOT_REGISTERED')])),
  422: errorResponseModel(t.Union([t.Literal('INVALID_REQUEST')])),
  429: withHeaders(errorResponseModel(t.Union([t.Literal('RATE_LIMITED')])), {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  }),
  500: errorResponseModel(t.Union([t.Literal('INTERNAL_SERVER_ERROR')])),
  503: errorResponseModel(t.Union([t.Literal('EMAIL_DELIVERY_FAILED')])),
};

export const passwordResetConfirmResponses = {
  200: t.Object({ data: t.Object({ reset: t.Literal(true) }) }),
  400: errorResponseModel(
    t.Union([
      t.Literal('INVALID_JSON'),
      t.Literal('INVALID_VERIFICATION_CODE'),
    ]),
  ),
  403: errorResponseModel(
    t.Union([
      t.Literal('EMAIL_NOT_VERIFIED'),
      t.Literal('USER_BANNED'),
      t.Literal('PASSWORD_RESET_ATTEMPTS_EXCEEDED'),
    ]),
  ),
  404: errorResponseModel(t.Union([t.Literal('EMAIL_NOT_REGISTERED')])),
  409: errorResponseModel(
    t.Union([t.Literal('PASSWORD_UNCHANGED'), t.Literal('PASSWORD_NOT_SET')]),
  ),
  410: errorResponseModel(t.Union([t.Literal('PASSWORD_RESET_CODE_EXPIRED')])),
  422: errorResponseModel(t.Union([t.Literal('INVALID_REQUEST')])),
  429: withHeaders(errorResponseModel(t.Union([t.Literal('RATE_LIMITED')])), {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  }),
  500: errorResponseModel(t.Union([t.Literal('INTERNAL_SERVER_ERROR')])),
};
