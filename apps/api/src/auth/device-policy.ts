import { createHash, randomBytes } from 'node:crypto';
import { APIError } from 'better-auth/api';
import { z } from 'zod';

type DeviceMembership = {
  plan: 'pro' | 'pro_plus' | 'max' | 'lifetime';
  expiresAt: Date | null;
};
type DeviceFailure = 'invalid' | 'credential' | 'limit';
export const FREE_DEVICE_LIMIT = 2;
export const DEVICE_TOKEN_PATTERN = '^DEV-[a-f0-9]{64}$';
const deviceTokenInput = z.string().regex(new RegExp(DEVICE_TOKEN_PATTERN));
const deviceFailures = {
  invalid: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
  credential: {
    code: 'DEVICE_CREDENTIAL_INVALID',
    message: '设备凭据无效，请检查当前账号的设备凭据。',
  },
  limit: {
    code: 'DEVICE_LIMIT_REACHED',
    message: `当前账号最多同时登录 ${FREE_DEVICE_LIMIT} 台设备，请先退出已有设备。`,
  },
} as const;

export class DeviceLoginError extends APIError {
  constructor(readonly reason: DeviceFailure) {
    super(
      reason === 'invalid'
        ? 'UNPROCESSABLE_ENTITY'
        : reason === 'credential'
          ? 'FORBIDDEN'
          : 'CONFLICT',
      deviceFailures[reason],
    );
  }
}
export interface DeviceLoginAttempt {
  suppliedToken: string | null;
  binding: {
    userId: string;
    deviceId: string;
    token: string;
    loggedInAt: Date;
  } | null;
  calls: number;
  limitRejected: boolean;
}
export function createDeviceLoginAttempt(
  token?: string | null,
): DeviceLoginAttempt {
  if (token != null && !deviceTokenInput.safeParse(token).success)
    throw new DeviceLoginError('invalid');
  return {
    suppliedToken: token ?? null,
    binding: null,
    calls: 0,
    limitRejected: false,
  };
}
export function generateDeviceToken(): string {
  const bytes = randomBytes(32);
  if (bytes.byteLength !== 32) throw new Error('设备随机凭据长度异常。');
  const token = `DEV-${bytes.toString('hex')}`;
  if (!deviceTokenInput.safeParse(token).success)
    throw new Error('设备随机凭据格式异常。');
  return token;
}
export function hashDeviceToken(token: string): string {
  if (!deviceTokenInput.safeParse(token).success)
    throw new DeviceLoginError('invalid');
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
export function deviceLimitFor(
  rows: DeviceMembership[],
  now = Date.now(),
): typeof FREE_DEVICE_LIMIT | null {
  if (!Number.isFinite(now)) throw new Error('设备额度的会员数据异常。');
  // 历史方案仅保留存储；有效 Pro／Pro+ 能解除设备数量限制。
  for (const row of rows) {
    if (
      (row.plan === 'pro' || row.plan === 'pro_plus') &&
      (!(row.expiresAt instanceof Date) ||
        !Number.isFinite(row.expiresAt.getTime()))
    )
      throw new Error('设备额度的会员数据异常。');
  }
  return rows.some(
    (row) =>
      (row.plan === 'pro' || row.plan === 'pro_plus') &&
      row.expiresAt !== null &&
      row.expiresAt.getTime() > now,
  )
    ? null
    : FREE_DEVICE_LIMIT;
}
