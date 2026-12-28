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

/** 菜单里最多能放几个功能（主人本轮：不再限制 4 个，放到 6 个 —— 正好 2 行 3 列）。 */
export const FEATURE_MENU_MAX = 6;

export type FeatureId =
  | 'search'
  /** 雨窗特效开关（`Settings.rainWindow`）。 */
  | 'rain'
  /** 关闭窗口时干什么（`Settings.closeAction`：直接退出 / 切到后台）。 */
  | 'close'
  /** 启动时的品牌开场动画（`Settings.startupIntro`）。 */
  | 'intro'
  /** 降低性能开销（`Settings.lowPerformanceMode`）。 */
  | 'performance'
  /** 封面海报背景（`Settings.coverPosterBackground`：莫奈 / 漫游）。 */
  | 'background'
  /**
   * 心动模式（`Settings.heartbeatMode`，2026-11-11 主人要求）：
   * 开着时队列快放完就向网易云要下一批「你红心过的歌 + 相似推荐」续上。
   */
  | 'heartbeat'
  /**
   * 桌面透明（`Settings.desktopTransparent`，2026-11-11 主人要求）：
   * 铺成桌面封面时把页面背景让开，透出桌面原本的壁纸（含动态壁纸）。
   */
  | 'transparent'
  /** 关注歌手星系（点击进入轨道界面：拖动关注歌手的圆形头像到中心）。 */
  | 'following';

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
 * 主人本轮点名的五项（加上一直有的搜索）：
 * 雨窗、直接退出 / 切换后台、开场动画、降低性能开销、封面背景。
 * 全部是**已经存在于 `Settings` 里的开关**，不新造字段。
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
    id: 'rain',
    label: '雨窗',
    hint: '播放页的雨滴特效',
    icon: 'droplet',
    navigates: false,
  },
  {
    id: 'close',
    label: '退出方式',
    hint: '直接退出 / 切到后台',
    icon: 'logout',
    navigates: false,
  },
  {
    id: 'intro',
    label: '开场动画',
    hint: '启动时播一次品牌片',
    icon: 'star',
    navigates: false,
  },
  {
    id: 'performance',
    label: '降低性能开销',
    hint: '关掉装饰层与高分屏渲染',
    icon: 'signal',
    navigates: false,
  },
  {
    id: 'background',
    label: '封面背景',
    hint: '封面海报：莫奈 / 漫游',
    icon: 'album',
    navigates: false,
  },
  {
    /*
     * 心动模式（2026-11-11 主人要求：「把网易云的心动模式加入，功能开关添加在下滑菜单的
     * 自定义功能里和详情设置页里」）。和上面五项一样落在 `Settings` 的字段上，不新造状态。
     */
    id: 'heartbeat',
    label: '心动模式',
    hint: '按你的红心一首接一首续下去',
    icon: 'heart',
    navigates: false,
  },
  {
    /*
     * 桌面透明（2026-11-11 主人要求：「把播放页设为桌面时，播放页背景变为透明以显示原桌面
     * 背景」「原桌面背景是 wallpaper 动态壁纸时也要适配」）。只在桌面封面挂着时生效；
     * 和上面几项一样，卡上显示的就是 `Settings.desktopTransparent` 这一格。
     */
    id: 'transparent',
    label: '桌面透明',
    hint: '铺到桌面时透出原壁纸',
    icon: 'monitor',
    navigates: false,
  },
  {
    id: 'following',
    label: '关注歌手',
    hint: '拖动头像，逛逛你关注的歌手',
    icon: 'userPlus',
    navigates: true,
  },
];

/** 第一次打开（没存过配置）时菜单里放什么：搜索 + 关注歌手星系。 */
export const DEFAULT_FEATURES: readonly FeatureId[] = ['search', 'following'];

/** 按 id 取定义；id 不认识就返回 null（存盘数据可能是旧版本的）。 */
export function featureDefinition(id: string): FeatureDefinition | null {
  return FEATURE_CATALOG.find((definition) => definition.id === id) ?? null;
}

/**
 * 卡片在菜单里的摆法（主人本轮：不要随意漂浮，要排好）。
 *
 * - 1 张：独占整个内容区，一整条横卡（图标在左、文字在右，字号比多张时大一号）；
 * - 2 / 3 张：**竖排**，每张是一整条横卡，高度均分；
 * - 4 张：**「井」字 2×2**；
 * - 5 / 6 张：**2 行 3 列**（6 张正好铺满，5 张最后一格留空）。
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
 * 存盘的选区归一化：只留目录里认识的 id、去重、最多 `FEATURE_MENU_MAX` 个。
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

/**
 * 老配置迁移：把新加的「关注歌手」卡片补进已有自定义菜单的末尾。
 * 刻意清空（空数组）或已经满 6 张时不硬塞；卡片仍在右侧目录里可随时手动加入。
 */
export function ensureFollowingCard(ids: readonly FeatureId[]): FeatureId[] {
  if (ids.length === 0 || ids.length >= FEATURE_MENU_MAX || ids.includes('following')) return [...ids];
  return [...ids, 'following'];
}

/** 循环取下一个（开关型功能点一下切到下一档，末尾回到开头）。 */
export function nextInCycle<T>(items: readonly T[], current: T): T {
  if (items.length === 0) throw new Error('nextInCycle: 候选不能为空');
  const index = items.indexOf(current);
  if (index < 0) return items[0] as T;
  return items[(index + 1) % items.length] as T;
}
