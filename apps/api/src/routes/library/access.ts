import { enforceDevicePolicy } from '../../auth/login-devices';
import {
  AccessRejected,
  requireTransactionAccountSession,
} from '../../auth/management-policy';
import { db } from '../../db/sqlite/runtime';
import { LibraryError } from './errors';
export async function syncOwner(authorization: string) {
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
      if (current.session.expiresAt.getTime() <= Date.now())
        throw new AccessRejected('unauthorized');
      return { authorized: true, owner: current.user.id } as const;
    });
    if (!checked.authorized) throw new AccessRejected('unauthorized');
    return checked.owner;
  } catch (error) {
    if (error instanceof AccessRejected)
      throw new LibraryError(
        error.status === 'forbidden' ? 'FORBIDDEN' : 'UNAUTHORIZED',
      );
    throw error;
  }
}
