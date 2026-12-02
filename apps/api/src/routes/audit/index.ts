import { Elysia } from 'elysia';
import { auth } from '../../auth/config';
import {
  adminAccess,
  forbidden,
  unauthorized,
} from '../../plugins/admin-access';
import { auditErrors, auditPageModel, auditQueryModel } from './model';
import { listAuditEvents } from './service';

const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;
export const auditRoutes = new Elysia({ name: 'audit-events' })
  .use(adminAccess)
  .get(
    '/audit-events',
    {
      query: auditQueryModel,
      beforeHandle: async ({ adminUser, request, status }) => {
        if (adminUser.role !== 'super_admin') return status(403, forbidden);
        const permission = await auth.api.userHasPermission({
          body: { role: adminUser.role, permissions: { auditEvent: ['list'] } },
        });
        if (!permission.success) return status(403, forbidden);
        const params = new URL(request.url).searchParams;
        if ([...params.keys()].some((key) => params.getAll(key).length > 1))
          return status(422, invalid);
      },
      response: { 200: auditPageModel, ...auditErrors },
      detail: {
        operationId: 'listAuditEvents',
        summary: 'GET /api/admin/v1/audit-events',
        description:
          '仅超级管理员使用原有效、已绑定 Bearer 查询已有审计；事务内重新验证当前主体和权限，不刷新会话或新增查询审计。操作类型、操作者 ID 和含边界时间范围同时精确筛选；createdFrom／createdTo 带时区且最多毫秒精度。按时间／ID 倒序游标分页，默认 20、最多 100，保留微秒，无 total；末页 nextCursor=null，翻页保持筛选，新事件从第一页刷新，不保证跨页历史快照。固定六字段，结果只代表已记录事件；不提供修改、删除或导出，不宣称防篡改归档。',
        tags: ['管理'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ adminUser, query, request, status }) => {
      const result = await listAuditEvents({
        actorUserId: adminUser.id,
        authorization: request.headers.get('authorization') ?? '',
        filters: { ...query, limit: query.limit ?? 20 },
      });
      switch (result.status) {
        case 'listed':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
      }
    },
  );
