import { withHeaders } from '@elysia/openapi';
import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { syncOwner } from './access';
import { syncDatabaseName } from './database-name';

export const libraryRoutes = new Elysia({ prefix: '/library' })
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get(
    '/turso-access',
    {
      detail: {
        operationId: 'authorizeTursoSync',
        tags: ['内容库'],
        summary: '复核本人设备会话，为同步代理选择内容库',
        security: [{ bearerAuth: [] }],
      },
      response: {
        200: withHeaders(
          t.Object({ data: t.Object({ ownerId: t.String() }) }),
          {
            'X-Folinel-Sync-Owner': t.String(),
            'X-Folinel-Sync-Database': t.String(),
          },
        ),
        401: errorResponseModel(t.Literal('UNAUTHORIZED')),
        403: errorResponseModel(t.Literal('FORBIDDEN')),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
    },
    async ({ request, set }) => {
      const ownerId = await syncOwner(
        request.headers.get('authorization') ?? '',
      );
      set.headers['X-Folinel-Sync-Owner'] = ownerId;
      set.headers['X-Folinel-Sync-Database'] = syncDatabaseName(ownerId);
      return { data: { ownerId } };
    },
  );
