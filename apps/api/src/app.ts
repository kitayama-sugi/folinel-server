import { Elysia } from 'elysia';
import { checkDeviceRequest } from './plugins/device-access';
import { publicErrorResponse } from './plugins/error-response';
import { createOpenApiPlugin, readDocsEnabled } from './plugins/openapi';
import { accountRoutes } from './routes/account';
import { adminRoutes } from './routes/admin';
import { aiPointsRoutes } from './routes/ai-points';
import { passwordResetRoutes } from './routes/auth-password-reset';
import { registrationRoutes } from './routes/auth-registration';
import { qrLoginRoutes } from './routes/qr-login';
import {
  createSyncNotificationStreamRoutes,
  syncNotificationStreamOpenApi,
} from './routes/sync-notifications/stream';
import type { SyncNotificationStreamHub } from './routes/sync-notifications/stream-hub';
import { systemRoutes } from './routes/system';

type AuthHandler = typeof import('./auth/config').auth.handler;

interface AppOptions {
  docsEnabled?: boolean;
  syncNotificationStreamHub?: SyncNotificationStreamHub;
}

export function createApp(authHandler?: AuthHandler, options: AppOptions = {}) {
  const docsEnabled = options.docsEnabled ?? readDocsEnabled();
  // 实时共享资源属于本 app 的生命周期；构造／生成文档不连接数据库。
  const streamRoutes = createSyncNotificationStreamRoutes(
    options.syncNotificationStreamHub,
  );
  const streamPaths = docsEnabled
    ? syncNotificationStreamOpenApi(streamRoutes)
    : {};

  // 不返回异常对象，避免错误原文、路径或查询参数进入响应。
  const app = new Elysia()
    .onRequest(({ request }) => checkDeviceRequest(request))
    .onError(({ error }) => publicErrorResponse(error))
    .use(registrationRoutes)
    .use(passwordResetRoutes)
    .use(qrLoginRoutes)
    .use(streamRoutes)
    .use(accountRoutes)
    .use(aiPointsRoutes)
    .use(adminRoutes)
    .use(systemRoutes)
    .use(
      createOpenApiPlugin({
        enabled: docsEnabled,
        additionalPaths: streamPaths,
      }),
    );

  return authHandler ? app.mount(authHandler) : app;
}
