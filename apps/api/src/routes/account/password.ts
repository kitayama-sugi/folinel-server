import { Elysia } from 'elysia';
import {
  changeOwnPassword,
  type PasswordChangeFailure,
} from '../../auth/password-change';
import { passwordChangeBody, passwordChangeResponses } from './password-model';

const failures = {
  invalid: [422, 'INVALID_REQUEST', '请求参数无效。'],
  unauthorized: [401, 'UNAUTHORIZED', '请先登录账号。'],
  forbidden: [403, 'FORBIDDEN', '当前账号不能修改密码。'],
  unverified: [403, 'EMAIL_NOT_VERIFIED', '请先验证当前邮箱。'],
  invalid_password: [400, 'INVALID_CURRENT_PASSWORD', '当前密码不正确。'],
  unchanged: [409, 'PASSWORD_UNCHANGED', '新密码不能与当前密码相同。'],
  not_set: [409, 'PASSWORD_NOT_SET', '当前账号没有可修改的密码。'],
  limited: [429, 'RATE_LIMITED', '请求过于频繁，请稍后重试。'],
} as const;
function failureResponse(result: PasswordChangeFailure) {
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
export const passwordRoutes = new Elysia().patch(
  '/password',
  {
    body: passwordChangeBody,
    response: passwordChangeResponses,
    beforeHandle: ({ request, set, status }) => {
      set.headers['cache-control'] = 'no-store';
      if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
        return status(401, {
          error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
        });
    },
    detail: {
      operationId: 'changeOwnPassword',
      summary: 'PATCH /api/v1/account/password',
      tags: ['账户'],
      security: [{ bearerAuth: [] }],
      description:
        '三角色已验证、未停用且非代登录的账号验证当前密码后修改自己的密码，不要求近期登录或邮件验证码。新密码、其它会话撤销和成功审计同事务，成功保留当前原 Bearer，不返回 Cookie、新 token 或账号资料；已有禁用邮箱域名不拦截。每用户每进程 60 秒最多 5 次符合资格且格式有效的尝试；客户端用户 ID、角色和撤销选项不能决定目标或策略。',
    },
  },
  async ({ body, request }) => {
    const result = await changeOwnPassword({
      authorization: request.headers.get('authorization') ?? '',
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    });
    return result.status === 'changed'
      ? Response.json(
          { data: result.data },
          { headers: { 'cache-control': 'no-store' } },
        )
      : failureResponse(result);
  },
);
