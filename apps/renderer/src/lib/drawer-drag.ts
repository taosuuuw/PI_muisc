/**
 * 评论抽屉向下拖拽收起的纯计算。
 *
 * 跟手距离只取向下部分（向上拖回弹到 0）；松手时拖过足够距离，或者已经拖了一小段且
 * 带有明确向下速度，就收起。阈值写成常量，测试和组件共用同一套口径。
 */
export const DRAWER_DISMISS_DISTANCE = 72;
export const DRAWER_DISMISS_VELOCITY = 0.45;
export const DRAWER_FLICK_MIN_DISTANCE = 20;
export const DRAWER_DISMISS_MS = 220;

export function drawerDragOffset(startY: number, clientY: number): number {
  return Math.max(0, clientY - startY);
}

export function shouldDismissDrawer(distance: number, velocity: number): boolean {
  if (!Number.isFinite(distance) || distance <= 0) return false;
  if (distance >= DRAWER_DISMISS_DISTANCE) return true;
  return distance >= DRAWER_FLICK_MIN_DISTANCE && velocity >= DRAWER_DISMISS_VELOCITY;
}
