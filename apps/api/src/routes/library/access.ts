import { enforceDevicePolicy } from '../../auth/login-devices';
import {
  AccessRejected,
  requireTransactionAccountSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { db } from '../../db/sqlite/runtime';
import { LibraryError } from './errors';
export async function withOwner<T>(
  authorization: string,
  work: (tx: SqliteTransaction, owner: string) => Promise<T>,
) {
  if (!/^Bearer \S+$/i.test(authorization))
    throw new LibraryError('UNAUTHORIZED');
  try {
    const checked = await db.transaction(async (tx) => {
      const current = await requireTransactionAccountSession(tx, authorization);
      if (!current.session.deviceId) throw new AccessRejected('unauthorized');
      const policy = await enforceDevicePolicy(tx, current.user.id);
      // 被清退的会话返回事务结果，先提交撤销与审计，再在事务外拒绝请求。
      if (policy.removed.has(current.session.id))
        return { authorized: false } as const;
      const result = await work(tx, current.user.id);
      if (current.session.expiresAt.getTime() <= Date.now())
        throw new AccessRejected('unauthorized');
      return { authorized: true, result } as const;
    });
    if (!checked.authorized) throw new AccessRejected('unauthorized');
    return checked.result;
  } catch (error) {
    if (error instanceof AccessRejected)
      throw new LibraryError(
        error.status === 'forbidden' ? 'FORBIDDEN' : 'UNAUTHORIZED',
      );
    throw error;
  }
}
