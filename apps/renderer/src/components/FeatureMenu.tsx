/**
 * 功能菜单（主人本轮：下滑不再是搜索，而是一个可自定义的功能菜单）。
 *
 * 形态：
 * - 整块磨砂面板盖在页面上（背板点击 / Esc 收起），尺寸和右滑那张快捷卡一档；
 * - 里面是用户挑的功能卡片，**排成固定槽位**（主人：「不要随意漂浮，要排列好位置」）：
 *   1 张独享整个内容区、2~3 张竖排、4 张「井」字 2×2；
 * - 槽位由网格分配（`styles/feature-menu.css`），卡片 100% 填满自己的槽 ——
 *   张数一变，槽位跟着变，卡片自然变大变小，正好把菜单页填满；
 * - 拖动＝**换位**：拖起一张卡跟着指针走，松手时按指针落在哪个槽，把那张卡挪过去；
 * - 面板右上角那颗「＋」是增删入口：点开一列功能目录，逐项添加 / 移除，最多 6 个。
 *
 * 状态都在 `state/feature-menu.ts`（localStorage 只存顺序）；真正的动作（搜索、换背景、
 * 改设置）走的还是既有的 store 与 `settings:patch`，这里不新造能力。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useQuery } from '@tanstack/react-query';
import { Icon } from './Icons';
import { CH, invoke } from '../bridge';
import {
  FEATURE_MENU_MAX,
  cardTierFor,
  featureDefinition,
  type FeatureDefinition,
  type FeatureId,
} from '../lib/feature-menu';
import { useHeartbeatSwitch } from '../lib/heartbeat';
import { usePatchSettings, useSettings } from '../lib/queries';
import { useFeatureMenu } from '../state/feature-menu';
import { useUi } from '../state/ui';

/** 移动超过这么多像素才算「拖」，否则算「点」——触摸板上手抖两像素不该让点击失效。 */
const DRAG_THRESHOLD = 4;

/**
 * 退场时长：和 styles/feature-menu.css 里 pi-fmenu-out 的 0.18s 对齐。
 * 到点才真正卸载，否则卡片没机会播「缩回锚点」那一下。
 */
const EXIT_MS = 180;

/** 菜单卡片被拖进目录后的收起时长（和 CSS 里 data-removing 的 0.18s 对齐）。 */
const CARD_REMOVE_MS = 180;
/** 目录里那一行「刚收编」的高亮时长。 */
const ROW_ARRIVE_MS = 620;
/** 右侧目录收起动画时长（和 CSS 里 pi-fmenu-catalog-out 的 0.28s 对齐）。 */
const CATALOG_EXIT_MS = 280;
/** 点击卡片后，副标题先翻回去的等待时长（与关闭态 0.28s 过渡对齐）。 */
const CARD_SUBTITLE_CLOSE_MS = 300;

/**
 * 每张卡上那行「当前值」。
 *
 * 都是已经存在的设置项，没有新造字段：
 * - 雨窗 = `rainWindow`（默认开，所以判 `!== false`）；
 * - 退出方式 = `closeAction`（'quit' 直接退出 / 'background' 切到后台）；
 * - 开场动画 = `startupIntro`；
 * - 降低性能开销 = `lowPerformanceMode`；
 * - 封面背景 = `coverPosterBackground`（false 莫奈 / true 漫游）。
 */
function featureValue(
  id: FeatureId,
  context: {
    rainOn: boolean;
    closeToBackground: boolean;
    introOn: boolean;
    lowPerfOn: boolean;
    poster: boolean;
    heartbeatOn: boolean;
    heartbeatBusy: boolean;
    desktopTransparentOn: boolean;
    windowTransparent: boolean;
  },
): string {
  switch (id) {
    case 'search':
      return '找歌 / 歌手 / 歌单';
    case 'rain':
      return context.rainOn ? '开' : '关';
    case 'close':
      return context.closeToBackground ? '切到后台' : '直接退出';
    case 'intro':
      return context.introOn ? '开' : '关';
    case 'performance':
      return context.lowPerfOn ? '已降低' : '全效';
    case 'background':
      return context.poster ? '漫游' : '莫奈';
    case 'heartbeat':
      return context.heartbeatBusy ? '连接中' : context.heartbeatOn ? '开' : '关';
    case 'transparent':
      /* 开关是设置；窗口透不透明要等下次启动，卡片上直说，别假装已经生效。 */
      if (!context.desktopTransparentOn) return '关';
      return context.windowTransparent ? '开' : '重启后生效';
    case 'following':
      return '你关注的歌手';
    default:
      return '';
  }
}

export function FeatureMenu(): ReactNode {
  const open = useFeatureMenu((state) => state.open);
  const features = useFeatureMenu((state) => state.features);
  const closeMenu = useFeatureMenu((state) => state.closeMenu);
  const toggleFeature = useFeatureMenu((state) => state.toggleFeature);
  const reorderFeature = useFeatureMenu((state) => state.reorderFeature);
  const addFeature = useFeatureMenu((state) => state.addFeature);
  const swapFeature = useFeatureMenu((state) => state.swapFeature);
  const catalogOrder = useFeatureMenu((state) => state.catalogOrder);
  const moveCatalogItem = useFeatureMenu((state) => state.moveCatalogItem);

  const settings = useSettings();
  /*
   * 桌面透明的窗口能力只能在启动时决定 ⇒ 这里读一次 `app:info`，卡片上才能如实显示
   * 「重启后生效」，而不是假装已经开了。
   */
  const appInfo = useQuery({
    queryKey: ['appInfo'],
    queryFn: () => invoke(CH.appInfo),
    staleTime: Number.POSITIVE_INFINITY,
  });
  const patch = usePatchSettings();
  const openSearch = useUi((state) => state.openSearch);
  const openArtistOrbit = useUi((state) => state.openArtistOrbit);

  const [pickerOpen, setPickerOpen] = useState(false);
  /** 目录正在播退场动画（滑回左侧面板背后）；动画播完才真正卸载。 */
  const [catalogClosing, setCatalogClosing] = useState(false);
  const catalogClosingRef = useRef(catalogClosing);
  catalogClosingRef.current = catalogClosing;
  const catalogCloseTimerRef = useRef(0);
  /** 目录发生过拖动/插入后就保持关闭行入场动画，直到目录关闭，避免松手时整列重播。 */
  const [catalogSettled, setCatalogSettled] = useState(false);
  const pickerRef = useRef(pickerOpen);
  pickerRef.current = pickerOpen;

  /** 左边菜单的内容区：拖目录卡片时用它判断「松手是不是落在菜单里」。 */
  const areaRef = useRef<HTMLDivElement | null>(null);
  /** 目录里正在被拖的那张卡。 */
  const rowDragRef = useRef<{
    id: FeatureId;
    index: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  /** 目录里正在拖的那一项（不再画跟手幽灵卡，只用来标记来源行与拖拽态）。 */
  const [catalogDrag, setCatalogDrag] = useState<{ id: FeatureId } | null>(null);
  /** 目录面板本体：拖着左边的卡压上去，松手＝把这张功能移出菜单。 */
  const catalogRef = useRef<HTMLElement | null>(null);
  /**
   * 目录卡片悬在菜单上时的「插入预览」：菜单会先空出一个槽（占位卡），
   * 卡片自动挪位置 —— 主人要的「悬停时实时互动」就靠它。
   */
  const [insertPreview, setInsertPreview] = useState<{ id: FeatureId; index: number } | null>(null);
  /** 拖着菜单里的卡压在目录上（松手＝移除）；目录里对应那行会浮起来。 */
  const [overCatalog, setOverCatalog] = useState(false);
  /** 正在播「飞进目录」动画的那张卡（动画播完才真的从菜单删掉）。 */
  const [removing, setRemoving] = useState<FeatureId | null>(null);
  /** 刚被拖进目录的那一项：目录行播一下「收编」反馈。 */
  const [arrived, setArrived] = useState<FeatureId | null>(null);
  const removeTimerRef = useRef(0);
  /** 等待「飞出动画」播完才真正删除的那张卡：菜单若在 180ms 内被关掉，卸载时要补删。 */
  const pendingRemoveRef = useRef<FeatureId | null>(null);
  const arriveTimerRef = useRef(0);
  /** 点击卡片时正在刷新副标题的那一张：先隐藏，等新值到了再翻开。 */
  const [subtitleRefresh, setSubtitleRefresh] = useState<{
    id: FeatureId;
    before: string;
    closed: boolean;
  } | null>(null);
  const subtitleCloseTimerRef = useRef(0);
  const subtitleOpenTimerRef = useRef(0);
  /** 拖着菜单卡片压在目录上时，目录里先空出的插入位置（行会跟着让位）。 */
  const [catalogPlaceholder, setCatalogPlaceholder] = useState<number | null>(null);
  /** 目录行 DOM（FLIP 要按 id 找元素）。 */
  const catalogRowsRef = useRef(new Map<FeatureId, HTMLElement>());
  /** 在目录里拖动换位时：第 `from` 项正被拖到第 `index` 位。 */
  const [catalogMove, setCatalogMove] = useState<{ from: number; index: number } | null>(null);
  /** 目录换位的预览位移：其它行先滑到让出来的槽上（和左边同一套观感）。 */
  const [catalogShifts, setCatalogShifts] = useState<Map<FeatureId, { x: number; y: number }>>(
    new Map(),
  );
  /** 目录行 FLIP：预览变化前的位置快照（含「新出现那行」从占位槽飞过来的起点）。 */
  const catalogSlotsRef = useRef<DOMRect[]>([]);
  /** 目录预览变化前的位置快照（含「新出现那行」从占位槽飞过来的起点）。 */
  const catalogFlipRef = useRef<{
    rects: Map<FeatureId, DOMRect>;
    extra: { id: FeatureId; rect: DOMRect } | null;
  } | null>(null);

  /** 量一遍目录各行当前位置。 */
  const snapshotCatalogRows = (): Map<FeatureId, DOMRect> => {
    const rects = new Map<FeatureId, DOMRect>();
    for (const [id, element] of catalogRowsRef.current) {
      rects.set(id, element.getBoundingClientRect());
    }
    return rects;
  };

  /** 菜单已满时，右侧卡片悬在左侧哪一张卡上（松手替换这一张）。 */
  const [swapTarget, setSwapTarget] = useState<number | null>(null);
  /** 插入预览变化前的位置快照：变化后用 FLIP 让卡片滑到新位置。 */
  const previewRectsRef = useRef<Map<FeatureId, DOMRect> | null>(null);
  /** 刚从目录拖进菜单的那一项：松手后从右侧行的原位飞 / 形变到左侧槽位。 */
  const addedFromRef = useRef<{ id: FeatureId; rect: DOMRect } | null>(null);

  /** 量一遍当前每张卡的位置（给插入预览的 FLIP 用）。 */
  const snapshotCardRects = (): Map<FeatureId, DOMRect> => {
    const rects = new Map<FeatureId, DOMRect>();
    for (const [id, element] of cardsRef.current) rects.set(id, element.getBoundingClientRect());
    return rects;
  };

  const boardRef = useRef<HTMLDivElement | null>(null);
  /** 每张卡的 DOM：松手时要按指针位置判断落在哪个槽里。 */
  const cardsRef = useRef(new Map<FeatureId, HTMLElement>());
  const dragRef = useRef<{
    id: FeatureId;
    index: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  /** 拖动中的位移（只做视觉位移，不动布局；松手才真的换槽）。 */
  const [dragging, setDragging] = useState<{ id: FeatureId; dx: number; dy: number } | null>(
    null,
  );
  /**
   * 拖动中的「预览位移」：被拖那张跨过谁，谁就先滑到让出来的槽上。
   *
   * 主人本轮：「被悬停的卡片应该移动到空白的位置，悬停到其它位置时另一张卡片应该回去」——
   * 所以这一步是**真的把卡片挪开**（只是 transform 的视觉位移，数据顺序松手才改），
   * 指针一移开就清空，卡片自己滑回原位。
   */
  const [previewShifts, setPreviewShifts] = useState<Map<FeatureId, { x: number; y: number }>>(
    new Map(),
  );
  /** 拖起来那一刻各槽的矩形（按索引）；预览位移都按它算。 */
  const slotsRef = useRef<(DOMRect | null)[]>([]);
  /** 上一次预览的目标槽：指针没换槽就不重算，免得每帧 setState。 */
  const previewTargetRef = useRef<number | null>(null);
  /** 松手瞬间被拖卡片的视觉位置：换位后从那儿弹进新槽（FLIP）。 */
  const flipFromRef = useRef<{ id: FeatureId; rect: DOMRect } | null>(null);
  /**
   * 换位落定的那一帧要**关掉 CSS 过渡**（`data-settling`）：
   * 那时其它卡片的 DOM 已经落到新槽、预览位移同时清空，两者本来就抵消；
   * 若过渡还在，它会从「新槽 + 旧位移」再滑回新槽，看起来像闪一下。
   * 下一帧就放开，后续交互照常带过渡。
   */
  const [settling, setSettling] = useState(false);
  const settlingRef = useRef(false);
  /** 正在播退场动画（播完才真的卸载）。 */
  const [leaving, setLeaving] = useState(false);
  const closingRef = useRef(false);
  const exitTimerRef = useRef(0);

  const boardOpenFromRef = useRef<DOMRect | null>(null);
  const boardCloseAnimRef = useRef<Animation | null>(null);

  const openPicker = (): void => {
    window.clearTimeout(catalogCloseTimerRef.current);
    if (!pickerRef.current) {
      const board = boardRef.current;
      boardOpenFromRef.current = board !== null ? board.getBoundingClientRect() : null;
    }
    boardCloseAnimRef.current?.cancel();
    boardCloseAnimRef.current = null;
    setCatalogClosing(false);
    setPickerOpen(true);
  };
  const closePicker = (): void => {
    if (!pickerRef.current || catalogClosingRef.current) return;
    window.clearTimeout(catalogCloseTimerRef.current);
    // 收起时目录还占着位置，先量好「它消失后左侧面板要回到哪」，让面板平滑滑回居中位。
    const board = boardRef.current;
    const catalog = catalogRef.current;
    const stage = board?.parentElement ?? null;
    if (board !== null && catalog !== null && stage !== null) {
      const cr = catalog.getBoundingClientRect();
      const style = window.getComputedStyle(stage);
      const column = style.flexDirection.startsWith('column');
      const gap = Number.parseFloat(column ? style.rowGap : style.columnGap) || 14;
      const dx = column ? 0 : (cr.width + gap) / 2;
      const dy = column ? (cr.height + gap) / 2 : 0;
      boardCloseAnimRef.current?.cancel();
      boardCloseAnimRef.current = board.animate(
        [{ transform: 'none' }, { transform: `translate(${dx}px, ${dy}px)` }],
        { duration: CATALOG_EXIT_MS, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' },
      );
    }
    setCatalogClosing(true);
    catalogCloseTimerRef.current = window.setTimeout(() => {
      setPickerOpen(false);
      setCatalogClosing(false);
    }, CATALOG_EXIT_MS);
  };
  useLayoutEffect(() => {
    if (!pickerOpen) {
      boardCloseAnimRef.current?.cancel();
      boardCloseAnimRef.current = null;
      boardOpenFromRef.current = null;
      return;
    }
    const from = boardOpenFromRef.current;
    boardOpenFromRef.current = null;
    if (from === null) return;
    const board = boardRef.current;
    if (board === null) return;
    const after = board.getBoundingClientRect();
    const dx = from.left - after.left;
    const dy = from.top - after.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    board.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
      duration: 340,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    });
  }, [pickerOpen]);
  /** Esc 的 effect 注册得比 `requestClose` 早（它在 open 判断之后才定义），用 ref 兜过去。 */
  const requestCloseRef = useRef<(after?: () => void) => void>(() => {});

  const poster = settings.data?.coverPosterBackground === true;
  const rainOn = settings.data?.rainWindow !== false;
  const closeToBackground = settings.data?.closeAction === 'background';
  const introOn = settings.data?.startupIntro !== false;
  const lowPerfOn = settings.data?.lowPerformanceMode === true;
  /*
   * 心动模式（2026-11-11）：开关状态与「翻转」都收在 `useHeartbeatSwitch()` 里 ——
   * 设置页那张开关用的是**同一段逻辑**，两处不会各说各话（它读的是同一份 `['settings']` 缓存）。
   */
  const heartbeat = useHeartbeatSwitch();
  const desktopTransparentOn = settings.data?.desktopTransparent === true;
  const windowTransparent = appInfo.data?.desktopTransparentWindow === true;
  const context = {
    rainOn,
    closeToBackground,
    introOn,
    lowPerfOn,
    poster,
    heartbeatOn: heartbeat.on,
    heartbeatBusy: heartbeat.busy || heartbeat.pending,
    desktopTransparentOn,
    windowTransparent,
  };
  /*
   * 目录里只列**还没进菜单**的功能（主人本轮：已经加进左边的就不用在右边再显示了）。
   * 顺序按目录定义来，所以从菜单拖回来的那项会回到它的原位。
   */
  const available = catalogOrder
    .filter((id) => !features.includes(id))
    .map((id) => featureDefinition(id))
    .filter((definition): definition is FeatureDefinition => definition !== null);
  /** 插入预览时面板按「多一张」算：网格先空出那个槽，卡片才会真的挪位置。 */
  const slotCount = features.length + (insertPreview === null ? 0 : 1);
  const tier = cardTierFor(slotCount);

  useEffect(() => {
    if (!pickerOpen) {
      setCatalogSettled(false);
      return;
    }
    if (catalogDrag !== null || catalogPlaceholder !== null || catalogMove !== null) {
      setCatalogSettled(true);
    }
  }, [pickerOpen, catalogDrag, catalogPlaceholder, catalogMove]);

  /*
   * Esc：先关「增删」小面板，再关整个菜单。
   *
   * 走 `state/ui.ts` 的 `escapeTop` 钩子而不是自己挂 keydown —— `ShortcutLayer` 的 Esc 挂在
   * window 捕获阶段、且注册得比任何后来者都早，自己挂永远抢不过它（详见那个钩子的注释）。
   */
  useEffect(() => {
    if (!open) return undefined;
    const handler = (): boolean => {
      if (pickerRef.current) {
        closePicker();
        return true;
      }
      // 走 requestClose 而不是直接 closeMenu：Esc 也要有退场动画。
      requestCloseRef.current();
      return true;
    };
    useUi.getState().setEscapeTop(handler);
    return () => {
      const current = useUi.getState();
      if (current.escapeTop === handler) current.setEscapeTop(null);
    };
  }, [open]);

  // 打开时把焦点放到面板上；关闭时把副标题刷新状态和计时器一起收干净。
  useEffect(() => {
    if (open) {
      boardRef.current?.focus();
      return;
    }
    setPickerOpen(false);
    setCatalogClosing(false);
    window.clearTimeout(catalogCloseTimerRef.current);
    window.clearTimeout(subtitleCloseTimerRef.current);
    window.clearTimeout(subtitleOpenTimerRef.current);
    setSubtitleRefresh(null);
  }, [open]);

  /*
   * 每次真正「打开」都把退场状态复位：
   * 否则 180ms 的退场计时器可能在新一次下滑打开之后才响，把刚开的菜单又关掉。
   */
  useEffect(() => {
    if (!open) return;
    closingRef.current = false;
    setLeaving(false);
    window.clearTimeout(exitTimerRef.current);
  }, [open]);

  /** 卸载时把退场计时器清掉（Esc 刚按完就换页的情况）。 */
  useEffect(
    () => () => {
      window.clearTimeout(exitTimerRef.current);
      window.clearTimeout(catalogCloseTimerRef.current);
      window.clearTimeout(removeTimerRef.current);
      window.clearTimeout(arriveTimerRef.current);
      window.clearTimeout(subtitleCloseTimerRef.current);
      window.clearTimeout(subtitleOpenTimerRef.current);
      // 菜单在「飞出动画」播完前被关掉：补上这次删除，别让用户的操作白做。
      if (pendingRemoveRef.current !== null) {
        useFeatureMenu.getState().toggleFeature(pendingRemoveRef.current);
        pendingRemoveRef.current = null;
      }
    },
    [],
  );

  /**
   * 松手换位后的 FLIP：**只补被拖那张**。
   *
   * 别的卡片在拖动时已经带着「预览位移」滑到新槽了（见 `previewShifts`）；
   * 换位这一帧它们的 DOM 落到新槽、位移同时清空，两者抵消 —— 视觉上本来就停在原处，
   * 再由 CSS 的 transform 过渡自然收拢，不需要额外动画。
   * 被拖那张不一样：它停在指针位置，得从那儿弹进新槽。
   */
  useLayoutEffect(() => {
    const from = flipFromRef.current;
    flipFromRef.current = null;
    if (from === null) return;
    const element = cardsRef.current.get(from.id);
    if (element === undefined) return;
    const after = element.getBoundingClientRect();
    const dx = from.rect.left - after.left;
    const dy = from.rect.top - after.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    element.animate(
      [{ transform: `translate(${dx}px, ${dy}px) scale(1.03)` }, { transform: 'none' }],
      { duration: 340, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' },
    );
  }, [features]);

  /**
   * 从右侧目录拖进左侧菜单的松手过渡：新卡片从右侧那一行的原位出发，
   * 边飞边从横条比例收成左侧槽位的方卡，再落定。原来的即时换形没有过渡，这里补上。
   */
  useLayoutEffect(() => {
    const from = addedFromRef.current;
    addedFromRef.current = null;
    if (from === null) return;
    const element = cardsRef.current.get(from.id);
    if (element === undefined) return;
    const after = element.getBoundingClientRect();
    if (after.width <= 0 || after.height <= 0) return;
    const dx = from.rect.left - after.left;
    const dy = from.rect.top - after.top;
    const sx = from.rect.width / after.width;
    const sy = from.rect.height / after.height;
    element.animate(
      [
        {
          transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
          transformOrigin: 'left top',
          opacity: 0.35,
        },
        { transform: 'none', transformOrigin: 'left top', opacity: 1 },
      ],
      { duration: 340, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }, [features]);

  /**
   * 插入预览变化时的 FLIP：目录卡片悬在菜单上，菜单按新张数重排，
   * 这里把每张卡从旧位置「滑」到新位置 —— 主人要的就是这个「卡片位置移动」的实时反馈。
   */
  useLayoutEffect(() => {
    const previous = previewRectsRef.current;
    previewRectsRef.current = null;
    if (previous === null) return;
    for (const [id, element] of cardsRef.current) {
      const before = previous.get(id);
      if (before === undefined) continue;
      const after = element.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 220,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
  }, [insertPreview, slotCount]);

  /**
   * 目录行的 FLIP：插入预览槽出现/消失、以及「刚从菜单拖回来」的那一行，
   * 都从旧位置滑到新位置 —— 右边也要有「被悬停的卡片让位」的动画（主人本轮的要求）。
   */
  useLayoutEffect(() => {
    const snapshot = catalogFlipRef.current;
    catalogFlipRef.current = null;
    if (snapshot === null) return;
    for (const [id, element] of catalogRowsRef.current) {
      const before =
        snapshot.rects.get(id) ??
        (snapshot.extra !== null && snapshot.extra.id === id ? snapshot.extra.rect : undefined);
      if (before === undefined) continue;
      const after = element.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      element.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
        duration: 240,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      });
    }
  }, [catalogPlaceholder, features]);

  useEffect(() => {
    if (subtitleRefresh === null || !subtitleRefresh.closed) return;
    if (featureValue(subtitleRefresh.id, context) === subtitleRefresh.before) return;
    const id = subtitleRefresh.id;
    window.clearTimeout(subtitleOpenTimerRef.current);
    subtitleOpenTimerRef.current = window.setTimeout(() => {
      setSubtitleRefresh((cur) => (cur !== null && cur.id === id ? null : cur));
    }, 60);
  }, [subtitleRefresh, rainOn, closeToBackground, introOn, lowPerfOn, poster, heartbeat.on, heartbeat.busy, heartbeat.pending, desktopTransparentOn, windowTransparent]);

  if (!open) return null;

  /**
   * 收起菜单：先挂 `data-leaving` 播 180ms 退场（往锚点方向缩小 + 淡出），
   * 再真正置 `open=false`。`after` 用来接「详情设置 / 搜索」这种换场动作——
   * 它**立刻**执行（目标浮层 z-index 比菜单高，会在退场动画上面淡入），
   * 免得用户等半秒才看到结果。
   */
  /**
   * 换位落定的那一帧关掉 CSS 过渡（`data-settling`），下一帧再放开。
   *
   * 换位后 DOM 已经落在新槽、预览位移同时清空，两者本来就抵消；
   * 若过渡还在，它会从「新槽 + 旧位移」再滑回新槽，看起来像闪一下。
   */
  const settleNextFrame = (): void => {
    settlingRef.current = true;
    setSettling(true);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        settlingRef.current = false;
        setSettling(false);
      });
    });
  };

  /** 菜单本体退场（不动目录）。 */
  const exitMenu = (): void => {
    closingRef.current = true;
    setLeaving(true);
    window.clearTimeout(exitTimerRef.current);
    exitTimerRef.current = window.setTimeout(() => {
      closingRef.current = false;
      setLeaving(false);
      closeMenu();
    }, EXIT_MS);
  };

  const requestClose = (after?: () => void): void => {
    after?.();
    if (closingRef.current) return;
    // 主人本轮：不再「先收目录再退菜单」—— 左页和右页作为一整块一起消失。
    exitMenu();
  };
  requestCloseRef.current = requestClose;

  /** 执行一张卡：换场的先把菜单收掉，就地切换的留着让用户看见值变了。 */
  const run = (id: FeatureId): void => {
    const definition = featureDefinition(id);
    if (definition === null) return;
    switch (id) {
      case 'search':
        requestClose(openSearch);
        return;
      case 'rain':
        patch.mutate({ rainWindow: !rainOn });
        return;
      case 'close':
        patch.mutate({ closeAction: closeToBackground ? 'quit' : 'background' });
        return;
      case 'intro':
        patch.mutate({ startupIntro: !introOn });
        return;
      case 'performance':
        patch.mutate({ lowPerformanceMode: !lowPerfOn });
        return;
      case 'background':
        patch.mutate({ coverPosterBackground: !poster });
        return;
      case 'heartbeat':
        /* 开启要先向网易云要歌（要到了才写设置），关掉只是停续货 —— 逻辑在 `lib/heartbeat.ts`。 */
        heartbeat.toggle();
        return;
      case 'transparent':
        /* 纯设置项：真正让页面透明的是根属性（见 `WindowControls`），这里只翻字段。 */
        patch.mutate({ desktopTransparent: !desktopTransparentOn });
        return;
      case 'following':
        /* 换场：收起功能菜单，打开关注歌手的圆形头像星系。 */
        requestClose(openArtistOrbit);
        return;
      default:
        return;
    }
  };

  /** 点击卡片：先收起副标题并执行动作，等新值落到界面后再翻开。 */
  const activate = (id: FeatureId): void => {
    window.clearTimeout(subtitleCloseTimerRef.current);
    window.clearTimeout(subtitleOpenTimerRef.current);
    const before = featureValue(id, context);
    setSubtitleRefresh({ id, before, closed: false });
    subtitleCloseTimerRef.current = window.setTimeout(() => {
      setSubtitleRefresh((cur) => (cur !== null && cur.id === id ? { ...cur, closed: true } : cur));
      subtitleOpenTimerRef.current = window.setTimeout(() => {
        setSubtitleRefresh((cur) => (cur !== null && cur.id === id ? null : cur));
      }, 450);
    }, CARD_SUBTITLE_CLOSE_MS);
    run(id);
  };

  /**
   * 指针落在哪个槽：先看哪个槽的矩形把指针包住；都不包就按中心距离取最近的。
   *
   * 用**卡片自身的矩形**（`getBoundingClientRect`）而不是自己算网格：卡片就是槽位的形状，
   * 拖动中的 `transform` 不参与布局，所以量到的仍是槽位的位置。
   */
  /**
   * 拖第 `from` 张到第 `to` 个槽时，其它卡片各自要挪几格。
   *
   * 槽位矩形在拖起来那一刻量好了（`slotsRef`），索引就是槽位顺序：
   * 被跨过的那些各退一格，被拖那张原来的槽正好空出来 —— 于是「被悬停的卡滑到空位」。
   */
  const previewShiftsFor = (from: number, to: number): Map<FeatureId, { x: number; y: number }> => {
    const slots = slotsRef.current;
    const shifts = new Map<FeatureId, { x: number; y: number }>();
    features.forEach((id, index) => {
      if (index === from) return;
      const dest =
        index > from && index <= to ? index - 1 : index >= to && index < from ? index + 1 : index;
      if (dest === index) return;
      const slotFrom = slots[index];
      const slotTo = slots[dest];
      if (slotFrom === null || slotFrom === undefined) return;
      if (slotTo === null || slotTo === undefined) return;
      shifts.set(id, { x: slotTo.left - slotFrom.left, y: slotTo.top - slotFrom.top });
    });
    return shifts;
  };

  /**
   * 指针落在哪个槽。
   *
   * 用**拖起来那一刻量好的槽位矩形**（`slotsRef`），而不是卡片当前的实时矩形：
   * 预览位移会把别的卡片搬走，按实时矩形判的话，指针一压上去目标就跟着跑、来回抖。
   * 槽位在拖动期间是固定的，正好当稳定的落点判定。
   * 先看哪个槽把指针包住；都不包就按中心距离取最近。
   */
  const slotIndexAt = (clientX: number, clientY: number): number | null => {
    let bestIndex: number | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;
    features.forEach((id, index) => {
      const rect =
        slotsRef.current[index] ?? cardsRef.current.get(id)?.getBoundingClientRect() ?? null;
      if (rect === null) return;
      const inside =
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      const distance = inside ? -1 : Math.hypot(clientX - centerX, clientY - centerY);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    return bestIndex;
  };

  const onCardPointerDown = (
    event: ReactPointerEvent<HTMLElement>,
    id: FeatureId,
    index: number,
  ): void => {
    if (event.button !== 0) return;
    // 卡片里的按钮（这一版没有，但以后加）不该触发拖动。
    if ((event.target as HTMLElement).closest('button') !== null) return;
    dragRef.current = {
      id,
      index,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    // 量一次目录槽位：等一下拖到右边时，插入点按这份稳定矩形算。
    catalogSlotsRef.current = available
      .map((definition) => catalogRowsRef.current.get(definition.id)?.getBoundingClientRect() ?? null)
      .filter((rect): rect is DOMRect => rect !== null);
    // 指针捕获只是「拖到卡片外面也继续收事件」的保险；合成的 pointer 事件（冒烟探针）
    // 没有真实 pointerId，setPointerCapture 会抛 InvalidPointerId —— 所以捕不住就算了。
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 没有真实指针（合成事件）时忽略 */
    }
  };

  const onCardPointerMove = (event: ReactPointerEvent<HTMLElement>, id: FeatureId): void => {
    const drag = dragRef.current;
    if (drag === null || drag.id !== id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    setDragging({ id, dx, dy });
    // 压在右边目录上＝准备移除：菜单内的预览位移全清掉（卡片回位），目录里先空出插槽。
    if (overCatalogArea(event.clientX, event.clientY)) {
      if (!catalogSettled) setCatalogSettled(true);
      if (!overCatalog) setOverCatalog(true);
      previewTargetRef.current = null;
      setPreviewShifts((prev) => (prev.size === 0 ? prev : new Map()));
      const index = catalogIndexAt(event.clientY);
      if (index !== catalogPlaceholder) {
        catalogFlipRef.current = { rects: snapshotCatalogRows(), extra: null };
        setCatalogPlaceholder(index);
      }
      return;
    }
    if (overCatalog) setOverCatalog(false);
    if (catalogPlaceholder !== null) {
      catalogFlipRef.current = { rects: snapshotCatalogRows(), extra: null };
      setCatalogPlaceholder(null);
    }
    // 拖起来那一刻量一次槽位：后面的预览位移都按这份矩形算。
    if (slotsRef.current.length !== features.length) {
      slotsRef.current = features.map(
        (featureId) => cardsRef.current.get(featureId)?.getBoundingClientRect() ?? null,
      );
    }
    const target = slotIndexAt(event.clientX, event.clientY);
    const nextTarget = target === null || target === drag.index ? null : target;
    if (nextTarget !== previewTargetRef.current) {
      previewTargetRef.current = nextTarget;
      // 指针压在某个槽上：那张卡先滑到空位；移开（null）就全体滑回原位。
      setPreviewShifts(nextTarget === null ? new Map() : previewShiftsFor(drag.index, nextTarget));
    }
  };
  const onCardPointerEnd = (event: ReactPointerEvent<HTMLElement>, id: FeatureId): void => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag === null || drag.id !== id) {
      setDragging(null);
      setPreviewShifts(new Map());
      previewTargetRef.current = null;
      return;
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* 同 setPointerCapture：合成事件没有可释放的捕获 */
    }
    // 落在右边目录上＝把这张功能移出菜单（拖出去）。
    const droppedOnCatalog = overCatalogArea(event.clientX, event.clientY);
    setOverCatalog(false);
    const target = slotIndexAt(event.clientX, event.clientY);
    // 真的会换位时，先记下被拖卡片此刻的视觉位置（换位后从这儿弹进新槽）。
    const element = cardsRef.current.get(id);
    if (drag.moved && target !== null && target !== drag.index && element !== undefined) {
      flipFromRef.current = { id, rect: element.getBoundingClientRect() };
    }
    setDragging(null);
    setPreviewShifts(new Map());
    previewTargetRef.current = null;
    slotsRef.current = [];
    // 没拖动过 = 一次点击（阈值以内的小抖动也算点击）。
    if (!drag.moved) {
      activate(id);
      return;
    }
    if (droppedOnCatalog) {
      /*
       * 拖进目录＝从菜单里拿走。不等它凭空消失，先让它朝目录方向缩小淡出（180ms），
       * 再真的删除；删完目录里那一行播一下「收编」反馈，左右两边都有交代。
       */
      setRemoving(id);
      pendingRemoveRef.current = id;
      window.clearTimeout(removeTimerRef.current);
      removeTimerRef.current = window.setTimeout(() => {
        pendingRemoveRef.current = null;
        setRemoving(null);
        // 删之前量一遍剩下几张的位置：删完由插入预览那套 FLIP 让它们滑到新槽。
        previewRectsRef.current = snapshotCardRects();
        // 目录那边同理：新回归的那一行从「占位槽」的矩形开始滑到它的最终位置。
        const placeholder = document.querySelector<HTMLElement>(
          '[data-catalog-placeholder="true"]',
        );
        const placeholderRect = placeholder?.getBoundingClientRect() ?? null;
        catalogFlipRef.current = {
          rects: snapshotCatalogRows(),
          extra: placeholderRect === null ? null : { id, rect: placeholderRect },
        };
        setCatalogPlaceholder(null);
        toggleFeature(id);
        setArrived(id);
        window.clearTimeout(arriveTimerRef.current);
        arriveTimerRef.current = window.setTimeout(() => setArrived(null), ROW_ARRIVE_MS);
      }, CARD_REMOVE_MS);
      return;
    }
    if (target === null || target === drag.index) {
      // 放回原处：清掉位移后由 CSS 的 transform 过渡滑回去（这一路要留着过渡，才好看）。
      return;
    }
    settleNextFrame();
    reorderFeature(drag.index, target);
  };

  /** 松手点是否落在左边菜单的内容区里。 */
  const overMenuArea = (clientX: number, clientY: number): boolean => {
    const rect = areaRef.current?.getBoundingClientRect();
    if (rect === undefined) return false;
    return (
      clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
    );
  };

  /** 松手点是否落在右边目录面板上（落上去＝移除）。 */
  const overCatalogArea = (clientX: number, clientY: number): boolean => {
    const rect = catalogRef.current?.getBoundingClientRect();
    if (rect === undefined) return false;
    return (
      clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom
    );
  };

  /**
   * 在一列槽位里按指针 Y 算「插到第几位」，带滞后。
   *
   * `HYSTERESIS` 是为了**不闪**：指针正好压在行中心附近时，一像素的抖动会让 index
   * 在 k 与 k±1 之间来回跳，行跟着反复让位。所以换到相邻位置要越过中心线 8px。
   */
  const stableIndexAt = (clientY: number, current: number | null): number => {
    const rects = catalogSlotsRef.current;
    const HYSTERESIS = 8;
    let raw = 0;
    for (const rect of rects) {
      if (clientY > rect.top + rect.height / 2) raw += 1;
    }
    if (current === null || raw === current) return raw;
    if (raw === current + 1) {
      const boundary = rects[current];
      if (boundary !== undefined && clientY < boundary.top + boundary.height / 2 + HYSTERESIS) {
        return current;
      }
    }
    if (raw === current - 1) {
      const boundary = rects[current - 1];
      if (boundary !== undefined && clientY > boundary.top + boundary.height / 2 - HYSTERESIS) {
        return current;
      }
    }
    return raw;
  };

  /** 目录里的插入位置（拖菜单卡片过来时用）。 */
  const catalogIndexAt = (clientY: number): number => stableIndexAt(clientY, catalogPlaceholder);

  /**
   * 目录里「把第 from 项拖到第 to 位」时，其它行各自要挪几格 ——
   * 和左边 `previewShiftsFor` 是同一种算法，观感一致。
   */
  const catalogShiftsFor = (from: number, to: number): Map<FeatureId, { x: number; y: number }> => {
    const slots = catalogSlotsRef.current;
    const shifts = new Map<FeatureId, { x: number; y: number }>();
    available.forEach((definition, index) => {
      if (index === from) return;
      const dest =
        index > from && index <= to ? index - 1 : index >= to && index < from ? index + 1 : index;
      if (dest === index) return;
      const slotFrom = slots[index];
      const slotTo = slots[dest];
      if (slotFrom === undefined || slotTo === undefined) return;
      shifts.set(definition.id, { x: slotTo.left - slotFrom.left, y: slotTo.top - slotFrom.top });
    });
    return shifts;
  };
  /**
   * 拖进来的卡插到第几位：直接用容器的目标网格几何算，不依赖现有卡片数量/位置。
   *
   * 5~6 张时是 2 行 3 列；只按现有卡片中线判前后的话，右上角那格（最后一张卡右半边）
   * 会被算成「下一行开头」，落不到右上角槽位。
   */
  const insertIndexAt = (clientX: number, clientY: number): number => {
    const area = areaRef.current;
    if (area === null) return 0;
    const rect = area.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return 0;
    // 按「多一张之后」的网格算，而不是只数现有卡片的中心线：
    // 6 张是 2×3，指针在右上角那一格时就是插到第 3 槽（索引 2），
    // 不会因为它在最后一张卡的右半边而被算成「末尾 / 下一行」。
    const targetCount = Math.min(features.length + 1, FEATURE_MENU_MAX);
    const cols = targetCount >= 5 ? 3 : targetCount === 4 ? 2 : 1;
    const rows = targetCount >= 4 ? 2 : Math.max(1, targetCount);
    const style = window.getComputedStyle(area);
    const gapX = Number.parseFloat(style.columnGap) || 12;
    const gapY = Number.parseFloat(style.rowGap) || gapX;
    const cellW = (rect.width - gapX * (cols - 1)) / cols;
    const cellH = (rect.height - gapY * (rows - 1)) / rows;
    const col = Math.max(0, Math.min(cols - 1, Math.floor((clientX - rect.left) / (cellW + gapX))));
    const row = Math.max(0, Math.min(rows - 1, Math.floor((clientY - rect.top) / (cellH + gapY))));
    return Math.min(row * cols + col, features.length);
  };
  const onRowPointerDown = (event: ReactPointerEvent<HTMLElement>, id: FeatureId): void => {
    if (event.button !== 0) return;
    // 菜单放满时不能再「加」，但目录内部换位照旧可以拖。
    const index = available.findIndex((definition) => definition.id === id);
    if (index < 0) return;
    setCatalogSettled(true);
    // 量目录槽位（本列换位与拖动位移要用）。
    catalogSlotsRef.current = available
      .map(
        (definition) => catalogRowsRef.current.get(definition.id)?.getBoundingClientRect() ?? null,
      )
      .filter((rect): rect is DOMRect => rect !== null);
    rowDragRef.current = { id, index, startX: event.clientX, startY: event.clientY, moved: false };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件没有真实 pointerId */
    }
  };
  const onRowPointerMove = (event: ReactPointerEvent<HTMLElement>, id: FeatureId): void => {
    const drag = rowDragRef.current;
    if (drag === null || drag.id !== id) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    drag.moved = true;
    const canAdd = features.length < FEATURE_MENU_MAX;
    const overMenu = overMenuArea(event.clientX, event.clientY);
    const usable = canAdd && overMenu;
    setCatalogDrag({ id });
    if (overMenu && !canAdd) {
      // 菜单已放满 6 张：拖到左侧某张卡上就替换它（那张回到目录），不再整个忽略。
      if (catalogMove !== null) {
        setCatalogMove(null);
        setCatalogShifts(new Map());
      }
      if (insertPreview !== null) {
        previewRectsRef.current = snapshotCardRects();
        setInsertPreview(null);
      }
      const index = Math.min(insertIndexAt(event.clientX, event.clientY), features.length - 1);
      setSwapTarget(index < 0 ? null : index);
      return;
    }
    if (swapTarget !== null) setSwapTarget(null);
    if (usable) {
      // 悬在菜单上：先空出插入槽（卡片让位），同时清掉目录里那套换位预览。
      if (catalogMove !== null) {
        setCatalogMove(null);
        setCatalogShifts(new Map());
      }
      const index = insertIndexAt(event.clientX, event.clientY);
      if (insertPreview === null || insertPreview.id !== id || insertPreview.index !== index) {
        previewRectsRef.current = snapshotCardRects();
        setInsertPreview({ id, index });
      }
      return;
    }
    if (insertPreview !== null) {
      previewRectsRef.current = snapshotCardRects();
      setInsertPreview(null);
    }
    // 没在菜单上：在目录本列里换位（其它行先让位）。
    const target = stableIndexAt(event.clientY, catalogMove?.index ?? null);
    const nextTarget = target === drag.index ? null : target;
    if (catalogMove === null || catalogMove.index !== target) {
      setCatalogMove({ from: drag.index, index: target });
      setCatalogShifts(nextTarget === null ? new Map() : catalogShiftsFor(drag.index, nextTarget));
    }
  };
  const onRowPointerEnd = (event: ReactPointerEvent<HTMLElement>, id: FeatureId): void => {
    const drag = rowDragRef.current;
    rowDragRef.current = null;
    const previewIndex = insertPreview?.index ?? null;
    const moveTarget = catalogMove?.index ?? null;
    const swapIndex = swapTarget;
    const overMenu = drag !== null && drag.moved && overMenuArea(event.clientX, event.clientY);
    const willAdd = overMenu && features.length < FEATURE_MENU_MAX;
    const willSwap = overMenu && features.length >= FEATURE_MENU_MAX;
    // 不加时把卡片滑回原位；真要加进去时布局本来就对得上，不用补这段。
    if (!willAdd && !willSwap && insertPreview !== null) {
      previewRectsRef.current = snapshotCardRects();
    }
    setCatalogDrag(null);
    setInsertPreview(null);
    setCatalogMove(null);
    setSwapTarget(null);
    if (drag === null || drag.id !== id) {
      setCatalogShifts(new Map());
      return;
    }
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* 同 setPointerCapture */
    }
    if (!drag.moved) {
      // 点一下＝加进菜单（键盘 / 触屏都好用）。
      setCatalogShifts(new Map());
      toggleFeature(id);
      return;
    }
    if (willAdd) {
      const source = catalogRowsRef.current.get(id)?.getBoundingClientRect() ?? null;
      if (source !== null) addedFromRef.current = { id, rect: source };
      setCatalogShifts(new Map());
      addFeature(id, previewIndex ?? insertIndexAt(event.clientX, event.clientY));
      return;
    }
    if (willSwap) {
      const index = Math.max(
        0,
        Math.min(swapIndex ?? insertIndexAt(event.clientX, event.clientY), features.length - 1),
      );
      const source = catalogRowsRef.current.get(id)?.getBoundingClientRect() ?? null;
      if (source !== null) addedFromRef.current = { id, rect: source };
      const replaced = features[index];
      setCatalogShifts(new Map());
      swapFeature(id, index);
      if (replaced !== undefined) {
        setArrived(replaced);
        window.clearTimeout(arriveTimerRef.current);
        arriveTimerRef.current = window.setTimeout(() => setArrived(null), ROW_ARRIVE_MS);
      }
      return;
    }
    // 没落在菜单上：就在目录里换位（第 drag.index 项挪到第 moveTarget 位）。
    if (moveTarget !== null && moveTarget !== drag.index) {
      const ids = available.map((definition) => definition.id);
      const rest = ids.filter((_, index) => index !== drag.index);
      const toIndex = Math.max(0, Math.min(moveTarget, rest.length));
      const afterId = toIndex === 0 ? null : (rest[toIndex - 1] ?? null);
      settleNextFrame();
      setCatalogShifts(new Map());
      moveCatalogItem(id, afterId);
      return;
    }
    setCatalogShifts(new Map());
  };

  /** 拖进左边菜单时，目标槽里先浮现一张隐约的同形卡片，标出插入位置。 */
  const menuPreviewCard = (key: string): ReactNode => {
    if (insertPreview === null) return null;
    const definition = featureDefinition(insertPreview.id);
    if (definition === null) return null;
    return (
      <div
        key={key}
        className="pi-fmenu__card pi-fmenu__card--preview"
        data-fmenu-placeholder="true"
        data-tier={tier}
        aria-hidden="true"
      >
        <div className="pi-fmenu__flip">
          <div className="pi-fmenu__face pi-fmenu__face--front">
            <span className="pi-fmenu__icon" aria-hidden="true">
              <Icon
                name={definition.icon}
                size={tier === 'hero' ? 26 : tier === 'compact' ? 20 : 22}
              />
            </span>
            <span className="pi-fmenu__label">{definition.label}</span>
          </div>
        </div>
      </div>
    );
  };

  /** 左卡压在目录上时，目录的插入槽里画一张隐约的横条预览（和目录行同形）。 */
  const catalogPreviewRow = (): ReactNode => {
    if (!overCatalog || dragging === null) return null;
    const definition = featureDefinition(dragging.id);
    if (definition === null) return null;
    return (
      <div className="pi-fmenu__row pi-fmenu__row--preview" aria-hidden="true">
        <span className="pi-fmenu__pick-icon" aria-hidden="true">
          <Icon name={definition.icon} size={16} />
        </span>
        <span className="pi-fmenu__pick-text">
          <strong>{definition.label}</strong>
          <em>{definition.hint}</em>
        </span>
      </div>
    );
  };

  return (
    <div
      className="pi-fmenu"
      data-fmenu="true"
      data-fmenu-count={slotCount}
      data-leaving={leaving ? 'true' : 'false'}
      data-settling={settling ? 'true' : 'false'}
      data-over-catalog={overCatalog ? 'true' : undefined}
    >
      <div
        className="pi-fmenu__backdrop"
        data-fmenu-backdrop="true"
        onClick={() => requestClose()}
      />
      {/*
        左边＝功能页，右边＝功能目录（点右上角 ＋ 才展开）。
        两块并排居中：目录不再是盖在卡片上的小浮层，拖卡进左边也不会被挡住。
      */}
      <div className="pi-fmenu__stage" data-fmenu-stage="true">
        <div
          ref={boardRef}
          className="pi-fmenu__board"
          data-fmenu-board="true"
          role="dialog"
          aria-modal="true"
          aria-label="功能菜单"
          tabIndex={-1}
        >
          <header className="pi-fmenu__head">
            <h2 className="pi-fmenu__title">功能菜单</h2>
            {/* 主人要的「按键图标」：点它展开 / 收起右边的功能目录。 */}
            <button
              type="button"
              className="pi-fmenu__manage"
              data-fmenu-manage="true"
              data-active={pickerOpen && !catalogClosing}
              aria-label="添加或移除功能"
              title="添加或移除功能"
              onClick={() => {
                if (pickerOpen && !catalogClosing) closePicker();
                else openPicker();
              }}
            >
              <Icon name="plus" size={16} />
            </button>
            <button
              type="button"
              className="pi-fmenu__close"
              data-fmenu-dismiss="true"
              aria-label="关闭菜单"
              title="关闭菜单"
              onClick={() => requestClose()}
            >
              <Icon name="close" size={15} />
            </button>
          </header>

          <div ref={areaRef} className="pi-fmenu__area" data-fmenu-area="true">
            {features.length === 0 && insertPreview === null ? (
              <p className="pi-fmenu__empty" data-fmenu-empty="true">
                {pickerOpen ? (
                  '把右边的功能卡拖进来，或者点一下它（最多 6 个）。'
                ) : (
                  <>
                    菜单是空的。点右上角 <Icon name="plus" size={12} /> 挑几样功能放进来（最多 6
                    个）。
                  </>
                )}
              </p>
            ) : (
              <>
                {features.map((id, index) => {
                  const definition = featureDefinition(id);
                  if (definition === null) return null;
                  const currentValue = featureValue(id, context);
                  const shownValue =
                    subtitleRefresh !== null && subtitleRefresh.id === id && !subtitleRefresh.closed
                      ? subtitleRefresh.before
                      : currentValue;
                  const offset = dragging !== null && dragging.id === id ? dragging : null;
                  // 拖动中：跟手的位移；没被拖但有预览位移：滑到让出来的槽上。
                  const shift = offset === null ? previewShifts.get(id) : undefined;
                  const style: CSSProperties | undefined =
                    offset !== null
                      ? {
                          transform: `translate(${offset.dx}px, ${offset.dy}px) scale(1.03) rotate(1.2deg)`,
                        }
                      : shift === undefined
                        ? undefined
                        : { transform: `translate(${shift.x}px, ${shift.y}px)` };
                  const before =
                    insertPreview !== null && insertPreview.index === index
                      ? menuPreviewCard(`preview-${insertPreview.id}`)
                      : null;
                  const card = (
                    <div
                      key={id}
                      ref={(element) => {
                        if (element === null) cardsRef.current.delete(id);
                        else cardsRef.current.set(id, element);
                      }}
                      className="pi-fmenu__card"
                      data-fmenu-card={id}
                      data-tier={tier}
                      data-dragging={offset !== null ? 'true' : 'false'}
                      data-swap-target={swapTarget === index ? 'true' : undefined}
                      data-removing={removing === id ? 'true' : 'false'}
                      data-subtitle={subtitleRefresh?.id === id ? 'closed' : undefined}
                      style={style}
                      role="button"
                      tabIndex={0}
                      aria-label={`${definition.label}：${currentValue}`}
                      onPointerDown={(event) => onCardPointerDown(event, id, index)}
                      onPointerMove={(event) => onCardPointerMove(event, id)}
                      onPointerUp={(event) => onCardPointerEnd(event, id)}
                      onPointerCancel={() => {
                        // 取消（指针被系统收走等）：只把状态清干净，**不换位也不执行**——
                        // 取消事件的坐标不可信，拿去判槽位可能会莫名其妙地重排。
                        dragRef.current = null;
                        setDragging(null);
                        setPreviewShifts(new Map());
                        previewTargetRef.current = null;
                        slotsRef.current = [];
                      }}
                      onKeyDown={(event) => {
                        // 只认 Enter：空格是全局的「播放 / 暂停」（`ShortcutLayer` 挂在 window 捕获
                        // 阶段，比这里早），在这里拦也拦不住，索性不让空格兼作执行键。
                        if (event.key !== 'Enter') return;
                        event.preventDefault();
                        activate(id);
                      }}
                    >
                      <span className="pi-fmenu__grip" aria-hidden="true">
                        <Icon name="grip" size={12} />
                      </span>
                      <div className="pi-fmenu__flip">
                        <div className="pi-fmenu__face pi-fmenu__face--front">
                          <span className="pi-fmenu__icon" aria-hidden="true">
                            <Icon
                              name={definition.icon}
                              size={tier === 'hero' ? 26 : tier === 'compact' ? 20 : 22}
                            />
                          </span>
                          <span className="pi-fmenu__label">{definition.label}</span>
                        </div>
                        <div className="pi-fmenu__face pi-fmenu__face--back" aria-hidden="true">
                          {/* key 用值本身：切换开关时这个 span 重新挂载，播一下「弹出来」。 */}
                          <span
                            key={shownValue}
                            className="pi-fmenu__value"
                            data-fmenu-value={id}
                          >
                            {shownValue}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                  // 永远返回数组：形状稳定，插入预览的空位来去不会让这张卡重挂载。
                  return before === null ? [card] : [before, card];
                })}
                {/* 插到最末尾时的占位卡：空出来的那个槽。 */}
                {insertPreview !== null && insertPreview.index >= features.length
                  ? menuPreviewCard(`preview-${insertPreview.id}`)
                  : null}
              </>
            )}
          </div>
        </div>

        {pickerOpen ? (
          <aside
            ref={catalogRef}
            className="pi-fmenu__catalog"
            data-fmenu-picker="true"
            data-closing={catalogClosing ? 'true' : 'false'}
            data-interacting={
              catalogSettled ||
              catalogDrag !== null ||
              catalogPlaceholder !== null ||
              catalogMove !== null
                ? 'true'
                : 'false'
            }
          >
            <header className="pi-fmenu__catalog-head">
              <span>功能目录</span>
              <span className="pi-fmenu__picker-count">
                {features.length}/{FEATURE_MENU_MAX}
              </span>
            </header>
            <div className="pi-fmenu__catalog-list">
              {available.length === 0 ? (
                <p className="pi-fmenu__catalog-empty" data-fmenu-catalog-empty="true">
                  六项功能都在菜单里了。把左边某张卡拖过来，就能把它放回这里。
                </p>
              ) : null}
              {available.map((definition, index) => {
                const full = features.length >= FEATURE_MENU_MAX;
                const isRowDragging = catalogDrag !== null && catalogDrag.id === definition.id;
                const isOrderMoving = isRowDragging && catalogMove !== null;
                // 排序时被拖的那一行自己滑到目标槽（不再靠跟手幽灵卡）；
                // 拖回左边菜单时来源行才隐掉，由左边的预览卡占位。
                const sourceHidden = isRowDragging && catalogMove === null && !full;
                let shift = catalogShifts.get(definition.id);
                if (isOrderMoving && catalogMove !== null) {
                  const fromRect = catalogSlotsRef.current[catalogMove.from];
                  const finalIndex = Math.min(catalogMove.index, available.length - 1);
                  const toRect = catalogSlotsRef.current[finalIndex];
                  if (fromRect !== undefined && toRect !== undefined) {
                    shift = { x: toRect.left - fromRect.left, y: toRect.top - fromRect.top };
                  }
                }
                const rowStyle = {
                  '--pi-fmenu-i': index,
                  ...(shift === undefined
                    ? null
                    : { transform: `translate(${shift.x}px, ${shift.y}px)` }),
                } as CSSProperties;
                const before =
                  catalogPlaceholder === index ? (
                    <div
                      key="catalog-preview-row"
                      className="pi-fmenu__placeholder pi-fmenu__placeholder--row"
                      data-catalog-placeholder="true"
                      aria-hidden="true"
                    >
                      {catalogPreviewRow()}
                    </div>
                  ) : null;
                const row = (
                  <div
                    key={definition.id}
                    ref={(element) => {
                      if (element === null) catalogRowsRef.current.delete(definition.id);
                      else catalogRowsRef.current.set(definition.id, element);
                    }}
                    className="pi-fmenu__row"
                    data-fmenu-pick={definition.id}
                    data-disabled={full ? 'true' : 'false'}
                    data-dragging={isRowDragging ? 'true' : 'false'}
                    data-row-source={sourceHidden ? 'true' : 'false'}
                    data-order-moving={isOrderMoving ? 'true' : 'false'}
                    data-arrived={arrived === definition.id ? 'true' : 'false'}
                    style={rowStyle}
                    role="button"
                    tabIndex={0}
                    title={full ? '已经放满 6 个功能了，先移除一个' : definition.hint}
                    aria-label={`${definition.label}：${full ? '已放满 4 个' : '点一下加入菜单'}`}
                    onPointerDown={(event) => onRowPointerDown(event, definition.id)}
                    onPointerMove={(event) => onRowPointerMove(event, definition.id)}
                    onPointerUp={(event) => onRowPointerEnd(event, definition.id)}
                    onPointerCancel={() => {
                      rowDragRef.current = null;
                      setCatalogDrag(null);
                      setCatalogMove(null);
                      setCatalogShifts(new Map());
                      setInsertPreview(null);
                      setSwapTarget(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') return;
                      event.preventDefault();
                      if (!full) toggleFeature(definition.id);
                    }}
                  >
                    <span className="pi-fmenu__pick-icon" aria-hidden="true">
                      <Icon name={definition.icon} size={16} />
                    </span>
                    <span className="pi-fmenu__pick-text">
                      <strong>{definition.label}</strong>
                      <em>{definition.hint}</em>
                    </span>
                  </div>
                );
                // 同上：行不能被重挂载，否则目录行的入场动画会跟着重播（闪烁）。
                return before === null ? [row] : [before, row];
              })}
              {catalogPlaceholder !== null && catalogPlaceholder >= available.length ? (
                <div
                  key="catalog-preview-row"
                  className="pi-fmenu__placeholder pi-fmenu__placeholder--row"
                  data-catalog-placeholder="true"
                  aria-hidden="true"
                >
                  {catalogPreviewRow()}
                </div>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>

    </div>
  );
}
