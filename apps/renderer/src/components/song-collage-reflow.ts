/**
 * 拼贴换格补间（FLIP）：DOM 直接落到最终布局，动画只改合成友好的 transform。
 * 旧实现过渡 left/top/width/height，会让整块邻居每帧重排；这里把「从上一帧的矩形到新矩形」
 * 折成一次 translate + scale，结束后交还原生布局。
 */
import { COLLAGE_FOLLOW_MS, type CollageInstance } from './song-collage-geometry';

export type CollageLayoutRect = Pick<CollageInstance, 'x' | 'y' | 'width' | 'height'>;

export const COLLAGE_REFLOW_MS = COLLAGE_FOLLOW_MS;
/** 与镜头同一条 easeOutCubic 曲线：同时起步、同时减速、同时落位。 */
export const COLLAGE_REFLOW_EASE = 'cubic-bezier(0.33, 1, 0.68, 1)';
export const COLLAGE_REFLOW_ID = 'pi-collage-reflow';
const BASE_TRANSFORM = 'translate(-50%, -50%)';
const EPSILON = 0.05;
type ReflowRun = {
  animation: Animation;
  startedAt: number | null;
  before: CollageLayoutRect;
  after: CollageLayoutRect;
};
/** 正在补间的卡由本模块统一按帧推进；结束后立即移出，不长期持有节点。 */
const runningReflow = new Map<HTMLElement, ReflowRun>();
let reflowFrame = 0;

/** 返回从旧矩形到新矩形的起始 transform；没有变化返回 null。 */
export function collageReflowTransform(
  before: CollageLayoutRect,
  after: CollageLayoutRect,
): string | null {
  const dx = before.x - after.x;
  const dy = before.y - after.y;
  const sx = before.width / after.width;
  const sy = before.height / after.height;
  if (
    Math.abs(dx) < EPSILON &&
    Math.abs(dy) < EPSILON &&
    Math.abs(sx - 1) < 0.0001 &&
    Math.abs(sy - 1) < 0.0001
  )
    return null;
  return `${BASE_TRANSFORM} translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
}

export function snapshotCollageLayout(
  items: readonly CollageInstance[],
): Map<string, CollageLayoutRect> {
  const next = new Map<string, CollageLayoutRect>();
  for (const item of items)
    next.set(item.key, { x: item.x, y: item.y, width: item.width, height: item.height });
  return next;
}

/** 正在半路的卡被再次点击时，从它此刻的矩形继续，而不是跳回上一轮终点。 */
function reflowRectDuring(run: ReflowRun): CollageLayoutRect {
  const raw = run.animation.effect?.getComputedTiming().progress;
  const progress = typeof raw === 'number' ? raw : 0;
  const mix = (from: number, to: number): number => from + (to - from) * progress;
  const { before, after } = run;
  return {
    x: mix(before.x, after.x),
    y: mix(before.y, after.y),
    width: mix(before.width, after.width),
    height: mix(before.height, after.height),
  };
}

function advanceReflow(now: number): void {
  reflowFrame = 0;
  for (const [el, run] of runningReflow) {
    if (run.startedAt === null) run.startedAt = now;
    const elapsed = Math.max(0, now - run.startedAt);
    if (elapsed >= COLLAGE_REFLOW_MS) {
      run.animation.cancel();
      runningReflow.delete(el);
    } else {
      run.animation.currentTime = elapsed;
    }
  }
  if (runningReflow.size > 0) reflowFrame = requestAnimationFrame(advanceReflow);
}

/** 拼贴卸载时停掉尚未播完的补间，别让旧卡片的动画帧继续跑。 */
export function stopCollageReflow(): void {
  if (reflowFrame !== 0 && typeof cancelAnimationFrame === 'function')
    cancelAnimationFrame(reflowFrame);
  reflowFrame = 0;
  for (const run of runningReflow.values()) run.animation.cancel();
  runningReflow.clear();
}

/** 对每个换位的卡片播一次 GPU 补间；正在退场铺满的卡片不参与，已有补间先取消避免叠加。 */
export function animateCollageReflow(
  world: HTMLElement,
  items: readonly CollageInstance[],
  previous: ReadonlyMap<string, CollageLayoutRect>,
  exitingKey: string | null,
): void {
  for (const item of items) {
    const el = world.querySelector<HTMLElement>(`[data-collage-cell="${item.key}"]`);
    if (el === null || typeof el.animate !== 'function') continue;
    const running = runningReflow.get(el);
    const prior = previous.get(item.key);
    if (item.key === exitingKey || prior === undefined) {
      running?.animation.cancel();
      runningReflow.delete(el);
      continue;
    }
    // 终点没变（例如镜头一到就提交最终相机位）：让正在跑的补间继续，不要重启动。
    if (collageReflowTransform(prior, item) === null) continue;
    const before = running === undefined ? prior : reflowRectDuring(running);
    const from = collageReflowTransform(before, item);
    running?.animation.cancel();
    runningReflow.delete(el);
    if (from === null) continue;
    const animation = el.animate([{ transform: from }, { transform: BASE_TRANSFORM }], {
      duration: COLLAGE_REFLOW_MS,
      easing: COLLAGE_REFLOW_EASE,
      id: COLLAGE_REFLOW_ID,
      fill: 'both',
    });
    animation.pause();
    animation.currentTime = 0;
    runningReflow.set(el, { animation, startedAt: null, before, after: { ...item } });
  }
  if (runningReflow.size > 0 && reflowFrame === 0)
    reflowFrame = requestAnimationFrame(advanceReflow);
}
