import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  requireAccountSession,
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
    return await db.transaction(async (tx) => {
      const scoped = createTransactionAuth(tx, {
        readOnlySession: true,
        disableVerificationCleanup: true,
      });
      const current = await requireAccountSession(scoped, authorization);
      if (!current.session.deviceId) throw new AccessRejected('unauthorized');
      const result = await work(tx, current.user.id);
      if (current.session.expiresAt.getTime() <= Date.now())
        throw new AccessRejected('unauthorized');
      return result;
    });
  } catch (error) {
    if (error instanceof AccessRejected)
      throw new LibraryError(
        error.status === 'forbidden' ? 'FORBIDDEN' : 'UNAUTHORIZED',
      );
    throw error;
  }
}
