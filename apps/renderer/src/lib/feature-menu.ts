/**
 * 「功能菜单」的纯逻辑（不碰 DOM / store，单测直接跑）。
 *
 * 主人本轮原话：「我想把下划出现搜索的逻辑改一下，变成出现一个菜单，里面是用户自定义选择
 * 加入的功能，可以包含搜索、切换背景样式等功能。功能展示以卡片出现在菜单界面，可以拖拽移动，
 * 根据界面里的功能数量卡片可有不同大小。界面里添加的功能暂时只允许 4 个。在下滑的界面里添加
 * 按键图标，点击可以选择添加/移除什么功能选项。」
 *
 * 所以下滑打开的不再是搜索浮层，而是一个菜单：里面放用户挑的功能卡片，最多 4 张，
 * 可以拖着换位置，张数越少单张越大。这份文件只管三件纯事：
 *   ① 功能目录（有哪些可选项、各自干什么）；
 *   ② 卡片尺寸档（按张数决定）；
 *   ③ 默认落位与选区的归一化。
 */
import type { IconName } from '../components/Icons';

/** 菜单里最多能放几个功能（主人：暂时只允许 4 个）。 */
export const FEATURE_MENU_MAX = 4;

export type FeatureId =
  | 'search'
  /** 背景样式：莫奈 ↔ 漫游（`Settings.coverPosterBackground`）。 */
  | 'background'
  /** 明暗主题。 */
  | 'theme'
  /** 排版风格：平凡 ↔ 先锋。 */
  | 'uiStyle'
  /** 雨窗特效开关（`Settings.rainWindow`）。 */
  | 'rain'
  /** 详细设置页。 */
  | 'settings';

export interface FeatureDefinition {
  id: FeatureId;
  /** 卡片标题。 */
  label: string;
  /** 目录里的说明（卡片上也有，字号更小）。 */
  hint: string;
  icon: IconName;
  /**
   * true = 点一下就会换场（搜索 / 详细设置），菜单要跟着关；
   * false = 就地切换某个开关，菜单留着，让用户看到卡片上的值变了。
   */
  navigates: boolean;
}

/**
 * 可选功能目录。
 *
 * 挑的都是**已经存在、点一下就有确定结果**的能力，不新造设置项：
 * 搜索、封面背景（莫奈/漫游）、明暗、平凡/先锋、雨窗、详细设置。
 */
export const FEATURE_CATALOG: readonly FeatureDefinition[] = [
  {
    id: 'search',
    label: '搜索',
    hint: '找歌 / 歌手 / 歌单',
    icon: 'search',
    navigates: true,
  },
  {
    id: 'background',
    label: '背景样式',
    hint: '封面背景：莫奈 / 漫游',
    icon: 'album',
    navigates: false,
  },
  {
    id: 'theme',
    label: '明暗主题',
    hint: '浅色 / 深色',
    icon: 'contrast',
    navigates: false,
  },
  {
    id: 'uiStyle',
    label: '排版风格',
    hint: '平凡 / 先锋',
    icon: 'grid',
    navigates: false,
  },
  {
    id: 'rain',
    label: '雨窗',
    hint: '播放页的雨滴特效',
    icon: 'droplet',
    navigates: false,
  },
  {
    id: 'settings',
    label: '详细设置',
    hint: '音质 · 歌词 · 账号',
    icon: 'settings',
    navigates: true,
  },
];

/** 第一次打开（没存过配置）时菜单里放什么：搜索 + 背景样式（正好对应主人点名的两个）。 */
export const DEFAULT_FEATURES: readonly FeatureId[] = ['search', 'background'];

/** 按 id 取定义；id 不认识就返回 null（存盘数据可能是旧版本的）。 */
export function featureDefinition(id: string): FeatureDefinition | null {
  return FEATURE_CATALOG.find((definition) => definition.id === id) ?? null;
}

/**
 * 卡片在菜单里的摆法（主人本轮：不要随意漂浮，要排好）。
 *
 * - 1 张：独占整个内容区，一整条横卡（图标在左、文字在右，字号比多张时大一号）；
 * - 2 / 3 张：**竖排**，每张是一整条横卡，高度均分；
 * - 4 张：**「井」字 2×2**，每张是竖版小方块。
 *
 * 所以这里不再有像素宽高 —— 尺寸由 CSS 网格分给槽位，卡片 100% 填满自己的槽；
 * 张数变了，槽位跟着变，卡片自然跟着变大变小，正好把菜单页填满。
 */
export type FeatureCardTier = 'hero' | 'row' | 'compact';

export function cardTierFor(count: number): FeatureCardTier {
  if (count <= 1) return 'hero';
  if (count >= 4) return 'compact';
  return 'row';
}

/**
 * 存盘的选区归一化：只留目录里认识的 id、去重、最多 4 个。
 *
 * 为什么不直接信任 localStorage：配置是上一版写的、也可能是手改的 —— 多出来的第 5 个
 * 会让布局溢出，认不出的 id 会渲染成空白卡。
 */
export function normalizeFeatures(ids: readonly string[]): FeatureId[] {
  const picked: FeatureId[] = [];
  for (const id of ids) {
    if (picked.length >= FEATURE_MENU_MAX) break;
    const definition = featureDefinition(id);
    if (definition === null) continue;
    if (picked.includes(definition.id)) continue;
    picked.push(definition.id);
  }
  return picked;
}

/** 循环取下一个（开关型功能点一下切到下一档，末尾回到开头）。 */
export function nextInCycle<T>(items: readonly T[], current: T): T {
  if (items.length === 0) throw new Error('nextInCycle: 候选不能为空');
  const index = items.indexOf(current);
  if (index < 0) return items[0] as T;
  return items[(index + 1) % items.length] as T;
}
