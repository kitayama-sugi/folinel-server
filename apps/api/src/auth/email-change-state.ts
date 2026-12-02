import type { auth } from './config';

type AuthSession = NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;

export class EmailChangeSessionError extends Error {
  constructor(
    readonly status: 'unauthorized' | 'forbidden' | 'unverified' | 'stale',
  ) {
    super('当前会话不能变更邮箱。');
  }
}

export function assertEmailChangeSession(
  current: AuthSession | null,
  expectedUserId?: string,
): asserts current is AuthSession {
  if (!current) throw new EmailChangeSessionError('unauthorized');
  if (
    (expectedUserId !== undefined && current.user.id !== expectedUserId) ||
    current.user.banned ||
    current.session.impersonatedBy
  )
    throw new EmailChangeSessionError('forbidden');
  if (!current.user.emailVerified)
    throw new EmailChangeSessionError('unverified');
  const createdAt = current.session.createdAt.getTime();
  const now = Date.now();
  if (
    !Number.isFinite(createdAt) ||
    createdAt > now ||
    now - createdAt >= 15 * 60_000
  ) {
    throw new EmailChangeSessionError('stale');
  }
}
