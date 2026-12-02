import { AsyncLocalStorage } from 'node:async_hooks';

interface EmailChangeDeliveryState {
  userId: string;
  email: string;
  code?: string;
  invalid: boolean;
}

const deliveryStorage = new AsyncLocalStorage<EmailChangeDeliveryState>();

export async function collectEmailChangeCode<T>(
  userId: string,
  email: string,
  operation: () => Promise<T>,
): Promise<{ result: T; code: string | undefined }> {
  const state: EmailChangeDeliveryState = { userId, email, invalid: false };
  const result = await deliveryStorage.run(state, operation);
  return { result, code: state.invalid ? undefined : state.code };
}

export function captureEmailChangeCode(
  email: string,
  code: string,
  userId: string | undefined,
): void {
  const state = deliveryStorage.getStore();
  if (
    !state ||
    state.userId !== userId ||
    state.email !== email ||
    state.code !== undefined ||
    !/^\d{6}$/.test(code)
  ) {
    if (state) state.invalid = true;
    throw new Error('更换邮箱验证码回调不符合当前申请。');
  }
  // 只暂存在当前请求内，不写日志；由外层服务显式等待 SMTP。
  state.code = code;
}
