import { and, eq, sql } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import {
  account,
  auditEvent,
  session,
  user,
  verification,
} from '../db/sqlite/schema';
import { createTransactionAuth, EMAIL_OTP_ALLOWED_ATTEMPTS } from './config';
import {
  inspectOtpFailure,
  type OtpObservation,
  readStoredOtpState,
} from './otp-attempts';

const confirmationInput = z.object({
  email: z.string().min(1).max(254).trim().toLowerCase().pipe(z.email()),
  otp: z.string().regex(/^[0-9]{6}$/),
  password: z.string().min(8).max(128),
});
export const passwordResetConfirmLimiter = new RateLimiterMemory({
  keyPrefix: 'password-reset-confirm',
  points: 10,
  duration: 60,
});
type FailureStatus =
  | 'invalid'
  | 'missing'
  | 'unverified'
  | 'banned'
  | 'invalid_code'
  | 'expired'
  | 'exhausted'
  | 'unchanged'
  | 'not_set'
  | 'limited';
export type PasswordResetConfirmFailure = {
  status: FailureStatus;
  retryAfter?: number;
};
type ConfirmationResult =
  | { status: 'reset'; data: { reset: true } }
  | PasswordResetConfirmFailure;
class ConfirmationRejected extends Error {
  constructor(
    readonly status: FailureStatus,
    readonly retryAfter?: number,
  ) {
    super('找回密码确认被拒绝。');
  }
}

export async function confirmPasswordReset(
  input: { email: string; otp: string; password: string },
  database: Database = db,
): Promise<ConfirmationResult> {
  const parsed = confirmationInput.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  const { email, otp, password } = parsed.data;
  try {
    try {
      await passwordResetConfirmLimiter.consume(email);
    } catch (error) {
      if (error instanceof RateLimiterRes)
        throw new ConfirmationRejected(
          'limited',
          Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
        );
      throw error;
    }
    return await database.transaction(
      async (transaction): Promise<ConfirmationResult> => {
        // 与申请串行化同邮箱；用户行锁同时覆盖登录、改密码、停用和更换邮箱。
        const actors = await transaction
          .select()
          .from(user)
          .where(sql`lower(${user.email}) = ${email}`)
          .limit(2);
        const actor = actors[0];
        if (actors.length > 1 || (actor && actor.email !== email))
          throw new Error('账号邮箱不符合规范化唯一约束。');
        if (!actor) throw new ConfirmationRejected('missing');
        if (actor.banned) throw new ConfirmationRejected('banned');
        if (!actor.emailVerified) throw new ConfirmationRejected('unverified');
        if (
          actor.role !== 'user' &&
          actor.role !== 'admin' &&
          actor.role !== 'super_admin'
        )
          throw new Error('账号角色不符合当前配置。');

        const readCredentials = () =>
          transaction
            .select()
            .from(account)
            .where(
              and(
                eq(account.userId, actor.id),
                eq(account.providerId, 'credential'),
              ),
            )
            .limit(2);
        const credentials = await readCredentials();
        const credential = credentials[0];
        if (!credential) throw new ConfirmationRejected('not_set');
        if (credentials.length !== 1 || credential.accountId !== actor.id)
          throw new Error('账号密码凭据关系异常。');
        if (!credential.password) throw new ConfirmationRejected('not_set');

        const identifier = `forget-password-otp-${email}`;
        const codes = await transaction
          .select()
          .from(verification)
          .where(eq(verification.identifier, identifier))
          .limit(2);
        if (codes.length > 1) throw new Error('找回验证码存在重复记录。');
        const initialCode = codes[0];
        if (initialCode) {
          readStoredOtpState(initialCode.value);
          if (
            !Number.isFinite(initialCode.expiresAt.getTime()) ||
            !Number.isFinite(initialCode.createdAt.getTime()) ||
            initialCode.createdAt.getTime() > Date.now()
          )
            throw new Error('找回验证码时间记录异常。');
        }
        // 原生查码默认顺带清理全表过期记录；本接口只处理目标找回用途。
        const scoped = createTransactionAuth(transaction, {
          disableVerificationCleanup: true,
        });
        const context = await scoped.$context;
        const consumptions: OtpObservation[] = [];
        const consume = context.internalAdapter.consumeVerificationValue;
        const update = context.internalAdapter.updatePassword;
        const revoke = context.internalAdapter.deleteUserSessions;
        let writes = 0;
        let revocations = 0;
        let writtenHash: string | undefined;
        // 锁定版本先校验恢复、再最终消费；只核验库行为，不自行比较 OTP 或计数。
        context.internalAdapter.consumeVerificationValue = async (value) => {
          if (value !== identifier || consumptions.length >= 2)
            throw new Error('找回确认消费次数或用途异常。');
          const observation: OtpObservation = { calls: 1, identifier: value };
          consumptions.push(observation);
          observation.record = await consume(value);
          const record = observation.record;
          // 库消费可能恰好跨过期而返回空；这是过期拒绝，不是存储结构故障。
          if (
            !record &&
            initialCode &&
            initialCode.expiresAt.getTime() <= Date.now()
          )
            throw new ConfirmationRejected('expired');
          if (
            Boolean(record) !== Boolean(initialCode) ||
            (record &&
              (record.identifier !== identifier ||
                record.value !== initialCode?.value ||
                record.expiresAt.getTime() !==
                  initialCode?.expiresAt.getTime() ||
                (consumptions.length === 1 && record.id !== initialCode?.id)))
          )
            throw new Error('找回验证码消费记录与锁定记录不符。');
          return record;
        };
        context.internalAdapter.deleteUserSessions = async (userId) => {
          if (
            userId !== actor.id ||
            revocations !== 0 ||
            consumptions.length !== 2 ||
            !consumptions[1]?.record
          )
            throw new Error('找回重置会话撤销超出目标范围。');
          revocations += 1;
          return revoke(userId);
        };
        context.internalAdapter.updatePassword = async (userId, hash) => {
          if (
            userId !== actor.id ||
            writes !== 0 ||
            revocations !== 1 ||
            typeof hash !== 'string' ||
            !hash
          )
            throw new Error('找回重置密码写入超出目标范围。');
          writes += 1;
          writtenHash = hash;
          return update(userId, hash);
        };
        const outcome = await (async () => {
          try {
            return {
              ok: true as const,
              result: await scoped.api.resetPasswordEmailOTP({
                body: { email, otp, password },
                returnHeaders: true,
              }),
            };
          } catch (error) {
            return { ok: false as const, error };
          } finally {
            context.internalAdapter.consumeVerificationValue = consume;
            context.internalAdapter.updatePassword = update;
            context.internalAdapter.deleteUserSessions = revoke;
          }
        })();
        const [finalActor] = await transaction
          .select()
          .from(user)
          .where(eq(user.id, actor.id));
        if (JSON.stringify(finalActor) !== JSON.stringify(actor))
          throw new Error('找回确认改变了非密码账号状态。');
        const saved = await readCredentials();
        if (!outcome.ok) {
          if (
            writes !== 0 ||
            revocations !== 0 ||
            JSON.stringify(saved) !== JSON.stringify(credentials) ||
            consumptions.length > 1
          )
            throw outcome.error;
          const failure = await inspectOtpFailure(
            context,
            consumptions[0] ?? { calls: 0 },
            outcome.error,
          );
          if (!failure) throw outcome.error;
          if (
            failure.rollback ||
            (failure.status === 'expired' && consumptions.length > 0)
          )
            throw new ConfirmationRejected(failure.status);
          // 普通错误只提交官方的错误计数；耗尽消费回滚，保留计数五次。
          return { status: failure.status };
        }
        const finalCode = consumptions[1]?.record;
        const changed = saved[0];
        if (
          outcome.result.response.success !== true ||
          outcome.result.headers.has('set-cookie') ||
          outcome.result.headers.has('set-auth-token') ||
          consumptions.length !== 2 ||
          !finalCode ||
          readStoredOtpState(finalCode.value).attempts >=
            EMAIL_OTP_ALLOWED_ATTEMPTS ||
          (await context.internalAdapter.findVerificationValue(identifier)) ||
          writes !== 1 ||
          revocations !== 1 ||
          !writtenHash ||
          saved.length !== 1 ||
          !changed ||
          changed.password !== writtenHash ||
          JSON.stringify({
            ...changed,
            password: credential.password,
            updatedAt: credential.updatedAt,
          }) !== JSON.stringify(credential) ||
          !(await context.password.verify({
            hash: changed.password,
            password,
          }))
        )
          throw new Error('找回重置缺少真实消费或密码保存证明。');
        // 只有有效 OTP 完成证明后才判断等效；拒绝时全部回滚，同码可提交不同密码。
        if (
          await context.password.verify({ hash: credential.password, password })
        )
          throw new ConfirmationRejected('unchanged');
        const [remaining] = await transaction
          .select({ id: session.id })
          .from(session)
          .where(eq(session.userId, actor.id))
          .limit(1);
        if (remaining) throw new Error('找回重置会话撤销不完整。');
        await transaction.insert(auditEvent).values({
          actorUserId: actor.id,
          eventType: 'user.password_reset',
          target: actor.id,
          outcome: 'success',
        });
        if (finalCode.expiresAt.getTime() <= Date.now())
          throw new ConfirmationRejected('expired');
        return { status: 'reset', data: { reset: true } };
      },
    );
  } catch (error) {
    if (error instanceof ConfirmationRejected)
      return {
        status: error.status,
        ...(error.retryAfter === undefined
          ? {}
          : { retryAfter: error.retryAfter }),
      };
    throw error;
  }
}
