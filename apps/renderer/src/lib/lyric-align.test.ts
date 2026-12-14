import { describe, expect, it } from 'vitest';

import { alignTranslations } from './lyric-align';

const line = (timeMs: number, text: string) => ({ timeMs, text });

describe('alignTranslations', () => {
  it('译文时间戳与原文差几十毫秒时也能对齐', () => {
    const aligned = alignTranslations(
      [line(10_000, 'first'), line(20_000, 'second')],
      [line(10_050, '第一句'), line(20_050, '第二句')],
    );
    expect(aligned.get(10_000)).toBe('第一句');
    expect(aligned.get(20_000)).toBe('第二句');
  });

  it('跳过空白译文，并把一句译文只配给最近的一行', () => {
    const aligned = alignTranslations(
      [line(10_000, 'first'), line(11_000, 'second')],
      [line(10_100, ''), line(11_050, '第二句')],
    );
    expect(aligned.get(10_000)).toBeUndefined();
    expect(aligned.get(11_000)).toBe('第二句');
  });

  it('超出容差的译文不匹配', () => {
    const aligned = alignTranslations([line(10_000, 'first')], [line(12_000, '太远了')]);
    expect(aligned.size).toBe(0);
  });
});
