/**
 * `lyric-mood` 的「整首歌情绪」单测。
 *
 * 背景档位（`cover-palette.ts` 的 `ThemeMood`）用的是 `analyzeSongMood`：
 * 它必须与「正唱到哪一句」无关，否则用户唱到副歌时整页底色会换一档。
 */
import { describe, expect, it } from 'vitest';

import { analyzeLyricMood, analyzeSongMood } from './lyric-mood';

/** 三句各有明确情绪族：孤独（3 个词）> 热烈（2 个）> 明亮（2 个）。 */
const LINES = [
  { timeMs: 0, text: '一个人走在空荡又寂寞的街' },
  { timeMs: 4_000, text: '心跳在燃烧' },
  { timeMs: 8_000, text: '明天会有阳光' },
];

describe('analyzeSongMood', () => {
  it('按整首歌计分：孤独词最多，所以整首是 lonely', () => {
    expect(analyzeSongMood(LINES).mood).toBe('lonely');
  });

  it('和「当前这一句」的口径不同：唱到第三句时逐句口径会翻成 positive', () => {
    // 这就是为什么背景档位不能直接用 `analyzeLyricMood(lines, activeIndex)`。
    expect(analyzeLyricMood(LINES, 2).mood).toBe('positive');
    expect(analyzeSongMood(LINES).mood).toBe('lonely');
  });

  it('同一份歌词反复算，结果一致', () => {
    expect(analyzeSongMood(LINES)).toEqual(analyzeSongMood(LINES));
  });

  it('没有歌词时是 neutral（背景那边会退回按封面定档）', () => {
    expect(analyzeSongMood([]).mood).toBe('neutral');
  });
});
