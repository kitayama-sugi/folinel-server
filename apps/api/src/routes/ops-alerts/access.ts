import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';

export async function requireAlertAdmin(
  tx: SqliteTransaction,
  actor: ManagementInput,
  action: 'read' | 'publish' | 'test',
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, actor, {
    opsAlert: [action],
  });
  if (current.user.role !== 'super_admin') {
    throw new AccessRejected('forbidden');
  }
  return current.user;
}
