import { describe, expect, it } from 'vitest';
import { formatListenDuration, heatLevel } from './heatmap';

describe('heatLevel', () => {
  it('0 与全零窗口都是 0 档（不能除零）', () => {
    expect(heatLevel(0, 999)).toBe(0);
    expect(heatLevel(60, 0)).toBe(0);
  });

  it('按相对最大值分四档', () => {
    expect(heatLevel(10, 100)).toBe(1);
    expect(heatLevel(40, 100)).toBe(2);
    expect(heatLevel(70, 100)).toBe(3);
    expect(heatLevel(100, 100)).toBe(4);
  });
});

describe('formatListenDuration', () => {
  it('分钟 / 小时 / 不足一分钟', () => {
    expect(formatListenDuration(0)).toBe('0 分钟');
    expect(formatListenDuration(20)).toBe('不到 1 分钟');
    expect(formatListenDuration(13 * 60)).toBe('13 分钟');
    expect(formatListenDuration(2 * 3600)).toBe('2 小时');
    expect(formatListenDuration(2 * 3600 + 13 * 60)).toBe('2 小时 13 分');
  });

  it('坏值当 0 处理', () => {
    expect(formatListenDuration(Number.NaN)).toBe('0 分钟');
    expect(formatListenDuration(-5)).toBe('0 分钟');
  });
});
