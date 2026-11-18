/**
 * `cover-palette` 的「背景档位」「主色面积权重」「大面积/点缀两支色」单测。
 *
 * 用户反馈：「播放页背景色的选择有些时候不对，应该智能通过歌曲主题去匹配」。这里钉住三条规则：
 * 1. 背景档位由**整首歌的情绪**决定（热烈/能量 → rich、孤独/悲伤 → ink），而不是从三档里随机抽；
 * 2. 主色按**面积**加权 —— 封面角上一块 1% 面积的荧光色，不能再把整页底色抢成那个颜色；
 * 3. 大面积（`ambientColor` / `backgroundColor`）永远贴着封面色系；强调色允许对比，
 *    但只能做小面积点缀（2026-11-10 主人拍板把两支色拆开）。
 *
 * 纯函数、不碰 DOM（取色本身在 `extractCoverPalette` 里，这条路不测），node 环境直接跑。
 */
import { describe, expect, it } from 'vitest';

import {
  deriveThemeColors,
  neutralThemeColors,
  type Rgb,
  type ThemeColors,
  type ThemeMood,
} from './cover-palette';

/** `#rrggbb` → HSL（h 度、s/l 0..1），断言用。 */
function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const value = hex.startsWith('#') ? hex.slice(1) : hex;
  const r = Number.parseInt(value.slice(0, 2), 16) / 255;
  const g = Number.parseInt(value.slice(2, 4), 16) / 255;
  const b = Number.parseInt(value.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return { h: 0, s: 0, l };
  const s = delta / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = 60 * (((g - b) / delta) % 6);
  else if (max === g) h = 60 * ((b - r) / delta + 2);
  else h = 60 * ((r - g) / delta + 4);
  return { h: (h + 360) % 360, s, l };
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 两个色相的环形距离（0..180 度）。 */
function hueGap(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * 一张「大面积蓝 + 一小块荧光红 + 一点深蓝」的封面。
 * 权重是 80% / 5% / 15%：旧口径（饱和度最高者当主色）会选中那块只占 5% 的红。
 */
const COVER: readonly Rgb[] = [
  { r: 44, g: 96, b: 200, weight: 0.8 },
  { r: 250, g: 40, b: 40, weight: 0.05 },
  { r: 22, g: 34, b: 64, weight: 0.15 },
];

const ENERGETIC: ThemeMood = { mood: 'energetic', energy: 0.9, valence: 1 };
const LONELY: ThemeMood = { mood: 'lonely', energy: 0.25, valence: -1 };

/** 一批种子：同一首歌固定一个，这里遍历是为了让「档位区间」的断言不依赖某一次随机。 */
const SEEDS = Array.from({ length: 48 }, (_unused, index) => index + 1);

function backgrounds(
  mood: ThemeMood | undefined,
  dark: boolean,
): { h: number; s: number; l: number }[] {
  return SEEDS.map((seed) => hexToHsl(deriveThemeColors(COVER, seed, dark, mood).backgroundColor));
}

describe('deriveThemeColors · 背景档位由歌曲情绪决定', () => {
  it('暗档：热烈 → rich（更亮更艳），孤独 → ink（更暗更灰）', () => {
    const energetic = backgrounds(ENERGETIC, true);
    const lonely = backgrounds(LONELY, true);

    // rich 的明度区间是 0.095~0.14、ink 是 0.055~0.085：均值必然拉开一截。
    expect(mean(energetic.map((color) => color.l))).toBeGreaterThan(
      mean(lonely.map((color) => color.l)) + 0.01,
    );
    expect(mean(energetic.map((color) => color.s))).toBeGreaterThan(
      mean(lonely.map((color) => color.s)) + 0.02,
    );

    // 18% 的「退一档」只会落到中间的 tinted（暗档 l 0.075~0.11 / s 0.2~0.36），
    // 所以热烈不会掉到 ink 的暗度、孤独也不会升到 rich 的艳度。
    for (const color of energetic) expect(color.l).toBeGreaterThanOrEqual(0.073);
    for (const color of lonely) expect(color.l).toBeLessThanOrEqual(0.113);
  });

  it('亮档同一套映射：热烈是带色的纸、孤独是接近纸白的灰', () => {
    const energetic = backgrounds(ENERGETIC, false);
    const lonely = backgrounds(LONELY, false);

    // 亮档 rich l 0.90~0.935 / ink l 0.94~0.965：孤独反而更亮（更接近纸白）。
    expect(mean(lonely.map((color) => color.l))).toBeGreaterThan(
      mean(energetic.map((color) => color.l)) + 0.01,
    );
    expect(mean(energetic.map((color) => color.s))).toBeGreaterThan(
      mean(lonely.map((color) => color.s)) + 0.02,
    );
  });

  it('同一首歌（同调色板 + 同种子 + 同明暗 + 同情绪）永远得到同一套色', () => {
    expect(deriveThemeColors(COVER, 3, false, LONELY)).toEqual(
      deriveThemeColors(COVER, 3, false, LONELY),
    );
  });
});

describe('deriveThemeColors · 没有情绪时按封面定档', () => {
  it('主色够浓（饱和度 ≥ 0.5）就走 rich，不再从三档里随机抽', () => {
    for (const color of backgrounds(undefined, true)) {
      // rich 暗档 l 0.095~0.14；hex 取整会有 ±0.002 的误差。
      expect(color.l).toBeGreaterThanOrEqual(0.093);
      expect(color.l).toBeLessThanOrEqual(0.142);
    }
  });

  it('近灰封面不再硬染色相：背景饱和度被压到很低', () => {
    const gray: readonly Rgb[] = [{ r: 128, g: 128, b: 128, weight: 1 }];
    const background = hexToHsl(deriveThemeColors(gray, 5, true).backgroundColor);
    expect(background.s).toBeLessThan(0.08);
  });

  it('没取到任何颜色时回退中性色', () => {
    expect(deriveThemeColors([], 1, true)).toEqual(neutralThemeColors(true));
    expect(deriveThemeColors([], 1, false)).toEqual(neutralThemeColors(false));
  });
});

describe('deriveThemeColors · 主色按面积加权', () => {
  it('80% 的蓝压得住 5% 的荧光红（旧口径会选红）', () => {
    const primary = hexToHsl(deriveThemeColors(COVER, 11, true).primaryColor);
    expect(primary.h).toBeGreaterThan(210);
    expect(primary.h).toBeLessThan(230);
  });

  it('没有面积权重时保持旧口径：饱和度最高的那支当主色', () => {
    const noWeights: readonly Rgb[] = COVER.map(({ r, g, b }) => ({ r, g, b }));
    const primary = hexToHsl(deriveThemeColors(noWeights, 11, true).primaryColor);
    expect(primary.h < 15 || primary.h > 345).toBe(true);
  });
});

describe('deriveThemeColors · 大面积背景与强调色的分工', () => {
  /**
   * 用户 2026-11-09 的截图：洋红封面（330°~345°），播放页底色却是青色（≈163°）。
   * 来路是配色方案的 `complementary / split / triadic` 把强调色推到主色对面 120°~180°，
   * 而莫奈底图的洗色中点用的正是强调色，于是整页被洗成青绿。
   *
   * 2026-11-10 主人拍板拆成两支色：`ambientColor` 钉在封面色系上、只负责大面积；
   * `accentColor` 允许对比色、只做小面积点缀。下面的断言钉的就是这条分工——
   * **无论强调色跳到多远，`ambientColor` / `backgroundColor` 都必须贴着封面主色。**
   */
  const PINK_COVER: readonly Rgb[] = [
    { r: 233, g: 30, b: 99, weight: 0.7 },
    { r: 158, g: 20, b: 68, weight: 0.2 },
    { r: 255, g: 105, b: 140, weight: 0.1 },
  ];
  /** 洋红 + 4% 面积的青色小点缀（旧逻辑会把它当「第二色」）。 */
  const PINK_WITH_TINY_TEAL: readonly Rgb[] = [
    { r: 233, g: 30, b: 99, weight: 0.8 },
    { r: 158, g: 20, b: 68, weight: 0.16 },
    { r: 20, g: 190, b: 180, weight: 0.04 },
  ];
  /** 洋红 + 30% 面积的真蓝（与主色差约 113°，落在辅色窗口里）：这才算「双色封面」。 */
  const PINK_WITH_BIG_BLUE: readonly Rgb[] = [
    { r: 233, g: 30, b: 99, weight: 0.62 },
    { r: 158, g: 20, b: 68, weight: 0.08 },
    { r: 40, g: 80, b: 220, weight: 0.3 },
  ];
  /**
   * 用户那张截图（Selena Gomez《For You》）封面的**实测调色板**：从截图里按同一口径
   * （50×50、step 2、s>0.2、贪婪互异色、最近色归属）取出来的 8 支，全是 327°~346° 的洋红。
   */
  const FOR_YOU_COVER: readonly Rgb[] = [
    { r: 104, g: 7, b: 43, weight: 0.177 },
    { r: 142, g: 4, b: 69, weight: 0.148 },
    { r: 63, g: 3, b: 17, weight: 0.127 },
    { r: 125, g: 10, b: 48, weight: 0.127 },
    { r: 242, g: 18, b: 118, weight: 0.12 },
    { r: 166, g: 2, b: 86, weight: 0.113 },
    { r: 83, g: 0, b: 42, weight: 0.099 },
    { r: 226, g: 10, b: 130, weight: 0.088 },
  ];

  /** 大面积两支（ambient / background）必须贴着封面主色的色相。 */
  function expectLargeAreaInCoverFamily(theme: ThemeColors): void {
    const primary = hexToHsl(theme.primaryColor);
    expect(hueGap(hexToHsl(theme.ambientColor).h, primary.h)).toBeLessThanOrEqual(12);
    expect(hueGap(hexToHsl(theme.backgroundColor).h, primary.h)).toBeLessThanOrEqual(12);
  }

  it('纯洋红封面：大面积底色留在洋红，强调色可以跳到对面做点缀', () => {
    let contrasted = 0;
    for (const seed of SEEDS) {
      const theme = deriveThemeColors(PINK_COVER, seed, false);
      expectLargeAreaInCoverFamily(theme);
      const primary = hexToHsl(theme.primaryColor);
      if (hueGap(hexToHsl(theme.accentColor).h, primary.h) > 90) contrasted += 1;
    }
    // 对比色方案回到了强调色上——这正是主人要的「一点点缀」那一半。
    expect(contrasted).toBeGreaterThan(0);
  });

  it('只有 4% 面积的青色点缀：大面积仍然是洋红', () => {
    for (const seed of SEEDS) {
      expectLargeAreaInCoverFamily(deriveThemeColors(PINK_WITH_TINY_TEAL, seed, false));
    }
  });

  it('双色封面（30% 面积的第二色）：强调色可以用它，但大面积依旧压在洋红上', () => {
    const secondHue = hexToHsl('#2850dc').h;
    let secondAccents = 0;
    for (const seed of SEEDS) {
      const theme = deriveThemeColors(PINK_WITH_BIG_BLUE, seed, false);
      expectLargeAreaInCoverFamily(theme);
      // duotone 取的是辅色的真值，只叠 ±8° 的抖动。
      if (hueGap(hexToHsl(theme.accentColor).h, secondHue) <= 10) secondAccents += 1;
    }
    // 面积够大的第二色有资格当点缀（duotone 在这批种子里至少抽到一次）。
    expect(secondAccents).toBeGreaterThan(0);
  });

  it('黑白封面：大面积与强调色都不许被塞成彩色', () => {
    const gray: readonly Rgb[] = [{ r: 120, g: 120, b: 120, weight: 1 }];
    const theme = deriveThemeColors(gray, 5, true);
    expect(hexToHsl(theme.accentColor).s).toBeLessThanOrEqual(0.25);
    expect(hexToHsl(theme.ambientColor).s).toBeLessThanOrEqual(0.15);
  });

  it('大面积色取中间调（莫奈洗色管线 t≈0.55 的位置）', () => {
    const ambient = hexToHsl(deriveThemeColors(FOR_YOU_COVER, 3, true).ambientColor);
    expect(ambient.l).toBeGreaterThanOrEqual(0.43);
    expect(ambient.l).toBeLessThanOrEqual(0.45);
  });

  /**
   * 真实封面回归：截图那张（Selena Gomez《For You》）大面积必须是洋红；
   * 青色最多只可能出现在小面积强调色上（配色方案允许的那一点点缀）。
   */
  it('《For You》真实封面：大面积底色留在洋红', () => {
    for (const seed of SEEDS) {
      expectLargeAreaInCoverFamily(deriveThemeColors(FOR_YOU_COVER, seed, true));
    }
  });
});
