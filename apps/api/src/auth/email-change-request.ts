import { APIError } from 'better-auth/api';
import { eq, sql } from 'drizzle-orm';
import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import type { Database } from '../db/sqlite/runtime';
import { db } from '../db/sqlite/runtime';
import { auditEvent, user } from '../db/sqlite/schema';
import { collectEmailChangeCode } from '../email/email-change-delivery';
import { sendEmailChangeCode } from '../email/smtp';
import { createTransactionAuth, EMAIL_OTP_EXPIRES_IN_SECONDS } from './config';
import {
  assertEmailChangeSession,
  EmailChangeSessionError,
} from './email-change-state';
import { isEmailDomainBlocked } from './email-domain-policy';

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
    return await database.transaction(
      async (transaction): Promise<EmailChangeRequestResult> => {
        const scoped = createTransactionAuth(transaction, {
          readOnlySession: true,
        });
        const sessionInput = {
          headers: new Headers({ authorization: input.authorization }),
          query: { disableCookieCache: true, disableRefresh: true },
        };
        const initial = await scoped.api.getSession(sessionInput);
        assertEmailChangeSession(initial);
        const [actor] = await transaction
          .select({
            id: user.id,
            email: user.email,
            emailVerified: user.emailVerified,
            banned: user.banned,
          })
          .from(user)
          .where(eq(user.id, initial.user.id))
          .limit(1);
        if (!actor) throw new RequestRejected('unauthorized');
        if (actor.banned) throw new RequestRejected('forbidden');
        if (!actor.emailVerified) throw new RequestRejected('unverified');
        if (!z.email().max(254).safeParse(actor.email).success)
          throw new Error('当前账号邮箱数据异常。');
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
          const remaining = previous.createdAt.getTime() + 60_000 - Date.now();
          if (!Number.isFinite(remaining))
            throw new Error('发送间隔记录时间异常。');
          if (remaining > 0)
            throw new RequestRejected('limited', Math.ceil(remaining / 1_000));
        }
        if (actor.email.toLowerCase() === newEmail)
          throw new RequestRejected('unchanged');
        const checkTargetEmail = async () => {
          if (await isEmailDomainBlocked(newEmail, transaction))
            throw new RequestRejected('blocked');
          const [existing] = await transaction
            .select({ id: user.id })
            .from(user)
            .where(sql`lower(${user.email}) = ${newEmail}`)
            .limit(1);
          if (existing) throw new RequestRejected('occupied');
        };
        await checkTargetEmail();

        const expiresAt = new Date(
          Date.now() + EMAIL_OTP_EXPIRES_IN_SECONDS * 1_000,
        );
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
        if (result.success !== true) throw new Error('原生邮箱申请结果异常。');
        if (!code) {
          await checkTargetEmail();
          throw new Error('原生邮箱申请没有有效验证码回调。');
        }

        await context.internalAdapter.deleteVerificationByIdentifier(
          identifier,
        );
        // 仅用于跨进程发码间隔；不保存申请轮次、目标邮箱或确认状态。
        const interval = await context.internalAdapter.createVerificationValue({
          identifier,
          value: 'cooldown',
          expiresAt,
        });
        if (
          !interval ||
          interval.identifier !== identifier ||
          interval.value !== 'cooldown' ||
          interval.expiresAt.getTime() !== expiresAt.getTime() ||
          expiresAt.getTime() <= Date.now()
        )
          throw new Error('未能保存当前账号的发送间隔。');
        try {
          await sendEmailChangeCode(newEmail, code);
        } catch {
          throw new RequestRejected('delivery_failed');
        }
        // 邮件可能已被 SMTP 接受；状态变化仍须回滚，不允许提交失效申请。
        const finalSession = await scoped.api.getSession(sessionInput);
        assertEmailChangeSession(finalSession, actor.id);
        await checkTargetEmail();
        if (expiresAt.getTime() <= Date.now())
          throw new Error('本轮邮箱申请已经过期。');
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
            expiresAt: expiresAt.toISOString(),
          },
        };
      },
    );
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
