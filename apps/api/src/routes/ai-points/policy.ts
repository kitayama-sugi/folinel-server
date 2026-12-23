import { z } from 'zod';

export class AiRejected extends Error {
  constructor(
    readonly reason:
      | 'not_configured'
      | 'membership_required'
      | 'insufficient'
      | 'conflict'
      | 'invalid'
      | 'missing',
  ) {
    super('AI 点数操作被拒绝。');
  }
}
const positive = (maximum: number) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().max(maximum));
const pricingInput = z.object({
  AI_MONTHLY_POINTS: positive(1_000_000_000),
  AI_INPUT_POINTS_PER_1000_CHARS: positive(1_000_000),
  AI_OUTPUT_POINTS_PER_1000_CHARS: positive(1_000_000),
});
export type AiPricing = ReturnType<typeof readAiPricing>;
export function readAiPricing(
  env: Record<string, string | undefined> = process.env,
  settings?: { inputRate: number | null; outputRate: number | null },
) {
  const parsed = pricingInput.safeParse({
    AI_MONTHLY_POINTS: env.AI_MONTHLY_POINTS,
    AI_INPUT_POINTS_PER_1000_CHARS:
      settings?.inputRate?.toString() ?? env.AI_INPUT_POINTS_PER_1000_CHARS,
    AI_OUTPUT_POINTS_PER_1000_CHARS:
      settings?.outputRate?.toString() ?? env.AI_OUTPUT_POINTS_PER_1000_CHARS,
  });
  if (!parsed.success) throw new AiRejected('not_configured');
  const inputRate = parsed.data.AI_INPUT_POINTS_PER_1000_CHARS;
  const outputRate = parsed.data.AI_OUTPUT_POINTS_PER_1000_CHARS;
  return {
    monthlyUnits: parsed.data.AI_MONTHLY_POINTS * 1000,
    inputRate,
    outputRate,
    version: `chars-v1:${inputRate}:${outputRate}`,
  };
}
// 统一按非空白 Unicode 码点计数，保留 Markdown 标记，不把视觉字形混同码点。
export function countAiCharacters(text: string) {
  let count = 0;
  for (const character of text) if (!/\s/u.test(character)) count++;
  return count;
}
const shanghaiOffset = 8 * 60 * 60 * 1000;
export function monthlyPeriod(anchor: Date, now: Date) {
  if (
    !Number.isFinite(anchor.getTime()) ||
    !Number.isFinite(now.getTime()) ||
    now < anchor
  )
    throw new Error('AI 周期时间异常。');
  const localAnchor = new Date(anchor.getTime() + shanghaiOffset);
  const localNow = new Date(now.getTime() + shanghaiOffset);
  let month =
    (localNow.getUTCFullYear() - localAnchor.getUTCFullYear()) * 12 +
    localNow.getUTCMonth() -
    localAnchor.getUTCMonth();
  const boundary = (offset: number) => {
    const result = new Date(localAnchor);
    result.setUTCDate(1);
    result.setUTCMonth(localAnchor.getUTCMonth() + offset);
    const last = new Date(result);
    last.setUTCMonth(last.getUTCMonth() + 1);
    last.setUTCDate(0);
    result.setUTCDate(Math.min(localAnchor.getUTCDate(), last.getUTCDate()));
    return new Date(result.getTime() - shanghaiOffset);
  };
  if (boundary(month) > now) month--;
  return { startsAt: boundary(month), endsAt: boundary(month + 1) };
}
