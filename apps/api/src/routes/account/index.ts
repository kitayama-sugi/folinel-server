import { withHeaders } from '@elysia/openapi';
import { Elysia, t } from 'elysia';
import { confirmEmailChange } from '../../auth/email-change-confirm';
import { requestEmailChange } from '../../auth/email-change-request';
import { errorResponseModel } from '../../libs/error-model';
import { libraryRoutes } from '../library';
import { libraryFolderRoutes } from '../library-folders';
import { accountMembershipRoutes } from '../memberships';
import { accountRedemptionRoutes } from '../redemption-codes';
import { accountSyncNotificationRoutes } from '../sync-notifications';
import { accountDeviceRoutes } from './devices';
import { passwordRoutes } from './password';
import { accountSessionRoutes } from './sessions';

export const accountRoutes = new Elysia({ prefix: '/api/v1/account' })
  .use(libraryFolderRoutes)
  .use(libraryRoutes)
  .use(passwordRoutes)
  .use(accountSessionRoutes)
  .use(accountDeviceRoutes)
  .use(accountMembershipRoutes)
  .use(accountRedemptionRoutes)
  .use(accountSyncNotificationRoutes)
  .post(
    '/email-change/request',
    {
      body: t.Object({
        newEmail: t.String({
          minLength: 1,
          maxLength: 254,
          description:
            '新的标准邮箱；去除首尾空白并转小写，仅申请当前账号的邮箱变更。',
        }),
      }),
      beforeHandle: ({ request, set, status }) => {
        set.headers['cache-control'] = 'no-store';
        const authorization = request.headers.get('authorization');
        if (!authorization || !/^Bearer \S+$/i.test(authorization)) {
          return status(401, {
            error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
          });
        }
      },
      response: {
        200: t.Object({
          data: t.Object({
            newEmail: t.String({
              format: 'email',
              description: '规范化后接受验证码的新邮箱，尚未替换原邮箱。',
            }),
            expiresAt: t.String({
              format: 'date-time',
              description: '验证码最晚有效时间，有效期最多 10 分钟。',
            }),
          }),
        }),
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        401: errorResponseModel(t.Literal('UNAUTHORIZED')),
        403: errorResponseModel(
          t.Union([
            t.Literal('FORBIDDEN'),
            t.Literal('EMAIL_NOT_VERIFIED'),
            t.Literal('SESSION_NOT_FRESH'),
            t.Literal('EMAIL_DOMAIN_BLOCKED'),
          ]),
        ),
        409: errorResponseModel(
          t.Union([
            t.Literal('EMAIL_UNCHANGED'),
            t.Literal('EMAIL_ALREADY_USED'),
          ]),
        ),
        422: errorResponseModel(t.Literal('INVALID_REQUEST')),
        429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
          'Retry-After': t.String({
            pattern: '^[1-9][0-9]*$',
            description: '距可重试时间的整数秒数。',
          }),
        }),
        503: errorResponseModel(t.Literal('EMAIL_DELIVERY_FAILED')),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'requestEmailChange',
        summary: 'POST /api/v1/account/email-change/request',
        description:
          '已验证、未停用且最近 15 分钟内登录的账号申请更换自己的邮箱。检查新邮箱域名与占用，显式等待 SMTP，原邮箱和会话保持不变；哈希 OTP、发送间隔与审计同事务提交，不生成客户端申请 ID。成功发码阶段至少相隔 60 秒，SMTP 耗时包含在间隔内；同进程每用户 60 秒最多 3 次申请尝试。之后提交新邮箱和验证码确认，原生绕过路由保持关闭。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ body, request, set, status }) => {
      const result = await requestEmailChange({
        authorization: request.headers.get('authorization') ?? '',
        newEmail: body.newEmail,
      });
      switch (result.status) {
        case 'requested':
          return { data: result.data };
        case 'unauthorized':
          return status(401, {
            error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
          });
        case 'forbidden':
          return status(403, {
            error: { code: 'FORBIDDEN', message: '当前账号不能申请更换邮箱。' },
          });
        case 'unverified':
          return status(403, {
            error: {
              code: 'EMAIL_NOT_VERIFIED',
              message: '请先验证当前邮箱。',
            },
          });
        case 'stale':
          return status(403, {
            error: {
              code: 'SESSION_NOT_FRESH',
              message: '请重新登录后再申请更换邮箱。',
            },
          });
        case 'blocked':
          return status(403, {
            error: {
              code: 'EMAIL_DOMAIN_BLOCKED',
              message: '此邮箱域名暂不支持更换，请使用其他邮箱。',
            },
          });
        case 'unchanged':
          return status(409, {
            error: {
              code: 'EMAIL_UNCHANGED',
              message: '新邮箱与当前邮箱相同。',
            },
          });
        case 'occupied':
          return status(409, {
            error: {
              code: 'EMAIL_ALREADY_USED',
              message: '此邮箱已被使用，请选择其他邮箱。',
            },
          });
        case 'invalid':
          return status(422, {
            error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
          });
        case 'limited':
          set.headers['retry-after'] = String(result.retryAfter ?? 1);
          return status(429, {
            error: {
              code: 'RATE_LIMITED',
              message: '请求过于频繁，请稍后重试。',
            },
          });
        case 'delivery_failed':
          return status(503, {
            error: {
              code: 'EMAIL_DELIVERY_FAILED',
              message: '验证码邮件发送失败，请稍后重试。',
            },
          });
      }
    },
  )
  .post(
    '/email-change/confirm',
    {
      body: t.Object({
        newEmail: t.String({
          minLength: 1,
          maxLength: 254,
          description: '收到验证码的新邮箱；去除首尾空白并转小写。',
        }),
        otp: t.String({
          pattern: '^[0-9]{6}$',
          minLength: 6,
          maxLength: 6,
          description: '新邮箱收到的六位数字验证码，使用字符串并保留前导零。',
        }),
      }),
      beforeHandle: ({ request, set, status }) => {
        set.headers['cache-control'] = 'no-store';
        if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? '')) {
          return status(401, {
            error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
          });
        }
      },
      response: {
        200: t.Object({
          data: t.Object({
            id: t.String({
              minLength: 1,
              maxLength: 128,
              description: '变更后保持不变的内部用户 ID。',
            }),
            email: t.String({
              format: 'email',
              description: '已经验证并替换成功的新邮箱。',
            }),
            emailVerified: t.Literal(true, {
              description: '新邮箱已经通过验证码验证。',
            }),
          }),
        }),
        400: errorResponseModel(
          t.Union([
            t.Literal('INVALID_JSON'),
            t.Literal('INVALID_VERIFICATION_CODE'),
          ]),
        ),
        401: errorResponseModel(t.Literal('UNAUTHORIZED')),
        403: errorResponseModel(
          t.Union([
            t.Literal('FORBIDDEN'),
            t.Literal('EMAIL_NOT_VERIFIED'),
            t.Literal('SESSION_NOT_FRESH'),
            t.Literal('EMAIL_DOMAIN_BLOCKED'),
            t.Literal('EMAIL_CHANGE_ATTEMPTS_EXCEEDED'),
          ]),
        ),
        409: errorResponseModel(
          t.Union([
            t.Literal('EMAIL_UNCHANGED'),
            t.Literal('EMAIL_ALREADY_USED'),
          ]),
        ),
        410: errorResponseModel(t.Literal('EMAIL_CHANGE_CODE_EXPIRED')),
        422: errorResponseModel(t.Literal('INVALID_REQUEST')),
        429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
          'Retry-After': t.String({
            pattern: '^[1-9][0-9]*$',
            description: '距确认尝试可重试时间的整数秒数。',
          }),
        }),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
      detail: {
        operationId: 'confirmEmailChange',
        summary: 'POST /api/v1/account/email-change/confirm',
        description:
          '以最近 15 分钟内登录的 Bearer、新邮箱和六位 OTP 确认自己的邮箱变更，不使用申请 ID 或终态。库按当前内部用户 ID、目标邮箱和用途关联验证码；不同目标的未过期验证码可以各自有效，不能跨目标或账号混用。重新检查规则与占用，成功时邮箱、OTP 消费、其他会话撤销和审计原子提交，只保留当前会话，内部 ID、角色及密码不变。第五次错误保存官方计数并拒绝继续验证；同进程每用户每 60 秒最多 10 次确认尝试。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ body, request, set, status }) => {
      const result = await confirmEmailChange({
        authorization: request.headers.get('authorization') ?? '',
        newEmail: body.newEmail,
        otp: body.otp,
      });
      switch (result.status) {
        case 'changed':
          return { data: result.data };
        case 'unauthorized':
          return status(401, {
            error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
          });
        case 'forbidden':
          return status(403, {
            error: { code: 'FORBIDDEN', message: '当前账号不能确认更换邮箱。' },
          });
        case 'unverified':
          return status(403, {
            error: {
              code: 'EMAIL_NOT_VERIFIED',
              message: '请先验证当前邮箱。',
            },
          });
        case 'stale':
          return status(403, {
            error: {
              code: 'SESSION_NOT_FRESH',
              message: '请重新登录后再确认更换邮箱。',
            },
          });
        case 'expired':
          return status(410, {
            error: {
              code: 'EMAIL_CHANGE_CODE_EXPIRED',
              message: '验证码已过期，请重新申请。',
            },
          });
        case 'unchanged':
          return status(409, {
            error: {
              code: 'EMAIL_UNCHANGED',
              message: '新邮箱与当前邮箱相同。',
            },
          });
        case 'exhausted':
          return status(403, {
            error: {
              code: 'EMAIL_CHANGE_ATTEMPTS_EXCEEDED',
              message: '验证码错误次数已耗尽，请重新申请。',
            },
          });
        case 'blocked':
          return status(403, {
            error: {
              code: 'EMAIL_DOMAIN_BLOCKED',
              message: '此邮箱域名暂不支持更换，请使用其他邮箱。',
            },
          });
        case 'occupied':
          return status(409, {
            error: {
              code: 'EMAIL_ALREADY_USED',
              message: '此邮箱已被使用，请选择其他邮箱。',
            },
          });
        case 'invalid_code':
          return status(400, {
            error: {
              code: 'INVALID_VERIFICATION_CODE',
              message: '验证码错误，请重新输入。',
            },
          });
        case 'invalid':
          return status(422, {
            error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
          });
        case 'limited':
          set.headers['retry-after'] = String(result.retryAfter ?? 1);
          return status(429, {
            error: {
              code: 'RATE_LIMITED',
              message: '请求过于频繁，请稍后重试。',
            },
          });
      }
    },
  );
