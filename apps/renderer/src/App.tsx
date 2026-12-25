import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CH, invoke } from './bridge';
import { NavDrawer, type NavId } from './components/NavDrawer';
import { WindowControls } from './components/WindowControls';
import { AudioEngine } from './components/AudioEngine';
import { LoginDialog } from './components/LoginDialog';
import { FeatureMenu } from './components/FeatureMenu';
import { ArtistOrbitOverlay } from './components/ArtistOrbitOverlay';
import { SearchOverlay } from './components/SearchOverlay';
import { SettingsOverlay } from './components/SettingsOverlay';
import { GuideOverlay } from './components/GuideOverlay';
import { SongListOverlay } from './components/SongListOverlay';
import { SongPageOverlay } from './components/SongPageOverlay';
import { PlaylistCoverflowOverlay, type PlaylistNav } from './components/PlaylistCoverflowOverlay';
import { RhineLayer, type RhineSource } from './components/RhineLayer';
import { ShortcutLayer } from './components/ShortcutLayer';
import { StyleToast } from './components/StyleToast';
import { DynamicIsland } from './components/DynamicIsland';
import { StartupIntro } from './components/StartupIntro';
import { EVT, subscribeEvent } from './bridge';
import { applyAccentToRoot } from './lib/accent';
import { canViewTransition } from './lib/view-transition';
import { useIdle } from './lib/idle';
import { useLastPlayed } from './lib/last-played';
import { installMediaSession } from './lib/media-session';
import { setLowPerformanceMode } from './lib/perf';
import { cacheTheme } from './lib/theme-cache';
import { HomePage } from './pages/HomePage';
import { MinePage } from './pages/MinePage';
import { PlaylistPage } from './pages/PlaylistPage';
import { SearchPage } from './pages/SearchPage';
import { useAppVisibility } from './state/app-visibility';
import { useIsland } from './state/island';
import { useUi, type AvantStyle, type UiStyle } from './state/ui';

/**
 * 先锋皮肤（`avantStyle`）的两档对应的**歌单来源**。
 *
 * 为什么要有这个映射：莱茵层自己不知道「人是点哪个按键进来的」，它只知道要摆哪一路歌单。
 * 挂钩就是 `nav` —— 但 `openPlaylist` 会把 `nav` 拨回 `home`（歌单浮层是盖在播放页上的），
 * 所以来源必须在**进 `home` 之前**记下来（也就是下面那个只认歌单三档的 effect）。
 */
function rhineSourceOf(id: NavId): RhineSource | null {
  if (id === 'mine:playlists') return 'mine';
  if (id === 'playlist:star') return 'star';
  if (id === 'playlist:recommend') return 'recommend';
  return null;
}

/**
 * 先锋档这一次要不要走「莱茵风」那套（用户 m00001 第 2 条那一档的第二套皮）。
 *
 * `data-avant-style` 挂在 `.pi-app` 上：CSS 与冒烟探针都从根节点读它，
 * 与 `data-ui-style` 同一个道理（见 `state/ui.ts` 的 `AvantStyle` 注释里那三步接法）。
 */
function useRhineSkin(
  uiStyle: UiStyle,
  avantStyle: AvantStyle,
  nav: NavId,
): {
  skin: boolean;
  source: RhineSource;
} {
  const skin = uiStyle === 'avant' && avantStyle === 'rhine';
  const [source, setSource] = useState<RhineSource>('mine');
  useEffect(() => {
    const next = rhineSourceOf(nav);
    // 只在导航落在歌单三档上时记来源：进歌单之后 `nav` 是 `home`，这时候不能把来源改回去。
    if (next !== null) setSource(next);
  }, [nav]);
  return { skin, source };
}

/**
 * M0 阶段刻意不引路由库：页面就是一个联合类型 + 一张表。
 * 等页面多起来（M1 之后有歌单详情、歌手详情、专辑详情）再换成真正的路由，
 * 那时也需要路由了（要支持返回、深链）。
 *
 * M3 改版后默认页是**播放器主页**：用户打开应用第一眼就该看到正在听的歌。
 */
const PAGES: Record<NavId, ReactNode> = {
  home: <HomePage />,
  search: <SearchPage />,
  'mine:recent': <MinePage tab="recent" />,
  'mine:like': <MinePage tab="like" />,
  'mine:download': <MinePage tab="download" />,
  'mine:playlists': <MinePage tab="playlists" />,
  // m08768 第 3 条：推荐页去掉了；第十六轮第 6 条又把它**请回来**——悬浮球删掉之后，
  // 「推荐歌单」需要一个能被六块按键点到的落点（数据走 `/personalized`，见 PlaylistPage）。
  'playlist:star': <PlaylistPage tab="star" />,
  'playlist:recommend': <PlaylistPage tab="recommend" />,
  // 第八轮第 7 条：`settings` 这一页删掉了——设置改成盖在播放页上的框式浮层
  //（`components/SettingsOverlay.tsx`），不再占满整个 app。
};

/**
 * 把主题明暗写到 `<html data-theme>` 上，并**返回解析后的那一档**。
 *
 * 为什么要把解析结果返回出去（第二十一轮第 5 条）：应用主题色里「自定义」那档要按明暗
 * 决定悬停/深色往哪边走（亮档压深、暗档提亮），而「跟随系统」时明暗可能在**不重渲染**的情况下
 * 被媒体查询改掉（下面 `apply` 直接改 DOM）。所以这里把结果落到 state 上，
 * 让 `useAccent` 能把它当依赖。
 */
/**
 * 「降低性能开销」开关：把设置同步到模块级档位（`lib/perf.ts`），并返回当前值供根元素挂
 * `data-perf`。Canvas 初始化代码读 `renderDpr()`，CSS 读 `[data-perf='low']`。
 */
function useLowPerformanceMode(): boolean {
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => invoke(CH.settingsGet) });
  const low = settings.data?.lowPerformanceMode === true;
  useEffect(() => {
    setLowPerformanceMode(low);
  }, [low]);
  return low;
}

function useThemeMode(): 'light' | 'dark' {
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => invoke(CH.settingsGet) });
  /*
   * 设置还没读回来时**不要**先按默认浅色写一遍：`main.tsx` 已经用本机缓存铺好了首帧
   * （深色用户不该先闪一帧白），这里等真实档位到了再校正。
   */
  const theme = settings.data?.theme;
  const [resolved, setResolved] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
  );

  useEffect(() => {
    if (!theme) return undefined;
    const currentTheme = theme;
    const root = document.documentElement;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = (): void => {
      const next: 'light' | 'dark' =
        currentTheme === 'system' ? (media.matches ? 'dark' : 'light') : currentTheme;
      root.dataset.theme = next;
      setResolved(next);
    };
    apply();
    cacheTheme(currentTheme);
    if (currentTheme !== 'system') return undefined;
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);

  return resolved;
}

/**
 * 应用主题色（用户第二十一轮第 5 条：「在设置里加入应用主题色设置，影响按键的颜色等，
 * 将黑白/天蓝设为默认色，并且有自定义选项」）。
 *
 * 落法：把档位写到 `<html data-accent>`（`sky` / `mono` 两支的色值在 `styles/tokens.css` 里），
 * 自定义那档用 `lib/accent.ts` 算好五枚变量写成内联自定义属性 —— 内联样式特异度最高，
 * 所以它天然压过 tokens.css 里那两套。
 */
function useAccent(scheme: 'light' | 'dark'): void {
  const mode = useUi((s) => s.accentMode);
  const color = useUi((s) => s.accentColor);

  useEffect(() => {
    applyAccentToRoot(document.documentElement, mode, color, scheme === 'dark');
  }, [mode, color, scheme]);
}

/**
 * 窗口可见性（省内存的第一道闸）。
 *
 * 两个来源**同时看**：
 * - 主进程推的 `EVT.windowVisibility`：收进托盘（`BrowserWindow.hide()`）时 Electron
 *   不会把页面置成 hidden，只有主进程知道「人已经看不见它了」；
 * - 页面自己的 `visibilitychange`：被别的窗口完全盖住 / 最小化时 Chromium 会置 hidden。
 *
 * 结果只落到 `state/app-visibility.ts`（重活组件订阅它停手）。
 *
 * **以主进程的窗口可见性为准**，页面自己的 `visibilityState` 只用来「再压一档」。
 * 原来两边是 `&&` 揉在一起、且 `visibilitychange` 回调把 store 的最终值当主进程信号回传，
 * 于是窗口从托盘恢复时一旦时序错开（渲染进程的 `visibilityState` 还是 hidden），
 * 就会算出一个永远纠正不回来的 `false`：雨窗不动、莱茵不跑，看起来像卡死。
 */
function useWindowVisibility(): void {
  useEffect(() => {
    /** 主进程那边「窗口是显示着的吗」——单独存一份，别和页面的 visibilityState 搅在一起。 */
    let windowVisible = true;
    /** 任何一次事件都只是重新算一遍最终状态，互相之间不会把对方的状态覆盖掉。 */
    const sync = (): void => {
      useAppVisibility.getState().setVisible(windowVisible && document.visibilityState !== 'hidden');
    };
    const off = subscribeEvent(EVT.windowVisibility, ({ visible }) => {
      windowVisible = visible;
      sync();
    });
    const onChange = (): void => sync();
    document.addEventListener('visibilitychange', onChange);
    sync();
    return () => {
      off();
      document.removeEventListener('visibilitychange', onChange);
    };
  }, []);
}

/**
 * 第十三轮第 6 条（用户 m04663）：把播放会话接到系统的媒体卡片上（Windows 的 SMTC / 音量浮层的
 * 「正在播放」小名片）。那张名片是**系统**画的——我们不接 Media Session，它既拿不到歌名封面，
 * 上面按钮点了也没有人响应。`installMediaSession()` 自己是幂等的（内部有 `installed` 旗标）。
 */
function useMediaSession(): void {
  useEffect(() => {
    installMediaSession();
  }, []);
}

/** 先锋风格下会换成「全屏封面卡片轮播」的三档歌单页（用户第十七轮第 ③ 条）。 */
function isPlaylistNav(id: NavId): id is PlaylistNav {
  return id === 'mine:playlists' || id === 'playlist:star' || id === 'playlist:recommend';
}

/**
 * 「从别的页回到播放页」的过渡窗口（用户第二十一轮第 3 条：
 * 「从歌单页点击进度条部件回到歌曲播放页的加个过渡动画」）。
 *
 * `state/ui.ts` 的 `navigate('home')` 会记一个时间戳，这里把它展开成一个 0.56s 的布尔量：
 * 期内 `.pi-main` 带 `data-arrive='true'`，并多渲染一层薄幕 `.pi-page-arrive-veil` 淡出，
 * 把「歌单页被换掉、播放页接管」这一下藏起来（薄幕只作兜底 —— 正常情况下这一路是
 * 「旧画面自己淡出」：平凡的整页走 `.pi-page-leaving`，浮层走 `data-closing`，
 * 换页那一拍走 `::view-transition-old(root)`）。
 *
 * 第二十七轮（用户：「我感觉是沉浸式背景『绽开』这个设置导致的闪一下，把它去掉」）：
 * 原来 `data-arrive` 还顺带驱动沉浸式背景那条 `pi-immersive-arrive` 绽开动画，
 * 现在**那条整条删了** —— 沉浸式背景一上来就是常态，不再缩放/提透明度。
 *
 * 为什么不用 `nav` 变化本身当判据：`nav` 从 `home` 变回 `home`（点播放页自己的底栏）不该放动画；
 * 而先锋档的歌单页底子**就是**播放页（`.pi-main` 从头到尾画的都是 `HomePage`），
 * `nav` 一直在 `home` 上、只有浮层收掉——所以判据必须是「navigate 的那一下」而不是「nav 变了」。
 */
function useHomeArrival(): boolean {
  const arriveAt = useUi((s) => s.homeArriveAt);
  const [arriving, setArriving] = useState(false);

  useEffect(() => {
    if (arriveAt === 0) return undefined;
    setArriving(true);
    const timer = window.setTimeout(() => setArriving(false), HOME_ARRIVE_MS);
    return () => window.clearTimeout(timer);
  }, [arriveAt]);

  return arriving;
}

/**
 * 这一下要不要铺那层薄幕（用户第二十三轮第 2 条）。
 *
 * 「浮层退场」那一路上浮层自己会淡出（`SongListOverlay` 的 `data-closing`）、播放页就在它
 * 底下 ⇒ 那已经是一次交叉淡出；再盖一层薄幕只会把正在交接的两边一起糊住，读起来反而更花。
 *
 * 第二十八轮补一条**同源的**例外（用户：「先锋模式下，从歌单选择页回到歌曲播放页的过渡动画中
 * 背景会闪一下…我希望只有淡出」）：先锋档的歌单选择页（封面卡片层 `.pi-pllist`）也是
 * **自己先淡干净**才换页的 —— 点空白 / Esc 那条路会先播 300ms 的 `pi-listoverlay-crossfade-out`，
 * 320ms 之后才 `navigate('home')`。等它收干净时屏幕上已经只剩播放页，这时候再铺一层薄幕，
 * 观感就是「刚淡完，背景又糊了一下、再慢慢化开」。
 *
 * 实测（`PI_SMOKE_UI_PLLIST=1`，`.tmp-r28/pllist-linger.log`）：浮层卸载后 +430ms 那一刻，
 * 页面上还剩一层 `pi-page-arrive-veil`（`backdrop-filter: blur(16px)`、不透明度 **0.41**、
 * 铺满 1182×772）；同一跑的逐合成帧「中心锐度」是 `1.91 → 1.07 → 1.91` —— 中间那 14 帧
 * 的下降再爬回来就是它。判据不是「薄幕该不该存在」而是用户要的那句话：**这一路只该有淡出**。
 */
function useArriveVeil(): boolean {
  const arriving = useHomeArrival();
  const kind = useUi((s) => s.homeArriveKind);
  /* 刚离开的那一页记在 state 里（见 `state/ui.ts` 的 `homeArriveFrom`）：`navigate('home')`
     把 nav 与到达时间戳一起落地，`App` 这边已经读不到旧 nav 了。 */
  const from = useUi((s) => s.homeArriveFrom);
  const uiStyle = useUi((s) => s.uiStyle);
  if (!arriving || kind !== 'page') return false;
  /*
   * **有 View Transition 就永远不铺薄幕**（2026-11-11，主人：「退出到歌曲播放页时过渡动画会
   * 闪一下背景，我希望优化接近渐变消失」）。
   *
   * 薄幕的定位一直是「旧内容已经没了、只能盖一层」的兜底；而 View Transition 本身就是一层
   * **真实旧画面**的纹理，比这层 16px 磨砂准确得多。薄幕是 `backdrop-filter: blur(16px)`，
   * 它和真快照**同时在场**的观感是「背景先糊一下再化开」——第二十八轮 §4.35 量到的那条
   * `锐度 1.91 → 1.07 → 1.91` 就是它。所以：有快照就不铺，没有快照（老环境）才铺。
   */
  if (canViewTransition()) return false;
  /* 先锋歌单封面层自己会淡干净 ⇒ 这一路不铺薄幕，屏幕上就只剩那一次淡出。 */
  return !(uiStyle === 'avant' && isPlaylistNav(from));
}

/** 过渡时长（ms），与 `global.css` 的 `pi-page-arrive-veil` 对齐。 */
const HOME_ARRIVE_MS = 560;

/**
 * **换页也走交叉淡出**（用户第二十四轮第 1 条：「歌单选择页回去也会闪一下，看能不能用之前的
 * 方式解决一下」）。
 *
 * 「之前的方式」= 第二十三轮给歌曲浮层做的那一套：别让旧内容一帧消失，让它自己淡出去，
 * 新内容（播放页）就在它底下一直渲染着。这里把它搬到**换页**上：
 *
 * - 平凡档的歌单页 / 我的是**整页**（`PAGES[nav]`），换页是瞬时的 ⇒ 把刚离开的那一页
 *   再挂 `PAGE_LEAVE_MS`，包一层 `.pi-page-leaving`（CSS 里淡出）—— 播放页在它下面，
 *   于是这是一次真正的交叉淡出。
 * - 先锋档的歌单页本来就是浮在播放页上的封面卡片层（`PlaylistCoverflowOverlay`）——
 *   它自己带 `data-leaving` 的收场动画，但**点底栏**那条路是 `navigate('home')` 直接把它
 *   卸掉的、动画没机会播 ⇒ 这里按它的旧 nav 再挂同样长的时间，把 `exiting` 点亮。
 *
 * 这两种情况都不需要那层薄幕（薄幕是「旧内容已经没了、只能盖一层」时的兜底）。
 *
 * **第二十五轮第 2 条的修正：这一层要在换页之前就挂上。**
 * 之前是盯着 `nav` 的变化挂的，也就是「换页和挂副本同一帧」—— 而副本是**重新挂载**的，
 * 图片要两帧才上屏，于是换页后那两帧整屏只剩底色（逐帧亮度实测 `95 → 35 35 → 86`，
 * 就是用户说的「还是有闪」）。现在改盯「回播放页那一下」的声明：副本先挂上并画好，
 * 真页面还在它下面顶着 ⇒ 换页那一刻屏幕上什么都没变，随后才淡出。
 *
 * **2026-11-11 起，有 View Transition 的环境里这条整只退场**（见下面 effect 里那句判断）：
 * 副本会被烘进「新画面」的快照，转场结束时整页旧内容一帧消失 —— 就是主人这一轮说的
 * 「闪一下背景」。淡出改由浏览器那张真实旧画面的纹理负责。
 */
function usePageLeave(
  from: NavId,
  uiStyle: UiStyle,
  kind: 'page' | 'overlay',
  arriveAt: number,
): { page: NavId | null; cover: PlaylistNav | null } {
  const [leave, setLeave] = useState<{ page: NavId | null; cover: PlaylistNav | null }>({
    page: null,
    cover: null,
  });
  /** 收场令牌：只让**最后一次**过渡的定时器把状态清掉（连点两下不会把新过渡切断）。 */
  const token = useRef(0);
  /*
   * 用 `useLayoutEffect`（而不是 `useEffect`）：副本必须在**同一帧、绘制之前**挂上，
   * 否则它比真页面晚一帧出现，那一帧又是「闪」。
   *
   * **`from` 用 `homeArriveFrom`（store 里记的「刚离开那一页」），不是当前 `nav`**
   * （2026-11-11 修）：`navigate('home')` 把 `nav` 与 `homeArriveAt` 是同一次落地的，
   * 等这个 effect 跑时 `nav` 已经是 `home` —— 原来用 `nav` 的写法会让**不是从药丸走**的那些路
   * （我的喜欢的退出键、抽屉里的播放页……）永远 early-return、副本挂不上，只剩兜底薄幕，
   * 而薄幕是一层 16px 模糊，观感就是主人说的「背景先糊一下」。第二十八轮给 `useArriveVeil`
   * 修过同一个坑，这里是它的另一半。
   */
  useLayoutEffect(() => {
    if (arriveAt === 0) return;
    /*
     * **有 View Transition 就什么都不挂**（2026-11-11，见 `lib/view-transition.ts` 那条规矩）：
     * 换页那一拍由浏览器那张**真实旧画面**的纹理负责淡出；DOM 里再挂一份「正在淡出的旧层」
     * （旧页副本 / 先锋档的封面卡片层）只会被烘进**新画面**的快照 —— 它自己在真实 DOM 里
     * 已经淡到 0 了，快照里却还是满的，等快照撤掉就一帧消失，正是「闪一下」。
     *
     * 这一层现在只在**没有 View Transition 的老环境**里干活（那段三帧预挂的老路也还在）。
     */
    if (canViewTransition()) return;
    // 浮层那一档自己交叉淡出（`SongListOverlay` 的 `data-closing`），不需要这一层。
    if (kind !== 'page' || from === 'home') return;
    /*
     * **先锋档的「我的喜欢 / 最近听过」不挂副本**（主人第 12 轮第 1 条：「先锋风格下是会闪一下
     * 才淡出到播放页」）。
     *
     * 这两页在先锋档是那面**队列拼贴墙**（`MinePage` 里的 `SongCollage`）。副本是**重新挂载**
     * 的一份 `MinePage`：数据虽然在 react-query 缓存里，但墙要重新算几何、重新摆格、封面重新解码，
     * 于是换页那一拍屏幕上先出现「另一面还没摆好的墙」——就是主人看到的「闪一下」。
     * 先锋档的歌单页没这个问题：它们本来就是浮在播放页上的封面卡片层
     * （`isPlaylistNav` 那三档，副本挂的是同一个层、内容早就渲染好）。
     *
     * 所以这两页在先锋档只留**薄幕**那次淡出（`useArriveVeil` 照旧会铺），不挂副本。
     * 注意：有 View Transition 的环境里副本与薄幕**都不挂**（那一张真画面快照就够了，
     * 见 `useArriveVeil` 与渲染处那两段说明），所以这一条只对老环境生效。
     */
    if (uiStyle === 'avant' && (from === 'mine:like' || from === 'mine:recent')) {
      setLeave({ page: null, cover: null });
      return;
    }
    const cover = uiStyle === 'avant' && isPlaylistNav(from) ? from : null;
    token.current += 1;
    const mine = token.current;
    setLeave({ page: cover === null ? from : null, cover });
    window.setTimeout(() => {
      if (token.current === mine) setLeave({ page: null, cover: null });
    }, PAGE_LEAVE_MS);
  }, [arriveAt, from, kind, uiStyle]);
  return leave;
}

/**
 * 旧内容陪跑时长（ms）：比 CSS 那条「停 0.2s + 淡 0.36s = 0.56s」再宽一点，收干净为止。
 * 注意 `clickPoint` 这类自动化点击自带 ~310ms 的收尾延时，所以探针在「点完」那一刻采样时，
 * 淡出其实已经跑了一段 —— 时长留宽一点，那一拍仍然量得到状态。
 */
const PAGE_LEAVE_MS = 640;

/**
 * 骨架：主区 + 窗口控制浮层 + 四个浮层组件。
 *
 * 第十一轮第 5 条（用户 m03279）：原来顶部的 `.pi-titlebar` 整条删掉，骨架只剩主区一行；
 * 窗口三键与导航入口改由 `<WindowControls />` 在鼠标贴到窗口右上/左上角时向下浮出。
 *
 * - 导航与播放合成**一个**悬浮球（m05361 第 1 条）：点球展开环形菜单，
 *   左半边导航、右半边播放；设置子菜单里的「账号」进完整导航抽屉；
 *   m06304 起球贴到窗口边缘会收成细条、菜单自动收起；
 * - 播放器主页是默认页（第 2 条）：没歌是空白页 + 天蓝 PI，有歌是详情页 + 歌词 + 操作悬浮框；
 * - 搜索是盖在当前页上的模糊浮层（m06304 第 6 条），不再是单独一页；
 * - 当前页面由 `state/ui.ts` 里的 `nav` 决定，因为球、抽屉、主页空态都能跳页。
 */
export function App(): ReactNode {
  const nav = useUi((s) => s.nav);
  // 收进托盘 / 最小化之后停止重活（3D 封面烘焙、雨窗重绘、装饰动画）。
  useWindowVisibility();
  const appVisible = useAppVisibility((state) => state.visible);
  /*
   * 启动自检（用户本轮要求）：起来 4 秒后问一次有没有新版本，有就在顶部灵动岛挂一条
   * 「有新版本可以更新」——点它收起提示、直接打开设置页的「关于」。
   *
   * 为什么延迟 4 秒：启动瞬间正在抢首屏（音源解析、封面、歌词），多打一个 GitHub 请求
   * 只会让首屏更慢；而且真慢的网络下也不该让主人一上来就看到失败提示（这条只在成功时出现）。
   */
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void invoke(CH.updateCheck)
        .then((info) => {
          if (!info.hasUpdate) return;
          useIsland.getState().publish({
            id: 'update',
            text: '有新版本可以更新',
            tone: 'info',
            data: { 'data-update-island': 'true' },
            onClick: () => {
              useIsland.getState().dismiss('update');
              useUi.getState().openSettings('account');
            },
          });
        })
        .catch(() => undefined);
    }, 4_000);
    return () => window.clearTimeout(timer);
  }, []);
  /**
   * 收进托盘超过 15 秒才**释放**莱茵层（WebGL 上下文 + 封面图集纹理，实测占 GPU 一百多 MB）。
   *
   * 为什么不在隐藏的那一刻就拆：主人经常用 Ctrl+D 收一下再打开，为了省几十秒内存重建场景、
   * 再等一轮封面烘焙不划算。隐藏超过 15 秒说明这次真走了，才值得拆。
   */
  const [rhineReleased, setRhineReleased] = useState(false);
  useEffect(() => {
    if (appVisible) {
      setRhineReleased(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setRhineReleased(true), 15_000);
    return () => window.clearTimeout(timer);
  }, [appVisible]);
  /*
   * 调试入口：把 UI store 挂到 window 上（`__piUiStore.getState()`）。
   *
   * 有些入口只能靠手势走到底（比如环形菜单的「播放列表」要先点空白出球、再上划、再点按键），
   * 冒烟里没法稳定复现；直接拿到 store 就能一步验证「点了之后会渲染成什么」。
   */
  useEffect(() => {
    (window as unknown as { __piUiStore?: typeof useUi }).__piUiStore = useUi;
  }, []);
  /**
   * 无操作自动隐藏（第八轮第 1 条）：整棵树的 `data-idle` 由这里统一开关，
   * 具体藏谁、怎么唤醒写在 `global.css` 的 `[data-idle='true']` 规则里
   * （名片/进度条/悬浮球各自靠 `:hover` 单独叫回自己，不会一起弹出来）。
   */
  const idle = useIdle();
  /**
   * 界面风格（用户第十七轮第 2/3 条）：平凡 / 先锋两套排版。
   * 挂到根节点上是为了两件事：① CSS 里按 `[data-ui-style='avant']` 选整套皮肤；
   * ② 排版不是「某个组件的内部状态」，页面里任何一层都能用选择器读到它。
   */
  const uiStyle = useUi((s) => s.uiStyle);
  /**
   * 先锋风格的三档歌单页（用户第十七轮第 ③⑤ 条）：底子照样是播放页，歌单改用
   * 全屏封面卡片轮播浮在上面 —— 于是「点模糊空白处回到播放页」就是 `navigate('home')`，
   * 和 image 4 里那层磨砂后面的东西也对得上（不是歌单网格自己）。
   */
  const avantList = uiStyle === 'avant' && isPlaylistNav(nav);
  /**
   * 「莱茵风」那套皮（先锋档的第二套）。它替换掉三处界面：歌单封面卡片导航 → 图 1、
   * 歌单页的歌曲选择导航 → 图 2、队列拼贴放大封面的界面 → 图 3。所以这一档下
   * `PlaylistCoverflowOverlay` 与歌单/队列那两档 `SongListOverlay` 都不再渲染。
   */
  const avantStyle = useUi((s) => s.avantStyle);
  const { skin: rhineSkin, source: rhineSource } = useRhineSkin(uiStyle, avantStyle, nav);
  const openedPlaylist = useUi((s) => s.openedPlaylist);
  const openPlaylist = useUi((s) => s.openPlaylist);
  /*
   * **队列档不接莱茵风**（主人 2026-10-25：「播放列表和最近听过这两个索引不接入莱茵风的
   * 先锋风格，保持平凡风格的形式」）。
   *
   * 这两路都是「看一眼我放着什么」的日常操作，不该被拉进 CD 盒阵列那套相机运动里。
   * 所以 `RhineLayer` 仍然保留 `queue` 这个 prop（它内部那三层界面还能用），但宿主**恒传 null**，
   * 于是环形菜单点「播放列表」走的是平凡的歌曲卡片浮层（`SongListOverlay`）。
   * 原来这里的 `rhineQueue` useMemo 已经删掉 —— 留着只会让人以为这一路还通着。
   */
  const rhineActive = rhineSkin && (avantList || openedPlaylist !== null);
  /** 退出莱茵层：把盖在播放页上的两层浮层都收掉，回到播放页（Esc 到底 / 点「退出莱茵风」走这里）。 */
  const rhineClose = (): void => {
    const ui = useUi.getState();
    if (ui.openedPlaylist !== null) ui.closePlaylist();
    if (ui.openedSongs !== null) ui.closeSongs();
    ui.navigate('home');
  };
  /**
   * 「歌单曲目页 → 歌单总览」（Esc 逐级返回的第一级，2026-10-22）。
   *
   * 只 `closePlaylist()` 不够：那会让 `openedPlaylist` 变 null，而 `rhineActive` 依赖它
   * （`avantList || openedPlaylist || queue`），于是整个莱茵层**直接失去激活状态**，
   * 人就被弹回播放页了 —— 这正是主人说的「图 2 退出应该到图 1，却退到了播放页」。
   * 所以还要把导航拨回歌单列表那一档，让 `avantList` 接住，画面才停在总览。
   */
  const rhineBack = (): void => {
    const ui = useUi.getState();
    if (ui.openedPlaylist !== null) ui.closePlaylist();
    ui.navigate(
      rhineSource === 'star'
        ? 'playlist:star'
        : rhineSource === 'recommend'
          ? 'playlist:recommend'
          : 'mine:playlists',
    );
  };
  const hideListOverlay = rhineSkin && openedPlaylist !== null;
  const arriving = useHomeArrival();
  /* `arriveHome` 那一下（底栏按下就声明）与它是哪一路 —— 换页副本要在**换页之前**挂上。 */
  const homeArriveAt = useUi((s) => s.homeArriveAt);
  const homeArriveKind = useUi((s) => s.homeArriveKind);
  /* 「刚离开的是哪一页」：`usePageLeave` 拿它决定挂副本 / 挂封面层（见那里的说明）。 */
  const homeArriveFrom = useUi((s) => s.homeArriveFrom);
  const leave = usePageLeave(homeArriveFrom, uiStyle, homeArriveKind, homeArriveAt);
  /*
   * 薄幕只做**兜底**：真正需要它的是「旧内容已经没了、只能盖一层」的场合。
   * 现在「回播放页」这一路上旧内容都会自己淡出（平凡档的旧页 / 先锋档的封面卡片层 /
   * 歌曲浮层的 `data-closing`），所以这一路不再铺薄幕 —— 铺了就是把正在交接的两边一起糊住，
   * 那正是用户第二十三、二十四轮连着说的「闪一下」。
   */
  const veil = useArriveVeil() && leave.page === null && leave.cover === null;
  const scheme = useThemeMode();
  useAccent(scheme);
  const lowPerformance = useLowPerformanceMode();
  useLastPlayed();
  useMediaSession();

  return (
    <div
      className="pi-app"
      data-idle={idle}
      data-ui-style={uiStyle}
      data-avant-style={avantStyle}
      data-perf={lowPerformance ? 'low' : 'high'}
    >
      {/* 用户 m00001 第 5 条：全局快捷键（Esc / Tab / Ctrl+A / Ctrl+S / 空格 / 方向键）。
          只监听、不渲染；九条绑定都能在设置页「界面」tab 里改（state/shortcuts.ts）。 */}
      <ShortcutLayer />
      <WindowControls />
      {/* 用户 m02213 第 5 条：圆球左划换排版之后，从顶框下滑一条「已切换 ⨯⨯ 风格」，
          显示 2s 再升回顶框里（组件只盯 `uiStyle` 的变化，设置页换排版也认）。
          本轮（用户第 2 条）它只**发布通知**，本体由灵动岛统一渲染 —— 见下一个组件。 */}
      <StyleToast />
      {/* 用户本轮第 2 条：顶部灵动岛的通知栈。多条通知同时存在时，最新那条是药丸、
          先来的缩成小球挂旁边；新的退场后剩下那条自己从小球长回药丸。 */}
      <DynamicIsland />
      <main
        className="pi-main"
        data-page={nav}
        data-avant-list={avantList ? 'true' : 'false'}
        data-arrive={arriving ? 'true' : 'false'}
      >
        {avantList ? PAGES.home : PAGES[nav]}
      </main>
      {/* 回到播放页时那一层淡出的薄幕（用户第二十一轮第 3 条；第二十三轮第 2 条改成只在
          「换页」那一路上铺 —— 浮层退场那条路自己就是交叉淡出，再盖一层反而是糊上加糊）。 */}
      {veil ? <div className="pi-page-arrive-veil" data-page-arrive="true" /> : null}
      {/*
        换页的交叉淡出（用户第二十四轮第 1 条）：刚离开的那一页再陪跑 `PAGE_LEAVE_MS`，
        自己在 CSS 里淡出去。它是一层 `.pi-main` 拷贝（同样的 `data-page`，页面样式照吃），
        `pointer-events: none` 由 CSS 给 —— 新页早就接管了交互。

        **有 View Transition 的环境里这一层不挂**（2026-11-11，主人：「退出到歌曲播放页时
        过渡动画会闪一下背景」）。原因是浏览器的快照把这一层也算进「新画面」里：
        它是一份**重新挂载的旧页**（内容一应俱全、只是没有那层玻璃），换页后它还在真实 DOM 里
        自己淡 440ms，可那 440ms 全被快照盖着看不见；等 480ms 快照撤掉，它已经淡到 0，
        于是「旧页那一屏内容」在一帧之内整个消失 —— 看上去就是背景闪一下。
        有 View Transition 时，淡出由浏览器那张**真实旧页**的纹理负责（`::view-transition-old(root)`），
        比这份重新挂载的副本准确得多，副本在这里纯属添乱。
        `leave` 状态照样算：`veil` 那条兜底判据要看它（有可淡出的旧层就不铺薄幕）。
      */}
      {leave.page !== null && !canViewTransition() ? (
        <div
          className="pi-main pi-page-leaving"
          data-page={leave.page}
          data-page-leaving="true"
          aria-hidden="true"
        >
          {PAGES[leave.page]}
        </div>
      ) : null}
      {/*
        先锋档的歌单页（封面卡片层）。用户第二十六轮：「直接套用歌单歌曲页退回播放页的动画
        就可以了吧，都是淡出」—— 于是这里**保持同一个树位置、同一个实例**：
        nav 已经离开歌单页之后，仍用旧 nav 继续渲染这一层，只把 `closing` 打开，
        由 `data-closing` 那条与歌曲页浮层**完全同一条**的 `pi-listoverlay-crossfade-out`
        淡出。同一个实例 ⇒ 不重新挂载、不重播卡片入场 ⇒ 真的只是淡出。
      */}
      {!rhineSkin && (avantList || leave.cover !== null) ? (
        <PlaylistCoverflowOverlay
          nav={avantList ? (nav as PlaylistNav) : (leave.cover as PlaylistNav)}
          closing={!avantList}
        />
      ) : null}
      <NavDrawer />
      <LoginDialog />
      <SearchOverlay />
      {/* 主人本轮：下滑不再直接开搜索，而是打开这个可自定义的功能菜单（z-index 比快捷卡高一档，
          比搜索浮层低一档——菜单里点「搜索」会把搜索浮层盖在它上面）。 */}
      <FeatureMenu />
      {/* 「关注歌手」星系：功能菜单卡片打开，圆形头像绕中心排列，可拖动换中心。 */}
      <ArtistOrbitOverlay />
      {/* 第八轮第 6 条：歌单曲目不再跳页，改成盖在播放页上的磨砂卡片列表浮层。
          莱茵风那一档把「歌单曲目」与「当前播放」两路交给 `RhineLayer`（图 2 / 图 3），
          所以这两路在这个皮肤下不渲染这一层；每日推荐 / 歌手 / 专辑那几档照旧。 */}
      {hideListOverlay ? null : <SongListOverlay />}
      {/* 「莱茵风」皮肤（先锋档第二套皮）：波浪流动式 CD 盒阵列 + 三层界面。
          挂在根上是因为它要盖住整页（`inset: 0`），且进出场是它自己的相机运动；
          `active` 为假时它只是一层待命的壳（场景留着，下次进来不用重建）。
          「降低性能开销」开启时不挂载：Rhine 是 WebGL 场景 + 后期处理，显存和 GPU 占用最大。 */}
      {rhineSkin && !lowPerformance && !rhineReleased ? (
        <RhineLayer
          active={rhineActive}
          source={rhineSource}
          focusPlaylistId={openedPlaylist?.id}
          queue={null}
          onClose={rhineClose}
          onBack={rhineBack}
          onOpenPlaylist={openPlaylist}
        />
      ) : null}
      {/* M4 剩余项（用户 m01402 第 3 条「把 M4 做了」）：歌手 / 专辑不再是卡片浮层或跳搜索页，
          而是一整页（玻璃页 + 大封面 + 曲目/专辑区）。挂在这里是为了让它的 backdrop-filter
          糊到整页（沉浸式背景与左下角名片）；自带 z-index 18，与 `.pi-listoverlay` 同层。 */}
      <SongPageOverlay />
      {/* 第八轮第 7 条：设置不再是整页，而是一个从屏幕中心流出来的框。 */}
      <SettingsOverlay />
      {/* 用户第五轮第 1 条：首次使用指引（第一次打开自动弹一次，之后可在设置里重看）。
          z-index 最高，且能盖在任何页面/浮层之上——指着界面讲东西的前提是它不被挡。 */}
      <GuideOverlay />
      {/* 第十四轮第 8 条（用户 m05281）那张「切歌小名片」在第十六轮第 3 条里删掉了：
          用户 m07538 要求「去掉切换歌曲的小名片，替代为显示播放页左下角的歌曲名片」
          —— 所以现在是播放页左下角那张名片自己在切歌时浮出来（见 HomePage 的 `revealCard`）。 */}
      <AudioEngine />
      {/* 启动品牌开场：只播一次，设置 → 界面里可关；它自己会在播完后卸载。 */}
      <StartupIntro scheme={scheme} />
    </div>
  );
}
