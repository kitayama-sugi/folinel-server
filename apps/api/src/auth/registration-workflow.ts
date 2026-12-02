import { RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';
import { z } from 'zod';
import { trackEmailDelivery } from '../email/delivery-context';
import { sendRegistrationCode } from '../email/smtp';
import {
  createDeviceLoginAttempt,
  type DeviceLoginAttempt,
  DeviceLoginError,
} from './device-policy';
import {
  EMAIL_OTP_ALLOWED_ATTEMPTS,
  EMAIL_OTP_EXPIRES_IN_SECONDS,
} from './options';
import {
  inspectOtpFailure,
  type OtpObservation,
  readStoredOtpState,
} from './otp-attempts';
import { createStoredEmailOtp } from './otp-creation';
import type { createSqliteAuth } from './sqlite';

// 注册证明与密码保存只维护一份流程；存储接入仅提供本流程实际用到的事务操作。
export interface RegistrationUser {
  id: string;
  email: string;
  emailVerified: boolean;
  role: string;
  banned: boolean | null;
  updatedAt: Date;
}
interface RegistrationTransaction {
  auth: ReturnType<typeof createSqliteAuth>;
  readUser(): Promise<RegistrationUser | null>;
  isDomainBlocked(): Promise<boolean>;
  readCredentials(
    userId: string,
  ): Promise<{ providerId: string; password: string | null }[]>;
  hasOtherSessions(userId: string, sessionId: string): Promise<boolean>;
  recordRegistration(userId: string): Promise<void>;
  recordDeviceLogin(attempt: DeviceLoginAttempt): Promise<void>;
  assertDeviceLoginSaved(
    attempt: DeviceLoginAttempt,
    sessionId: string,
  ): Promise<void>;
}
export interface RegistrationStorage {
  transaction<T>(
    email: string,
    deviceLogin: DeviceLoginAttempt | null,
    work: (transaction: RegistrationTransaction) => Promise<T>,
  ): Promise<T>;
}

const emailInput = z.string().trim().toLowerCase().pipe(z.email().max(254));
const verificationInput = z.object({
  email: emailInput,
  password: z.string().min(8).max(128),
  otp: z.string().regex(/^[0-9]{6}$/),
  deviceToken: z.string().optional(),
});
const signedInput = z.object({
  token: z.string().min(1).max(1024),
  user: z.object({
    id: z.string().min(1).max(128),
    email: z.email(),
    emailVerified: z.literal(true),
    role: z.literal('user'),
  }),
});
export const registrationCodeLimiter = new RateLimiterMemory({
  keyPrefix: 'registration-code',
  points: 3,
  duration: 60,
});
export const registrationConfirmLimiter = new RateLimiterMemory({
  keyPrefix: 'registration-confirm',
  points: 10,
  duration: 60,
});

export type RegistrationFailureStatus =
  | 'invalid'
  | 'blocked'
  | 'forbidden'
  | 'already_registered'
  | 'invalid_code'
  | 'exhausted'
  | 'expired'
  | 'limited'
  | 'delivery_failed';
// 仅确认阶段使用；发码不读取设备秘密或占用名额。
type RegistrationDeviceFailureStatus = 'device_credential' | 'device_limit';
export type RegistrationFailure = {
  status: RegistrationFailureStatus | RegistrationDeviceFailureStatus;
  retryAfter?: number;
};
type CodeResult =
  | { status: 'sent'; data: { expiresAt: string; resendAfter: 60 } }
  | RegistrationFailure;
type VerificationResult =
  | {
      status: 'registered';
      data: { token: string; user: z.infer<typeof signedInput>['user'] };
      deviceToken: string;
    }
  | RegistrationFailure;
class RegistrationRejected extends Error {
  constructor(
    readonly status: RegistrationFailureStatus,
    readonly retryAfter?: number,
  ) {
    super('注册请求被拒绝。');
  }
}
function assertEligible(current: RegistrationUser | null) {
  if (current?.emailVerified)
    throw new RegistrationRejected('already_registered');
  if (current && (current.banned || current.role !== 'user'))
    throw new RegistrationRejected('forbidden');
}
async function checkDomain(transaction: RegistrationTransaction) {
  if (await transaction.isDomainBlocked())
    throw new RegistrationRejected('blocked');
}
async function consume(limiter: RateLimiterMemory, email: string) {
  try {
    await limiter.consume(email);
  } catch (error) {
    if (error instanceof RateLimiterRes)
      throw new RegistrationRejected(
        'limited',
        Math.max(1, Math.ceil(error.msBeforeNext / 1000)),
      );
    throw error;
  }
}
function rejected(error: unknown): RegistrationFailure {
  if (error instanceof DeviceLoginError)
    return {
      status:
        error.reason === 'invalid'
          ? 'invalid'
          : error.reason === 'credential'
            ? 'device_credential'
            : 'device_limit',
    };
  if (error instanceof RegistrationRejected)
    return {
      status: error.status,
      ...(error.retryAfter === undefined
        ? {}
        : { retryAfter: error.retryAfter }),
    };
  throw error;
}

async function requestRegistrationCode(
  input: { email: string },
  database: RegistrationStorage,
): Promise<CodeResult> {
  const parsed = emailInput.safeParse(input.email);
  if (!parsed.success) return { status: 'invalid' };
  const email = parsed.data;
  try {
    await consume(registrationCodeLimiter, email);
    return await database.transaction(
      email,
      null,
      async (transaction): Promise<CodeResult> => {
        assertEligible(await transaction.readUser());
        await checkDomain(transaction);
        const scoped = transaction.auth;
        const context = await scoped.$context;
        const identifier = `registration-request:${email}`;
        const previous =
          await context.internalAdapter.findVerificationValue(identifier);
        if (previous && previous.expiresAt.getTime() > Date.now()) {
          const remaining = previous.createdAt.getTime() + 60_000 - Date.now();
          if (!Number.isFinite(remaining) || previous.identifier !== identifier)
            throw new Error('注册发送间隔数据异常。');
          if (remaining > 0)
            throw new RegistrationRejected(
              'limited',
              Math.ceil(remaining / 1000),
            );
        }
        const expiresAt = new Date(
          Date.now() + EMAIL_OTP_EXPIRES_IN_SECONDS * 1000,
        );
        const otp = await createStoredEmailOtp(scoped, {
          email,
          type: 'sign-in',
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
        if (
          !interval ||
          interval.identifier !== identifier ||
          interval.value !== 'cooldown' ||
          interval.expiresAt.getTime() !== expiresAt.getTime()
        )
          throw new Error('注册发送间隔保存失败。');
        try {
          const delivery = await trackEmailDelivery(() =>
            sendRegistrationCode(email, otp),
          );
          if (delivery.deliveryFailed) throw new Error('未确认邮件投递成功。');
        } catch {
          throw new RegistrationRejected('delivery_failed');
        }
        assertEligible(await transaction.readUser());
        await checkDomain(transaction);
        if (expiresAt.getTime() <= Date.now())
          throw new Error('注册发码已经超过有效期。');
        return {
          status: 'sent',
          data: { expiresAt: expiresAt.toISOString(), resendAfter: 60 },
        };
      },
    );
  } catch (error) {
    return rejected(error);
  }
}

async function verifyRegistration(
  input: { email: string; otp: string; password: string; deviceToken?: string },
  database: RegistrationStorage,
): Promise<VerificationResult> {
  const parsed = verificationInput.safeParse(input);
  if (!parsed.success) return { status: 'invalid' };
  const { email, otp, password } = parsed.data;
  try {
    const deviceLogin = createDeviceLoginAttempt(parsed.data.deviceToken);
    await consume(registrationConfirmLimiter, email);
    return await database.transaction(
      email,
      deviceLogin,
      async (transaction): Promise<VerificationResult> => {
        const existing = await transaction.readUser();
        assertEligible(existing);
        await checkDomain(transaction);
        const scoped = transaction.auth;
        const context = await scoped.$context;
        const observation: OtpObservation = { calls: 0 };
        const originalConsume =
          context.internalAdapter.consumeVerificationValue;
        const originalFind = context.internalAdapter.findUserByEmail;
        context.internalAdapter.consumeVerificationValue = async (
          identifier,
        ) => {
          observation.calls += 1;
          if (observation.calls !== 1) throw new Error('注册验证码重复消费。');
          observation.identifier = identifier;
          observation.record = await originalConsume(identifier);
          return observation.record;
        };
        context.internalAdapter.findUserByEmail = async (...args) => {
          const found = await originalFind(...args);
          if (
            args[0] !== email ||
            (found?.user.id ?? null) !== (existing?.id ?? null)
          )
            throw new Error('原生注册查找结果与锁定账号不符。');
          if (found?.user.emailVerified)
            throw new RegistrationRejected('already_registered');
          if (found) {
            // internalAdapter 的公开核心类型未包含 Admin 字段，按当前插件结果校验。
            const flags = z
              .object({ role: z.string(), banned: z.boolean().nullish() })
              .parse(found.user);
            if (flags.banned || flags.role !== 'user')
              throw new RegistrationRejected('forbidden');
          }
          return found;
        };
        const outcome = await (async () => {
          try {
            return {
              ok: true as const,
              result: await scoped.api.signInEmailOTP({
                body: {
                  email,
                  otp,
                  name: email.slice(0, email.lastIndexOf('@')),
                },
                returnHeaders: true,
              }),
            };
          } catch (error) {
            return { ok: false as const, error };
          } finally {
            context.internalAdapter.consumeVerificationValue = originalConsume;
            context.internalAdapter.findUserByEmail = originalFind;
          }
        })();
        if (!outcome.ok) {
          if (outcome.error instanceof DeviceLoginError) throw outcome.error;
          const after = await transaction.readUser();
          if (JSON.stringify(after) !== JSON.stringify(existing))
            throw new Error('失败的验证码改变了注册账号。');
          const failure = await inspectOtpFailure(
            context,
            observation,
            outcome.error,
          );
          if (!failure) throw outcome.error;
          if (failure.rollback) throw new RegistrationRejected(failure.status);
          return { status: failure.status };
        }
        const signed = signedInput.parse(outcome.result.response);
        const bearer = outcome.result.headers.get('set-auth-token');
        if (
          !bearer ||
          signed.user.email !== email ||
          (existing && signed.user.id !== existing.id) ||
          observation.calls !== 1 ||
          !observation.identifier ||
          !observation.record ||
          observation.record.identifier !== observation.identifier ||
          readStoredOtpState(observation.record.value).attempts >=
            EMAIL_OTP_ALLOWED_ATTEMPTS ||
          (await context.internalAdapter.findVerificationValue(
            observation.identifier,
          ))
        )
          throw new Error('注册缺少当前主体的单次验证码证明。');
        const sessionInput = {
          headers: new Headers({ authorization: `Bearer ${bearer}` }),
          query: { disableCookieCache: true, disableRefresh: true },
        };
        const current = await scoped.api.getSession(sessionInput);
        if (
          !current ||
          current.user.id !== signed.user.id ||
          current.user.email !== email ||
          !current.user.emailVerified ||
          current.user.banned ||
          current.user.role !== 'user' ||
          current.session.token !== signed.token ||
          current.session.impersonatedBy
        )
          throw new Error('注册会话不符合已验证账号。');
        if (existing) {
          await context.adapter.deleteMany({
            model: 'account',
            where: [{ field: 'userId', value: existing.id }],
          });
          await context.adapter.deleteMany({
            model: 'session',
            where: [
              { field: 'userId', value: existing.id },
              { field: 'id', value: current.session.id, operator: 'ne' },
            ],
          });
        }
        const configured = await scoped.api.setPassword({
          body: { newPassword: password },
          headers: sessionInput.headers,
        });
        const credentials = await transaction.readCredentials(signed.user.id);
        if (
          configured.status !== true ||
          credentials.length !== 1 ||
          credentials[0]?.providerId !== 'credential' ||
          !credentials[0].password ||
          !(await context.password.verify({
            hash: credentials[0].password,
            password,
          }))
        )
          throw new Error('注册密码未正确保存到当前账号。');
        const final = await scoped.api.getSession(sessionInput);
        if (
          !final ||
          final.user.id !== signed.user.id ||
          final.user.email !== email ||
          !final.user.emailVerified ||
          final.user.role !== 'user' ||
          final.user.banned ||
          final.session.id !== current.session.id
        )
          throw new Error('密码保存后的注册会话异常。');
        if (
          await transaction.hasOtherSessions(signed.user.id, current.session.id)
        )
          throw new Error('未验证账号仍有旧会话。');
        if (observation.record.expiresAt.getTime() <= Date.now())
          throw new RegistrationRejected('expired');
        await checkDomain(transaction);
        await transaction.recordRegistration(signed.user.id);
        await transaction.recordDeviceLogin(deviceLogin);
        await transaction.assertDeviceLoginSaved(
          deviceLogin,
          current.session.id,
        );
        await checkDomain(transaction);
        // 新增设备保存／审计／复核之后仍须有未过期的邮箱证明，不能发布迟到的成功。
        if (observation.record.expiresAt.getTime() <= Date.now())
          throw new RegistrationRejected('expired');
        if (current.session.expiresAt.getTime() <= Date.now())
          throw new Error('注册会话已超过有效期。');
        if (!deviceLogin.binding) throw new Error('注册登录缺少设备凭据。');
        // 返回库产生的签名 Bearer，而非另造 token；数据库提交后才交给客户端。
        return {
          status: 'registered',
          data: { token: bearer, user: signed.user },
          deviceToken: deviceLogin.binding.token,
        };
      },
    );
  } catch (error) {
    return rejected(error);
  }
}

export function createRegistrationWorkflow(storage: RegistrationStorage) {
  return {
    requestRegistrationCode: (input: { email: string }) =>
      requestRegistrationCode(input, storage),
    verifyRegistration: (input: {
      email: string;
      otp: string;
      password: string;
      deviceToken?: string;
    }) => verifyRegistration(input, storage),
  };
}
export type RegistrationService = ReturnType<typeof createRegistrationWorkflow>;
