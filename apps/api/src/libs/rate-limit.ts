import { type RateLimiterMemory, RateLimiterRes } from 'rate-limiter-flexible';

/**
 * 消耗一次限流配额；超限时返回需等待的整秒数（>=1），未超限返回 null。
 */
export async function tryConsumeRateLimit(
  limiter: RateLimiterMemory,
  key: string,
): Promise<number | null> {
  try {
    await limiter.consume(key);
    return null;
  } catch (error) {
    if (error instanceof RateLimiterRes) {
      return Math.max(1, Math.ceil(error.msBeforeNext / 1000));
    }
    throw error;
  }
}
