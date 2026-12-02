import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  markEmailDeliveryFailure,
  trackEmailDelivery,
} from '../src/email/delivery-context';
import { sendRegistrationCode } from '../src/email/smtp';

describe('邮件发送状态追踪', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('将当前请求中的 SMTP 失败传回调用方', async () => {
    const { result, deliveryFailed } = await trackEmailDelivery(async () => {
      await Promise.resolve();
      markEmailDeliveryFailure();
      return 'signup-response';
    });

    expect(result).toBe('signup-response');
    expect(deliveryFailed).toBe(true);
  });

  it('不同请求之间不共享邮件失败状态', async () => {
    await trackEmailDelivery(async () => {
      markEmailDeliveryFailure();
    });

    const nextRequest = await trackEmailDelivery(async () => 'ok');

    expect(nextRequest.deliveryFailed).toBe(false);
  });

  it('并发请求分别记录自己的邮件失败状态', async () => {
    const [failedRequest, successfulRequest] = await Promise.all([
      trackEmailDelivery(async () => {
        await Promise.resolve();
        markEmailDeliveryFailure();
      }),
      trackEmailDelivery(async () => {
        await Promise.resolve();
      }),
    ]);

    expect(failedRequest.deliveryFailed).toBe(true);
    expect(successfulRequest.deliveryFailed).toBe(false);
  });

  it('SMTP 配置无效时记录发送失败，不向调用方抛出配置详情', async () => {
    vi.stubEnv('SMTP_FROM', 'invalid@example.com');

    const { deliveryFailed } = await trackEmailDelivery(() =>
      sendRegistrationCode('alice@example.com', '123456'),
    );

    expect(deliveryFailed).toBe(true);
  });
});
