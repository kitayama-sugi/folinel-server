import { describe, expect, it } from 'vitest';
import {
  countAiCharacters,
  monthlyPeriod,
  readAiPricing,
} from '../src/routes/ai-points/policy';

describe('AI 字数与月度规则', () => {
  it('按码点计中文、字母、标点和 Markdown，不计空白', () => {
    expect(countAiCharacters('你 好\nA1! **🙂**\t')).toBe(10);
    expect(countAiCharacters('e\u0301')).toBe(2);
    expect(countAiCharacters('👨‍👩‍👧')).toBe(5);
  });
  it('不提供商业默认值，拒绝缺失、部分、零、小数和超限配置', () => {
    for (const values of [
      {},
      { AI_MONTHLY_POINTS: '100' },
      { AI_MONTHLY_POINTS: '0' },
      { AI_MONTHLY_POINTS: '1.2' },
      { AI_MONTHLY_POINTS: '1000000001' },
    ]) {
      expect(() => readAiPricing(values)).toThrow();
    }
    expect(
      readAiPricing({
        AI_MONTHLY_POINTS: '100',
        AI_INPUT_POINTS_PER_1000_CHARS: '2',
        AI_OUTPUT_POINTS_PER_1000_CHARS: '3',
      }),
    ).toMatchObject({ monthlyUnits: 100000, inputRate: 2, outputRate: 3 });
  });
  it('按上海开通日计算月末，不从二月末漂移到三月末', () => {
    const anchor = new Date('2027-01-30T18:12:34.567Z'); // 上海 1 月 31 日。
    expect(monthlyPeriod(anchor, new Date('2027-02-28T00:00:00Z'))).toEqual({
      startsAt: new Date('2027-02-27T18:12:34.567Z'),
      endsAt: new Date('2027-03-30T18:12:34.567Z'),
    });
  });
  it('刷新时刻落入新周期，跳过未访问月份，支持闰年', () => {
    const anchor = new Date('2027-01-31T04:00:00Z');
    expect(monthlyPeriod(anchor, new Date('2028-02-29T04:00:00Z'))).toEqual({
      startsAt: new Date('2028-02-29T04:00:00Z'),
      endsAt: new Date('2028-03-31T04:00:00Z'),
    });
    expect(() =>
      monthlyPeriod(anchor, new Date('2026-12-01T00:00:00Z')),
    ).toThrow();
  });
});
