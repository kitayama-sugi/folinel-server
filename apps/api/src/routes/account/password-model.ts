import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';

export const passwordChangeBody = t.Object({
  currentPassword: t.String({
    minLength: 1,
    maxLength: 128,
    writeOnly: true,
    description: '当前密码，保留原始字符，不去空白或改变大小写。',
  }),
  newPassword: t.String({
    minLength: 8,
    maxLength: 128,
    writeOnly: true,
    description: '新密码，必须与当前密码不等效；不另加复杂度规则。',
  }),
});

export const passwordChangeResponses = {
  200: t.Object({
    data: t.Object({
      changed: t.Literal(true, {
        description: '新密码、其它会话撤销及成功审计已提交，原 Bearer 不变。',
      }),
    }),
  }),
  400: errorResponseModel(
    t.Union([t.Literal('INVALID_JSON'), t.Literal('INVALID_CURRENT_PASSWORD')]),
  ),
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(
    t.Union([t.Literal('FORBIDDEN'), t.Literal('EMAIL_NOT_VERIFIED')]),
  ),
  409: errorResponseModel(
    t.Union([t.Literal('PASSWORD_UNCHANGED'), t.Literal('PASSWORD_NOT_SET')]),
  ),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  }),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
