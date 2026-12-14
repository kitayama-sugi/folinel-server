import { AccessRejected } from '../../auth/management-policy';

export const qrErrors = {
  INVALID_REQUEST: [422, '请求参数无效。'],
  UNAUTHORIZED: [401, '当前会话已失效，请重新登录。'],
  FORBIDDEN: [403, '当前账号不能授权登录。'],
  EMAIL_NOT_VERIFIED: [403, '请先完成邮箱验证。'],
  QR_LOGIN_INVALID: [404, '登录请求不存在，请刷新桌面二维码。'],
  QR_LOGIN_EXPIRED: [410, '二维码已过期，请刷新桌面二维码。'],
  QR_LOGIN_CLAIMED: [403, '该登录请求已由其他账号查看，请刷新二维码。'],
  QR_LOGIN_DENIED: [403, '已取消此次桌面登录。'],
  QR_LOGIN_APPROVAL_INVALID: [403, '手机授权已失效，请重新扫码。'],
  QR_LOGIN_PROCESSED: [409, '请先查看登录请求；已处理的请求不能再次确认。'],
  RATE_LIMITED: [429, '请求过于频繁，请稍后重试。'],
} as const;
export class QrLoginError extends Error {
  constructor(
    readonly code: keyof typeof qrErrors,
    readonly retryAfter?: number,
  ) {
    super(qrErrors[code][1]);
  }
}
export function qrKnownError(error: unknown): QrLoginError | undefined {
  if (error instanceof QrLoginError) return error;
  if (error instanceof AccessRejected)
    return new QrLoginError(
      error.status === 'unauthorized' ? 'UNAUTHORIZED' : 'FORBIDDEN',
    );
  return undefined;
}
export async function qrResponse<T>(operation: () => Promise<{ data: T }>) {
  try {
    const result = await operation();
    return Response.json(
      { data: result.data },
      {
        headers: {
          'cache-control': 'no-store',
        },
      },
    );
  } catch (error) {
    const known = qrKnownError(error);
    if (!known) throw error;
    return Response.json(
      { error: { code: known.code, message: known.message } },
      {
        status: qrErrors[known.code][0],
        headers: {
          'cache-control': 'no-store',
          ...(known.retryAfter
            ? { 'retry-after': String(known.retryAfter) }
            : {}),
        },
      },
    );
  }
}
