import { withHeaders } from '@elysia/openapi';
import { Elysia, t } from 'elysia';
import { db } from '../../db/sqlite/runtime';
import { errorResponseModel } from '../../libs/error-model';
import { qrErrors, qrKnownError } from '../qr-login/errors';
import { qrPollBody, qrPolledResponse, qrReviewBody } from '../qr-login/model';
import {
  createQrLogin,
  decideQrLogin,
  extensionClientId,
  pollQrLogin,
  QR_DEVICE_CODE_PATTERN,
  QR_USER_CODE_PATTERN,
  reviewQrLogin,
} from '../qr-login/service';

// 只复用官方授权的存储与事务；扩展入口不接受客户端 ID、账号或回调地址。
const errors = {
  ...qrErrors,
  QR_LOGIN_INVALID: [404, '授权请求不存在，请在插件中重新发起登录。'],
  QR_LOGIN_EXPIRED: [410, '授权请求已过期，请在插件中重新发起登录。'],
  QR_LOGIN_CLAIMED: [403, '该请求已由其他账号查看，请重新发起登录。'],
  QR_LOGIN_DENIED: [403, '已拒绝此次插件登录。'],
  QR_LOGIN_APPROVAL_INVALID: [403, '官网授权已失效，请重新发起登录。'],
  QR_LOGIN_PROCESSED: [409, '请先查看授权请求；已处理的请求不能再次确认。'],
} as const;
const code = (value: string) => value.replace(/^QR_LOGIN_/, 'EXTENSION_LOGIN_');
async function response<T>(operation: () => Promise<{ data: T }>) {
  const headers = {
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  };
  try {
    return Response.json(await operation(), { headers });
  } catch (error) {
    const known = qrKnownError(error);
    if (!known) throw error;
    const [status, message] = errors[known.code];
    return Response.json(
      { error: { code: code(known.code), message } },
      {
        status,
        headers: {
          ...headers,
          ...(known.retryAfter
            ? { 'retry-after': String(known.retryAfter) }
            : {}),
        },
      },
    );
  }
}
const responses = {
  400: errorResponseModel(t.Literal('INVALID_JSON')),
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(
    t.UnionEnum([
      'FORBIDDEN',
      'EMAIL_NOT_VERIFIED',
      'EXTENSION_LOGIN_CLAIMED',
      'EXTENSION_LOGIN_DENIED',
      'EXTENSION_LOGIN_APPROVAL_INVALID',
    ]),
  ),
  404: errorResponseModel(t.Literal('EXTENSION_LOGIN_INVALID')),
  409: errorResponseModel(t.Literal('EXTENSION_LOGIN_PROCESSED')),
  410: errorResponseModel(t.Literal('EXTENSION_LOGIN_EXPIRED')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
    'Retry-After': t.String({ pattern: '^[1-9][0-9]*$' }),
  }),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
const created = t.Object({
  data: t.Object({
    deviceCode: t.String({
      pattern: QR_DEVICE_CODE_PATTERN,
      description: '仅插件持有的私有领取码，不能放入 URL、网页或日志。',
    }),
    userCode: t.String({ pattern: QR_USER_CODE_PATTERN }),
    verificationUri: t.String({
      description: '固定官网授权页，仅携带公开 user_code，不接受自定义回调。',
    }),
    expiresAt: t.String({ format: 'date-time' }),
    expiresIn: t.Literal(300),
    interval: t.Literal(5),
  }),
});
const reviewed = t.Object({
  data: t.Object({
    userCode: t.String({ pattern: QR_USER_CODE_PATTERN }),
    clientName: t.Literal('Lateron 浏览器扩展'),
    status: t.UnionEnum(['pending', 'approved', 'denied']),
    expiresAt: t.String({ format: 'date-time' }),
  }),
});
const detail = { tags: ['插件官网授权'] };
const accountDetail = { ...detail, security: [{ bearerAuth: [] }] };
export const extensionLoginRoutes = new Elysia({ name: 'extension-login' })
  .post(
    '/api/v1/auth/extension-login/requests',
    {
      body: t.Object({}, { additionalProperties: false }),
      response: { 200: created, ...responses },
      detail: {
        ...detail,
        operationId: 'createExtensionLogin',
        description:
          '插件创建5分钟有效的官网授权请求，私有领取码只保留在插件中。复用授权创建限流与最多1000条有效请求上限；不接受客户端ID、账号、角色、scope或回调地址。',
      },
    },
    () => response(() => createQrLogin(db, extensionClientId)),
  )
  .post(
    '/api/v1/auth/extension-login/poll',
    {
      body: qrPollBody,
      response: { 200: qrPolledResponse, ...responses },
      detail: {
        ...detail,
        operationId: 'pollExtensionLogin',
        description:
          '插件持私有码每5秒领取。官网明确批准后复核批准会话与账号状态，同事务消费请求并创建独立基础会话，提交后才返回Bearer。重放404；响应丢失需重新发起。',
      },
    },
    ({ body }) => response(() => pollQrLogin(body, db, extensionClientId)),
  )
  .post(
    '/api/v1/account/extension-login/review',
    {
      body: qrReviewBody,
      response: { 200: reviewed, ...responses },
      detail: {
        ...accountDetail,
        operationId: 'reviewExtensionLogin',
        description:
          '官网以有效本人Bearer查看请求，首次查看绑定当前账号。返回服务端确认的插件名称、状态与过期时间；不能自动批准或由其他账号接管。',
      },
    },
    ({ body, request }) =>
      response(() =>
        reviewQrLogin(
          {
            ...body,
            authorization: request.headers.get('authorization') ?? '',
          },
          db,
          extensionClientId,
        ),
      ),
  )
  .post(
    '/api/v1/account/extension-login/approve',
    {
      body: qrReviewBody,
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('approved') }) }),
        ...responses,
      },
      detail: {
        ...accountDetail,
        operationId: 'approveExtensionLogin',
        description:
          '用户在官网明确允许后调用。必须先查看并绑定本人账号，批准会话与审计同事务；不返回官网或插件token。',
      },
    },
    ({ body, request }) =>
      response(() =>
        decideQrLogin(
          {
            ...body,
            authorization: request.headers.get('authorization') ?? '',
            approve: true,
          },
          db,
          extensionClientId,
        ),
      ),
  )
  .post(
    '/api/v1/account/extension-login/deny',
    {
      body: qrReviewBody,
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('denied') }) }),
        ...responses,
      },
      detail: {
        ...accountDetail,
        operationId: 'denyExtensionLogin',
        description: '官网明确拒绝已查看且属于本人的请求，插件不能领取会话。',
      },
    },
    ({ body, request }) =>
      response(() =>
        decideQrLogin(
          {
            ...body,
            authorization: request.headers.get('authorization') ?? '',
            approve: false,
          },
          db,
          extensionClientId,
        ),
      ),
  );
