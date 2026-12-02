import { APIError } from 'better-auth/api';
import type { auth } from './config';
import { EMAIL_OTP_ALLOWED_ATTEMPTS } from './options';

type AuthContext = Awaited<typeof auth.$context>;
export interface OtpObservation {
  calls: number;
  identifier?: string;
  record?: Awaited<
    ReturnType<AuthContext['internalAdapter']['consumeVerificationValue']>
  >;
}

// 只核对锁定版本的存储／计数结果，不生成、比较验证码或自行递增。
export function readStoredOtpState(value: string) {
  const match = /^([A-Za-z0-9_-]{43}):([0-9]+)$/.exec(value);
  const attempts = match ? Number(match[2]) : Number.NaN;
  if (
    !match ||
    !Number.isSafeInteger(attempts) ||
    attempts > EMAIL_OTP_ALLOWED_ATTEMPTS
  )
    throw new Error('库验证码存储结构异常。');
  return { hash: match[1], attempts };
}

export async function inspectOtpFailure(
  context: AuthContext,
  observation: OtpObservation,
  error: unknown,
): Promise<{
  status: 'invalid_code' | 'exhausted' | 'expired';
  rollback: boolean;
} | null> {
  if (!(error instanceof APIError)) return null;
  if (error.statusCode === 400 && error.body?.code === 'OTP_EXPIRED')
    return { status: 'expired', rollback: false };
  if (
    error.body?.code !== 'INVALID_OTP' &&
    error.body?.code !== 'TOO_MANY_ATTEMPTS'
  )
    return null;
  if (observation.calls !== 1 || !observation.identifier)
    throw new Error('库错误没有真实验证码消费行为。');
  if (!observation.record) {
    if (error.statusCode !== 400 || error.body.code !== 'INVALID_OTP')
      throw new Error('耗尽错误没有消费记录。');
    return { status: 'invalid_code', rollback: false };
  }
  if (observation.record.identifier !== observation.identifier)
    throw new Error('库消费标识不符。');
  if (observation.record.expiresAt.getTime() <= Date.now())
    return { status: 'expired', rollback: true };
  const before = readStoredOtpState(observation.record.value);
  const restored = await context.internalAdapter.findVerificationValue(
    observation.identifier,
  );
  if (error.body.code === 'TOO_MANY_ATTEMPTS') {
    if (
      error.statusCode !== 403 ||
      before.attempts !== EMAIL_OTP_ALLOWED_ATTEMPTS ||
      restored
    )
      throw new Error('库耗尽行为不符合预期。');
    // 回滚耗尽消费，保留官方计数 5，直到重发或过期；没有额外终态。
    return { status: 'exhausted', rollback: true };
  }
  if (
    error.statusCode !== 400 ||
    !restored ||
    before.attempts >= EMAIL_OTP_ALLOWED_ATTEMPTS ||
    restored.identifier !== observation.identifier ||
    restored.expiresAt.getTime() !== observation.record.expiresAt.getTime()
  )
    throw new Error('库错误次数保存不符合预期。');
  const after = readStoredOtpState(restored.value);
  if (after.hash !== before.hash || after.attempts !== before.attempts + 1)
    throw new Error('库错误次数没有正确增加。');
  return {
    status:
      after.attempts === EMAIL_OTP_ALLOWED_ATTEMPTS
        ? 'exhausted'
        : 'invalid_code',
    rollback: false,
  };
}
