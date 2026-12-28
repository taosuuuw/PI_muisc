import { flushSync } from 'react-dom';

/**
 * View Transitions 的一个小门面（2026-11-11）。
 *
 * 为什么单独立一处：`BottomBar`（点底栏药丸回播放页时发车）与 `App`（决定还要不要挂
 * 「旧页副本」）都要问同一个问题 ——「这个环境有没有 View Transition」，而两边的答案必须
 * 一致：一边说有、一边说没有，屏幕上就会同时出现「快照」和「DOM 副本」两层旧画面，
 * 那正是闪烁的来源（见 `App.tsx` 里 `.pi-page-leaving` 那段）。
 *
 * ⚠️ **View Transition 有一条容易踩的规矩**（2026-11-11 主人：「退出到歌曲播放页时
 * 过渡动画会闪一下背景」）：过渡期间浏览器显示的是**开始那一刻的两张快照**，
 * 底下真实的 DOM 在演什么完全看不见；等过渡结束、快照撤掉时，屏幕上换回真实 DOM。
 * 所以 —— **过渡期间不许有东西在真实 DOM 里继续变**：新画面里那些「正在淡出」的层
 * （正在收的浮层、旧页副本）会被烘进快照，等快照撤掉时它们一帧之内全部消失，
 * 看上去就是「背景闪一下」。要么让浏览器负责这一次过渡（真实 DOM 必须已经到终态），
 * 要么干脆不要开 View Transition，让各层自己在真实 DOM 里交叉淡出。
 */

type ViewTransitionDocument = {
  startViewTransition?: (callback: () => void) => ViewTransitionHandle | undefined;
};

type ViewTransitionHandle = {
  finished?: Promise<unknown>;
  ready?: Promise<void>;
};

/** 这个环境有没有 `document.startViewTransition`（Chromium 111+；Electron 44 一定有）。 */
export function canViewTransition(): boolean {
  return typeof (document as ViewTransitionDocument).startViewTransition === 'function';
}

/**
 * 在 View Transition 里**同步**落地一次状态更新（官方口径：这一帧必须同步提交，快照才对得上）。
 * 没有这个 API 就直接执行更新（退化成瞬时切换，调用方自己兜底）。
 *
 * 注意：调用方要保证「这次更新之后真实 DOM 就停在终态」——见上面那条规矩。
 */
export function withViewTransition(update: () => void): void {
  const doc = document as ViewTransitionDocument;
  if (typeof doc.startViewTransition !== 'function') {
    update();
    return;
  }
  const transition = doc.startViewTransition(() => {
    flushSync(update);
  });
  /*
   * **诊断：把过渡期间真在跑的 view-transition 动画名打进控制台。**
   *
   * 主进程会把渲染层的 console 转进 `pi-launch.log`（`[pi/renderer:info]`），所以主人复现
   * 一次，日志里就能读到「哪条规则赢了、到底有没有动画」。2026-11-11 这一轮，主人说
   * 「退出到播放页没有逐渐消失的效果」，而代码上看淡出规则是在的 —— 有了这行就能立刻分清
   * 是「动画没跑」还是「跑了但看不见」（后者是伪元素树的层叠顺序问题，见 `global.css`
   * 里 `::view-transition-old(root)` 那条 `z-index: 1` 的说明）。
   *
   * 挂在 `ready` 上而不是立刻读：伪元素树要等过渡真正开始才建出来，那时
   * `document.getAnimations()` 才看得到它们。
   */
  const ready = transition?.ready;
  if (ready !== undefined) {
    void ready
      .then(() => {
        const names = document
          .getAnimations()
          .filter((animation) => {
            const effect = animation.effect as
              (AnimationEffect & { pseudoElement?: string | null }) | null;
            const pseudo = effect?.pseudoElement ?? null;
            return typeof pseudo === 'string' && pseudo.includes('view-transition');
          })
          .map((animation) => (animation as CSSAnimation).animationName || '?');
        /* 两张快照各自的 computed 值：层叠顺序（`z-index`）与动画名一眼可辨。 */
        const read = (pseudo: string): string => {
          try {
            const style = getComputedStyle(document.documentElement, pseudo);
            return `z=${style.zIndex || 'auto'} 动画=${style.animationName || 'none'}`;
          } catch {
            return '读不到';
          }
        };
        console.info(
          `[pi/vt] 过渡动画=${names.length === 0 ? '无（硬切）' : names.join(' ')}` +
            `｜旧画面 ${read('::view-transition-old(root)')}` +
            `｜新画面 ${read('::view-transition-new(root)')}`,
        );
      })
      .catch(() => undefined);
  }
}

const PLAYLIST_COVER_NAME = 'pi-playlist-cover';
/**
 * 共享封面落位后的入场宿主：普通歌单 / 每日推荐是浮层，
 * 平凡风格的「我的喜欢」是整页里的 `.pi-mine-like` 内容层。
 */
export const PLAYLIST_ENTER_HOST_SELECTOR =
  '.pi-listoverlay[data-playlist], .pi-listoverlay[data-songs="daily"], .pi-mine-like';
export function findPlaylistEnterHost(root: {
  querySelector(selector: string): unknown;
}): HTMLElement | null {
  return root.querySelector(PLAYLIST_ENTER_HOST_SELECTOR) as HTMLElement | null;
}
let sharedTransitionToken = 0;
/** 返回时先让标题与歌曲收完再反向飞行；最晚的标题 240ms 收完，留 15ms 余量。 */
const RETURN_RETRACT_MS = 255;
/** 与 playlist-cover-transition.css 的封面飞行时长一致。 */
const COVER_FLIGHT_MS = 460;
/** 封面落位后，标题与最后一批歌曲完成入场的时间（约 1117ms，留少量余量）。 */
const ENTER_REVEAL_MS = 1140;
let interactionCleanup: (() => void) | null = null;
let interactionTimer: number | null = null;

/** 释放透明输入盾与全局标记；定时结束或转场真正落位时调用。 */
function releaseInteractionLock(): void {
  if (interactionTimer !== null) {
    window.clearTimeout(interactionTimer);
    interactionTimer = null;
  }
  interactionCleanup?.();
  interactionCleanup = null;
  delete document.documentElement.dataset.vtLocked;
}

/**
 * 在指定时长内禁止操作页面：透明盾接住指针/滚轮/触摸，快捷层凭 data-vt-locked 忽略按键。
 * 重复调用会顺延同一个锁，不叠出多层遮罩。
 */
export function holdInteractionLock(durationMs: number): void {
  if (interactionCleanup === null) {
    const shield = document.createElement('div');
    shield.className = 'pi-transition-shield';
    shield.setAttribute('aria-hidden', 'true');
    document.body.appendChild(shield);
    const swallow = (event: Event): void => {
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const blocked = [
      'pointerdown',
      'pointerup',
      'mousedown',
      'mouseup',
      'click',
      'dblclick',
      'auxclick',
      'contextmenu',
      'wheel',
      'touchstart',
      'touchmove',
      'touchend',
    ];
    for (const type of blocked)
      window.addEventListener(type, swallow, { capture: true, passive: false });
    interactionCleanup = () => {
      for (const type of blocked) window.removeEventListener(type, swallow, true);
      shield.remove();
    };
    document.documentElement.dataset.vtLocked = 'true';
  }
  if (interactionTimer !== null) window.clearTimeout(interactionTimer);
  interactionTimer = window.setTimeout(releaseInteractionLock, durationMs);
}

/**
 * 歌单卡片 → 歌单详情 / 我的喜欢：把被点的封面作为共享元素，从卡片原位平滑飞到目标封面。
 * 落位后再按同一时间线放行标题、副标题与歌曲行入场。
 * 仅在支持 View Transition 且未开启降动效时启用；否则直接执行打开。
 */
export function withPlaylistCoverTransition(source: HTMLElement | null, update: () => void): void {
  const doc = document as ViewTransitionDocument;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (source === null || !canViewTransition() || reduce) {
    update();
    return;
  }
  const root = document.documentElement;
  const token = ++sharedTransitionToken;
  holdInteractionLock(COVER_FLIGHT_MS + ENTER_REVEAL_MS);
  source.style.setProperty('view-transition-name', PLAYLIST_COVER_NAME);
  root.dataset.vtShared = 'playlist-cover';
  let host: HTMLElement | null = null;
  const transition = doc.startViewTransition?.(() => {
    flushSync(update);
    host = findPlaylistEnterHost(document);
    host?.setAttribute('data-shared-cover-entered', 'true');
    host?.setAttribute('data-cover-settled', 'waiting');
  });
  if (transition === undefined) {
    root.dataset.vtShared = '';
    releaseInteractionLock();
    update();
    return;
  }
  const cleanup = (): void => {
    if (token !== sharedTransitionToken) return;
    source.style.removeProperty('view-transition-name');
    delete root.dataset.vtShared;
    /* 即使回调阶段拿不到节点，落位时也按当前 DOM 再认一次，动画不靠时机碰运气。 */
    host ??= findPlaylistEnterHost(document);
    host?.setAttribute('data-cover-settled', 'true');
    holdInteractionLock(ENTER_REVEAL_MS);
  };
  void transition.finished?.then(cleanup, cleanup);
}

/**
 * 歌单详情退回上一页：在旧页面的详情封面与返回后的原卡片封面之间做反向共享飞行。
 * update 必须同时关闭浮层并切回来源页；找不到原卡片时仍完成普通页面淡出。
 */
export function withPlaylistCoverReturnTransition(
  source: HTMLElement | null,
  playlistId: number | string,
  update: () => void,
): void {
  const doc = document as ViewTransitionDocument;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (source === null || !canViewTransition() || reduce) {
    update();
    return;
  }
  const overlay = source.closest<HTMLElement>(
    '.pi-listoverlay[data-playlist], .pi-listoverlay[data-songs="daily"]',
  );
  if (overlay?.dataset.coverLeaving === 'true') return;
  const root = document.documentElement;
  const token = ++sharedTransitionToken;
  holdInteractionLock(RETURN_RETRACT_MS + COVER_FLIGHT_MS + 80);
  const flyBack = (): void => {
    holdInteractionLock(COVER_FLIGHT_MS + 80);
    source.style.setProperty('view-transition-name', PLAYLIST_COVER_NAME);
    root.dataset.vtShared = 'playlist-cover-return';
    let target: HTMLElement | null = null;
    const transition = doc.startViewTransition?.(() => {
      flushSync(update);
      /* 旧快照已拍完；关闭中的详情还会短暂留存，先摘掉它的临时名字，避免与新卡片同名。 */
      source.style.removeProperty('view-transition-name');
      const closing = document.querySelector<HTMLElement>(
        '.pi-listoverlay[data-playlist], .pi-listoverlay[data-songs="daily"]',
      );
      if (closing !== null) closing.style.display = 'none';
      if (playlistId === 'daily') {
        target = document.querySelector<HTMLElement>(
          '.pi-plcard[data-daily-card] .pi-plcard__cover',
        );
      } else {
        const cards = document.querySelectorAll<HTMLElement>('.pi-plcard[data-playlist-id]');
        for (const card of cards) {
          if (card.dataset.playlistId !== String(playlistId)) continue;
          target = card.querySelector<HTMLElement>('.pi-plcard__cover');
          break;
        }
      }
      target?.style.setProperty('view-transition-name', PLAYLIST_COVER_NAME);
    });
    if (transition === undefined) {
      source.style.removeProperty('view-transition-name');
      delete root.dataset.vtShared;
      releaseInteractionLock();
      update();
      return;
    }
    const cleanup = (): void => {
      if (token !== sharedTransitionToken) return;
      source.style.removeProperty('view-transition-name');
      target?.style.removeProperty('view-transition-name');
      delete root.dataset.vtShared;
      releaseInteractionLock();
    };
    void transition.finished?.then(cleanup, cleanup);
  };
  if (overlay === null) {
    flyBack();
    return;
  }
  overlay.dataset.coverLeaving = 'true';
  window.setTimeout(() => {
    if (token === sharedTransitionToken) flyBack();
  }, RETURN_RETRACT_MS);
}
