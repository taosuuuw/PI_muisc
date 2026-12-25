import { create } from 'zustand';
import type { SettingsTabId } from '../components/SettingsFrame';
import type { Playlist } from '@pi/shared';
import { persistAccent, readStoredAccent, type AccentMode } from '../lib/accent';
import type { Point } from '../lib/drag-snap';
import { canViewTransition, withViewTransition } from '../lib/view-transition';
import type { NavId } from '../components/NavDrawer';

/**
 * 全局 UI 状态（与业务数据无关的那部分）。
 *
 * 为什么这些字段在这里、而不是页面自己的 useState：
 * - 登录弹窗：标题栏、我的面、歌单面都可能触发，本体挂在 App 根部；
 * - `nav`：侧边栏不再常驻，导航入口（环形菜单、抽屉、播放器主页的空态按钮）
 *   分散在三个组件里，各自拿 useState 就没法互相跳页；
 * - 悬浮球的开合与位置：**唯一**的播放/导航入口，切页面不能把它收起或重置位置。
 */
/** 播放器主页右侧滑出的面板：评论 / 歌曲信息。 */
export type HomePanel = 'none' | 'comments' | 'info';

/**
 * 「按一个 id 取歌」的浮层目标（用户第九轮第 2 条）。
 *
 * 播放页名片里的**歌手名 / 专辑名**都可以点，点了就出这一串歌曲卡片；
 * 第九轮第 8 条又把环形菜单的「播放列表」也并进来（那一档直接读活着的队列，不需要 id）。
 * 和 `openedPlaylist` 分开是因为两者的身体不一样：歌单走 `PlaylistDetail`
 * （有「添加歌曲」、分页累加、空态提示），歌手/专辑/队列只要「标题 + 卡片列表」。
 * 它们盖的是同一个玻璃浮层（`components/SongListOverlay.tsx`）。
 */
export interface SongListTarget {
  /* `'daily'` = 推荐歌单页网格最前面那张「每日推荐」卡（数据源 `lib/queries.ts` 的
     `useRecommend()`，走 `library:recommend`）。它和 `queue` 一样**留在浮层里**：
     身体还是同一套「标题 + 歌曲列表」，点一首歌 = 把这份列表当播放队列。 */
  kind: 'artist' | 'album' | 'queue' | 'daily';
  id: number;
  /** 浮层标题：歌手名 / 专辑名 / 「当前播放」/「每日推荐」。 */
  title: string;
  /** 副标题（歌手写「热门 50 首」，专辑写「歌手 · 年份」这一类）。 */
  subtitle?: string;
  /** 封面：专辑用专辑封面，歌手用当前这首歌的封面兜底。 */
  coverUrl?: string;
}

/**
 * **独立页**的目标（M4 剩余项：「专辑/歌手独立页」）。
 *
 * 与 `SongListTarget` 的关系：字段几乎一样，但少一个 `queue`（「当前播放」不是一个能独立
 * 存在的页面），而且**去掉了 `kind: 'artist' | 'album'` 与浮层的耦合** —— 同一批字段以前
 * 只对应「一张盖在播放页上的纸」，现在对应「一整页」。两档分开写而不是复用同一个类型，
 * 是因为渲染身体不同（`SongListOverlay` 的分支 vs `SongPageOverlay`），
 * 用同一个类型就得在每个渲染处按 kind 猜，改一处必漏另一处。
 */
export interface SongPageTarget {
  kind: 'artist' | 'album' | 'liked';
  id: number;
  /** 页面标题：歌手名 / 专辑名。 */
  title: string;
  /**
   * 副标题的**来源线索**（不是最终文案）：
   * 歌手那一档是「歌手」（页面自己把首数与专辑数补上），
   * 专辑那一档是歌手名（页面自己把曲目数补上，见 `lib/artist-albums.ts` 的 `albumSubtitle`）。
   */
  subtitle?: string;
  /** 封面：专辑用专辑封面；歌手没有头像通道，用当前这首歌的专辑封面兜底。 */
  coverUrl?: string;
  /** 已收藏歌曲详情所属的歌手；用它筛选该歌手作品里被我喜欢的歌。 */
  artistId?: number;
}

/**
 * 第十六轮第 6 条（用户 m07538）：「删去悬浮球」——原来那套环形菜单
 * （`ringPage` / `playlistSource` / `orbPos` / `orbOpen`）整块拿掉，
 * 导航改由播放页空白处点出来的 **PI 圆键 + 划动手势**承担。
 * 划出来的拍立得卡片只有两张：`collections`（六块歌单按键）与 `settings`（快捷设置）。
 */
export type QuickPanel = 'none' | 'collections' | 'settings';

/**
 * 界面风格（用户第十七轮第 2/3 条）：**平凡**与**先锋**两套排版。
 *
 * - `plain`（平凡）：歌单列表 = 平铺封面格（`.pi-grid`），歌曲列表 = 竖排列表（图 3）。
 *   这是「信息优先」的一套，扫歌名最快。
 * - `avant`（先锋）：歌单列表 = 全屏封面卡片轮播（图 4 那种中心大卡），
 *   歌曲列表 = 队列拼贴（`SongCollage` 那面墙）。这是「画面优先」的一套。
 *
 * 为什么存在 renderer 的 zustand 而不是 `Settings`（packages/shared）里：
 * 那条路要动 `packages/ipc` 的通道名与主进程的 patch 校验（白名单式），
 * 为一个纯前端的排版开关扩协议不划算。这里用 localStorage 持久化，
 * 键是 `pi.ui-style`，`App.tsx` 再把它写到 `.pi-app[data-ui-style]` 上，
 * 让 CSS 与冒烟探针都能读到。
 */
export type UiStyle = 'plain' | 'avant';

/** localStorage 键名；换名字等于丢掉用户的选择，所以是常量。 */
const UI_STYLE_KEY = 'pi.ui-style';

/** 读上次选的风格；没有 / 存储不可用（隐私模式、被禁）都退回 `plain`。 */
function readStoredUiStyle(): UiStyle {
  if (typeof window === 'undefined') return 'plain';
  try {
    return window.localStorage.getItem(UI_STYLE_KEY) === 'avant' ? 'avant' : 'plain';
  } catch {
    return 'plain';
  }
}

/** 写回风格。存储不可用时静默放过——排版开关写不进去不该让整个应用崩掉。 */
function persistUiStyle(style: UiStyle): void {
  try {
    window.localStorage.setItem(UI_STYLE_KEY, style);
  } catch {
    /* 隐私模式 / 配额满：本次会话仍然生效，只是下次打开回到默认 */
  }
}

/**
 * 先锋档内部的**皮肤档位**。
 *
 * - `collage`「队列拼贴」：先锋档的老样子（歌单 = 封面卡片流，歌曲 = 队列拼贴墙）；
 * - `rhine`「莱茵风」：波浪流动式 CD 盒阵列（`components/RhineLayer.tsx` + `src/rhine/*`）。
 *   列 = 歌单（有限、独立居中）、行 = 曲目，三层界面依次是**列名牌 / 右侧详情栏 / 完整曲目单**，
 *   替代掉先锋档里的三处：歌单封面卡片导航、歌单页的歌曲选择导航、队列拼贴放大封面的界面。
 *   数值来自开源项目 RhineLabUI（MIT）与它的音乐衍生版，逐条标了来源，见
 *   `docs/RHINE-SKIN.md` 的「证据」一节。
 *
 * 为什么住在 renderer 的 zustand 而不是 `Settings`（packages/shared）里：与 `uiStyle` 同一个道理
 * （纯前端偏好，进 `Settings` 要动 `packages/ipc` 的通道白名单）。这里用 localStorage 持久化，
 * 键是 `pi.avant-style`，`App.tsx` 再把它写到 `.pi-app[data-avant-style]` 上，
 * 让 CSS 与冒烟探针都能读到。
 */
export type AvantStyle = 'collage' | 'rhine';

/** 先锋皮肤的本机键名（同 `UI_STYLE_KEY`：发出去就冻结）。 */
const AVANT_STYLE_KEY = 'pi.avant-style';

/** 读上次选的先锋皮肤；没有 / 存储不可用 / 存的是旧值都退回 `collage`（先锋档的老样子）。 */
function readStoredAvantStyle(): AvantStyle {
  if (typeof window === 'undefined') return 'collage';
  try {
    return window.localStorage.getItem(AVANT_STYLE_KEY) === 'rhine' ? 'rhine' : 'collage';
  } catch {
    return 'collage';
  }
}

/** 写回先锋皮肤。写不进去也不该崩（同 `persistUiStyle`）。 */
function persistAvantStyle(style: AvantStyle): void {
  try {
    window.localStorage.setItem(AVANT_STYLE_KEY, style);
  } catch {
    /* 隐私模式 / 配额满：本次会话仍然生效，只是下次打开回到默认 */
  }
}

/**
 * 首次使用指引的 localStorage 键（用户第五轮第 1 条）。
 *
 * 存的是**版本号**而不是布尔：以后指引内容大改时把版本号抬一档，
 * 老用户会再看到一次新的介绍，而不是永远错过。
 */
const ONBOARDED_KEY = 'pi.onboarded';
const ONBOARDING_VERSION = '1';

/** 这个用户看过指引了吗（首次启动时若不是这个版本就自动弹一次）。 */
export function hasSeenGuide(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(ONBOARDED_KEY) === ONBOARDING_VERSION;
  } catch {
    return true;
  }
}

/** 记下「看过了」。 */
export function markOnboarded(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(ONBOARDED_KEY, ONBOARDING_VERSION);
  } catch {
    /* 存储不可用时每次启动都会再弹一次；比起直接不弹，这个失败方向更安全 */
  }
}

/**
 * 应用主题色（用户第二十一轮第 5 条）也存本机：`pi.accent`，内容是
 * `{"mode":"sky|mono|custom","color":"#rrggbb"}`。
 *
 * 和 `uiStyle` 同一个道理：为一个纯前端的配色偏好去扩 `packages/ipc`
 * 的通道与主进程的 patch 白名单不划算。读取 / 写入 / 首帧落色都在 `lib/accent.ts`，
 * 这里只把它接进 zustand。
 */
interface UiState {
  loginOpen: boolean;
  openLogin: () => void;
  closeLogin: () => void;

  /* 第九轮第 8 条：原来那个「播放队列抽屉」（`.pi-queue` 行列表 + `queueOpen`）删掉了。
     环形菜单右侧的「播放列表」现在与歌手/专辑一样，开同一个歌曲卡片浮层
     （`openSongs({ kind: 'queue' })`），所以这里不再有独立的 queueOpen 状态。 */

  /** 当前页面。跳页一律走 `navigate`，它会顺手收起抽屉与环形菜单。 */
  nav: NavId;
  /**
   * 「上一级」：换页之前人站在哪一页（主人第 15 轮）。
   *
   * 原话：「我的喜欢歌曲选择页点左上角退出键不是回到上一级歌单选择页而是回到播放页，
   * 要修正为回到上一级歌单选择页」。`nav` 只是一根当前值、没有栈，所以退出键本来无从知道
   * 「上一级」是哪一页 —— 这里在 `navigate` 里顺手记一笔（只记一层就够：换页是线性的，
   * 而且歌单选择页 → 我的喜欢 这条路上不会连跳两次）。没记过就退回播放页（抽屉直接点进来的
   * 那种情况，上一级本来就是播放页）。
   */
  lastNav: NavId | null;
  /**
   * 跳页。`options.transition`（2026-11-11）：
   *   - 缺省：跳回播放页（`id === 'home'` 且当前不在 `home`）时**发一次 View Transition**；
   *   - `false`：不发 —— 给**自己已经做过交叉淡出**的入口用（拼贴「点封面进播放页」那一下
   *     会在同一刻给宿主打 `data-collage-fading`，先锋档歌单封面层收场也是自己先淡干净）。
   *     那些路上再发一次 View Transition，等于把正在淡出的层烘进快照、再冻住真实 DOM 0.48s
   *     —— 见 `lib/view-transition.ts` 那条规矩。
   */
  navigate: (id: NavId, options?: { transition?: boolean }) => void;
  /**
   * 「从别的页回到播放页」的那一下的时间戳（用户第二十一轮第 3 条）。
   * `0` = 还没发生过；`App.tsx` 用它算一个 0.5s 的过渡窗口，超时自己失效。
   */
  homeArriveAt: number;
  /**
   * 这一下「回播放页」是**哪一路**来的（用户第二十三轮第 2 条）。
   *
   * 两路的收尾方式不一样：
   * - `'page'`：整页被换掉（平凡档的歌单页 / 先锋档的封面轮播浮层都是这种），旧页面**没有**
   *   留下一层能淡出的东西 ⇒ 靠那层薄幕把「换页」这一帧盖过去。
   * - `'overlay'`：歌曲展示浮层自己会退场淡出（`SongListOverlay` 的 `data-closing`），
   *   播放页就在它下面 ⇒ 那已经是一次交叉淡出，**再叠一层薄幕只会把两边一起糊住**，
   *   所以这一路不铺薄幕。
   */
  homeArriveKind: 'page' | 'overlay';
  /**
   * 这一下「回播放页」是**从哪一页**离开的（用户第二十八轮）。
   *
   * 为什么非要记它：`navigate('home')` 把 `nav` 改成 `home` 与 `homeArriveAt` 是**同一次**
   * 状态落地，等 `App` 去判「刚离开的是谁」时，`nav` 已经变成 `home` 了 —— 判据必须有一个
   * 能活过那一拍的记录。先锋档的歌单封面层（`.pi-pllist`）自己会先播完 300ms 的淡出、
   * 320ms 后才真正换页，所以这一路**不需要**再铺那层兜底薄幕（铺了就是「背景先糊一下」，
   * 正是用户这一轮说的闪）。记在 state 而不是 `useRef`：它要在整个 0.56s 的到达窗口里都成立，
   * ref 会被下一次 render 覆盖掉。
   */
  homeArriveFrom: NavId;
  /**
   * 主动声明「这一下是回播放页」（用户第二十二轮第 4 条）。
   *
   * 为什么不能只靠 `navigate('home')`：**歌曲展示浮层**（`SongListOverlay`：歌单曲目 /
   * 每日推荐 / 歌手 / 专辑那些）是画在播放页**之上**的浮层，`nav` 从头到尾都是 `home`——
   * 从浮层点底栏回播放页时，`navigate('home')` 那一次调用里「旧 nav 也是 home」，
   * 判不出「刚回来」这件事。所以让底栏自己调这个 action 明确声明一次。
   */
  arriveHome: (kind?: 'page' | 'overlay') => void;
  /**
   * 「底栏那条药丸**被按下**」的时间戳（2026-11-11，主人：「从歌单页退出到歌曲播放页时，
   * 底部进度条的过渡动画不是很连贯」）。
   *
   * 为什么要单独记一笔、不复用 `homeArriveAt`：那个时间戳**任何一次** `navigate('home')`
   * 都会写（抽屉点播放页、Esc 退出等等），而那些路上指针根本不在药丸上 —— 按它去钉药丸，
   * 就等于让药丸在没有悬停的情况下「自己张开又自己收回」。这里只由 `arriveHome`（唯一调用方
   * 是 `BottomBar` 的点击）写，语义精确到「这一下是点药丸走的」。
   *
   * 用途：药丸的展开档（宽 ×1.5、高 64px）只由 `:hover` 给，而退场的那一层（旧页副本 /
   * 正在淡出的浮层）把命中抢在自己身上 ⇒ 底下播放页那条在整段过渡里都是**收起档**，
   * 等旧层 640ms / 320ms 后卸载，它才开始 300ms 地长开，就是「过渡跑完还有第二段动画」。
   * `HomeBar` 读这个时间戳，在交接窗口里把两条都钉成展开档，交接前后逐像素同一个形状。
   */
  homeBarHoldAt: number;
  /** 播放器主页右侧面板。 */
  homePanel: HomePanel;
  setHomePanel: (panel: HomePanel) => void;

  /**
   * 播放页空白处点出来的 PI 圆键（第十六轮第 6 条）。
   * 坐标是**视口坐标**（`screenX/screenY`），`null` = 现在没有浮着的键。
   */
  quickPos: Point | null;
  setQuickPos: (pos: Point | null) => void;
  /**
   * 这一次浮现是「哪根指针按出来的」（用户第十七轮第 1 条的长按跟手）。
   *
   * 为什么是对象、不是裸的数字 id：鼠标的 `pointerId` 永远是同一个（Chrome 恒为 1），
   * 光靠数字，第二次按下时字段值没变、`PiQuickOrb` 那个「接管起点」的 effect 不会重跑，
   * 球就接不上这根新按下的指针了。每次都新建一个对象，身份一变 effect 必重跑。
   */
  quickFollow: { pointerId: number } | null;
  /**
   * 空白处按下：就地在这一点浮现 PI 键，并把按下的指针交给它跟随。
   *
   * `hideOrb`（用户 m00736 第 5 条）：只把**卡片**叫出来、不要连带显示圆球。卡片挂在
   * 这个 `quickPos` 上（它是卡片的锚点），而球显不显示是另一回事——所以这里是「连球一起
   * 召唤、但把球藏起来」，不是「不召唤」。
   */
  summonQuick: (pos: Point, pointerId: number | null, hideOrb?: boolean) => void;
  /** PI 键上划 / 右划打开的那张拍立得卡片（`none` = 只浮着一颗键）。 */
  quickPanel: QuickPanel;
  setQuickPanel: (panel: QuickPanel) => void;
  /**
   * 圆球是否**整颗藏起来**（用户 m00736 第 2、5 条）。
   *
   * 两处会置真：① 松手即收——宿主在塌陷动画播完后置真，于是球没了、卡片照旧；
   * ② 快捷键召唤「歌单选择卡」时直接置真（用户第 5 条），卡片开、球不出现。
   * 它只管球的显隐：`quickPos` 仍是卡片的锚点，**不要**拿它的真假去判断有没有卡片。
   */
  quickOrbHidden: boolean;
  setQuickOrbHidden: (hidden: boolean) => void;

  /**
   * **最上层浮层的 Esc 处理器**（莱茵风皮肤引入的扩展点）。
   *
   * 为什么需要它：`ShortcutLayer` 的 Esc 挂在 `window` 的**捕获**阶段，而且它在整棵树的
   * 最前面渲染 ⇒ 它的监听注册得比任何后来者都早。同一个节点、同一个阶段，监听按注册顺序跑，
   * 所以后来者无论怎么 `stopImmediatePropagation` 都追不上它 —— 莱茵层在详情档按 Esc 时，
   * `exitCurrentLayer()` 会先把歌单浮层整个关掉（用户要的是「逐级退回」）。
   *
   * 于是把「上面有没有人想自己处理 Esc」做成一个可注册的钩子：`exitCurrentLayer` 先问它，
   * 返回 `true` 就当场结束。莱茵层在活动期间注册、收起时注销（见 `components/RhineLayer.tsx`）。
   */
  escapeTop: (() => boolean) | null;
  setEscapeTop: (handler: (() => boolean) | null) => void;

  /**
   * 从歌单封面环点开的歌单（用户第八轮第 6 条改法）。
   *
   * 以前它会被当成「打开一个歌单详情页」：`mine:playlists` / `playlist:star` 那两个页面
   * 会直接在整页里渲染 `PlaylistDetail`。现在不跳页了，改成在播放页上盖一层
   * 玻璃模糊 + 歌曲卡片列表浮层（`components/SongListOverlay.tsx`），所以
   * `openPlaylist` 顺手把 `nav` 拨回 `home`——浮层永远出现在歌曲播放页上。
   */
  openedPlaylist: Playlist | null;
  /**
   * 打开这个歌单浮层时**人站在哪一页**（主人第 10 轮第 5 条）。
   *
   * 原话：「平凡风格下进入到收藏歌单 / 我的歌单 / 推荐歌单的歌曲选择页……点击回到**上一级**
   * 歌单选择页」。浮层是盖在播放页上的（打开时会把 `nav` 拨回 `home`），
   * 所以「上一级」必须在这里记一笔 —— 否则退出去只能回播放页，回不到刚才那张歌单列表。
   * 每日推荐同样从歌单选择页打开，也共用这份来源记录；记 `nav` 即可，因为同一时刻只开一层。
   */
  playlistOrigin: NavId | null;
  openPlaylist: (playlist: Playlist) => void;
  closePlaylist: () => void;

  /**
   * 播放页名片点出来的歌手 / 专辑歌曲卡片（用户第九轮第 2 条）。
   * 和 `openedPlaylist` 共用同一层浮层，同一时刻只会有一个。
   *
   * **M4 剩余项改过语义**：`kind` 是 `'queue'` / `'daily'` 时才落进这个字段（两者仍是浮层）；
   * `'artist'` / `'album'` 改由 `openSongPage` 走独立页（`openedSongPage`），见下面的注释。
   */
  openedSongs: SongListTarget | null;
  /** 打开浮层。歌手 / 专辑这两档会被**转交**给 `openedSongPage`（不改调用方）。 */
  openSongs: (target: SongListTarget) => void;
  closeSongs: () => void;

  /**
   * 专辑页 / 歌手页（M4 剩余项：「专辑/歌手独立页」）。
   *
   * 以前点播放页名片里的歌手名 / 专辑名只是开一张卡片浮层（拿不到 id 时还会跳搜索页），
   * 现在是一整页（`components/SongPageOverlay.tsx`，挂在外壳里与设置页同一套相位进出场）。
   *
   * 为什么 `openSongs` 要把歌手/专辑那两档转到这里、而不是让调用方改调 `openSongPage`：
   * 入口在 `pages/HomePage.tsx:286-317`（那一处本轮不许动），转交之后
   * 「点名片上的歌手/专辑 → 独立页」**不需要改任何调用方**；
   * 别的入口想直说也可以直接调 `openSongPage`。
   */
  openedSongPage: SongPageTarget | null;
  /**
   * 歌手页 → 专辑页 这一跳留下的**返回栈**（2026-11-04 用户：「专辑页点击某个专辑进去后，
   * 有退出键回到之前歌手页所在位置」）。
   *
   * 还是那个外壳、只换 `target`，所以「从哪儿点进来的」必须单独记一笔：
   * 栈非空时外壳左上角出现返回键，`backSongPage()` 弹回上一站。
   * 从播放页名片直接开歌手/专辑时栈是空的（没有上一站，返回键不出现）。
   */
  songPageHistory: SongPageTarget[];
  /**
   * 这一次 `openedSongPage` 是**返回**回来的（而不是新打开的）。
   *
   * 只有它为 true 时歌手页才把「上次滚到哪」放回去：从播放页名片重新打开一个歌手，
   * 用户会预期从头看起，跳回上次的位置反而像出错了。
   */
  songPageReturned: boolean;
  openSongPage: (target: SongPageTarget) => void;
  /** 回到上一站（栈空时等同关闭）。 */
  backSongPage: () => void;
  closeSongPage: () => void;

  /**
   * 设置浮层（用户第八轮第 7 条）：点「设置」**不换整页**（`NavId` 里的 `settings` 已经删掉）。
   * 第十六轮删掉悬浮球之后，这里的入口有三个：抽屉的「设置与音源」（`components/NavDrawer.tsx`）、
   * 悬浮 PI 键右划出来的快捷设置卡（`components/PiQuickPanels.tsx`）的「更多」键，以及它自己。
   * 翻成 true 之后设置框从屏幕中心「流」出来（见 `components/SettingsOverlay.tsx`）。
   */
  settingsOpen: boolean;
  /**
   * 打开设置时想落到哪个 tab（可选）。
   *
   * 用于「有新版本可以更新」那条灵动岛：点它要直接翻到「关于」那一页看版本差异。
   * 设置页自己在挂载时读一次并清空，之后 tab 还是它自己的 `useState` 说了算。
   */
  settingsTab: SettingsTabId | null;
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;

  /**
   * 首次使用指引（用户第五轮第 1 条）。
   *
   * 为什么状态放在这里、而不是组件自己的 `useState`：入口有三个 ——
   * 首次启动自动弹、设置页「重新看一遍」、以及 Esc 关掉；
   * 而且它必须能**盖在任何页面之上**（用户在歌单页摸不着头脑时也该叫得出来）。
   * 「看过没有」记在 localStorage（`pi.onboarded`），与 `uiStyle` 同一套路。
   */
  guideOpen: boolean;
  guideStep: number;
  openGuide: (step?: number) => void;
  setGuideStep: (step: number) => void;
  closeGuide: () => void;

  /** 完整导航抽屉（设置子菜单里的「账号」进这里，那里是全应用唯一的登录入口）。 */
  navOpen: boolean;
  toggleNav: () => void;
  closeNav: () => void;

  /** 抽屉顶部搜索框与搜索页共用的关键词（提交后才写入）。 */
  searchKeywords: string;
  setSearchKeywords: (keywords: string) => void;

  /**
   * 搜索浮层（用户 m06304 第 6 条）：点环形菜单的「搜索」**不再跳搜索页**，
   * 而是在当前页上盖一层整体模糊，中间一个搜索框 + 下面一行结果卡片。
   * 原来的搜索页还留着（抽屉里的搜索框仍然跳它）。
   */
  searchOpen: boolean;
  openSearch: () => void;
  closeSearch: () => void;

  /** 「关注歌手」星系界面（功能菜单卡片打开）：圆形头像绕中心排列，可拖动换中心。 */
  artistOrbitOpen: boolean;
  openArtistOrbit: () => void;
  closeArtistOrbit: () => void;

  /**
   * 界面风格（用户第十七轮第 1 条）：PI 圆键**向左划**在两套排版之间切换。
   * 左划不是「打开某张卡片」，而是把整套列表排版换掉——所以它住的不是
   * `quickPanel`，而是这个全局字段。
   */
  uiStyle: UiStyle;
  setUiStyle: (style: UiStyle) => void;
  /**
   * 先锋档内部的皮肤档位（`AvantStyle`）。设置页「界面」tab 的「先锋风格」那一格写它；
   * `rhine`（莱茵风）那套皮肤**本体还没实现**，所以目前除了记偏好没有别的消费者 ——
   * 详情见 `AvantStyle` 那段注释里的三步接法。
   */
  avantStyle: AvantStyle;
  setAvantStyle: (style: AvantStyle) => void;
  /**
   * 应用主题色（用户第二十一轮第 5 条）。`sky` = 默认天蓝、`mono` = 黑白、
   * `custom` = 用 `accentColor` 现算。真正落到 CSS 变量上的是 `App.tsx` 的 `useAccent`。
   */
  accentMode: AccentMode;
  accentColor: string;
  setAccentMode: (mode: AccentMode) => void;
  setAccentColor: (color: string) => void;
  /** 在平凡 / 先锋之间翻转（PI 圆键左划走这里）。 */
  toggleUiStyle: () => void;

  /**
   * 推荐页各区块的展开状态（网易云歌单风格的折叠块）。
   * 键是区块 id，缺省时用组件给的默认值；切页面回来保持用户上次的折叠选择。
   */
  folds: Record<string, boolean>;
  setFold: (id: string, open: boolean) => void;
}

/**
 * `SongListTarget` → `SongPageTarget`：`queue` / `daily` 两档返回 `null`（它们还留在浮层里），
 * 歌手 / 专辑返回独立页的目标。放在 store 外面是因为它是纯函数、与状态无关。
 */
function pageTargetOf(target: SongListTarget): SongPageTarget | null {
  if (target.kind === 'queue' || target.kind === 'daily') return null;
  return {
    kind: target.kind,
    id: target.id,
    title: target.title,
    subtitle: target.subtitle,
    coverUrl: target.coverUrl,
  };
}

/**
 * 窗口顶沿那条「按住就拖窗口」的带宽（px），与 `global.css` 的
 * `.pi-windowcontrols__dragstrip` 是同一个数（用户 m02213 第 6 条把 7 → 32）。
 *
 * 随窗口高度收缩：矮窗口里 32px 已经吃掉一大截（冒烟的最小窗口也会矮到 400px 上下），
 * 按 6% 收一收。`PiQuickOrb` 那边的探针从窗口高度 14% 起找空白点，两边不会打架。
 */
const QUICK_ORB_TOP_BAND = 32;

function quickTopBand(): number {
  const height = typeof window === 'undefined' ? 0 : window.innerHeight;
  return Math.min(QUICK_ORB_TOP_BAND, height * 0.06);
}

export const useUi = create<UiState>((set, get) => ({
  loginOpen: false,
  openLogin: () => set({ loginOpen: true }),
  closeLogin: () => set({ loginOpen: false }),

  nav: 'home',
  homeArriveAt: 0,
  // 第二十三轮第 2 条：缺省按「换页」那一档处理（要铺薄幕），只有浮层自己会退场时才改成 overlay。
  homeArriveKind: 'page',
  // 第二十八轮：缺省当「从播放页到播放页」，于是「刚离开的那一页」不会误判成有旧内容可淡出。
  homeArriveFrom: 'home',
  // 2026-11-11：`0` = 还没人按过底栏那条药丸（见 interface 里 `homeBarHoldAt` 的说明）。
  homeBarHoldAt: 0,
  // 跳页不再顺手收环形菜单（那东西本轮已删）；但要收掉搜索浮层，否则跳完页它还盖在上面。
  // 第十六轮第 6 条：跳页同时把空白处点出来的 PI 键与它的卡片收掉（键只属于刚才那一页）。
  //
  // 第二十一轮第 3 条（用户：「从歌单页点击进度条部件回到歌曲播放页的加个过渡动画」）：
  // 跳页本身还是瞬时的，但**「从别的页回到播放页」这一下**要记一个时间戳（`homeArriveAt`），
  // 让 `App.tsx` 在那 0.5s 内给播放页挂一层过渡（薄幕淡出；「旧画面自己淡出」那几条见
  // `styles/global.css` 的 `.pi-page-leaving` / `pi-listoverlay-crossfade-out` /
  // `::view-transition-old(root)`）。原来还有一条沉浸式背景的「绽开」，第二十七轮已删。
  // 记时间戳而不是记布尔：动画自然结束，不需要谁来清状态，也不会因为连点而叠出多条计时器。
  lastNav: null,
  /*
   * **「回播放页」这一下统一交给 View Transition**（2026-11-11，主人：「歌单页、歌曲选择页
   * 退出到歌曲播放页时的过渡动画会闪一下背景，我希望优化接近渐变消失」）。
   *
   * 为什么写在这里而不是各个调用方：回播放页的入口不止一个（底栏药丸 / 我的喜欢的退出键 /
   * 抽屉里的播放页 / 快捷卡 / 拼贴点封面……）。以前只有「药丸」那条路会发 View Transition，
   * 其它路靠 `App.tsx` 的「旧页副本」或「兜底薄幕」，而那两个在换页那一拍都不如浏览器那张
   * 真实快照准确 —— 薄幕还是一层 `backdrop-filter: blur`，观感是「背景先糊一下再化开」，
   * 正是主人连着几轮说的「闪一下」。入口统一之后，所有路都只剩一次「真画面纹理淡出」。
   *
   * 判据用 `get().nav !== 'home'`：从浮层回播放页时 `nav` 本来就是 `home`（浮层是盖在上面的），
   * 那种情况**不该**发 View Transition —— 浮层自己 300ms 的交叉淡出就是那一次过渡，
   * 再拍一张「还满着玻璃」的快照，等于让玻璃多留 120ms 再一帧撤掉（`BottomBar` 那段有说明）。
   */
  navigate: (id, options) => {
    const run = (): void =>
      set((state) => ({
        nav: id,
        // 「上一级」＝这一下换页之前人站在哪一页（主人第 15 轮：我的喜欢那枚退出键要回歌单选择页）。
        lastNav: state.nav === id ? state.lastNav : state.nav,
        navOpen: false,
        searchOpen: false,
        quickPos: null,
        quickPanel: 'none',
        ...(id === 'home' && state.nav !== 'home'
          ? {
              homeArriveAt: Date.now(),
              homeArriveKind: 'page' as const,
              homeArriveFrom: state.nav,
            }
          : {}),
      }));
    /* 浮层那一路 `nav` 本来就是 `home`（浮层盖在播放页上）⇒ 不发车，见上面那段说明。 */
    if (
      id === 'home' &&
      get().nav !== 'home' &&
      canViewTransition() &&
      options?.transition !== false
    ) {
      withViewTransition(run);
      return;
    }
    run();
  },
  // 用户第二十二轮第 4 条：歌曲展示浮层那条路上 `nav` 一直是 `home`，只能由调用方声明。
  // 用户第二十三轮第 2 条：顺带声明这一次是哪一路（浮层自己会退场淡出，就不铺薄幕了）。
  arriveHome: (kind = 'page') => {
    /* 同一个时刻给两个字段用：`homeArriveAt` 给 `App` 排过渡，`homeBarHoldAt` 给药丸钉形状
       （见 interface 里那两处说明）。 */
    const at = Date.now();
    set((state) => ({
      homeArriveAt: at,
      homeBarHoldAt: at,
      homeArriveKind: kind,
      // 底栏那一路 `nav` 还是**旧页**（真正的跳转被推迟了三帧），所以这里记到的正是「刚离开的那一页」。
      homeArriveFrom: state.nav,
    }));
  },
  homePanel: 'none',
  setHomePanel: (homePanel) => set({ homePanel }),

  quickPos: null,
  // 收回键的时候顺手把卡片也关掉（键都没了，卡片不该还挂在半空），跟随指针与「只开卡不显球」
  // 那一档一并清掉（用户 m00736 第 2、5 条）。
  setQuickPos: (quickPos) =>
    set(
      quickPos === null
        ? { quickPos, quickPanel: 'none', quickFollow: null, quickOrbHidden: false }
        : { quickPos },
    ),
  quickFollow: null,
  // 第十七轮第 1 条：按下即浮现（换一个点按就是把它挪过去），跟随的指针每次都是新对象。
  // 用户 m00736 第 5 条：`hideOrb` 只给键盘那条路用（tab 开歌单选择卡时不要连带显球）；
  // 鼠标按出来的这一下永远是显球的（缺省 false，也正是「下次按下鼠标再出现」）。
  summonQuick: (quickPos, pointerId, hideOrb = false) => {
    // 用户 m02213 第 6 条：「顶框周围鼠标长按不是显示圆球而是可以拖拽 app 窗口。」
    // 顶框那一条（`quickTopBand()`）是窗口自己的拖拽区，系统级拖拽会把页面指针事件整条
    // 吃掉；万一某个平台或合成输入还是把这一按送进来了，也在这里拦掉——球要是浮在拖拽区
    // 上，那一带就拖不动窗口了。键盘那条路（`pointerId === null`，家位在窗口右侧居中）
    // 不受影响，`hideOrb` 的语义也照旧。
    if (pointerId !== null && quickPos.y <= quickTopBand()) return;
    set({
      quickPos,
      quickPanel: 'none',
      quickFollow: pointerId === null ? null : { pointerId },
      quickOrbHidden: hideOrb,
    });
  },
  // 用户 m00736 第 2 条：松手即收——宿主（HomePage 的 QuickDock）在塌陷动画播完后置真。
  quickOrbHidden: false,
  setQuickOrbHidden: (quickOrbHidden) => set({ quickOrbHidden }),
  quickPanel: 'none',
  setQuickPanel: (quickPanel) => set({ quickPanel }),

  openedPlaylist: null,
  // 「最上层浮层的 Esc 处理器」：默认没人注册，`exitCurrentLayer` 照老规矩逐层关。
  escapeTop: null,
  setEscapeTop: (escapeTop) => set({ escapeTop }),
  // 「上一级」记的是打开它的那一页（主人第 10 轮第 5 条：退出键要回歌单选择页）。
  playlistOrigin: null,
  // 顺手回播放页：歌曲卡片列表浮层是「盖在正在听的歌上面」的一层，不是另一个页面。
  // 同时清掉歌手/专辑那一份：同一时刻只允许一层（它们盖的是同一个浮层）。
  openPlaylist: (openedPlaylist) =>
    set((state) => ({
      openedPlaylist,
      // 在把 `nav` 拨回 `home` 之前先记下「人原来站在哪一页」。
      playlistOrigin: state.nav,
      openedSongs: null,
      // M4 剩余项：歌单浮层与专辑/歌手独立页互斥（同一时刻只允许一层盖在播放页上）。
      openedSongPage: null,
      nav: 'home',
      navOpen: false,
      searchOpen: false,
    })),
  closePlaylist: () => set({ openedPlaylist: null }),

  openedSongs: null,
  /**
   * M4 剩余项：`artist` / `album` 两档**转交**给独立页（`openedSongPage`），
   * `queue` / `daily` 仍然开浮层。转交之后 `pages/HomePage.tsx:286-317` 那两个入口一个字都不用改。
   */
  openSongs: (target) => {
    const page = pageTargetOf(target);
    if (page !== null) {
      set({
        openedSongPage: page,
        openedSongs: null,
        openedPlaylist: null,
        nav: 'home',
        navOpen: false,
        searchOpen: false,
      });
      return;
    }
    set((state) => ({
      openedSongs: target,
      openedPlaylist: null,
      openedSongPage: null,
      // 在把 `nav` 拨回 `home` 之前记下来源，每日推荐的退出键才能回到原歌单选择页。
      playlistOrigin: state.nav,
      nav: 'home',
      navOpen: false,
      searchOpen: false,
    }));
  },
  closeSongs: () => set({ openedSongs: null }),

  openedSongPage: null,
  songPageHistory: [],
  songPageReturned: false,
  openSongPage: (openedSongPage) =>
    set((state) => ({
      openedSongPage,
      // 已经有页开着 = 在页内往下跳（歌手 → 专辑），把上一站压栈；
      // 从播放页直接打开（上一站为空）时清空栈，返回键不出现。
      songPageHistory:
        state.openedSongPage === null ? [] : [...state.songPageHistory, state.openedSongPage],
      songPageReturned: false,
      openedSongs: null,
      openedPlaylist: null,
      nav: 'home',
      navOpen: false,
      searchOpen: false,
    })),
  backSongPage: () =>
    set((state) => {
      const previous = state.songPageHistory.at(-1) ?? null;
      return {
        openedSongPage: previous,
        songPageHistory: previous === null ? [] : state.songPageHistory.slice(0, -1),
        songPageReturned: previous !== null,
      };
    }),
  closeSongPage: () => set({ openedSongPage: null, songPageHistory: [], songPageReturned: false }),

  navOpen: false,
  // 第十六轮第 6 条：抽屉与那颗 PI 键的卡片互斥（抽屉盖住整页时，飘在前面的卡片要收掉）。
  toggleNav: () => set((state) => ({ navOpen: !state.navOpen, quickPanel: 'none' })),
  closeNav: () => set({ navOpen: false }),

  searchKeywords: '',
  setSearchKeywords: (searchKeywords) => set({ searchKeywords }),

  searchOpen: false,
  openSearch: () => set({ searchOpen: true, navOpen: false }),
  closeSearch: () => set({ searchOpen: false }),

  artistOrbitOpen: false,
  openArtistOrbit: () =>
    set({
      artistOrbitOpen: true,
      navOpen: false,
      searchOpen: false,
      openedPlaylist: null,
      openedSongs: null,
      openedSongPage: null,
    }),
  closeArtistOrbit: () => set({ artistOrbitOpen: false }),

  settingsOpen: false,
  settingsTab: null,
  // 注意：`openSettings` 只负责「框流出来」这一段；调用方（抽屉项 / 悬浮 PI 键的快捷设置卡）自己决定要不要先收起自己。
  openSettings: (tab) => set({ settingsOpen: true, settingsTab: tab ?? null }),
  closeSettings: () => set({ settingsOpen: false }),

  // 首次使用指引（用户第五轮第 1 条）。初值 false：**要不要自动弹**由组件按
  // localStorage 决定（首次才弹），这样「想再看一遍」和「第一次自动弹」走同一条路。
  guideOpen: false,
  guideStep: 0,
  openGuide: (step = 0) =>
    set({ guideOpen: true, guideStep: step, settingsOpen: false, navOpen: false }),
  setGuideStep: (guideStep) => set({ guideStep }),
  closeGuide: () => {
    markOnboarded();
    set({ guideOpen: false });
  },

  folds: {},
  setFold: (id, open) => set((state) => ({ folds: { ...state.folds, [id]: open } })),

  // 第十七轮第 1 条：左划 PI 圆键在平凡 / 先锋之间切。初值从 localStorage 里捞，
  // 所以「上次选了先锋，这次打开还是先锋」。
  uiStyle: readStoredUiStyle(),
  setUiStyle: (uiStyle) => {
    persistUiStyle(uiStyle);
    set({ uiStyle });
  },
  toggleUiStyle: () =>
    set((state) => {
      const uiStyle: UiStyle = state.uiStyle === 'avant' ? 'plain' : 'avant';
      persistUiStyle(uiStyle);
      return { uiStyle };
    }),

  // 先锋皮肤的档位：设置页那一格直接写它（`AvantStyle` 那段注释里写了三步接法），
  // 值持久化在本机，免得以后接实现时再动键名。
  avantStyle: readStoredAvantStyle(),
  setAvantStyle: (avantStyle) => {
    persistAvantStyle(avantStyle);
    set({ avantStyle });
  },

  // 应用主题色（用户第二十一轮第 5 条）：初值从 localStorage 捞；改档位时顺手把「天蓝」
  // 那枚默认色填进 `accentColor`（第一次点「自定义」是从默认天蓝开始调的，不是从空白开始）。
  accentMode: readStoredAccent().mode,
  accentColor: readStoredAccent().color,
  setAccentMode: (accentMode) =>
    set((state) => {
      persistAccent({ mode: accentMode, color: state.accentColor });
      return { accentMode };
    }),
  setAccentColor: (accentColor) =>
    set((state) => {
      persistAccent({ mode: state.accentMode, color: accentColor });
      return { accentColor };
    }),
}));
