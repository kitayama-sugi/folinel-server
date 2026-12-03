import { Elysia, t } from 'elysia';
import { FREE_DEVICE_LIMIT } from '../../auth/device-policy';
import type {
  RegistrationFailure,
  RegistrationService,
} from '../../auth/registration-workflow';
import { publicErrorResponse } from '../../plugins/error-response';
import {
  registrationCodeResponses,
  registrationDeviceHeaders,
  registrationEmailModel,
  registrationPasswordModel,
  registrationVerificationResponses,
} from './model';

const failures = {
  invalid: [422, 'INVALID_REQUEST', '请求参数无效。'],
  blocked: [
    403,
    'EMAIL_DOMAIN_BLOCKED',
    '此邮箱域名暂不支持注册，请使用其他邮箱。',
  ],
  forbidden: [403, 'FORBIDDEN', '当前账号不能通过注册完成验证。'],
  already_registered: [
    409,
    'EMAIL_ALREADY_REGISTERED',
    '此邮箱已注册，请使用登录入口。',
  ],
  invalid_code: [
    400,
    'INVALID_VERIFICATION_CODE',
    '验证码无效，请重新获取或检查输入。',
  ],
  exhausted: [
    403,
    'REGISTRATION_ATTEMPTS_EXCEEDED',
    '验证码错误次数已耗尽，请重新获取。',
  ],
  expired: [410, 'REGISTRATION_CODE_EXPIRED', '验证码已过期，请重新获取。'],
  limited: [429, 'RATE_LIMITED', '请求过于频繁，请稍后重试。'],
  delivery_failed: [
    503,
    'EMAIL_DELIVERY_FAILED',
    '验证码邮件发送失败，请稍后重试。',
  ],
  device_credential: [
    403,
    'DEVICE_CREDENTIAL_INVALID',
    '设备凭据无效，请检查当前账号的设备凭据。',
  ],
  device_limit: [
    409,
    'DEVICE_LIMIT_REACHED',
    `当前账号最多同时登录 ${FREE_DEVICE_LIMIT} 台设备，请先退出已有设备。`,
  ],
} as const;

function failureResponse(result: RegistrationFailure) {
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
export function createRegistrationRoutes(service: RegistrationService) {
  async function sendCode(email: string) {
    const result = await service.requestRegistrationCode({ email });
    return result.status === 'sent'
      ? Response.json(
          { data: result.data },
          { headers: { 'cache-control': 'no-store' } },
        )
      : failureResponse(result);
  }

  return new Elysia({ prefix: '/api/v1/auth' })
    .onError(({ error }) => publicErrorResponse(error))
    .post(
      '/register',
      {
        body: t.Object({
          email: registrationEmailModel,
          password: registrationPasswordModel,
        }),
        response: registrationCodeResponses,
        detail: {
          operationId: 'registerWithEmail',
          summary: 'POST /api/v1/auth/register',
          description:
            '邮箱和密码只用于客户端初始输入；申请阶段校验后丢弃密码，只生成官方 OTP 并显式等待 SMTP，不创建用户、保存密码或建立会话，不使用流程 ID。成功返回期限和重发间隔，确认时客户端提交暂存在内存的密码。禁用域名及已验证账号均拒绝此注册入口。',
          tags: ['认证'],
        },
      },
      ({ body }) => sendCode(body.email),
    )
    .post(
      '/resend',
      {
        body: t.Object({ email: registrationEmailModel }),
        response: registrationCodeResponses,
        detail: {
          operationId: 'resendRegistrationCode',
          summary: 'POST /api/v1/auth/resend',
          description:
            '只重发注册用途的 OTP，与注册申请复用邮箱资格、域名、60 秒发送间隔和 SMTP 等待；不保存密码或建立会话。同邮箱旧码由官方 hook 轮换，失败恢复旧记录。',
          tags: ['认证'],
        },
      },
      ({ body }) => sendCode(body.email),
    )
    .post(
      '/verify-registration',
      {
        headers: registrationDeviceHeaders,
        body: t.Object({
          email: registrationEmailModel,
          otp: t.String({ pattern: '^[0-9]{6}$', minLength: 6, maxLength: 6 }),
          password: registrationPasswordModel,
        }),
        response: registrationVerificationResponses,
        detail: {
          operationId: 'verifyRegistration',
          summary: 'POST /api/v1/auth/verify-registration',
          tags: ['认证'],
          description:
            '提交邮箱、六位 OTP 和客户端暂存的初始密码，不使用流程 ID。验证成功后才复用库创建／验证账号、清除旧不可信登录方式并设置本次密码；OTP、密码、设备关联、会话和审计同事务提交后返回 Bearer，直接进入应用。新安装省略 X-Device-Token，成功仅在 Set-Device-Token 头发布设备凭据；带现有凭据时验证其账号归属。免费最多 2 台，有效 Pro 不限，已验证账号不可通过此入口覆盖密码，失败不发布任何凭据。',
        },
      },
      async ({ body, request }) => {
        const deviceToken = request.headers.get('x-device-token');
        const result = await service.verifyRegistration({
          email: body.email,
          otp: body.otp,
          password: body.password,
          ...(deviceToken === null ? {} : { deviceToken }),
        });
        if (result.status !== 'registered') return failureResponse(result);
        return Response.json(
          { data: result.data },
          {
            headers: {
              'cache-control': 'no-store',
              'set-auth-token': result.data.token,
              'set-device-token': result.deviceToken,
              'access-control-expose-headers':
                'set-auth-token, set-device-token',
            },
          },
        );
      },
    );
}
