import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminActor,
  adminDetail,
  baseAdminErrorModels,
  noStoreJson,
  respondAdminResult,
} from '../../libs/route-helpers';
import { adminAccess } from '../../plugins/admin-access';
import {
  AlertError,
  alertConfigInput,
  alertConfigOutput,
  alertFailures,
  alertTestOutput,
} from './model';
import { readAlertConfig, saveAlertConfig, testAlertChannel } from './service';

const path = '/api/v1/admin/ops/alerts';

const alertErrorResponse = errorResponseModel(
  t.UnionEnum([
    'ALERT_CONFIG_CONFLICT',
    'ALERT_SECRET_REQUIRED',
    'ALERT_CHANNEL_MISSING',
    'ALERT_NOT_CONFIGURED',
    'ALERT_DELIVERY_FAILED',
  ]),
);

const respond = <T>(work: () => Promise<T | 'unauthorized' | 'forbidden'>) =>
  respondAdminResult(work, {
    forbiddenMessage: '无权访问此运维配置。',
    mapError: (error) => {
      if (!(error instanceof AlertError)) return null;
      const [httpCode, fallbackMessage] = alertFailures[error.code];
      return noStoreJson(
        {
          error: { code: error.code, message: error.detail || fallbackMessage },
        },
        httpCode,
      );
    },
  });

export const opsAlertsRoutes = new Elysia({ name: 'ops-alerts-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      response: {
        200: z.object({ data: alertConfigOutput }),
        ...baseAdminErrorModels,
      },
      detail: adminDetail(
        'getOpsAlerts',
        '读取多平台运维告警通知配置与最近监控状态（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => readAlertConfig(adminActor(request, adminUser.id))),
  )
  .put(
    path,
    {
      body: alertConfigInput,
      response: {
        200: z.object({ data: alertConfigOutput }),
        ...baseAdminErrorModels,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        409: alertErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'ALERT_SECRET_REQUIRED']),
        ),
        503: alertErrorResponse,
      },
      detail: adminDetail(
        'saveOpsAlerts',
        '更新多平台运维告警通知配置并同步运行时文件（仅超管）。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveAlertConfig(adminActor(request, adminUser.id), body)),
  )
  .post(
    `${path}/channels/:id/test`,
    {
      params: z.object({ id: z.uuid() }),
      response: {
        200: z.object({ data: alertTestOutput }),
        ...baseAdminErrorModels,
        404: alertErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'ALERT_SECRET_REQUIRED']),
        ),
        502: alertErrorResponse,
        503: alertErrorResponse,
      },
      detail: adminDetail(
        'testOpsAlertChannel',
        '向指定已保存告警渠道发送一条测试通知（仅超管）。',
      ),
    },
    ({ request, adminUser, params }) =>
      respond(() =>
        testAlertChannel(adminActor(request, adminUser.id), params.id, {
          signal: request.signal,
        }),
      ),
  );
