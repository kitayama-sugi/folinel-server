import { APIError } from 'better-auth/api';
import { asc, inArray } from 'drizzle-orm';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, user } from '../db/sqlite/schema';
import { auth, createTransactionAuth } from './config';

type ChangeAdminRoleResult =
  | { status: 'changed'; id: string; role: 'admin' | 'user' }
  | {
      status:
        | 'unauthorized'
        | 'forbidden'
        | 'missing'
        | 'already_admin'
        | 'not_admin'
        | 'banned'
        | 'unverified';
    };

export async function changeAdminRole(
  input: {
    actorUserId: string;
    targetUserId: string;
    role: 'admin' | 'user';
    authorization: string;
  },
  database: Database = db,
): Promise<ChangeAdminRoleResult> {
  try {
    return await database.transaction(
      async (transaction): Promise<ChangeAdminRoleResult> => {
        // 双用户操作按同一顺序锁定，权限变化和目标角色变化不能交叉提交。
        const records = await transaction
          .select({
            id: user.id,
            role: user.role,
            banned: user.banned,
            emailVerified: user.emailVerified,
          })
          .from(user)
          .where(inArray(user.id, [input.actorUserId, input.targetUserId]))
          .orderBy(asc(user.id));
        const actor = records.find((record) => record.id === input.actorUserId);
        if (actor?.role !== 'super_admin' || actor.banned)
          return { status: 'forbidden' };

        const permission = await auth.api.userHasPermission({
          body: {
            role: actor.role,
            permissions: { management: ['access'], user: ['set-role'] },
          },
        });
        if (!permission.success) return { status: 'forbidden' };

        const transactionAuth = createTransactionAuth(transaction);
        const session = await transactionAuth.api.getSession({
          headers: new Headers({ authorization: input.authorization }),
          query: { disableCookieCache: true, disableRefresh: true },
        });
        if (!session) return { status: 'unauthorized' };
        if (
          session.user.id !== actor.id ||
          session.user.role !== 'super_admin' ||
          session.user.banned ||
          session.session.impersonatedBy
        ) {
          return { status: 'forbidden' };
        }

        const target = records.find(
          (record) => record.id === input.targetUserId,
        );
        if (
          input.actorUserId === input.targetUserId ||
          target?.role === 'super_admin'
        ) {
          return { status: 'forbidden' };
        }
        if (!target) return { status: 'missing' };
        if (input.role === 'admin') {
          if (target.role === 'admin') return { status: 'already_admin' };
          if (target.banned) return { status: 'banned' };
          if (!target.emailVerified) return { status: 'unverified' };
        } else if (target.role !== 'admin') {
          return { status: 'not_admin' };
        }
        // 撤销只收回管理员角色，不解除停用或改变邮箱验证状态。

        // 官方角色设置和项目审计都使用本次事务；不转发客户端 Cookie。
        const updated = await transactionAuth.api.setRole({
          body: { userId: target.id, role: input.role },
          headers: new Headers({ authorization: input.authorization }),
        });
        if (updated.user.id !== target.id || updated.user.role !== input.role) {
          throw new Error('管理员角色变更返回结果不符合预期。');
        }
        await transaction.insert(auditEvent).values({
          actorUserId: actor.id,
          eventType:
            input.role === 'admin'
              ? 'user.admin_granted'
              : 'user.admin_revoked',
          target: target.id,
          outcome: 'success',
        });
        return { status: 'changed', id: target.id, role: input.role };
      },
    );
  } catch (error) {
    // 先退出并回滚事务，再映射库错误；库可能已完成角色更新才抛出异常。
    if (error instanceof APIError) {
      if (error.statusCode === 401) return { status: 'unauthorized' };
      if (error.statusCode === 403) return { status: 'forbidden' };
    }
    throw error;
  }
}
