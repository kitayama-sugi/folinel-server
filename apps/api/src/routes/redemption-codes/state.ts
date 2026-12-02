import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { redemptionCode } from '../../db/sqlite/schema';

export const codePattern = '^MEM-[A-F0-9]{8}(?:-[A-F0-9]{8}){3}$';
export const redemptionInput = z
  .string()
  .min(1)
  .max(128)
  .trim()
  .toUpperCase()
  .regex(new RegExp(codePattern));
export type CodeRow = typeof redemptionCode.$inferSelect;
export type CodeStatus = 'available' | 'expired' | 'disabled' | 'redeemed';
export function codeHash(code: string) {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}
export function generateCode() {
  const bytes = randomBytes(16);
  if (bytes.length !== 16) throw new Error('兑换码随机数生成异常。');
  const hex = bytes.toString('hex').toUpperCase();
  const code = `MEM-${hex.match(/.{8}/g)?.join('-')}`;
  if (!redemptionInput.safeParse(code).success)
    throw new Error('兑换码生成格式异常。');
  return code;
}
export function validMembershipDate(date: Date) {
  return (
    Number.isFinite(date.getTime()) &&
    date.getUTCFullYear() >= 1 &&
    date.getUTCFullYear() <= 9999
  );
}
export function assertCodeRow(code: CodeRow) {
  const limited = code.plan === 'pro' || code.plan === 'max';
  if (
    !/^[a-f0-9]{64}$/.test(code.codeHash) ||
    !/^[A-F0-9]{4}$/.test(code.codeSuffix) ||
    !validMembershipDate(code.createdAt) ||
    (code.expiresAt && !validMembershipDate(code.expiresAt)) ||
    !(limited
      ? Number.isInteger(code.durationDays) &&
        (code.durationDays ?? 0) >= 1 &&
        (code.durationDays ?? 0) <= 3650 &&
        code.giftPoints === null
      : code.plan === 'lifetime' &&
        code.durationDays === null &&
        Number.isInteger(code.giftPoints) &&
        (code.giftPoints ?? 0) >= 1 &&
        (code.giftPoints ?? 0) <= 1_000_000)
  )
    throw new Error('兑换码规则或时间记录异常。');
  if (code.disabledAt) {
    if (
      !validMembershipDate(code.disabledAt) ||
      !code.disabledByUserId ||
      !code.disableReason?.trim() ||
      code.disableReason.trim().length > 500 ||
      code.redeemedAt ||
      code.disabledAt.getTime() < code.createdAt.getTime()
    )
      throw new Error('兑换码停用记录异常。');
  } else if (code.disabledByUserId !== null || code.disableReason !== null)
    throw new Error('兑换码停用字段不完整。');
  if (code.redeemedAt) {
    if (
      !validMembershipDate(code.redeemedAt) ||
      !code.redeemedByUserId ||
      code.redeemedAt.getTime() < code.createdAt.getTime() ||
      (limited
        ? !code.redeemedExpiresAt ||
          !validMembershipDate(code.redeemedExpiresAt)
        : code.redeemedExpiresAt !== null)
    )
      throw new Error('兑换码核销记录异常。');
  } else if (code.redeemedByUserId !== null || code.redeemedExpiresAt !== null)
    throw new Error('兑换码核销字段不完整。');
}
export function codeStatus(code: CodeRow, now: Date): CodeStatus {
  if (code.redeemedAt) return 'redeemed';
  if (code.disabledAt) return 'disabled';
  return code.expiresAt && code.expiresAt.getTime() <= now.getTime()
    ? 'expired'
    : 'available';
}
export function codeView(code: CodeRow, now: Date) {
  assertCodeRow(code);
  // 明确投影；不能展开数据库行把哈希或未来敏感字段带进接口。
  return {
    id: code.id,
    batchId: code.batchId,
    codeSuffix: code.codeSuffix,
    plan: code.plan,
    durationDays: code.durationDays,
    giftPoints: code.giftPoints,
    expiresAt: code.expiresAt?.toISOString() ?? null,
    createdAt: code.createdAt.toISOString(),
    createdByUserId: code.createdByUserId,
    disabledAt: code.disabledAt?.toISOString() ?? null,
    disableReason: code.disableReason,
    redeemedAt: code.redeemedAt?.toISOString() ?? null,
    redeemedByUserId: code.redeemedByUserId,
    status: codeStatus(code, now),
  };
}
