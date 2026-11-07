/**
 * 听歌时长记账的纯逻辑：日期键、补齐窗口、热度分级。
 *
 * 重点钉两件事：
 * - 窗口必须从**周一**开始、逐日补齐（少一天整列错位，热点图就歪了）；
 * - 热度按相对当天最大值分四档，全是 0 时不能除零。
 */
import { describe, expect, it } from 'vitest';
import {
  buildHeatmapWindow,
  dayKey,
  daysBetween,
  heatLevel,
  mondayOf,
  pruneBuckets,
} from './listening-stats-pure.js';

const at = (y: number, m: number, d: number, h = 12): Date => new Date(y, m - 1, d, h);

describe('dayKey / mondayOf / daysBetween', () => {
  it('日期键是本地日期，补零', () => {
    expect(dayKey(at(2026, 11, 6))).toBe('2026-11-06');
    expect(dayKey(at(2026, 1, 5))).toBe('2026-01-05');
  });

  it('2026-11-06 是周五，所在周的周一是 11-02', () => {
    expect(dayKey(mondayOf(at(2026, 11, 6)))).toBe('2026-11-02');
    expect(dayKey(mondayOf(at(2026, 11, 2)))).toBe('2026-11-02');
    // 周日归到同一周的周一
    expect(dayKey(mondayOf(at(2026, 11, 8)))).toBe('2026-11-02');
  });

  it('跨月跨年算天数', () => {
    expect(daysBetween(at(2026, 10, 30), at(2026, 11, 2))).toBe(3);
    expect(daysBetween(at(2025, 12, 31), at(2026, 1, 1))).toBe(1);
  });
});

describe('pruneBuckets', () => {
  it('只留最近 N 天，并丢掉 0 与坏值', () => {
    const buckets = {
      '2026-10-01': 100,
      '2026-11-01': 200,
      '2026-11-04': 300,
      '2026-11-05': 0,
      '2026-11-06': Number.NaN,
    };
    const pruned = pruneBuckets(buckets, 7, at(2026, 11, 6));
    expect(Object.keys(pruned).sort()).toEqual(['2026-11-01', '2026-11-04']);
  });
});

describe('heatLevel', () => {
  it('0 与全零窗口都是 0 档', () => {
    expect(heatLevel(0, 100)).toBe(0);
    expect(heatLevel(10, 0)).toBe(0);
  });

  it('按相对最大值分四档', () => {
    expect(heatLevel(10, 100)).toBe(1);
    expect(heatLevel(30, 100)).toBe(2);
    expect(heatLevel(60, 100)).toBe(3);
    expect(heatLevel(100, 100)).toBe(4);
  });
});

describe('buildHeatmapWindow', () => {
  it('26 周窗口从周一开始、到今天逐日补齐', () => {
    const window = buildHeatmapWindow({ '2026-11-05': 3600 }, 26, at(2026, 11, 6));
    expect(window.weeks).toBe(26);
    expect(window.firstDate).toBe('2026-05-11');
    expect(window.days[0]?.date).toBe('2026-05-11');
    expect(window.days.at(-1)?.date).toBe('2026-11-06');
    expect(window.days.length).toBe(daysBetween(at(2026, 5, 11), at(2026, 11, 6)) + 1);
    expect(window.totalSeconds).toBe(3600);
    expect(window.maxSeconds).toBe(3600);
  });

  it('缺失的日子补 0，负数被夹成 0', () => {
    const window = buildHeatmapWindow({ '2026-11-06': -5 }, 1, at(2026, 11, 6));
    expect(window.days.every((day) => day.seconds === 0)).toBe(true);
    expect(window.maxSeconds).toBe(0);
  });
});
