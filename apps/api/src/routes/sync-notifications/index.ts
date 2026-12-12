import { Elysia } from 'elysia';
import {
  syncNotificationAheadModel,
  syncNotificationErrors,
  syncNotificationPublishedModel,
  syncNotificationQueriedModel,
  syncNotificationQueryModel,
} from './model';
import {
  publishOwnSyncNotification,
  queryOwnSyncNotifications,
} from './service';

const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
} as const;
const forbidden = {
  error: { code: 'FORBIDDEN', message: '当前账号不能访问同步通知。' },
} as const;
const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;
const limited = {
  error: { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后重试。' },
} as const;

export const accountSyncNotificationRoutes = new Elysia({
  name: 'account-sync-notifications',
})
  .onBeforeHandle(({ request, set, status }) => {
    set.headers['cache-control'] = 'no-store';
    if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
      return status(401, unauthorized);
  })
  .post(
    '/sync-notifications',
    {
      parse: 'none',
      beforeHandle: ({ request, status }) => {
        // 不读请求流或解析未知正文，普通空 HTTP 正文由运行时 framing 识别为 null。
        if (request.body !== null)
          return status(422, {
            error: {
              code: 'INVALID_REQUEST',
              message: '此接口不接受请求正文。',
            },
          });
      },
      response: {
        200: syncNotificationPublishedModel,
        ...syncNotificationErrors,
      },
      detail: {
        operationId: 'publishOwnSyncNotification',
        summary: 'POST /api/v1/account/sync-notifications',
        description:
          '客户端向 Turso 推送成功后，使用本人有效、已绑定 Bearer 发起无正文 POST。每账号只保存最新通知版本，首次为 1，同账号并发串行递增；重试可产生新版本。提交后通过 SSE 唤醒其他设备从 Turso 拉取。通知版本不是 Turso 复制游标。三角色规则相同；每进程每设备 60 秒最多 30 次、本账号最多 60 次，失败尝试也可消耗额度。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, set, status }) => {
      const result = await publishOwnSyncNotification({
        authorization: request.headers.get('authorization') ?? '',
      });
      switch (result.status) {
        case 'published':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'limited':
          set.headers['retry-after'] = String(result.retryAfter);
          return status(429, limited);
      }
    },
  )
  .get(
    '/sync-notifications',
    {
      query: syncNotificationQueryModel,
      beforeHandle: ({ request, status }) => {
        if (new URL(request.url).searchParams.getAll('afterVersion').length > 1)
          return status(422, invalid);
      },
      response: {
        200: syncNotificationQueriedModel,
        409: syncNotificationAheadModel,
        ...syncNotificationErrors,
      },
      detail: {
        operationId: 'queryOwnSyncNotifications',
        summary: 'GET /api/v1/account/sync-notifications',
        description:
          '有效、已绑定的本人 Bearer 只读比较最新通知版本；afterVersion 为规范 0–9223372036854775807 十进制字符串，省略按 0。小于最新值为 hasChanges=true，等于为 false，合法超前为 409。初始值为 0／null／false；不创建初始行或保存已读位置。每进程每设备 60 秒最多 120 次、本账号最多 600 次。在线设备也可通过 SSE 接收最新通知。实际内容从 Turso 拉取。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ query, request, set, status }) => {
      const result = await queryOwnSyncNotifications({
        authorization: request.headers.get('authorization') ?? '',
        afterVersion: query.afterVersion ?? '0',
      });
      switch (result.status) {
        case 'queried':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
        case 'ahead':
          return status(409, {
            error: {
              code: 'SYNC_NOTIFICATION_VERSION_AHEAD',
              message: '通知版本超前，请从 0 重新查询最新通知。',
            },
          });
        case 'limited':
          set.headers['retry-after'] = String(result.retryAfter);
          return status(429, limited);
      }
    },
  );
