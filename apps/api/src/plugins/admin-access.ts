import { Elysia, t } from 'elysia';
import { auth, createTransactionAuth } from '../auth/config';
import { db } from '../db/sqlite/runtime';
import { errorResponseModel } from '../libs/error-model';

// 前置鉴权本身也禁用过期清理，不能在只读业务事务开始前写入会话。
export const adminSessionAuth = {
  api: {
    getSession: (
      input: Parameters<
        ReturnType<typeof createTransactionAuth>['api']['getSession']
      >[0],
    ) =>
      db.transaction((transaction) =>
        createTransactionAuth(transaction, {
          readOnlySession: true,
        }).api.getSession(input),
      ),
  },
};

export const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: '请先登录管理账号。' },
} as const;
export const forbidden = {
  error: { code: 'FORBIDDEN', message: '当前账号无权访问管理接口。' },
} as const;
export const unauthorizedModel = errorResponseModel(t.Literal('UNAUTHORIZED'));
export const forbiddenModel = errorResponseModel(t.Literal('FORBIDDEN'));

export const adminAccess = new Elysia({ name: 'admin-access' }).derive(
  'plugin',
  async ({ request, set, status }) => {
    set.headers['cache-control'] = 'no-store';
    const authorization = request.headers.get('authorization');
    if (!authorization || !/^Bearer \S+$/i.test(authorization))
      return status(401, unauthorized);
    const current = await adminSessionAuth.api.getSession({
      headers: new Headers({ authorization }),
      query: { disableCookieCache: true, disableRefresh: true },
    });
    if (!current) return status(401, unauthorized);
    const { id, role } = current.user;
    if (
      current.user.banned ||
      current.session.impersonatedBy ||
      (role !== 'admin' && role !== 'super_admin')
    )
      return status(403, forbidden);
    const permission = await auth.api.userHasPermission({
      body: { role, permissions: { management: ['access'] } },
    });
    if (!permission.success) return status(403, forbidden);
    return { adminUser: { id, role } };
  },
);
