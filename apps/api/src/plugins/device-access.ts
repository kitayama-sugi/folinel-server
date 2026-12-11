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
  // 这些入口已在各自服务层执行同一设备策略；内容库与业务读写共用一个事务，
  // SSE 在返回首个信号前复核。避免每个请求在全局钩子里再执行一遍。
  if (
    pathname === '/api/v1/account/ai-points' ||
    pathname === '/api/v1/account/library' ||
    pathname.startsWith('/api/v1/account/library/') ||
    pathname === '/api/v1/account/sync-notifications/stream'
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
