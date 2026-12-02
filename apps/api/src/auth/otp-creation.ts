import type { createTransactionAuth } from './config';
import { readStoredOtpState } from './otp-attempts';

export async function createStoredEmailOtp(
  scoped: ReturnType<typeof createTransactionAuth>,
  input: {
    email: string;
    type: 'sign-in' | 'forget-password';
    minimumExpiresAt: Date;
  },
): Promise<string> {
  const context = await scoped.$context;
  const creation: {
    calls: number;
    identifier?: string;
    record?: Awaited<
      ReturnType<typeof context.internalAdapter.createVerificationValue>
    >;
  } = { calls: 0 };
  const create = context.internalAdapter.createVerificationValue;
  context.internalAdapter.createVerificationValue = async (...args) => {
    creation.calls += 1;
    if (creation.calls !== 1) throw new Error('邮箱发码重复创建验证码。');
    creation.identifier = args[0].identifier;
    creation.record = await create(...args);
    return creation.record;
  };
  let otp: string;
  try {
    otp = await scoped.api.createVerificationOTP({
      body: { email: input.email, type: input.type },
    });
  } finally {
    context.internalAdapter.createVerificationValue = create;
  }
  const saved = creation.identifier
    ? await context.internalAdapter.findVerificationValue(creation.identifier)
    : null;
  // 锁定版本的生成接口不检查 hook 拒绝保存的结果，发送前必须核验。
  if (
    !/^[0-9]{6}$/.test(otp) ||
    creation.calls !== 1 ||
    !creation.record ||
    !saved ||
    saved.id !== creation.record.id ||
    saved.identifier !== creation.identifier ||
    saved.value !== creation.record.value ||
    readStoredOtpState(saved.value).attempts !== 0 ||
    !Number.isFinite(input.minimumExpiresAt.getTime()) ||
    !Number.isFinite(saved.expiresAt.getTime()) ||
    saved.expiresAt.getTime() < input.minimumExpiresAt.getTime()
  )
    throw new Error('库未生成符合配置且已保存的邮箱验证码。');
  return otp;
}
