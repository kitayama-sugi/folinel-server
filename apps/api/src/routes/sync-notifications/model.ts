import { withHeaders } from '@elysia/openapi';
import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';
import { SYNC_NOTIFICATION_VERSION_PATTERN } from './service';

const versionDescription =
  '0–9223372036854775807 的规范十进制字符串；表示本账号的通知位置。';
export const syncNotificationVersionModel = t.String({
  pattern: SYNC_NOTIFICATION_VERSION_PATTERN,
  maxLength: 19,
  description: versionDescription,
});
const changedAtModel = t.String({
  format: 'date-time',
  description: '服务器更新账号版本的时间。',
});
export const syncNotificationQueryModel = t.Object({
  afterVersion: t.Optional(syncNotificationVersionModel),
});
export const syncNotificationPublishedModel = t.Object({
  data: t.Object({
    version: t.String({
      pattern: '^[1-9][0-9]{0,18}$',
      maxLength: 19,
      description: versionDescription,
    }),
    changedAt: changedAtModel,
  }),
});
export const syncNotificationQueriedModel = t.Object({
  data: t.Object({
    version: syncNotificationVersionModel,
    changedAt: t.Nullable(changedAtModel),
    hasChanges: t.Boolean({
      description: '最新通知版本是否大于客户端已应用的位置。',
    }),
  }),
});

export const syncNotificationAheadModel = errorResponseModel(
  t.Literal('SYNC_NOTIFICATION_VERSION_AHEAD'),
);
export const syncNotificationErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  429: withHeaders(errorResponseModel(t.Literal('RATE_LIMITED')), {
    'Retry-After': t.String({
      pattern: '^[1-9][0-9]*$',
      description: '距可重试时间的整数秒数，按当前进程窗口计算。',
    }),
  }),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};

export const syncNotificationStreamHeadersModel = t.Object({
  'last-event-id': t.Optional(syncNotificationVersionModel),
});
export const syncNotificationSignalModel = t.Object({
  data: t.Object({
    version: syncNotificationVersionModel,
    changedAt: t.Nullable(changedAtModel),
  }),
});
export const syncNotificationHeartbeatModel = t.Object({ data: t.Object({}) });
export const syncNotificationStreamErrorModel = errorResponseModel(
  t.UnionEnum([
    'UNAUTHORIZED',
    'FORBIDDEN',
    'SYNC_NOTIFICATION_STREAM_UNAVAILABLE',
    'SYNC_NOTIFICATION_STREAM_CLOSED',
  ]),
);
export const syncNotificationStreamUnavailableModel = errorResponseModel(
  t.Literal('SYNC_NOTIFICATION_STREAM_UNAVAILABLE'),
);
