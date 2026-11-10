import { useEffect, useMemo, useState } from 'react';
import type { LyricLine, Song } from '@pi/shared';
import { coverAt } from './cover';
import {
  deriveThemeColors,
  extractCoverPalette,
  hashSeed,
  neutralThemeColors,
  type ThemeColors,
} from './cover-palette';
import { analyzeSongMood } from './lyric-mood';
import { useLyric } from './queries';

/** 没有歌词时的稳定空数组：`useMemo` 的依赖不能是一条每次渲染都新建的 `[]`。 */
const EMPTY_LINES: readonly LyricLine[] = [];

/**
 * 当前歌曲的配色（用户第八轮第 4 条：「歌词动效的颜色要契合歌曲变化，不是一味跟随主题色」）。
 *
 * 沉浸式背景（`components/ImmersiveBackground.tsx`）本来就在做同一件事：把封面丢进
 * `extractCoverPalette` 取色，再用 `deriveThemeColors` 推出一组保证对比度的颜色。
 * 但那份颜色只落在它自己的 `--pi-immersive-*` 变量上，**不往外传**，所以歌词舞台
 * 拿到的还是全局主题色（`lyric-themes.css` 的 `--pi-th-primary` 回退到 `--pi-primary`）。
 * 这里把同一套计算做成一个可复用的 hook，播放页拿它同时喂给：
 * - 歌词主题的 `palette` prop（`LyricStage` → 各主题组件）；
 * - 播放页根节点的 `--pi-th-primary / --pi-th-accent / --pi-th-surface / --pi-th-ambient`
 *   （CSS 侧引用这四个变量的样式会跟着一起变；`ambient` 是 2026-11-10 拆出来的
 *   大面积背景专用色，`accent` 允许对比色、只做小面积点缀）。
 *
 * 成本可以忽略：`extractCoverPalette` 内部按 URL 缓存同一个 Promise
 * （`lib/cover-palette.ts:150` 的 `paletteCache`），这里的重复调用不会多取一次字节。
 * 换歌时先沿用上一首的颜色（不闪回中性灰），等新封面取完再换——和背景层的行为一致。
 *
 * **跨挂载也沿用上一组**（2026-11-11）：取色是异步的，所以每次**重新挂载**播放页（从歌单页
 * 退出回来那一下，整页那一路 HomePage 是全新挂载的）都会先有几十毫秒 `null`，
 * `HomePage` 那几行 `themeVars` 于是不写，`.pi-home__stage` 的两团环境光退回
 * `var(--pi-np-accent)`（天蓝）再跳到封面色 —— 又是一次「底色闪一下」。
 * 模块级留一份上一次的结果，重挂时首帧就是对的颜色（换歌的行为不变：仍是先沿用旧的）。
 *
 * **背景档位按歌曲情绪定**（用户本轮：「播放页背景色的选择有些时候不对，应该智能通过歌曲
 * 主题去匹配」）：这里顺带读一次歌词（与 `StageMood` / `Lyrics` 共用同一个 react-query
 * 缓存键，不多打一次上游），用 `analyzeSongMood` 拿到**整首歌**的稳定情绪，连同封面调色板
 * 一起交给 `deriveThemeColors`。歌词没到 / 纯音乐时是 `neutral`，`cover-palette` 那边会
 * 退回「按封面主色饱和度定档」，不会因为读不到歌词就随机换一张底。
 */
let lastColors: ThemeColors | null = null;

export function useSongPalette(song: Song | null | undefined): ThemeColors | null {
  const [dark, setDark] = useState(() => document.documentElement.dataset['theme'] === 'dark');
  const [colors, setColors] = useState<ThemeColors | null>(() => lastColors);

  const songId = song?.id ?? 0;
  const cover = coverAt(song?.album?.coverUrl, 640);
  /** 整首歌的情绪（与播放到哪一句无关，见 `lyric-mood.ts` 的 `analyzeSongMood`）。 */
  const lyric = useLyric(song);
  const lines = useMemo(() => lyric.data?.lines ?? EMPTY_LINES, [lyric.data]);
  const songMood = useMemo(() => analyzeSongMood(lines), [lines]);

  // 亮/暗档跟着文档主题走：推色时的目标对比度是按底色算的，切主题必须重推一遍。
  useEffect(() => {
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => {
      setDark(document.documentElement.dataset['theme'] === 'dark');
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let alive = true;
    /* 每次落定都顺手记进模块级那份：下一次重挂播放页的首帧就直接用它（见文件头那段）。 */
    const commit = (next: ThemeColors): void => {
      lastColors = next;
      setColors(next);
    };
    if (songId <= 0 || cover === undefined) {
      commit(neutralThemeColors(dark));
      return () => {
        alive = false;
      };
    }
    void extractCoverPalette(cover).then((swatches) => {
      if (!alive) return;
      commit(
        swatches.length === 0
          ? neutralThemeColors(dark)
          : deriveThemeColors(swatches, hashSeed(songId, 0x1eaf), dark, songMood),
      );
    });
    return () => {
      alive = false;
    };
  }, [cover, dark, songId, songMood]);

  return colors;
}
