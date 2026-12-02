import { AsyncLocalStorage } from 'node:async_hooks';

interface EmailDeliveryState {
  failed: boolean;
}

const emailDeliveryStorage = new AsyncLocalStorage<EmailDeliveryState>();

export async function trackEmailDelivery<T>(
  operation: () => Promise<T>,
): Promise<{ result: T; deliveryFailed: boolean }> {
  const state: EmailDeliveryState = { failed: false };
  const result = await emailDeliveryStorage.run(state, operation);

  return { result, deliveryFailed: state.failed };
}

export function markEmailDeliveryFailure(): void {
  const state = emailDeliveryStorage.getStore();
  if (state) state.failed = true;
}
