import { APIError } from 'better-auth/api';
import { and, eq, ne, sql } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, session, user } from '../db/sqlite/schema';
import { createTransactionAuth, EMAIL_OTP_ALLOWED_ATTEMPTS } from './config';
import {
  assertEmailChangeSession,
  EmailChangeSessionError,
} from './email-change-state';
import { isEmailDomainBlocked } from './email-domain-policy';
import {
  inspectOtpFailure,
  readStoredOtpState as storedOTPState,
} from './otp-attempts';

const confirmationInput = z.object({
  newEmail: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  otp: z.string().regex(/^[0-9]{6}$/),
});

export const emailChangeConfirmLimiter = new RateLimiterMemory({
  keyPrefix: 'email-change-confirm',
  points: 10,
  duration: 60,
});

type FailureStatus =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'unverified'
  | 'stale'
  | 'expired'
  | 'unchanged'
  | 'exhausted'
  | 'blocked'
  | 'occupied'
  | 'invalid_code'
  | 'limited';

type ConfirmationResult =
  | {
      status: 'changed';
      data: { id: string; email: string; emailVerified: true };
    }
  | { status: FailureStatus; retryAfter?: number };

class ConfirmationRejected extends Error {
  constructor(
    readonly status: FailureStatus,
    readonly retryAfter?: number,
  ) {
    super('更换邮箱确认被拒绝。');
  }
}

export async function confirmEmailChange(
  input: { authorization: string; newEmail: string; otp: string },
  database: Database = db,
): Promise<ConfirmationResult> {
  const parsed = confirmationInput.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  const { newEmail, otp } = parsed.data;
  try {
    return await database.transaction(
      async (transaction): Promise<ConfirmationResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const sessionInput = {
          headers: new Headers({ authorization: input.authorization }),
          query: { disableCookieCache: true, disableRefresh: true },
        };
        const initial = await scoped.api.getSession(sessionInput);
        assertEmailChangeSession(initial);
        const actorFields = {
          id: user.id,
          email: user.email,
          emailVerified: user.emailVerified,
          banned: user.banned,
          role: user.role,
          updatedAt: user.updatedAt,
        };
        const readActor = async () =>
          (
            await transaction
              .select(actorFields)
              .from(user)
              .where(eq(user.id, initial.user.id))
              .limit(1)
          )[0];
        const [actor] = await transaction
          .select(actorFields)
          .from(user)
          .where(eq(user.id, initial.user.id))
          .limit(1);
        if (!actor) throw new ConfirmationRejected('unauthorized');
        if (actor.banned) throw new ConfirmationRejected('forbidden');
        if (!actor.emailVerified) throw new ConfirmationRejected('unverified');
        const current = await scoped.api.getSession(sessionInput);
        assertEmailChangeSession(current, actor.id);
        const [lockedSession] = await transaction
          .select({
            id: session.id,
            userId: session.userId,
            expiresAt: session.expiresAt,
            createdAt: session.createdAt,
            impersonatedBy: session.impersonatedBy,
          })
          .from(session)
          .where(
            and(
              eq(session.id, current.session.id),
              eq(session.userId, actor.id),
            ),
          )
          .limit(1);
        if (!lockedSession || lockedSession.expiresAt.getTime() <= Date.now()) {
          throw new ConfirmationRejected('unauthorized');
        }
        assertEmailChangeSession(
          { ...current, session: { ...current.session, ...lockedSession } },
          actor.id,
        );

        try {
          await emailChangeConfirmLimiter.consume(actor.id);
        } catch (error) {
          if (error instanceof RateLimiterRes) {
            throw new ConfirmationRejected(
              'limited',
              Math.max(1, Math.ceil(error.msBeforeNext / 1_000)),
            );
          }
          throw error;
        }
        const context = await scoped.$context;
        if (newEmail === actor.email.toLowerCase())
          throw new ConfirmationRejected('unchanged');
        const checkTarget = async () => {
          if (await isEmailDomainBlocked(newEmail, transaction))
            throw new ConfirmationRejected('blocked');
          const [other] = await transaction
            .select({ id: user.id })
            .from(user)
            .where(
              and(
                sql`lower(${user.email}) = ${newEmail}`,
                ne(user.id, actor.id),
              ),
            )
            .limit(1);
          if (other) throw new ConfirmationRejected('occupied');
        };
        await checkTarget();
        const assertUnchanged = async () => {
          const after = await readActor();
          if (
            !after ||
            after.email !== actor.email ||
            after.emailVerified !== actor.emailVerified ||
            after.role !== actor.role ||
            after.banned !== actor.banned ||
            after.updatedAt.getTime() !== actor.updatedAt.getTime()
          ) {
            throw new Error('失败验证码验证改变了账号。');
          }
        };

        type Consumed = Awaited<
          ReturnType<typeof context.internalAdapter.consumeVerificationValue>
        >;
        const observation: {
          calls: number;
          updates: number;
          identifier?: string;
          record?: Consumed;
        } = { calls: 0, updates: 0 };
        const originalConsume =
          context.internalAdapter.consumeVerificationValue;
        const originalUpdate = context.internalAdapter.updateUser;
        context.internalAdapter.consumeVerificationValue = async (
          otpIdentifier,
        ) => {
          observation.calls += 1;
          if (observation.calls !== 1)
            throw new Error('原生确认重复消费验证码。');
          observation.identifier = otpIdentifier;
          observation.record = await originalConsume(otpIdentifier);
          return observation.record;
        };
        context.internalAdapter.updateUser = async (userId, data) => {
          if (
            userId !== actor.id ||
            data.email !== newEmail ||
            data.emailVerified !== true ||
            Object.keys(data).some(
              (key) => key !== 'email' && key !== 'emailVerified',
            ) ||
            observation.calls !== 1 ||
            !observation.record ||
            observation.record.identifier !== observation.identifier ||
            observation.updates !== 0
          ) {
            throw new Error('原生邮箱更新超出当前账号及字段范围。');
          }
          storedOTPState(observation.record.value);
          observation.updates += 1;
          return originalUpdate(userId, data);
        };
        const outcome = await (async () => {
          try {
            return {
              ok: true as const,
              result: await scoped.api.changeEmailEmailOTP({
                body: { newEmail, otp },
                headers: sessionInput.headers,
              }),
            };
          } catch (error) {
            return { ok: false as const, error };
          } finally {
            // 仅接入本次事务实例，不修改全局认证行为，也不保留敏感观察状态。
            context.internalAdapter.consumeVerificationValue = originalConsume;
            context.internalAdapter.updateUser = originalUpdate;
          }
        })();

        if (!outcome.ok) {
          const error = outcome.error;
          if (error instanceof APIError && error.statusCode === 401) {
            if (!(await scoped.api.getSession(sessionInput)))
              throw new ConfirmationRejected('unauthorized');
            throw new Error('原生确认身份结果与数据库会话不符。');
          }
          if (!(error instanceof APIError) || observation.updates !== 0)
            throw error;
          await assertUnchanged();
          if (
            observation.record &&
            observation.record.expiresAt.getTime() <= Date.now()
          )
            throw new ConfirmationRejected('expired');
          const failure = await inspectOtpFailure(context, observation, error);
          if (failure) {
            if (failure.rollback)
              throw new ConfirmationRejected(failure.status);
            return { status: failure.status };
          }
          await checkTarget();
          throw error;
        }

        if (
          outcome.result.success !== true ||
          observation.calls !== 1 ||
          !observation.identifier ||
          !observation.record ||
          observation.updates !== 1
        )
          throw new Error('原生确认缺少完成证明。');
        const beforeOTP = storedOTPState(observation.record.value);
        if (
          beforeOTP.attempts >= EMAIL_OTP_ALLOWED_ATTEMPTS ||
          (await context.internalAdapter.findVerificationValue(
            observation.identifier,
          ))
        ) {
          throw new Error('原生确认没有单次消费有效验证码。');
        }
        const after = await readActor();
        if (
          !after ||
          after.email !== newEmail ||
          !after.emailVerified ||
          after.role !== actor.role ||
          after.banned !== actor.banned
        )
          throw new Error('原生确认改变了非目标身份。');
        const finalSession = await scoped.api.getSession(sessionInput);
        assertEmailChangeSession(finalSession, actor.id);
        if (finalSession.session.id !== lockedSession.id)
          throw new Error('确认后当前会话改变。');
        if (observation.record.expiresAt.getTime() <= Date.now())
          throw new ConfirmationRejected('expired');
        await checkTarget();

        // 原生撤销 API 的枚举默认最多 100 条；官方 adapter 条件删除不受该上限影响。
        const deleted = await context.adapter.deleteMany({
          model: 'session',
          where: [
            { field: 'userId', value: actor.id },
            { field: 'id', value: lockedSession.id, operator: 'ne' },
          ],
        });
        if (!Number.isSafeInteger(deleted) || deleted < 0)
          throw new Error('会话撤销结果异常。');
        const [remaining] = await transaction
          .select({ id: session.id })
          .from(session)
          .where(
            and(eq(session.userId, actor.id), ne(session.id, lockedSession.id)),
          )
          .limit(1);
        if (remaining) throw new Error('其他会话撤销不完整。');
        await transaction.insert(auditEvent).values({
          actorUserId: actor.id,
          eventType: 'user.email_changed',
          target: actor.id,
          outcome: 'success',
        });
        return {
          status: 'changed',
          data: { id: actor.id, email: newEmail, emailVerified: true },
        };
      },
    );
  } catch (error) {
    if (error instanceof EmailChangeSessionError)
      return { status: error.status };
    if (error instanceof ConfirmationRejected) {
      return {
        status: error.status,
        ...(error.retryAfter === undefined
          ? {}
          : { retryAfter: error.retryAfter }),
      };
    }
    throw error;
  }
}
