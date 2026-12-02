import { describe, expect, it, vi } from 'vitest';
import { auth } from '../src/auth/config';
import {
  captureEmailChangeCode,
  collectEmailChangeCode,
} from '../src/email/email-change-delivery';

describe('更换邮箱验证码的请求隔离', () => {
  it('只捕获当前主体、新邮箱与一次六位 OTP，不真实发信', async () => {
    const captured = await collectEmailChangeCode(
      'UserID',
      'new@example.com',
      async () => {
        await Promise.resolve();
        captureEmailChangeCode('new@example.com', '123456', 'UserID');
        return { success: true };
      },
    );
    expect(captured).toEqual({ result: { success: true }, code: '123456' });
  });

  it('缺少回调时明确没有捕获到验证码', async () => {
    expect(
      await collectEmailChangeCode(
        'UserID',
        'new@example.com',
        async () => 'ok',
      ),
    ).toEqual({ result: 'ok', code: undefined });
  });

  it.each([
    { email: 'other@example.com', code: '123456', userId: 'UserID' },
    { email: 'new@example.com', code: '123456', userId: 'userid' },
    { email: 'new@example.com', code: '123456', userId: undefined },
    { email: 'new@example.com', code: '12345', userId: 'UserID' },
    { email: 'new@example.com', code: 'abcdef', userId: 'UserID' },
  ])('即使库吞异常，也拒绝不匹配的回调 %j', async (input) => {
    const result = await collectEmailChangeCode(
      'UserID',
      'new@example.com',
      async () => {
        try {
          captureEmailChangeCode(input.email, input.code, input.userId);
        } catch {
          // 模拟 Better Auth 的 runInBackgroundOrAwait 吞异常行为。
        }
        return { success: true };
      },
    );
    expect(result.code).toBeUndefined();
  });

  it('重复回调使本轮失效，不能取第一份或最后一份 OTP 发信', async () => {
    const result = await collectEmailChangeCode(
      'UserID',
      'new@example.com',
      async () => {
        captureEmailChangeCode('new@example.com', '123456', 'UserID');
        try {
          captureEmailChangeCode('new@example.com', '654321', 'UserID');
        } catch {
          // 库吞异常后外层仍必须拒绝。
        }
      },
    );
    expect(result.code).toBeUndefined();
  });

  it('并发请求各自绑定内部 ID 和邮箱，不混用验证码', async () => {
    const [first, second] = await Promise.all([
      collectEmailChangeCode('UserOne', 'first@example.com', async () => {
        await Promise.resolve();
        captureEmailChangeCode('first@example.com', '123456', 'UserOne');
      }),
      collectEmailChangeCode('UserTwo', 'second@example.com', async () => {
        await Promise.resolve();
        captureEmailChangeCode('second@example.com', '654321', 'UserTwo');
      }),
    ]);
    expect(first.code).toBe('123456');
    expect(second.code).toBe('654321');
  });

  it('请求结束后不能在其他请求或无上下文处捕获验证码', async () => {
    await collectEmailChangeCode('UserID', 'new@example.com', async () => {
      captureEmailChangeCode('new@example.com', '123456', 'UserID');
    });
    expect(() =>
      captureEmailChangeCode('new@example.com', '654321', 'UserID'),
    ).toThrow();
    expect(
      (
        await collectEmailChangeCode(
          'UserID',
          'new@example.com',
          async () => true,
        )
      ).code,
    ).toBeUndefined();
  });
});

describe('官方验证记录 hook 的验证码轮换', () => {
  it('原生更换邮箱发码前按库给出的 identifier 删除同目标旧码，不折叠内部 ID', async () => {
    const remove = vi.fn();
    const rotateVerification =
      auth.options.databaseHooks?.verification?.create?.before;
    expect(rotateVerification).toBeTypeOf('function');
    await rotateVerification?.(
      { identifier: 'change-email-otp-MixedUser:new@example.com' } as never,
      {
        path: '/email-otp/request-email-change',
        context: {
          internalAdapter: { deleteVerificationByIdentifier: remove },
        },
      } as never,
    );
    expect(remove).toHaveBeenCalledExactlyOnceWith(
      'change-email-otp-MixedUser:new@example.com',
    );
  });

  it('注册 OTP 与项目待申请记录不触发更换邮箱专用轮换', async () => {
    const remove = vi.fn();
    const rotateVerification =
      auth.options.databaseHooks?.verification?.create?.before;
    expect(rotateVerification).toBeTypeOf('function');
    await rotateVerification?.(
      { identifier: 'email-verification-otp-new@example.com' } as never,
      {
        path: '/sign-up/email',
        context: {
          internalAdapter: { deleteVerificationByIdentifier: remove },
        },
      } as never,
    );
    await rotateVerification?.(
      { identifier: 'email-change-request:MixedUser' } as never,
      null,
    );
    expect(remove).not.toHaveBeenCalled();
  });
});
