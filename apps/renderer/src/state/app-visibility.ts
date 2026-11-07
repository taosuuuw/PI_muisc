/**
 * 窗口是否真的露在屏幕上（主进程推）。
 *
 * 为什么不用 `document.visibilityState`：Electron 的 `BrowserWindow.hide()`（收进托盘）
 * **不会**把它置成 'hidden' —— 页面依旧认为自己是可见的。于是所有「靠 visibilityState
 * 判后台」的组件（雨窗、沉浸背景、莱茵 3D）在托盘里照常跑定时器、照常烧 GPU。
 *
 * 主进程在 hide / show / minimize / restore 时推 `EVT.windowVisibility`，这里存一份，
 * 重活的组件订阅它就能真停。
 */
import { create } from 'zustand';

interface AppVisibilityState {
  /** 窗口露在屏幕上没有（默认 true：主进程还没推过来时先按可见处理）。 */
  visible: boolean;
  setVisible: (visible: boolean) => void;
}

export const useAppVisibility = create<AppVisibilityState>((set) => ({
  visible: true,
  setVisible: (visible) => set({ visible: visible === true }),
}));

/** 现在该不该画：窗口被藏起来（托盘 / 最小化）就是 false。 */
export function appVisible(): boolean {
  return useAppVisibility.getState().visible;
}
