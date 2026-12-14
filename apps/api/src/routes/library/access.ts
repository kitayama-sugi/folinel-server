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
      if (current.session.expiresAt.getTime() <= Date.now())
        throw new AccessRejected('unauthorized');
      return current.user.id;
    });
    return checked;
  } catch (error) {
    if (error instanceof AccessRejected)
      throw new LibraryError(
        error.status === 'forbidden' ? 'FORBIDDEN' : 'UNAUTHORIZED',
      );
    throw error;
  }
}
