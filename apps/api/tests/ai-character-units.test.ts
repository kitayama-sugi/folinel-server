import { afterEach, expect, it, vi } from 'vitest';
import { countAiCharacters } from '../src/libs/ai-character-units';
import { giftCycle, walletConfig } from '../src/routes/ai-wallet/service';

afterEach(() => vi.unstubAllEnvs());
it('按码点计中文、字母、标点和 Markdown，不计空白', () => {
  expect(countAiCharacters('你 好\nA1! **🙂**\t')).toBe(10);
  expect(countAiCharacters('e\u0301')).toBe(2);
  expect(countAiCharacters('👨‍👩‍👧')).toBe(5);
  for (const count of [250, 500, 501])
    expect(countAiCharacters('字 '.repeat(count))).toBe(count);
});
it('赠点额度必须是显式正安全整数', () => {
  for (const value of ['', '0', '-1', '1.2', '9007199254740992']) {
    vi.stubEnv('AI_MONTHLY_GIFT_UNITS', value);
    expect(walletConfig).toThrow();
  }
  vi.stubEnv('AI_MONTHLY_GIFT_UNITS', '500');
  expect(walletConfig()).toEqual({ monthlyGiftUnits: 500 });
});
it('上海短月按原开通日恢复，支持闰年和跳过未访问月份', () => {
  const anchor = new Date('2027-01-31T04:00:00Z');
  expect(giftCycle(anchor, new Date('2028-02-29T04:00:00Z'))).toEqual({
    startsAt: new Date('2028-02-29T04:00:00Z'),
    endsAt: new Date('2028-03-31T04:00:00Z'),
  });
});
