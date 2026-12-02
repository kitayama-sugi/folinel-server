import { Elysia, t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { listFolders, writeFolder } from './service';

const id = t.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const name = t.String({ minLength: 1, maxLength: 128 });
const version = t.String({ pattern: '^[1-9][0-9]{0,18}$', maxLength: 19 });
const folder = t.Object({
  id,
  parentId: t.Nullable(id),
  name,
  createdAt: t.String({ format: 'date-time' }),
  version,
});
const readErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
const writeResponses = {
  200: t.Object({ data: folder }),
  ...readErrors,
  400: errorResponseModel(t.Literal('INVALID_JSON')),
  404: errorResponseModel(t.Literal('FOLDER_NOT_FOUND')),
  409: errorResponseModel(
    t.UnionEnum(['FOLDER_CONFLICT', 'FOLDER_LIMIT', 'FOLDER_NAME_TAKEN']),
  ),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
};
const detail = (operationId: string, summary: string) => ({
  operationId,
  summary,
  tags: ['内容库'],
  security: [{ bearerAuth: [] }],
});
const bearer = (request: Request) => request.headers.get('authorization') ?? '';
export const libraryFolderRoutes = new Elysia({
  name: 'account-library-folders',
})
  .onBeforeHandle(({ set }) => {
    set.headers['cache-control'] = 'no-store';
  })
  .get(
    '/library/folders',
    {
      response: {
        200: t.Object({
          data: t.Object({
            folders: t.Array(folder),
            version: t.String({ pattern: '^(0|[1-9][0-9]{0,18})$' }),
          }),
        }),
        ...readErrors,
      },
      detail: detail(
        'listLibraryFolders',
        '读取本人文件夹和同一快照的账号版本',
      ),
    },
    async ({ request }) => ({ data: await listFolders(bearer(request)) }),
  )
  .post(
    '/library/folders',
    {
      body: t.Object(
        { id, name, parentId: t.Optional(t.Nullable(id)) },
        { additionalProperties: false },
      ),
      response: writeResponses,
      detail: detail(
        'createLibraryFolder',
        '创建本人文件夹，相同 ID 与参数的重试返回当前记录',
      ),
    },
    async ({ body, request }) => ({
      data: await writeFolder(bearer(request), {
        kind: 'create',
        id: body.id,
        name: body.name,
        parentId: body.parentId ?? null,
      }),
    }),
  )
  .patch(
    '/library/folders/:id',
    {
      params: t.Object({ id }),
      body: t.Object(
        { name, baseVersion: version },
        { additionalProperties: false },
      ),
      response: writeResponses,
      detail: detail(
        'renameLibraryFolder',
        '用文件夹版本检查并发改名，提交后通知同账号设备',
      ),
    },
    async ({ params, body, request }) => ({
      data: await writeFolder(bearer(request), {
        kind: 'rename',
        id: params.id,
        ...body,
      }),
    }),
  );
