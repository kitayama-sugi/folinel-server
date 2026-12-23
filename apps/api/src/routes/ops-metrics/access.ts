import { createTransactionAuth } from '../../auth/config';
import {
  AccessRejected,
  type ManagementInput,
  requireAdminSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';

export async function requireMetricsAdmin(
  tx: SqliteTransaction,
  actor: ManagementInput,
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, actor, {
    opsMetrics: ['read'],
  });
  if (current.user.role !== 'super_admin') {
    throw new AccessRejected('forbidden');
  }
  return current.user;
}
