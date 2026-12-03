import { eq } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { createTransactionAuth } from '../../auth/config';
import { enforceDevicePolicy } from '../../auth/login-devices';
import {
  lockCurrentSession,
  requireAccountSession,
} from '../../auth/management-policy';
import type { SqliteTransaction } from '../../db/sqlite/client';
import { auditEvent, session } from '../../db/sqlite/schema';
import { QrLoginError, qrKnownError } from './errors';

export const qrCreationLimiter = new RateLimiterMemory({
  points: 30,
  duration: 60,
});
export const qrPollingLimiter = new RateLimiterMemory({
  points: 600,
  duration: 60,
});
export const qrReviewLimiter = new RateLimiterMemory({
  points: 30,
  duration: 60,
});
export async function consumeQrLimit(limiter: RateLimiterMemory, key: string) {
  try {
    await limiter.consume(key);
  } catch (error) {
    if (error instanceof RateLimiterRes)
      throw new QrLoginError(
        'RATE_LIMITED',
        Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
      );
    throw error;
  }
}
export async function requireQrActor(
  tx: SqliteTransaction,
  authorization: string,
) {
  const scoped = createTransactionAuth(tx, {
    readOnlySession: true,
    disableVerificationCleanup: true,
  });
  const current = await requireAccountSession(scoped, authorization);
  if (!current.user.emailVerified) throw new QrLoginError('EMAIL_NOT_VERIFIED');
  const locked = await lockCurrentSession(tx, current);
  if (!locked.deviceId) throw new QrLoginError('UNAUTHORIZED');
  const policy = await enforceDevicePolicy(tx, current.user.id);
  if (policy.removed.has(locked.id) || locked.expiresAt.getTime() <= Date.now())
    throw new QrLoginError('UNAUTHORIZED');
  return { current, scoped };
}
export async function requireQrApproval(
  tx: SqliteTransaction,
  sessionId: string | null,
  userId: string | null,
) {
  if (!sessionId || !userId)
    throw new QrLoginError('QR_LOGIN_APPROVAL_INVALID');
  const [source] = await tx
    .select()
    .from(session)
    .where(eq(session.id, sessionId));
  if (!source || source.userId !== userId)
    throw new QrLoginError('QR_LOGIN_APPROVAL_INVALID');
  try {
    const actor = await requireQrActor(tx, `Bearer ${source.token}`);
    if (actor.current.user.id !== userId)
      throw new QrLoginError('QR_LOGIN_APPROVAL_INVALID');
    return actor.current;
  } catch (error) {
    // 领取方是桌面；手机在途失效统一报告授权失效，未知存储错误仍须向外回滚。
    if (qrKnownError(error))
      throw new QrLoginError('QR_LOGIN_APPROVAL_INVALID');
    throw error;
  }
}
export async function writeQrAudit(
  tx: SqliteTransaction,
  userId: string,
  requestId: string,
  eventType:
    | 'session.qr_approved'
    | 'session.qr_denied'
    | 'session.qr_logged_in',
) {
  const [saved] = await tx
    .insert(auditEvent)
    .values({
      actorUserId: userId,
      target: requestId,
      eventType,
      outcome: 'success',
    })
    .returning();
  if (
    !saved ||
    saved.actorUserId !== userId ||
    saved.target !== requestId ||
    saved.eventType !== eventType
  )
    throw new Error('扫码登录审计保存失败。');
}
