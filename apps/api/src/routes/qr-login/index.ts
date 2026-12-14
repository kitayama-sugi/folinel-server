import { Elysia, t } from 'elysia';
import { qrResponse } from './errors';
import {
  qrCreatedResponse,
  qrPollBody,
  qrPolledResponse,
  qrResponses,
  qrReviewBody,
  qrReviewedResponse,
} from './model';
import {
  createQrLogin,
  decideQrLogin,
  pollQrLogin,
  reviewQrLogin,
} from './service';

export const qrLoginRoutes = new Elysia({ name: 'qr-login' })
  .post(
    '/api/v1/auth/qr-login/requests',
    {
      body: t.Object({}, { additionalProperties: false }),
      response: { 200: qrCreatedResponse, ...qrResponses },
      detail: {
        operationId: 'createQrLogin',
        tags: ['扫码登录'],
        description:
          '桌面申请5分钟有效的登录请求。二维码仅编码verificationUri，私有deviceCode留在桌面内存。固定Folinel桌面客户端，不能预指定用户／角色／scope。每进程每分钟30次，清理过期请求，最多1000个有效请求。',
      },
    },
    () => qrResponse(() => createQrLogin()),
  )
  .post(
    '/api/v1/auth/qr-login/poll',
    {
      body: qrPollBody,
      response: { 200: qrPolledResponse, ...qrResponses },
      detail: {
        operationId: 'pollQrLogin',
        tags: ['扫码登录'],
        description:
          '桌面持私有deviceCode每5秒轮询；已知码由库持久限制间隔，额外每进程每分钟600次。批准后重新验证手机授权，原子消费码并创建桌面基础会话，不绑定设备或限制登录台数。提交后才发布Bearer，手机保持登录。失败不泄露凭据；成功重放404，响应丢失需重新扫码。',
      },
    },
    ({ body }) => qrResponse(() => pollQrLogin(body)),
  )
  .post(
    '/api/v1/account/qr-login/review',
    {
      body: qrReviewBody,
      response: { 200: qrReviewedResponse, ...qrResponses },
      detail: {
        operationId: 'reviewQrLogin',
        tags: ['扫码登录'],
        security: [{ bearerAuth: [] }],
        description:
          '已登录手机以原有效Bearer查看二维码请求；首次查看绑定当前账号。返回待授权客户端和过期时间，其他账号不能接管。扫码后必须展示核对与确认界面，不能自动批准；手机操作每用户每分钟30次。',
      },
    },
    ({ body, request }) =>
      qrResponse(() =>
        reviewQrLogin({
          ...body,
          authorization: request.headers.get('authorization') ?? '',
        }),
      ),
  )
  .post(
    '/api/v1/account/qr-login/approve',
    {
      body: qrReviewBody,
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('approved') }) }),
        ...qrResponses,
      },
      detail: {
        operationId: 'approveQrLogin',
        tags: ['扫码登录'],
        security: [{ bearerAuth: [] }],
        description:
          '手机用户明确确认后调用；须先查看并绑定同账号，记录当前批准会话，批准与审计同事务。桌面领取时复核手机会话和账号状态。',
      },
    },
    ({ body, request }) =>
      qrResponse(() =>
        decideQrLogin({
          ...body,
          authorization: request.headers.get('authorization') ?? '',
          approve: true,
        }),
      ),
  )
  .post(
    '/api/v1/account/qr-login/deny',
    {
      body: qrReviewBody,
      response: {
        200: t.Object({ data: t.Object({ status: t.Literal('denied') }) }),
        ...qrResponses,
      },
      detail: {
        operationId: 'denyQrLogin',
        tags: ['扫码登录'],
        security: [{ bearerAuth: [] }],
        description:
          '手机拒绝已查看且属于当前账号的待处理请求；拒绝与审计同事务，桌面不能领取会话。',
      },
    },
    ({ body, request }) =>
      qrResponse(() =>
        decideQrLogin({
          ...body,
          authorization: request.headers.get('authorization') ?? '',
          approve: false,
        }),
      ),
  );
