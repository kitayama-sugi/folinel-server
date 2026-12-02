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
          '三角色仅用本人有效、已绑定 Bearer，无正文发布一次版本信号。写入内容库时服务器已自动发布。每账号只保存一行最新通知版本，首次 1，同账号并发串行递增；重试可产生新版本，客户端按持久版本补拉。账号锁后重新认证，写入核验和事务提交后才返回；不改变账号、会话、设备或会员。每进程每设备 60 秒最多 30 次、本账号最多 60 次，失败尝试也可消耗额度。提交后的变更通过 GET /api/v1/account/sync-notifications/stream 实时通知在线设备；资源变更通过内容库 changes 接口读取。',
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
          '有效、已绑定的本人 Bearer 只读比较最新通知版本；afterVersion 为规范 0–9223372036854775807 十进制字符串，省略按 0。小于最新值为 hasChanges=true，等于为 false，合法超前为 409，不创建初始行或保存已读位置。初始值为 0／null／false。客户端拉取内容库变更并写入本地后保存已应用版本。认证与数据共用只读快照，前置设备到期策略独立；每进程每设备 60 秒最多 120 次、本账号最多 600 次。在线变更可通过 GET /api/v1/account/sync-notifications/stream 接收；连接／重连总发最新状态，断线后也可使用本接口比较版本。',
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
              message: '通知位置超前，请重新读取内容库快照并恢复本地同步位置。',
            },
          });
        case 'limited':
          set.headers['retry-after'] = String(result.retryAfter);
          return status(429, limited);
      }
    },
  );
