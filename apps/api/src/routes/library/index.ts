import { withHeaders } from '@elysia/openapi';
import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { withOwner } from './access';
import * as m from './model';
import {
  entryNotes,
  getAnnotation,
  getChanges,
  getEntry,
  getFolder,
  getPosition,
  getSnapshot,
  getTag,
  listEntries,
  listTags,
} from './queries';
import { mutate } from './service';

const auth = (r: Request) => r.headers.get('authorization') ?? '';
const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  tags: ['内容库'],
  security: [{ bearerAuth: [] }],
});
const errors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  404: errorResponseModel(
    t.UnionEnum(['LIBRARY_NOT_FOUND', 'FOLDER_NOT_FOUND']),
  ),
  409: errorResponseModel(
    t.UnionEnum([
      'LIBRARY_CONFLICT',
      'LIBRARY_OPERATION_EXPIRED',
      'LIBRARY_PROTOCOL_REQUIRED',
      'FOLDER_NAME_TAKEN',
      'FOLDER_LIMIT',
      'FOLDER_CONFLICT',
    ]),
  ),
  410: errorResponseModel(t.Literal('LIBRARY_CURSOR_EXPIRED')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
export const libraryRoutes = new Elysia({
  name: 'account-content-library',
  prefix: '/library',
})
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get(
    '/turso-access',
    {
      response: {
        200: withHeaders(
          t.Object({ data: t.Object({ ownerId: t.String() }) }),
          {
            'X-Folinel-Sync-Owner': t.String({
              description: '当前会话所属的账号 ID，供同步代理匹配独立内容库。',
            }),
          },
        ),
        401: errors[401],
        403: errors[403],
        500: errors[500],
      },
      detail: detail(
        'authorizeTursoSync',
        '复核本人会话与设备，向同步代理标识内容库所属账号',
      ),
    },
    async ({ request, set }) => {
      const ownerId = await withOwner(
        auth(request),
        async (_tx, owner) => owner,
      );
      set.headers['X-Folinel-Sync-Owner'] = ownerId;
      return { data: { ownerId } };
    },
  )
  .get(
    '/snapshot',
    {
      query: m.snapshotQuery,
      response: { ...errors, 200: m.envelope(m.snapshotView) },
      detail: detail('getLibrarySnapshot', '分页读取同一账号版本的内容库索引'),
    },
    async ({ request, query }) => ({
      data: await getSnapshot(auth(request), query),
    }),
  )
  .get(
    '/tags/:id',
    {
      params: m.params,
      response: { ...errors, 200: m.envelope(m.tagView) },
      detail: detail('getLibraryTag', '读取本人标签'),
    },
    async ({ request, params }) => ({
      data: await getTag(auth(request), params.id),
    }),
  )
  .get(
    '/folders/:id',
    {
      params: m.params,
      response: { ...errors, 200: m.envelope(m.folderView) },
      detail: detail('getLibraryFolder', '读取本人文件夹'),
    },
    async ({ request, params }) => ({
      data: await getFolder(auth(request), params.id),
    }),
  )
  .post(
    '/mutations',
    {
      body: m.mutation,
      response: {
        ...errors,
        400: errorResponseModel(t.Literal('INVALID_JSON')),
        200: m.envelope(m.receipt),
      },
      detail: detail(
        'applyLibraryMutation',
        '保存一次本人内容变更；必须携带client.id和递增sequence，缺少时返回LIBRARY_PROTOCOL_REQUIRED；提交后通知其他设备',
      ),
    },
    async ({ request, body }) => ({ data: await mutate(auth(request), body) }),
  )
  .get(
    '/changes',
    {
      query: m.changesQuery,
      response: { ...errors, 200: m.envelope(m.changePage) },
      detail: detail('getLibraryChanges', '按账号版本分页读取更新和删除'),
    },
    async ({ request, query }) => ({
      data: await getChanges(auth(request), query),
    }),
  )
  .get(
    '/tags',
    {
      query: m.page,
      response: { ...errors, 200: m.envelope(m.listSchema(m.tagView)) },
      detail: detail('listLibraryTags', '分页读取标签'),
    },
    async ({ request, query }) => ({
      data: await listTags(auth(request), query),
    }),
  )
  .get(
    '/entries',
    {
      query: m.page,
      response: { ...errors, 200: m.envelope(m.listSchema(m.entryView)) },
      detail: detail('listLibraryEntries', '分页读取文章与归类'),
    },
    async ({ request, query }) => ({
      data: await listEntries(auth(request), query),
    }),
  )
  .get(
    '/entries/:id',
    {
      params: m.params,
      response: { ...errors, 200: m.envelope(m.entryDetail) },
      detail: detail('getLibraryEntry', '读取文章与正文'),
    },
    async ({ request, params }) => ({
      data: await getEntry(auth(request), params.id),
    }),
  )
  .get(
    '/entries/:id/annotations',
    {
      params: m.params,
      query: m.page,
      response: { ...errors, 200: m.envelope(m.listSchema(m.annotationView)) },
      detail: detail('listLibraryAnnotations', '分页读取文章笔记'),
    },
    async ({ request, params, query }) => ({
      data: await entryNotes(auth(request), params.id, query),
    }),
  )
  .get(
    '/annotations/:id',
    {
      params: m.params,
      response: { ...errors, 200: m.envelope(m.annotationView) },
      detail: detail('getLibraryAnnotation', '读取划线与想法'),
    },
    async ({ request, params }) => ({
      data: await getAnnotation(auth(request), params.id),
    }),
  )
  .get(
    '/entries/:id/position',
    {
      params: m.params,
      response: { ...errors, 200: m.envelope(m.positionView.nullable()) },
      detail: detail('getLibraryPosition', '读取文章阅读位置'),
    },
    async ({ request, params }) => ({
      data: await getPosition(auth(request), params.id),
    }),
  );
