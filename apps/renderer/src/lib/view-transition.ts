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
              | (AnimationEffect & { pseudoElement?: string | null })
              | null;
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
