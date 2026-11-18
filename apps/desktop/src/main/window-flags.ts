/**
 * 窗口的「启动期能力」标记（2026-11-11）。
 *
 * 有些窗口属性只能在创建那一刻决定，运行中改不了 —— 桌面透明要的 `transparent: true`
 * 就是其中之一。所以「这一次启动的窗口到底透不透明」得记在这里，给两处用：
 * - `createWindow()` 按它决定怎么建窗口；
 * - `app:info` 把它如实报给渲染层（渲染层据此决定要不要真的把页面背景让开，
 *   否则设置打开、窗口却还是老的，页面就会透出一块白底）。
 *
 * 单独一个模块而不是挂在 `index.ts` 上：`ipc.ts` 要读它，而 `index.ts` 又要 import
 * `ipc.ts`，直接互相 import 会成环。
 */

let desktopTransparentWindow = false;

/** 这一次启动的窗口是不是用 `transparent: true` 创建的。 */
export function windowIsDesktopTransparent(): boolean {
  return desktopTransparentWindow;
}

export function setWindowDesktopTransparent(value: boolean): void {
  desktopTransparentWindow = value;
}
