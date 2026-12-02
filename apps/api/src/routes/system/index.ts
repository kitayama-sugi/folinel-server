import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';

export const systemRoutes = new Elysia().get(
  '/health',
  {
    detail: {
      operationId: 'getHealth',
      summary: 'GET /health',
      description: '仅表示 API 进程能处理请求，不检查数据库或邮件服务。',
      tags: ['基础'],
    },
    response: {
      200: t.Object({ data: t.Object({ status: t.Literal('ok') }) }),
      500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
    },
  },
  () => ({ data: { status: 'ok' } }),
);
