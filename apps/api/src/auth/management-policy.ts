import { and, asc, eq, inArray } from 'drizzle-orm';
import type { SqliteExecutor, SqliteTransaction } from '../db/sqlite/client';
import { session, user } from '../db/sqlite/schema';
import { auth, createTransactionAuth, readTransactionSession } from './config';

type ScopedAuth = ReturnType<typeof createTransactionAuth>;
export type AuthSession = NonNullable<
  Awaited<ReturnType<typeof auth.api.getSession>>
>;
export type ManagementInput = {
  actorUserId: string;
  authorization: string;
};
export type AccessFailure = { status: 'unauthorized' | 'forbidden' };
export class AccessRejected extends Error {
  constructor(readonly status: AccessFailure['status']) {
    super('当前账号或会话无权执行此操作。');
  }
}

export async function requireAccountSession(
  scoped: ScopedAuth,
  authorization: string,
  expectedUserId?: string,
): Promise<AuthSession> {
  if (!/^Bearer \S+$/i.test(authorization))
    throw new AccessRejected('unauthorized');
  const current = await scoped.api.getSession({
    headers: new Headers({ authorization }),
    query: { disableCookieCache: true, disableRefresh: true },
  });
  return validateAccountSession(current, expectedUserId);
}

export async function requireTransactionAccountSession(
  transaction: SqliteTransaction,
  authorization: string,
  expectedUserId?: string,
): Promise<AuthSession> {
  if (!/^Bearer \S+$/i.test(authorization))
    throw new AccessRejected('unauthorized');
  return validateAccountSession(
    await readTransactionSession(transaction, authorization),
    expectedUserId,
  );
}

function validateAccountSession(
  current: AuthSession | null,
  expectedUserId?: string,
): AuthSession {
  if (!current) throw new AccessRejected('unauthorized');
  if (
    (expectedUserId !== undefined && current.user.id !== expectedUserId) ||
    current.user.banned ||
    current.session.impersonatedBy
  )
    throw new AccessRejected('forbidden');
  if (
    current.user.role !== 'user' &&
    current.user.role !== 'admin' &&
    current.user.role !== 'super_admin'
  )
    throw new Error('会话账号角色不符合当前配置。');
  return current;
}

export async function requireAdminSession(
  scoped: ScopedAuth,
  input: ManagementInput,
  permissions: {
    user?: Array<'list' | 'get' | 'ban'>;
    auditEvent?: Array<'list'>;
    siteSettings?: Array<'read' | 'publish'>;
    vectorProvider?: Array<'read' | 'publish'>;
    aiProvider?: Array<'read' | 'publish' | 'test'>;
    opsAlert?: Array<'read' | 'publish' | 'test'>;
    opsBackup?: Array<'read' | 'publish' | 'test' | 'run'>;
    opsMetrics?: Array<'read'>;
    session?: Array<'list' | 'revoke'>;
    membership?: Array<'get'>;
    redemptionCode?: Array<'create' | 'list' | 'get' | 'disable'>;
    aiPrompt?: Array<'read' | 'publish'>;
    aiWallet?: Array<'read' | 'manage'>;
  },
) {
  const current = await requireAccountSession(
    scoped,
    input.authorization,
    input.actorUserId,
  );
  if (current.user.role !== 'admin' && current.user.role !== 'super_admin')
    throw new AccessRejected('forbidden');
  const allowed = await auth.api.userHasPermission({
    body: {
      role: current.user.role,
      permissions: { management: ['access'], ...permissions },
    },
  });
  if (!allowed.success) throw new AccessRejected('forbidden');
  return current;
}

export async function requireSuperAdminPermission(
  tx: SqliteTransaction,
  actor: ManagementInput,
  permissions: Parameters<typeof requireAdminSession>[2],
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAdminSession(scoped, actor, permissions);
  if (current.user.role !== 'super_admin') {
    throw new AccessRejected('forbidden');
  }
  return current.user;
}

export function canViewUser(
  actorRole: AuthSession['user']['role'],
  targetRole: string,
) {
  return (
    (actorRole === 'super_admin' &&
      ['user', 'admin', 'super_admin'].includes(targetRole)) ||
    (actorRole === 'admin' && targetRole === 'user')
  );
}
export function canManageUser(
  actorRole: AuthSession['user']['role'],
  targetRole: string,
) {
  return (
    (actorRole === 'super_admin' && ['user', 'admin'].includes(targetRole)) ||
    (actorRole === 'admin' && targetRole === 'user')
  );
}

export async function lockManagementUsers(
  database: SqliteExecutor,
  ids: string[],
) {
  // 与角色任免保持相同顺序；登录、密码／邮箱操作也先锁用户。
  return database
    .select()
    .from(user)
    .where(inArray(user.id, ids))
    .orderBy(asc(user.id));
}

export async function lockCurrentSession(
  database: SqliteExecutor,
  current: AuthSession,
) {
  const [locked] = await database
    .select()
    .from(session)
    .where(
      and(
        eq(session.id, current.session.id),
        eq(session.userId, current.user.id),
      ),
    )
    .limit(1);
  if (!locked || locked.expiresAt.getTime() <= Date.now())
    throw new AccessRejected('unauthorized');
  if (locked.impersonatedBy) throw new AccessRejected('forbidden');
  if (locked.token !== current.session.token)
    throw new Error('当前会话与锁定记录不符。');
  return locked;
}
