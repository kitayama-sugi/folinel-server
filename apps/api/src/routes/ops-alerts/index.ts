import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess } from '../../plugins/admin-access';
import {
  AlertError,
  alertConfigInput,
  alertConfigOutput,
  alertFailures,
  alertTestOutput,
} from './model';
import { readAlertConfig, saveAlertConfig, testAlertChannel } from './service';

const path = '/api/admin/v1/ops/alerts';

const baseErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};

const alertErrorResponse = errorResponseModel(
  t.UnionEnum([
    'ALERT_CONFIG_CONFLICT',
    'ALERT_SECRET_REQUIRED',
    'ALERT_CHANNEL_MISSING',
    'ALERT_NOT_CONFIGURED',
    'ALERT_DELIVERY_FAILED',
  ]),
);

const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  description: summary,
  tags: ['管理'],
  security: [{ bearerAuth: [] }],
});

const actor = (request: Request, actorUserId: string) => ({
  actorUserId,
  authorization: request.headers.get('authorization') ?? '',
});

async function respond<T>(
  work: () => Promise<T | 'unauthorized' | 'forbidden'>,
) {
  try {
    const result = await work();
    if (result === 'unauthorized') {
      return Response.json(
        { error: { code: 'UNAUTHORIZED', message: '未登录或会话已失效。' } },
        { status: 401, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (result === 'forbidden') {
      return Response.json(
        { error: { code: 'FORBIDDEN', message: '无权访问此运维配置。' } },
        { status: 403, headers: { 'cache-control': 'no-store' } },
      );
    }
    return Response.json(
      { data: result },
      { status: 200, headers: { 'cache-control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof AlertError) {
      const [httpCode, fallbackMessage] = alertFailures[error.code];
      return Response.json(
        {
          error: {
            code: error.code,
            message: error.detail || fallbackMessage,
          },
        },
        { status: httpCode, headers: { 'cache-control': 'no-store' } },
      );
    }
    throw error;
  }
}

export const opsAlertsRoutes = new Elysia({ name: 'ops-alerts-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      response: {
        200: z.object({ data: alertConfigOutput }),
        ...baseErrors,
      },
      detail: detail(
        'getOpsAlerts',
        '读取多平台运维告警通知配置与最近监控状态（仅超管）。',
      ),
    },
    ({ request, adminUser }) =>
      respond(() => readAlertConfig(actor(request, adminUser.id))),
  )
  .put(
    path,
    {
      body: alertConfigInput,
      response: {
        200: z.object({ data: alertConfigOutput }),
        ...baseErrors,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        409: alertErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'ALERT_SECRET_REQUIRED']),
        ),
        503: alertErrorResponse,
      },
      detail: detail(
        'saveOpsAlerts',
        '更新多平台运维告警通知配置并同步运行时文件（仅超管）。',
      ),
    },
    ({ request, adminUser, body }) =>
      respond(() => saveAlertConfig(actor(request, adminUser.id), body)),
  )
  .post(
    `${path}/channels/:id/test`,
    {
      params: z.object({ id: z.uuid() }),
      response: {
        200: z.object({ data: alertTestOutput }),
        ...baseErrors,
        404: alertErrorResponse,
        422: errorResponseModel(
          t.UnionEnum(['INVALID_REQUEST', 'ALERT_SECRET_REQUIRED']),
        ),
        502: alertErrorResponse,
        503: alertErrorResponse,
      },
      detail: detail(
        'testOpsAlertChannel',
        '向指定已保存告警渠道发送一条测试通知（仅超管）。',
      ),
    },
    ({ request, adminUser, params }) =>
      respond(() =>
        testAlertChannel(actor(request, adminUser.id), params.id, {
          signal: request.signal,
        }),
      ),
  );
