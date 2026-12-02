import { enforceSessionDevicePolicy } from '../auth/config';

export async function checkDeviceRequest(
  request: Request,
): Promise<Response | undefined> {
  let pathname: string;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return;
  }
  if (
    !['/api/v1/account', '/api/admin/v1'].some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  )
    return;
  const authorization = request.headers.get('authorization');
  if (!authorization || !/^Bearer \S+$/i.test(authorization)) return;
  // 业务入口继续只用 Bearer；不能拿另一个账号的 Cookie 覆盖本次主体。
  const result = await enforceSessionDevicePolicy(
    new Headers({ authorization }),
  );
  if (result.checked && !result.valid)
    return Response.json(
      {
        error: {
          code: 'UNAUTHORIZED',
          message: '当前会话已失效，请重新登录。',
        },
      },
      { status: 401, headers: { 'cache-control': 'no-store' } },
    );
}
