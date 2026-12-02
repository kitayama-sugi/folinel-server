import { Elysia, t } from 'elysia';
import {
  type PasswordResetRequestFailure,
  requestPasswordResetCode,
} from '../../auth/password-reset';
import {
  confirmPasswordReset,
  type PasswordResetConfirmFailure,
} from '../../auth/password-reset-confirm';
import {
  passwordResetConfirmResponses,
  passwordResetRequestResponses,
} from './model';

const failures = {
  invalid: [422, 'INVALID_REQUEST', '请求参数无效。'],
  missing: [404, 'EMAIL_NOT_REGISTERED', '此邮箱尚未注册。'],
  unverified: [403, 'EMAIL_NOT_VERIFIED', '请先完成邮箱注册验证。'],
  banned: [403, 'USER_BANNED', '当前账号已停用，暂不能找回密码。'],
  limited: [429, 'RATE_LIMITED', '请求过于频繁，请稍后重试。'],
  delivery_failed: [
    503,
    'EMAIL_DELIVERY_FAILED',
    '验证码邮件发送失败，请稍后重试。',
  ],
  invalid_code: [
    400,
    'INVALID_VERIFICATION_CODE',
    '验证码无效，请重新获取或检查输入。',
  ],
  expired: [410, 'PASSWORD_RESET_CODE_EXPIRED', '验证码已过期，请重新获取。'],
  exhausted: [
    403,
    'PASSWORD_RESET_ATTEMPTS_EXCEEDED',
    '验证码错误次数已耗尽，请重新获取。',
  ],
  unchanged: [409, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同。'],
  not_set: [409, 'PASSWORD_NOT_SET', '当前账号尚未设置密码。'],
} as const;
function failureResponse(
  result: PasswordResetRequestFailure | PasswordResetConfirmFailure,
) {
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

export const passwordResetRoutes = new Elysia({
  prefix: '/api/v1/auth/password-reset',
})
  .post(
    '/request',
    {
      body: t.Object({
        email: t.String({
          minLength: 1,
          maxLength: 254,
          description:
            '已有账号的邮箱；去首尾空白并转小写，必须已验证且未停用。',
        }),
      }),
      response: passwordResetRequestResponses,
      detail: {
        operationId: 'requestPasswordResetCode',
        summary: 'POST /api/v1/auth/password-reset/request',
        tags: ['认证'],
        security: [],
        description:
          '无需登录，只申请找回密码验证码。三角色已有账号均需已验证且未停用，已有禁用域名不拦截；不存在明确 404，未验证／停用明确 403，会公开账号状态。复用官方 OTP 并显式等待 SMTP，成功提交后返回期限和保守的 60 秒重发间隔；每邮箱每进程 60 秒最多 3 次格式有效尝试，成功发码另有数据库 60 秒间隔，包含 SMTP 耗时。不修改账号或密码，不建立会话，不使用流程 ID。投递失败回滚；SMTP 接受与数据库提交不是分布式事务。成功发码后使用独立确认接口重置密码。',
      },
    },
    async ({ body }) => {
      const result = await requestPasswordResetCode({ email: body.email });
      return result.status === 'sent'
        ? Response.json(
            { data: result.data },
            { headers: { 'cache-control': 'no-store' } },
          )
        : failureResponse(result);
    },
  )
  .post(
    '/confirm',
    {
      body: t.Object({
        email: t.String({
          minLength: 1,
          maxLength: 254,
          description: '已有、已验证且未停用的账号邮箱；去首尾空白并转小写。',
        }),
        otp: t.String({
          pattern: '^[0-9]{6}$',
          minLength: 6,
          maxLength: 6,
          writeOnly: true,
          description: '申请入口发送的找回用途六位验证码；错五次须重新申请。',
        }),
        password: t.String({
          minLength: 8,
          maxLength: 128,
          writeOnly: true,
          description:
            '新密码，不 trim 或改大小写；不能与当前密码按库规则等效。',
        }),
      }),
      response: passwordResetConfirmResponses,
      detail: {
        operationId: 'confirmPasswordReset',
        summary: 'POST /api/v1/auth/password-reset/confirm',
        tags: ['认证'],
        security: [],
        description:
          '无需登录，提交邮箱、找回用途 OTP 和新密码，不使用流程 ID 或客户端目标／角色／撤销选项。三角色确认时重新检查已验证且未停用，已有禁用域名不拦截；明确 404／403，会公开账号状态。每邮箱每进程 60 秒最多 10 次格式有效确认，OTP 五次错误持久耗尽；原密码等效只在有效码后拒绝，事务回滚并可用同码提交不同密码。密码、OTP 最终消费、全部旧会话撤销和成功审计同事务提交；不自动登录、不返回 Cookie 或 token，之后使用新密码重新登录。不改变用户资料／角色／验证／停用状态，不清除申请发送间隔；提交确认断线仍可能结果不确定。',
      },
    },
    async ({ body }) => {
      const result = await confirmPasswordReset({
        email: body.email,
        otp: body.otp,
        password: body.password,
      });
      return result.status === 'reset'
        ? Response.json(
            { data: result.data },
            { headers: { 'cache-control': 'no-store' } },
          )
        : failureResponse(result);
    },
  );
