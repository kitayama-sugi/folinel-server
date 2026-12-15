import { APIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { SqliteTransaction } from '../db/sqlite/client';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, user } from '../db/sqlite/schema';
import { collectEmailChangeCode } from '../email/email-change-delivery';
import { sendEmailChangeCode } from '../email/smtp';
import { createTransactionAuth } from './config';
import {
  assertEmailChangeSession,
  EmailChangeSessionError,
} from './email-change-state';
import { isEmailDomainBlocked } from './email-domain-policy';
import {
  prepareEmailOtp,
  publishEmailOtp,
  withDeliverySlot,
} from './otp-creation';

const normalizedEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(254));

export const emailChangeRequestLimiter = new RateLimiterMemory({
  keyPrefix: 'email-change-request',
  points: 3,
  duration: 60,
});

type FailureStatus =
  | 'invalid'
  | 'unauthorized'
  | 'forbidden'
  | 'unverified'
  | 'stale'
  | 'blocked'
  | 'unchanged'
  | 'occupied'
  | 'limited'
  | 'delivery_failed';

type EmailChangeRequestResult =
  | {
      status: 'requested';
      data: { newEmail: string; expiresAt: string };
    }
  | { status: FailureStatus; retryAfter?: number };

class RequestRejected extends Error {
  constructor(
    readonly status: FailureStatus,
    readonly retryAfter?: number,
  ) {
    super('申请更换邮箱被拒绝。');
  }
}

export async function requestEmailChange(
  input: { authorization: string; newEmail: string },
  database: Database = db,
): Promise<EmailChangeRequestResult> {
  const parsed = normalizedEmail.safeParse(input.newEmail);
  if (!parsed.success) return { status: 'invalid' };
  const newEmail = parsed.data;
  try {
    return await withDeliverySlot<EmailChangeRequestResult>(async (reserve) => {
      const sessionInput = {
        headers: new Headers({ authorization: input.authorization }),
        query: { disableCookieCache: true, disableRefresh: true },
      };
      const readActor = async (transaction: SqliteTransaction, id: string) => {
        const [actor] = await transaction
          .select({
            id: user.id,
            email: user.email,
            emailVerified: user.emailVerified,
            banned: user.banned,
          })
          .from(user)
          .where(eq(user.id, id))
          .limit(1);
        if (!actor) throw new RequestRejected('unauthorized');
        if (actor.banned) throw new RequestRejected('forbidden');
        if (!actor.emailVerified) throw new RequestRejected('unverified');
        if (!z.email().max(254).safeParse(actor.email).success)
          throw new Error('当前账号邮箱数据异常。');
        return actor;
      };
      const checkTargetEmail = async (transaction: SqliteTransaction) => {
        if (await isEmailDomainBlocked(newEmail, transaction))
          throw new RequestRejected('blocked');
        const [existing] = await transaction
          .select({ id: user.id })
          .from(user)
          .where(sql`lower(${user.email}) = ${newEmail}`)
          .limit(1);
        if (existing) throw new RequestRejected('occupied');
      };
      const { actor, prepared } = await database.transaction(
        async (transaction) => {
          const scoped = createTransactionAuth(transaction, {
            readOnlySession: true,
          });
          const initial = await scoped.api.getSession(sessionInput);
          assertEmailChangeSession(initial);
          const actor = await readActor(transaction, initial.user.id);
          const current = await scoped.api.getSession(sessionInput);
          assertEmailChangeSession(current, actor.id);

          try {
            await emailChangeRequestLimiter.consume(actor.id);
          } catch (error) {
            if (error instanceof RateLimiterRes) {
              throw new RequestRejected(
                'limited',
                Math.max(1, Math.ceil(error.msBeforeNext / 1_000)),
              );
            }
            throw error;
          }
          const context = await scoped.$context;
          const identifier = `email-change-request:${actor.id}`;
          const previous =
            await context.internalAdapter.findVerificationValue(identifier);
          if (previous && previous.expiresAt.getTime() > Date.now()) {
            if (previous.identifier !== identifier)
              throw new Error('发送间隔记录不符合当前账号。');
            const remaining =
              previous.createdAt.getTime() + 60_000 - Date.now();
            if (!Number.isFinite(remaining))
              throw new Error('发送间隔记录时间异常。');
            if (remaining > 0)
              throw new RequestRejected(
                'limited',
                Math.ceil(remaining / 1_000),
              );
          }
          if (actor.email.toLowerCase() === newEmail)
            throw new RequestRejected('unchanged');
          await checkTargetEmail(transaction);
          if (!reserve(identifier)) throw new RequestRejected('limited', 1);
          const prepared = await prepareEmailOtp(
            transaction,
            scoped,
            identifier,
            async () => {
              const { result, code } = await collectEmailChangeCode(
                actor.id,
                newEmail,
                async () => {
                  try {
                    return await scoped.api.requestEmailChangeEmailOTP({
                      body: { newEmail },
                      headers: sessionInput.headers,
                    });
                  } catch (error) {
                    if (error instanceof APIError && error.statusCode === 401) {
                      if (!(await scoped.api.getSession(sessionInput)))
                        throw new RequestRejected('unauthorized');
                      throw new Error('邮箱申请认证结果与当前会话不符。');
                    }
                    throw error;
                  }
                },
              );
              if (result.success !== true)
                throw new Error('原生邮箱申请结果异常。');
              if (!code) {
                await checkTargetEmail(transaction);
                throw new Error('原生邮箱申请没有有效验证码回调。');
              }

              return code;
            },
          );
          return { actor, prepared };
        },
      );
      try {
        await sendEmailChangeCode(newEmail, prepared.code);
      } catch {
        throw new RequestRejected('delivery_failed');
      }
      // 邮件可能已被 SMTP 接受；状态变化仍须回滚，不允许提交失效申请。
      return database.transaction(
        async (transaction): Promise<EmailChangeRequestResult> => {
          const after = await readActor(transaction, actor.id);
          if (after.email !== actor.email)
            throw new RequestRejected('unauthorized');
          const scoped = createTransactionAuth(transaction, {
            readOnlySession: true,
          });
          const finalSession = await scoped.api.getSession(sessionInput);
          assertEmailChangeSession(finalSession, actor.id);
          await checkTargetEmail(transaction);
          await publishEmailOtp(transaction, prepared);
          await transaction.insert(auditEvent).values({
            actorUserId: actor.id,
            eventType: 'user.email_change_requested',
            target: actor.id,
            outcome: 'success',
          });
          return {
            status: 'requested',
            data: {
              newEmail,
              expiresAt: prepared.expiresAt.toISOString(),
            },
          };
        },
      );
    });
  } catch (error) {
    // 所有预期失败同样先退出并回滚事务，不能提交已生成的 OTP 或部分申请。
    if (error instanceof EmailChangeSessionError)
      return { status: error.status };
    if (error instanceof RequestRejected) {
      return {
        status: error.status,
        ...(error.retryAfter === undefined
          ? {}
          : { retryAfter: error.retryAfter }),
      };
    }
    if (error instanceof APIError && error.statusCode === 403)
      return { status: 'forbidden' };
    throw error;
  }
}
