/**
 * 功能菜单的状态（只存本机：`localStorage['pi.feature-menu']`）。
 *
 * 为什么住 renderer 的 zustand 而不是 `Settings`：它是纯界面偏好 —— 菜单里放哪几张卡、
 * 卡的先后顺序 —— 主进程既用不到、也不需要跨窗口同步；和 `uiStyle` / 九条快捷键同一套路数。
 *
 * 主人本轮：「卡片不要随意漂浮，要排列好位置」—— 所以**不再存坐标**了。
 * 位置由 CSS 网格按张数分配槽位（1 张独享、2~3 张竖排、4 张井字），这里只存**顺序**：
 * 拖动一张卡到另一个槽位，就是把 `features` 里那两个元素换位。
 *
 * 旧版本存过的 `points` 字段读的时候直接忽略（不迁移、不报错）。
 */
import { create } from 'zustand';
import {
  DEFAULT_FEATURES,
  FEATURE_CATALOG,
  FEATURE_MENU_MAX,
  ensureFollowingCard,
  normalizeFeatures,
  type FeatureId,
} from '../lib/feature-menu';

/** localStorage 的键（与 `pi.ui-style` / `pi.shortcuts` 同一命名风格）。 */
const STORAGE_KEY = 'pi.feature-menu';

interface MenuLayout {
  features: FeatureId[];
  /**
   * 右边目录的显示顺序（全部功能的一个排列）。
   *
   * 目录列表 = `catalogOrder` 里**还没进菜单**的那些，所以它既决定顺序，
   * 也允许用户像左边一样把目录里的卡拖来拖去换位。
   */
  catalogOrder: FeatureId[];
}

/** 从 localStorage 读；认不出的 id、超量、重复都在这里洗干净，读失败等于没存过。 */
/** 目录的默认顺序：就是功能目录本身的定义顺序。 */
const DEFAULT_CATALOG_ORDER: FeatureId[] = FEATURE_CATALOG.map((definition) => definition.id);

/** 把存盘 / 手改过的目录顺序洗一遍：认 id、去重、缺的补在后面。 */
function normalizeCatalogOrder(ids: readonly string[]): FeatureId[] {
  const known: FeatureId[] = [];
  const available = new Set(DEFAULT_CATALOG_ORDER);
  for (const id of ids) {
    const feature = id as FeatureId;
    if (!available.has(feature)) continue;
    if (known.includes(feature)) continue;
    known.push(feature);
  }
  for (const id of DEFAULT_CATALOG_ORDER) {
    if (!known.includes(id)) known.push(id);
  }
  return known;
}

function readStoredMenu(): MenuLayout {
  const fallback: MenuLayout = {
    features: [...DEFAULT_FEATURES],
    catalogOrder: [...DEFAULT_CATALOG_ORDER],
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null || raw === '') return fallback;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return fallback;
    const record = parsed as { features?: unknown; catalogOrder?: unknown };
    // 没存过 `features` 字段要退回默认；存过「空菜单」是合法的用户选择。
    if (!Array.isArray(record.features)) return fallback;
    const stored = normalizeFeatures(record.features.map(String));
    // 上一版存的是已经被删掉的功能（主题 / 排版 / 详细设置）：洗完之后空了就当没存过，
    // 回落到默认那一个「搜索」，别让用户打开菜单看到一片空白。
    const base = record.features.length > 0 && stored.length === 0 ? [...DEFAULT_FEATURES] : stored;
    // 新加的「关注歌手」卡片：老配置还没选过它、且菜单没满时自动补到末尾。
    const features = ensureFollowingCard(base);
    return {
      features,
      catalogOrder: Array.isArray(record.catalogOrder)
        ? normalizeCatalogOrder(record.catalogOrder.map(String))
        : [...DEFAULT_CATALOG_ORDER],
    };
  } catch {
    return fallback;
  }
}

function persistMenu(layout: MenuLayout): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  } catch {
    /* 存不下（隐私模式 / 配额满）不影响这一次使用，下次打开回到默认而已。 */
  }
}

export interface FeatureMenuState extends MenuLayout {
  /** 菜单开着没有（下滑打开、Esc/背板/卡片动作关掉）。 */
  open: boolean;
  openMenu: () => void;
  closeMenu: () => void;
  /** 在「已选」与「未选」之间切换；加满 4 个之后再加是空操作。 */
  toggleFeature: (id: FeatureId) => void;
  /** 从功能目录把一张卡「加进来」，插到第 `index` 位（不传就追加到末尾）。 */
  addFeature: (id: FeatureId, index?: number) => void;
  /** 拖动换位：把第 `from` 张挪到第 `to` 个槽位（越界/同一个位置都当没发生）。 */
  reorderFeature: (from: number, to: number) => void;
  /** 菜单已放满时，用目录里的一张卡替换左侧第 `index` 张（被替换的那张回到目录）。 */
  swapFeature: (id: FeatureId, index: number) => void;
  /**
   * 目录里换位：把 `id` 挪到 `afterId` 后面（`null` ＝ 挪到最前面）。
   *
   * 为什么按 id 而不是按索引：目录列表是 `catalogOrder` 过滤掉「已进菜单」的结果，
   * 两套索引对不上；按 id 定位不会错。
   */
  moveCatalogItem: (id: FeatureId, afterId: FeatureId | null) => void;
  /** 恢复默认（搜索 + 背景样式）。 */
  resetMenu: () => void;
}

const initial = readStoredMenu();

export const useFeatureMenu = create<FeatureMenuState>((set, get) => ({
  ...initial,
  open: false,

  openMenu: () => set({ open: true }),
  closeMenu: () => set({ open: false }),

  toggleFeature: (id) => {
    const { features } = get();
    const active = features.includes(id);
    if (!active && features.length >= FEATURE_MENU_MAX) return;
    const next = active ? features.filter((item) => item !== id) : [...features, id];
    const layout: MenuLayout = { features: next, catalogOrder: get().catalogOrder };
    set({ ...layout });
    persistMenu(layout);
  },

  addFeature: (id, index) => {
    const { features } = get();
    if (features.includes(id)) return;
    if (features.length >= FEATURE_MENU_MAX) return;
    const at = Math.max(0, Math.min(features.length, index ?? features.length));
    const next = [...features.slice(0, at), id, ...features.slice(at)];
    const layout: MenuLayout = { features: next, catalogOrder: get().catalogOrder };
    set({ ...layout });
    persistMenu(layout);
  },

  reorderFeature: (from, to) => {
    const { features } = get();
    if (from === to) return;
    if (from < 0 || to < 0 || from >= features.length || to >= features.length) return;
    const next = [...features];
    const [moved] = next.splice(from, 1);
    if (moved === undefined) return;
    next.splice(to, 0, moved);
    const layout: MenuLayout = { features: next, catalogOrder: get().catalogOrder };
    set({ ...layout });
    persistMenu(layout);
  },

  swapFeature: (id, index) => {
    const { features } = get();
    if (features.includes(id)) return;
    if (index < 0 || index >= features.length) return;
    const next = [...features];
    next[index] = id;
    const layout: MenuLayout = { features: next, catalogOrder: get().catalogOrder };
    set({ ...layout });
    persistMenu(layout);
  },

  moveCatalogItem: (id, afterId) => {
    const { catalogOrder } = get();
    if (!catalogOrder.includes(id)) return;
    if (afterId === id) return;
    const rest = catalogOrder.filter((item) => item !== id);
    if (afterId !== null && !rest.includes(afterId)) return;
    const at = afterId === null ? 0 : rest.indexOf(afterId) + 1;
    const next = [...rest.slice(0, at), id, ...rest.slice(at)];
    const layout: MenuLayout = { features: get().features, catalogOrder: next };
    set({ catalogOrder: next });
    persistMenu(layout);
  },

  resetMenu: () => {
    const layout: MenuLayout = {
      features: [...DEFAULT_FEATURES],
      catalogOrder: [...DEFAULT_CATALOG_ORDER],
    };
    set({ ...layout });
    persistMenu(layout);
  },
}));
