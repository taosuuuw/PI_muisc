/**
 * 渲染开销档位（用户 2026-10-30 的「降低性能开销」开关）。
 *
 * 为什么用模块级变量而不是 React context：canvas 的初始化和重绘是**命令式**代码
 * （在 effect 与 rAF 回调里），从那里读 React 状态很别扭，而且早期就调用的
 * `devicePixelRatio` 取值点（比如场景初始化）拿不到 hook。这里提供一个同步的“当前档位”，
 * 由 `App` 在设置变化时调用 `setLowPerformanceMode()` 同步。
 */
let lowPerformance = false;

export function setLowPerformanceMode(value: boolean): void {
  lowPerformance = value;
}

export function isLowPerformanceMode(): boolean {
  return lowPerformance;
}

/**
 * 画布像素比。
 *
 * - 低开销：固定 **1x**。DPR 2 意味着同样的 CSS 尺寸要画 4 倍像素，
 *   雨窗/歌词主题/3D 场景这类全屏 canvas 的 GPU 内存与填充率基本全在这上面；
 * - 正常：`min(DPR, 2)`——2x 以上再往上加，肉眼收益很小、代价很大。
 */
export function renderDpr(): number {
  if (lowPerformance) return 1;
  return Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 2);
}
