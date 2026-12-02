import { t } from 'elysia';
import { errorResponseModel } from '../libs/error-model';

export const sessionIdModel = t.String({
  minLength: 1,
  maxLength: 128,
  description: '目标会话 ID，保留大小写，不接受 token 代替。',
});
export const sessionListModel = t.Object({
  data: t.Object({
    sessions: t.Array(
      t.Object({
        id: t.String({ description: '会话内部 ID。' }),
        createdAt: t.String({
          format: 'date-time',
          description: '会话创建时间，不代表最近活跃时间。',
        }),
        expiresAt: t.String({
          format: 'date-time',
          description: '当前到期时间；只列未过期记录。',
        }),
        isCurrent: t.Boolean({ description: '是否为发起请求的当前会话。' }),
        ipAddress: t.Union([t.String(), t.Null()], {
          description: '创建时的 IP 线索，可为 null，不是可靠设备身份。',
        }),
        userAgent: t.Union([t.String(), t.Null()], {
          description: '创建时的 User-Agent 线索，可伪造，不表示在线状态。',
        }),
      }),
      {
        description:
          '按创建时间降序、ID 升序的全部有效会话，无 100 条默认上限，不返回 token。',
      },
    ),
  }),
});
export const sessionRevokeModel = t.Object({
  data: t.Object({
    revokedCount: t.Integer({
      minimum: 0,
      description: '实际删除的会话行数，批量包括过期残留；零条不重复审计。',
    }),
  }),
});
export const sessionErrors = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  422: errorResponseModel(t.Literal('INVALID_REQUEST')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};
