import { toOpenAPISchema, withHeaders } from '@elysia/openapi';
import { Elysia, sse, t } from 'elysia';
import {
  syncNotificationAheadModel,
  syncNotificationErrors,
  syncNotificationHeartbeatModel,
  syncNotificationQueryModel,
  syncNotificationSignalModel,
  syncNotificationStreamErrorModel,
  syncNotificationStreamHeadersModel,
  syncNotificationStreamUnavailableModel,
} from './model';
import {
  createSyncNotificationStreamHub,
  type SyncNotificationSsePayload,
  type SyncNotificationStreamHub,
} from './stream-hub';

export const SYNC_NOTIFICATION_STREAM_PATH =
  '/api/v1/account/sync-notifications/stream';
const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
} as const;
const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;
const unavailable = {
  error: {
    code: 'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
    message: '同步通知暂时不可用，请稍后重新连接。',
  },
} as const;

export function createSyncNotificationStreamRoutes(
  hub: SyncNotificationStreamHub = createSyncNotificationStreamHub(),
) {
  return new Elysia({
    name: 'account-sync-notification-stream',
    prefix: '/api/v1/account/sync-notifications',
  })
    .decorate('syncNotificationStreamHub', hub)
    .model({
      SyncNotificationSignal: syncNotificationSignalModel,
      SyncNotificationHeartbeat: syncNotificationHeartbeatModel,
      SyncNotificationStreamError: syncNotificationStreamErrorModel,
    })
    .onStop(() => hub.stop())
    .get(
      '/stream',
      {
        parse: 'none',
        query: syncNotificationQueryModel,
        headers: syncNotificationStreamHeadersModel,
        beforeHandle: ({ request, set, status }) => {
          set.headers['cache-control'] = 'no-store';
          if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
            return status(401, unauthorized);
          if (
            request.body !== null ||
            new URL(request.url).searchParams.getAll('afterVersion').length > 1
          )
            return status(422, invalid);
        },
        response: {
          200: withHeaders(
            // JSON Schema 描述线路上的文本；TS 返回类型是原生 sse 包装后的流。
            t.Unsafe<
              ReturnType<typeof sse<ReadableStream<SyncNotificationSsePayload>>>
            >(
              t.Unknown({
                type: 'string',
                description:
                  'SSE：sync-notification 为最新版本，heartbeat 无位置，sync-error 为固定结束信息；接收不等于同步完成。',
              }),
            ),
            {
              'Content-Type': t.String({
                description: 'text/event-stream; charset=utf-8',
              }),
              'Cache-Control': t.Literal('no-store'),
              'X-Accel-Buffering': t.Literal('no'),
            },
          ),
          409: syncNotificationAheadModel,
          503: syncNotificationStreamUnavailableModel,
          ...syncNotificationErrors,
        },
        detail: {
          operationId: 'streamOwnSyncNotifications',
          summary: 'GET /api/v1/account/sync-notifications/stream',
          description:
            '原有效绑定 Bearer 的本人 SSE；query afterVersion 优先于可选 Last-Event-ID，规范十进制字符串，合法超前 409。连接／重连总发最新状态，不保存完成／已读位置；原角色／设备规则及会话持续检查，客户端根据已应用版本补拉变更。每设备 6／账号 30 次开流尝试每 60 秒；活动设备 2／账号 16／app 256 条，失败也可计入，超限不挤掉旧流或撤销设备。5 秒心跳、10 秒资格／最新状态补查；背压无下游需求 30 秒或单次连接 30 分钟结束，可重连。只发可合并版本，不传正文／云凭据、不开放后台。客户端需完成实际拉取后才保存通知位置，不能自动确认 Event ID。',
          tags: ['账户'],
          security: [{ bearerAuth: [] }],
        },
      },
      async ({ request, query, set, status, syncNotificationStreamHub }) => {
        const result = await syncNotificationStreamHub.open({
          authorization: request.headers.get('authorization') ?? '',
          afterVersion: query.afterVersion,
          lastEventId: request.headers.get('last-event-id') ?? undefined,
          signal: request.signal,
        });
        switch (result.status) {
          case 'opened':
            set.headers['content-type'] = 'text/event-stream; charset=utf-8';
            set.headers['x-accel-buffering'] = 'no';
            return sse(result.stream);
          case 'unauthorized':
            return status(401, unauthorized);
          case 'forbidden':
            return status(403, {
              error: {
                code: 'FORBIDDEN',
                message: '当前账号不能接收同步通知。',
              },
            });
          case 'invalid':
            return status(422, invalid);
          case 'ahead':
            return status(409, {
              error: {
                code: 'SYNC_NOTIFICATION_VERSION_AHEAD',
                message:
                  '通知位置超前，请重新读取内容库快照并恢复本地同步位置。',
              },
            });
          case 'limited':
            set.headers['retry-after'] = String(result.retryAfter);
            return status(429, {
              error: {
                code: 'RATE_LIMITED',
                message: '实时连接请求过于频繁或资源已满，请稍后重试。',
              },
            });
          case 'unavailable':
          case 'aborted':
            return status(503, unavailable);
        }
      },
    );
}

export function syncNotificationStreamOpenApi(
  routes: ReturnType<typeof createSyncNotificationStreamRoutes>,
) {
  const paths = toOpenAPISchema(routes).paths;
  const response =
    paths[SYNC_NOTIFICATION_STREAM_PATH]?.get?.responses?.['200'];
  if (!response || !('content' in response) || !response.content)
    throw new Error('同步通知 SSE 契约生成失败。');
  const plain = response.content['text/plain'];
  if (!plain) throw new Error('同步通知 SSE 成功类型不符合生成器版本。');
  // 官方 documentation.paths 覆盖仅修正 MIME，不复制路由参数／错误或修改库源码。
  response.content = { 'text/event-stream': plain };
  return paths;
}
