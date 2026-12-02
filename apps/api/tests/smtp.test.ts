import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const sendMail = vi.fn();
  return { sendMail, createTransport: vi.fn(() => ({ sendMail })) };
});

vi.mock('nodemailer', () => ({
  default: { createTransport: mocks.createTransport },
}));

describe('SMTP 注册、更换邮箱与找回密码模板', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('SMTP_HOST', 'smtp.example.test');
    vi.stubEnv('SMTP_PORT', '587');
    vi.stubEnv('SMTP_SECURE', 'false');
    vi.stubEnv('SMTP_USER', 'smtp-test-user');
    vi.stubEnv('SMTP_PASSWORD', 'smtp-test-password');
    vi.stubEnv('SMTP_FROM', 'noreply@whispera.ink');
    mocks.sendMail.mockResolvedValue({
      accepted: ['new@example.com'],
      rejected: [],
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('显式等待更换邮箱邮件发送，复用严格 STARTTLS 传输', async () => {
    const { sendEmailChangeCode } = await import('../src/email/smtp');
    await sendEmailChangeCode('new@example.com', '123456');
    expect(mocks.createTransport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        secure: false,
        requireTLS: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        logger: false,
        debug: false,
        disableFileAccess: true,
        disableUrlAccess: true,
      }),
    );
    expect(mocks.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        from: 'noreply@whispera.ink',
        to: 'new@example.com',
        subject: 'Folinel 更换邮箱验证码',
        text: expect.stringContaining('更换邮箱验证码是 123456'),
        html: expect.stringContaining('123456'),
      }),
    );
  });

  it('SMTP 尚未返回时调用不能先完成', async () => {
    let accept: (() => void) | undefined;
    mocks.sendMail.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const { sendEmailChangeCode } = await import('../src/email/smtp');
    let completed = false;
    const sending = sendEmailChangeCode('new@example.com', '123456').then(
      () => {
        completed = true;
      },
    );
    await Promise.resolve();
    expect(completed).toBe(false);
    expect(accept).toBeTypeOf('function');
    accept?.();
    await sending;
    expect(completed).toBe(true);
  });

  it('直接 TLS 模式仍验证证书，注册和更换邮箱复用同一 transport', async () => {
    vi.stubEnv('SMTP_SECURE', 'true');
    vi.stubEnv('SMTP_PORT', '465');
    const { sendEmailChangeCode, sendRegistrationCode } = await import(
      '../src/email/smtp'
    );
    await sendEmailChangeCode('new@example.com', '123456');
    await sendRegistrationCode('register@example.com', '654321');
    expect(mocks.createTransport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        secure: true,
        requireTLS: false,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      }),
    );
    expect(mocks.sendMail.mock.calls[1]?.[0]).toMatchObject({
      subject: 'Folinel 注册验证码',
      text: expect.stringContaining('注册验证码是 654321'),
    });
  });

  it('SMTP 异常只抛固定更换邮箱错误，不写日志或沿用注册失败状态', async () => {
    mocks.sendMail.mockRejectedValue(
      new Error('不得输出的 SMTP 凭据或收件地址'),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sendEmailChangeCode } = await import('../src/email/smtp');
    const { trackEmailDelivery } = await import(
      '../src/email/delivery-context'
    );
    const tracked = await trackEmailDelivery(async () => {
      await expect(
        sendEmailChangeCode('new@example.com', '123456'),
      ).rejects.toThrow('更换邮箱验证码邮件发送失败。');
    });
    expect(error).not.toHaveBeenCalled();
    expect(tracked.deliveryFailed).toBe(false);
  });

  it('注册 SMTP 失败仍由原有请求隔离状态报告，不改变注册契约', async () => {
    mocks.sendMail.mockRejectedValue(new Error('不应输出的注册 SMTP 错误'));
    const { sendRegistrationCode } = await import('../src/email/smtp');
    const { trackEmailDelivery } = await import(
      '../src/email/delivery-context'
    );
    const tracked = await trackEmailDelivery(() =>
      sendRegistrationCode('register@example.com', '123456'),
    );
    expect(tracked.deliveryFailed).toBe(true);
  });

  it('找回密码使用专用模板并复用严格 TLS transport，不沿用注册文本', async () => {
    const { sendPasswordResetCode } = await import('../src/email/smtp');
    await sendPasswordResetCode('existing@example.com', '123456');
    expect(mocks.createTransport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        secure: false,
        requireTLS: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        logger: false,
        debug: false,
      }),
    );
    expect(mocks.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        from: 'noreply@whispera.ink',
        to: 'existing@example.com',
        subject: 'Folinel 找回密码验证码',
        text: expect.stringContaining('找回密码验证码是 123456'),
        html: expect.stringContaining('123456'),
      }),
    );
  });
  it('找回密码 SMTP 尚未接受时不能提前完成', async () => {
    let accept: (() => void) | undefined;
    mocks.sendMail.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const { sendPasswordResetCode } = await import('../src/email/smtp');
    let complete = false;
    const sending = sendPasswordResetCode(
      'existing@example.com',
      '123456',
    ).then(() => {
      complete = true;
    });
    await Promise.resolve();
    expect(complete).toBe(false);
    accept?.();
    await sending;
    expect(complete).toBe(true);
  });
  it('找回密码失败抛固定错误，不写日志或污染注册投递状态', async () => {
    mocks.sendMail.mockRejectedValue(new Error('不应回显的 SMTP 凭据或验证码'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sendPasswordResetCode } = await import('../src/email/smtp');
    const { trackEmailDelivery } = await import(
      '../src/email/delivery-context'
    );
    const tracked = await trackEmailDelivery(async () => {
      await expect(
        sendPasswordResetCode('existing@example.com', '123456'),
      ).rejects.toThrow('找回密码验证码邮件发送失败。');
    });
    expect(tracked.deliveryFailed).toBe(false);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'SMTP_FROM', value: 'other@example.com' },
    { name: 'SMTP_HOST', value: '' },
    { name: 'SMTP_USER', value: '' },
    { name: 'SMTP_PASSWORD', value: '' },
    { name: 'SMTP_PORT', value: '0' },
    { name: 'SMTP_PORT', value: '65536' },
    { name: 'SMTP_PORT', value: 'not-a-number' },
  ])('无效 $name 拒绝发信且不暴露配置', async ({ name, value }) => {
    vi.stubEnv(name, value);
    const { sendEmailChangeCode } = await import('../src/email/smtp');
    await expect(
      sendEmailChangeCode('new@example.com', '123456'),
    ).rejects.toThrow('更换邮箱验证码邮件发送失败。');
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });
});
