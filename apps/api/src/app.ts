import { Elysia } from 'elysia';
import { publicErrorResponse } from './plugins/error-response';
import { createOpenApiPlugin, readDocsEnabled } from './plugins/openapi';
import { accountRoutes } from './routes/account';
import { adminRoutes } from './routes/admin';
import { aiTaskRoutes } from './routes/ai-chat/task-route';
import { aiPromptRoutes } from './routes/ai-prompts';
import { aiProviderRoutes } from './routes/ai-providers';
import { adminWalletRoutes, walletRoutes } from './routes/ai-wallet';
import { passwordResetRoutes } from './routes/auth-password-reset';
import { registrationRoutes } from './routes/auth-registration';
import { extensionLoginRoutes } from './routes/extension-login';
import { opsAlertsRoutes } from './routes/ops-alerts';
import { opsBackupRoutes } from './routes/ops-backup';
import { opsMetricsRoutes } from './routes/ops-metrics';
import { qrLoginRoutes } from './routes/qr-login';
import { siteSettingsRoutes } from './routes/site-settings';
import { systemRoutes } from './routes/system';
import { vectorRoutes } from './routes/vectors';

type AuthHandler = typeof import('./auth/config').auth.handler;

interface AppOptions {
  docsEnabled?: boolean;
}

export function createApp(authHandler?: AuthHandler, options: AppOptions = {}) {
  const docsEnabled = options.docsEnabled ?? readDocsEnabled();

  // 不返回异常对象，避免错误原文、路径或查询参数进入响应。
  const app = new Elysia()
    .onError(({ error }) => publicErrorResponse(error))
    .use(registrationRoutes)
    .use(passwordResetRoutes)
    .use(qrLoginRoutes)
    .use(extensionLoginRoutes)
    .use(accountRoutes)
    .use(aiTaskRoutes)
    .use(adminRoutes)
    .use(siteSettingsRoutes())
    .use(vectorRoutes)
    .use(aiProviderRoutes)
    .use(aiPromptRoutes)
    .use(walletRoutes)
    .use(adminWalletRoutes)
    .use(opsAlertsRoutes)
    .use(opsBackupRoutes)
    .use(opsMetricsRoutes)
    .use(systemRoutes)
    .use(createOpenApiPlugin({ enabled: docsEnabled }));

  return authHandler ? app.mount(authHandler) : app;
}
