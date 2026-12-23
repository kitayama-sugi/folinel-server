import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import { adminAccess } from '../../plugins/admin-access';
import { opsMetricsOutput, opsMetricsQuery } from './model';
import { readOpsMetrics } from './service';

const path = '/api/admin/v1/ops/metrics';

const baseErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};

const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  description: summary,
  tags: ['管理'],
  security: [{ bearerAuth: [] }],
});

export const opsMetricsRoutes = new Elysia({ name: 'ops-metrics-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      query: opsMetricsQuery,
      response: {
        200: z.object({ data: opsMetricsOutput }),
        ...baseErrors,
      },
      detail: detail(
        'getOpsMetrics',
        '查询服务器全维度资源占用与历史时序监控（仅超管）。',
      ),
    },
    async ({ request, adminUser, query }) => {
      const result = await readOpsMetrics(
        {
          actorUserId: adminUser.id,
          authorization: request.headers.get('authorization') ?? '',
        },
        query.range ?? '1h',
      );
      if (result === 'unauthorized') {
        return Response.json(
          { error: { code: 'UNAUTHORIZED', message: '未登录或会话已失效。' } },
          { status: 401, headers: { 'cache-control': 'no-store' } },
        );
      }
      if (result === 'forbidden') {
        return Response.json(
          { error: { code: 'FORBIDDEN', message: '无权访问服务器资源监控。' } },
          { status: 403, headers: { 'cache-control': 'no-store' } },
        );
      }
      return Response.json(
        { data: result },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      );
    },
  );
