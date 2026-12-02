import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { DEVICE_TOKEN_PATTERN } from '../../auth/device-policy';
import { errorResponseModel } from '../../libs/error-model';

export const registrationDeviceHeaders = t.Object(
  {
    'x-device-token': t.Optional(
      t.String({
        pattern: DEVICE_TOKEN_PATTERN,
        writeOnly: true,
        description:
          '当前账号在本安装保存的设备凭据；新安装省略，不放进正文或日志。',
      }),
    ),
  },
  { additionalProperties: true },
);

export const registrationEmailModel = t.String({
  minLength: 1,
  maxLength: 254,
  description: '注册邮箱，去除首尾空白并转小写。',
});
export const registrationPasswordModel = t.String({
  minLength: 8,
  maxLength: 128,
  writeOnly: true,
  description: '本次选择的密码；申请阶段不保存，确认阶段才保存。',
});

const rateLimited = withHeaders(
  errorResponseModel(t.Union([t.Literal('RATE_LIMITED')])),
  {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  },
);
const commonResponses = {
  403: errorResponseModel(
    t.Union([t.Literal('EMAIL_DOMAIN_BLOCKED'), t.Literal('FORBIDDEN')]),
  ),
  409: errorResponseModel(t.Union([t.Literal('EMAIL_ALREADY_REGISTERED')])),
  422: errorResponseModel(t.Union([t.Literal('INVALID_REQUEST')])),
  429: rateLimited,
  500: errorResponseModel(t.Union([t.Literal('INTERNAL_SERVER_ERROR')])),
};

export const registrationCodeResponses = {
  ...commonResponses,
  200: t.Object({
    data: t.Object({
      expiresAt: t.String({ format: 'date-time' }),
      resendAfter: t.Literal(60),
    }),
  }),
  400: errorResponseModel(t.Union([t.Literal('INVALID_JSON')])),
  503: errorResponseModel(t.Union([t.Literal('EMAIL_DELIVERY_FAILED')])),
};
export const registrationVerificationResponses = {
  ...commonResponses,
  200: withHeaders(
    t.Object({
      data: t.Object({
        token: t.String({
          minLength: 1,
          description:
            '官方 Bearer 插件产生的签名 token，与响应头 set-auth-token 一致。',
        }),
        user: t.Object({
          id: t.String({ minLength: 1, maxLength: 128 }),
          email: t.String({ format: 'email' }),
          emailVerified: t.Literal(true),
          role: t.Literal('user'),
        }),
      }),
    }),
    {
      'set-auth-token': t.String({ minLength: 1 }),
      'set-device-token': t.String({
        pattern: DEVICE_TOKEN_PATTERN,
        description:
          '事务提交后返回的设备凭据，仅响应头发布，客户端按账号安全保存供重登复用。',
      }),
    },
  ),
  400: errorResponseModel(
    t.Union([
      t.Literal('INVALID_JSON'),
      t.Literal('INVALID_VERIFICATION_CODE'),
    ]),
  ),
  403: errorResponseModel(
    t.Union([
      t.Literal('EMAIL_DOMAIN_BLOCKED'),
      t.Literal('FORBIDDEN'),
      t.Literal('REGISTRATION_ATTEMPTS_EXCEEDED'),
      t.Literal('DEVICE_CREDENTIAL_INVALID'),
    ]),
  ),
  409: errorResponseModel(
    t.Union([
      t.Literal('EMAIL_ALREADY_REGISTERED'),
      t.Literal('DEVICE_LIMIT_REACHED'),
    ]),
  ),
  410: errorResponseModel(t.Union([t.Literal('REGISTRATION_CODE_EXPIRED')])),
};
