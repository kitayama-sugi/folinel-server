import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';

export async function requireBackupAdmin(
  tx: SqliteTransaction,
  actor: ManagementInput,
  action: 'read' | 'publish' | 'test' | 'run',
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, actor, {
    opsBackup: [action],
  });
  if (current.user.role !== 'super_admin') {
    throw new AccessRejected('forbidden');
  }
  return current.user;
}
