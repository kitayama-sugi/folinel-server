import { Elysia, t } from 'elysia';
import { z } from 'zod';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminActor,
  adminDetail,
  baseAdminErrorModels,
  respondAdminResult,
} from '../../libs/route-helpers';
import { adminAccess } from '../../plugins/admin-access';
import { opsMetricsOutput, opsMetricsQuery } from './model';
import { readOpsMetrics } from './service';

const path = '/api/v1/admin/ops/metrics';

export const opsMetricsRoutes = new Elysia({ name: 'ops-metrics-routes' })
  .use(adminAccess)
  .get(
    path,
    {
      query: opsMetricsQuery,
      response: {
        200: z.object({ data: opsMetricsOutput }),
        ...baseAdminErrorModels,
        422: errorResponseModel(t.Literal('INVALID_REQUEST')),
      },
      detail: adminDetail(
        'getOpsMetrics',
        '查询服务器全维度资源占用与历史时序监控（仅超管）。',
      ),
    },
    ({ request, adminUser, query }) =>
      respondAdminResult(
        () =>
          readOpsMetrics(
            adminActor(request, adminUser.id),
            query.range ?? '1h',
          ),
        { forbiddenMessage: '无权访问服务器资源监控。' },
      ),
  );
