import { describe, expect, it } from 'vitest';
import {
  createDeviceLoginAttempt,
  deviceLimitFor,
  generateDeviceToken,
  hashDeviceToken,
} from '../src/auth/login-devices';

const now = Date.parse('2026-11-27T12:00:00.000Z');

describe('登录设备额度与受保护安装凭据', () => {
  it('免费账号限制一台，不依赖账号角色', () => {
    expect(deviceLimitFor([], now)).toBe(1);
  });
  it.each([-1, 0])('Pro 期限相对当前为 %i 毫秒时恢复免费一台', (offset) => {
    expect(
      deviceLimitFor([{ plan: 'pro', expiresAt: new Date(now + offset) }], now),
    ).toBe(1);
  });
  it('有效 Pro 不限，不把 Max 当成已启用的设备权益', () => {
    expect(
      deviceLimitFor([{ plan: 'pro', expiresAt: new Date(now + 1) }], now),
    ).toBeNull();
    expect(
      deviceLimitFor([{ plan: 'max', expiresAt: new Date(now + 60_000) }], now),
    ).toBe(1);
  });
  it('Lifetime 永久不限，不受 Pro 到期或 Max 并存覆盖', () => {
    expect(
      deviceLimitFor(
        [
          { plan: 'lifetime', expiresAt: null },
          { plan: 'pro', expiresAt: new Date(now - 1) },
          { plan: 'max', expiresAt: new Date(now + 60_000) },
        ],
        now,
      ),
    ).toBeNull();
  });
  it('异常会员日期不能默认为无限设备', () => {
    expect(() =>
      deviceLimitFor([{ plan: 'pro', expiresAt: null }], now),
    ).toThrow('设备额度的会员数据异常。');
    expect(() =>
      deviceLimitFor([{ plan: 'lifetime', expiresAt: new Date(now) }], now),
    ).toThrow('设备额度的会员数据异常。');
  });
  it('随机秘密使用 32 字节标准加密随机数，哈希与原文分开', () => {
    const tokens = new Set(Array.from({ length: 32 }, generateDeviceToken));
    expect(tokens.size).toBe(32);
    for (const token of tokens) {
      expect(/^DEV-[a-f0-9]{64}$/.test(token)).toBe(true);
      const hash = hashDeviceToken(token);
      expect(/^[a-f0-9]{64}$/.test(hash)).toBe(true);
      expect(hash === token.slice(4)).toBe(false);
    }
  });
  it('新安装的尝试在认证证明之前不生成或发布设备秘密', () => {
    const attempt = createDeviceLoginAttempt();
    expect(attempt.suppliedToken).toBeNull();
    expect(attempt.binding).toBeNull();
    expect(attempt.limitRejected).toBe(false);
  });
  it.each([
    '',
    'DEV-short',
    `DEV-${'A'.repeat(64)}`,
    ` DEV-${'a'.repeat(64)}`,
    'other-device-id',
  ])('错误格式只抛固定错误，不回显输入（案例 %s）', (token) => {
    expect(() => createDeviceLoginAttempt(token)).toThrow('请求参数无效。');
  });
});
