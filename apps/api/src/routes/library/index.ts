import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { syncOwner } from './access';
import { syncDatabaseName } from './database-name';

export const libraryRoutes = new Elysia({ prefix: '/library' })
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get(
    '/crdt-access',
    {
      detail: {
        operationId: 'authorizeCrdtSync',
        tags: ['内容库'],
        summary: '复核本人基础会话，取得本人 CRDT 内容库身份',
        security: [{ bearerAuth: [] }],
      },
      response: {
        200: t.Object({
          data: t.Object({ ownerId: t.String(), libraryId: t.String() }),
        }),
        401: errorResponseModel(t.Literal('UNAUTHORIZED')),
        403: errorResponseModel(t.Literal('FORBIDDEN')),
        500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
      },
    },
    async ({ request }) => {
      const ownerId = await syncOwner(
        request.headers.get('authorization') ?? '',
      );
      return { data: { ownerId, libraryId: syncDatabaseName(ownerId) } };
    },
  );
