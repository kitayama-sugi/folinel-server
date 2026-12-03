import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { DEVICE_TOKEN_PATTERN } from '../../auth/device-policy';
import { errorResponseModel } from '../../libs/error-model';
import { QR_DEVICE_CODE_PATTERN, QR_USER_CODE_PATTERN } from './service';

const userCode = t.String({ pattern: QR_USER_CODE_PATTERN, writeOnly: true });
export const qrReviewBody = t.Object(
  { userCode },
  { additionalProperties: false },
);
export const qrPollBody = t.Object(
  {
    deviceCode: t.String({ pattern: QR_DEVICE_CODE_PATTERN, writeOnly: true }),
  },
  { additionalProperties: false },
);
export const qrPollHeaders = t.Object({
  'x-device-token': t.Optional(
    t.String({ pattern: DEVICE_TOKEN_PATTERN, writeOnly: true }),
  ),
});
export const qrResponses = {
  400: errorResponseModel(t.Literal('INVALID_JSON')),
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(
    t.UnionEnum([
      'FORBIDDEN',
      'EMAIL_NOT_VERIFIED',
      'QR_LOGIN_CLAIMED',
      'QR_LOGIN_DENIED',
      'QR_LOGIN_APPROVAL_INVALID',
      'DEVICE_CREDENTIAL_INVALID',
    ]),
  ),
  404: errorResponseModel(t.Literal('QR_LOGIN_INVALID')),
  409: errorResponseModel(
    t.UnionEnum(['QR_LOGIN_PROCESSED', 'DEVICE_LIMIT_REACHED']),
  ),
  410: errorResponseModel(t.Literal('QR_LOGIN_EXPIRED')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  }),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
export const qrCreatedResponse = t.Object({
  data: t.Object({
    deviceCode: t.String({
      pattern: QR_DEVICE_CODE_PATTERN,
      description: '仅发起桌面持有的秘密，不能放入二维码、URL或日志。',
    }),
    userCode: t.String({ pattern: QR_USER_CODE_PATTERN }),
    verificationUri: t.String({
      description: '固定 folinel://login/qr 深链接，二维码只含 user_code。',
    }),
    expiresAt: t.String({ format: 'date-time' }),
    expiresIn: t.Literal(300),
    interval: t.Literal(5),
  }),
});
export const qrReviewedResponse = t.Object({
  data: t.Object({
    userCode: t.String({ pattern: QR_USER_CODE_PATTERN }),
    clientName: t.Literal('Folinel 桌面端'),
    status: t.UnionEnum(['pending', 'approved', 'denied']),
    expiresAt: t.String({ format: 'date-time' }),
  }),
});
export const qrPolledResponse = withHeaders(
  t.Object({
    data: t.Union([
      t.Object({ status: t.Literal('pending'), interval: t.Literal(5) }),
      t.Object({
        status: t.Literal('authorized'),
        token: t.String(),
        expiresIn: t.Integer({ minimum: 1 }),
      }),
    ]),
  }),
  {
    'set-device-token': t.Optional(
      t.String({
        pattern: DEVICE_TOKEN_PATTERN,
        description:
          '仅 authorized 且事务已提交时返回；保存为该账号桌面安装凭据。',
      }),
    ),
  },
);
