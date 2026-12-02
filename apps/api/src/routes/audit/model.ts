import { t } from 'elysia';
import { errorResponseModel } from '../../libs/error-model';

const filterTimeModel = t.String({
  format: 'date-time',
  maxLength: 29,
  description: '带时区 ISO 时间，允许秒或最多三位小数，包含边界。',
});
export const auditQueryModel = t.Object({
  limit: t.Optional(t.Integer({ minimum: 1, maximum: 100, default: 20 })),
  cursor: t.Optional(
    t.String({
      minLength: 1,
      maxLength: 256,
      description: '上页 nextCursor；首次省略，翻页保持原筛选。',
    }),
  ),
  eventType: t.Optional(
    t.String({
      minLength: 1,
      maxLength: 100,
      description: '操作类型精确匹配，未知类型返回空列表。',
    }),
  ),
  actorUserId: t.Optional(
    t.String({
      minLength: 1,
      maxLength: 128,
      description: '筛选记录的操作者 ID，不改变本次认证主体。',
    }),
  ),
  createdFrom: t.Optional(filterTimeModel),
  createdTo: t.Optional(filterTimeModel),
});
export const auditPageModel = t.Object({
  data: t.Object({
    events: t.Array(
      t.Object({
        id: t.String({ format: 'uuid', description: '审计记录 ID。' }),
        actorUserId: t.String({ description: '执行原操作的用户 ID。' }),
        eventType: t.String({
          description: '已记录的操作类型，不代表所有操作均已审计。',
        }),
        target: t.String({
          description:
            '原操作目标标识，如用户／会话／设备／兑换码记录 ID 或邮箱域名，不是秘密值。',
        }),
        outcome: t.String({
          description:
            '原记录的结果，当前写入主要为 success，不推断未记录的失败。',
        }),
        createdAt: t.String({
          format: 'date-time',
          description: '审计写入时间，UTC ISO 格式，保留六位小数时间精度。',
        }),
      }),
      { maxItems: 100 },
    ),
    limit: t.Integer({ minimum: 1, maximum: 100 }),
    nextCursor: t.Nullable(
      t.String({
        minLength: 1,
        maxLength: 256,
        description: '后续页游标；无更多记录时为 null。游标不代表身份或权限。',
      }),
    ),
  }),
});
export const auditErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
