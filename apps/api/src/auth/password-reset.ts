import { sql } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { SqliteExecutor } from '../db/sqlite/client';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { user } from '../db/sqlite/schema';
import { sendPasswordResetCode } from '../email/smtp';
import { createTransactionAuth, EMAIL_OTP_EXPIRES_IN_SECONDS } from './config';
import { createStoredEmailOtp } from './otp-creation';

const emailInput = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const passwordResetRequestLimiter = new RateLimiterMemory({
  keyPrefix: 'password-reset-request',
  points: 3,
  duration: 60,
});
type FailureStatus =
  | 'invalid'
  | 'missing'
  | 'unverified'
  | 'banned'
  | 'limited'
  | 'delivery_failed';
export type PasswordResetRequestFailure = {
  status: FailureStatus;
  retryAfter?: number;
};
type RequestResult =
  | { status: 'sent'; data: { expiresAt: string; resendAfter: 60 } }
  | PasswordResetRequestFailure;
class RequestRejected extends Error {
  constructor(
    readonly status: FailureStatus,
    readonly retryAfter?: number,
  ) {
    super('找回密码申请被拒绝。');
  }
}

async function readUser(database: SqliteExecutor, email: string) {
  const rows = await database
    .select({
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      banned: user.banned,
      role: user.role,
      updatedAt: user.updatedAt,
    })
    .from(user)
    .where(sql`lower(${user.email}) = ${email}`)
    .limit(2);
  if (rows.length > 1 || (rows[0] && rows[0].email !== email))
    throw new Error('账号邮箱不符合规范化唯一约束。');
  return rows[0] ?? null;
}
function assertEligible(
  current: Awaited<ReturnType<typeof readUser>>,
): asserts current is NonNullable<Awaited<ReturnType<typeof readUser>>> {
  if (!current) throw new RequestRejected('missing');
  if (current.banned) throw new RequestRejected('banned');
  if (!current.emailVerified) throw new RequestRejected('unverified');
  if (
    current.role !== 'user' &&
    current.role !== 'admin' &&
    current.role !== 'super_admin'
  )
    throw new Error('账号角色不符合当前配置。');
}

export async function requestPasswordResetCode(
  input: { email: string },
  database: Database = db,
): Promise<RequestResult> {
  const parsed = emailInput.safeParse(input.email);
  if (!parsed.success) return { status: 'invalid' };
  const email = parsed.data;
  try {
    try {
      await passwordResetRequestLimiter.consume(email);
    } catch (error) {
      if (error instanceof RateLimiterRes)
        throw new RequestRejected(
          'limited',
          Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
        );
      throw error;
    }
    return await database.transaction(
      async (transaction): Promise<RequestResult> => {
        // 尚无用户行时也串行化同邮箱请求，事务结束释放，不建立申请编号。
        const current = await readUser(transaction, email);
        assertEligible(current);
        // 禁用域名仅限制注册／更换邮箱，不影响已有账号找回密码。
        const scoped = createTransactionAuth(transaction);
        const context = await scoped.$context;
        const identifier = `password-reset-request:${email}`;
        const previous =
          await context.internalAdapter.findVerificationValue(identifier);
        if (previous) {
          if (
            !Number.isFinite(previous.createdAt.getTime()) ||
            !Number.isFinite(previous.expiresAt.getTime()) ||
            previous.createdAt.getTime() > Date.now() ||
            previous.identifier !== identifier ||
            previous.value !== 'cooldown'
          )
            throw new Error('找回密码发送间隔数据异常。');
          const remaining = previous.createdAt.getTime() + 60_000 - Date.now();
          if (previous.expiresAt.getTime() > Date.now() && remaining > 0)
            throw new RequestRejected('limited', Math.ceil(remaining / 1000));
        }
        const expiresAt = new Date(
          Date.now() + EMAIL_OTP_EXPIRES_IN_SECONDS * 1000,
        );
        const otp = await createStoredEmailOtp(scoped, {
          email,
          type: 'forget-password',
          minimumExpiresAt: expiresAt,
        });
        await context.internalAdapter.deleteVerificationByIdentifier(
          identifier,
        );
        const interval = await context.internalAdapter.createVerificationValue({
          identifier,
          value: 'cooldown',
          expiresAt,
        });
        const savedInterval =
          await context.internalAdapter.findVerificationValue(identifier);
        if (
          !interval ||
          !savedInterval ||
          interval.identifier !== identifier ||
          interval.value !== 'cooldown' ||
          interval.expiresAt.getTime() !== expiresAt.getTime() ||
          !Number.isFinite(interval.createdAt.getTime()) ||
          interval.createdAt.getTime() <
            expiresAt.getTime() - EMAIL_OTP_EXPIRES_IN_SECONDS * 1000 ||
          interval.createdAt.getTime() > Date.now() ||
          savedInterval.id !== interval.id ||
          savedInterval.identifier !== identifier ||
          savedInterval.value !== 'cooldown' ||
          savedInterval.createdAt.getTime() !== interval.createdAt.getTime() ||
          savedInterval.expiresAt.getTime() !== expiresAt.getTime()
        )
          throw new Error('找回密码发送间隔保存失败。');
        try {
          await sendPasswordResetCode(email, otp);
        } catch {
          throw new RequestRejected('delivery_failed');
        }
        const after = await readUser(transaction, email);
        if (JSON.stringify(after) !== JSON.stringify(current))
          throw new Error('找回密码发码改变了账号状态。');
        assertEligible(after);
        if (expiresAt.getTime() <= Date.now())
          throw new Error('找回密码发码超过有效期。');
        return {
          status: 'sent',
          data: { expiresAt: expiresAt.toISOString(), resendAfter: 60 },
        };
      },
    );
  } catch (error) {
    if (error instanceof RequestRejected)
      return {
        status: error.status,
        ...(error.retryAfter === undefined
          ? {}
          : { retryAfter: error.retryAfter }),
      };
    throw error;
  }
}
