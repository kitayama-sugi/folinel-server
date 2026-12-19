import { Elysia, status, t } from 'elysia';
import { z } from 'zod';
import { db } from '../../db/sqlite/runtime';
import { errorResponseModel } from '../../libs/error-model';
import {
  adminAccess,
  forbidden,
  forbiddenModel,
  unauthorized,
  unauthorizedModel,
} from '../../plugins/admin-access';
import {
  pricingModel,
  releasesModel,
  type SiteSettings,
  settingsModel,
} from './model';
import { manageSettings, readSettings } from './service';

const failure = errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR'));
const adminResponses = {
  200: z.object({ data: settingsModel }),
  401: unauthorizedModel,
  403: forbiddenModel,
  500: failure,
};
const adminDetail = { tags: ['管理'], security: [{ bearerAuth: [] }] };
const publicDetail = { tags: ['基础'], security: [] };
const path = '/api/admin/v1/site-settings';

export function siteSettingsRoutes() {
  // 单实例只缓存已提交的公开配置，合并首次访问，避免匿名流量占满账号事务队列。
  let published: Promise<SiteSettings> | undefined;
  function load() {
    if (!published) {
      const pending = db.transaction(readSettings);
      published = pending;
      pending.catch(() => {
        if (published === pending) published = undefined;
      });
    }
    return published;
  }
  async function manage(
    request: Request,
    actorUserId: string,
    draft?: SiteSettings,
  ) {
    const result = await manageSettings(
      {
        actorUserId,
        authorization: request.headers.get('authorization') ?? '',
      },
      draft,
    );
    if (result === 'unauthorized') return status(401, unauthorized);
    if (result === 'forbidden') return status(403, forbidden);
    if (result === 'conflict') return result;
    if (draft) published = Promise.resolve(result.data);
    return result;
  }
  return new Elysia()
    .onBeforeHandle(({ set }) => {
      set.headers['cache-control'] = 'no-store';
    })
    .get(
      '/api/v1/releases/latest',
      {
        response: { 200: z.object({ data: releasesModel }), 500: failure },
        detail: {
          ...publicDetail,
          operationId: 'getLatestRelease',
          summary: 'GET /api/v1/releases/latest',
          description: '匿名读取最新版本和已配置的安装包及商店链接。',
        },
      },
      async () => ({ data: (await load()).releases }),
    )
    .get(
      '/api/v1/pricing',
      {
        response: { 200: z.object({ data: pricingModel }), 500: failure },
        detail: {
          ...publicDetail,
          operationId: 'getSitePricing',
          summary: 'GET /api/v1/pricing',
          description:
            '匿名读取官网价格覆盖和固定支付链接，缺省字段沿用页面默认值。',
        },
      },
      async () => ({ data: (await load()).pricing }),
    )
    .use(adminAccess)
    .get(
      path,
      {
        response: adminResponses,
        detail: {
          ...adminDetail,
          operationId: 'getSiteSettings',
          summary: `GET ${path}`,
          description: '仅超级管理员读取当前官网配置及修订号。',
        },
      },
      async ({ request, adminUser }) => {
        const result = await manage(request, adminUser.id);
        if (result === 'conflict')
          throw new Error('读取配置不应产生修订冲突。');
        return result;
      },
    )
    .put(
      path,
      {
        body: settingsModel,
        response: {
          ...adminResponses,
          400: errorResponseModel(t.Literal('INVALID_JSON')),
          409: errorResponseModel(t.Literal('SITE_SETTINGS_CONFLICT')),
          422: errorResponseModel(t.Literal('INVALID_REQUEST')),
        },
        detail: {
          ...adminDetail,
          operationId: 'publishSiteSettings',
          summary: `PUT ${path}`,
          description:
            '仅超级管理员携带读取时的 revision 整体替换配置并立即发布。修订冲突返回 409。',
        },
      },
      async ({ request, adminUser, body, status }) => {
        const result = await manage(request, adminUser.id, body);
        if (result === 'conflict')
          return status(409, {
            error: {
              code: 'SITE_SETTINGS_CONFLICT',
              message: '官网配置已更新，请重新加载后再发布。',
            },
          });
        return result;
      },
    );
}
