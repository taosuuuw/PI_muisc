/** 歌手页轮播的纯导航逻辑：无限循环位置、拖拽松手判定与复位。 */

export const ARTIST_CAROUSEL_INTERVAL_MS = 6000;
export const ARTIST_CAROUSEL_DURATION_MS = 420;
/** 横向移动超过这个像素才从点击识别为拖拽，避免手抖吞掉按钮点击。 */
export const CAROUSEL_DRAG_START_PX = 6;
/** 快速轻甩的参考速度（px/ms）；慢拖则必须越过距离阈值。 */
export const CAROUSEL_FLICK_VELOCITY = 0.35;

/** 把任意整数页码绕回 [0, count)；用于无限循环。 */
export function wrapCarouselIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return ((index % count) + count) % count;
}

/** 真实页在轨道里的位置：首尾各放一张克隆页，所以真实页从 1 开始。 */
export function carouselPositionOf(index: number, count: number): number {
  return wrapCarouselIndex(index, count) + 1;
}

/** 滑到克隆页后瞬间复位到对应真实页的位置，视觉上是同一张内容。 */
export function settleCarouselPosition(position: number, count: number): number {
  if (count <= 0) return 1;
  if (position <= 0) return count;
  if (position >= count + 1) return 1;
  return position;
}

/** 拖拽最多横跨一页，避免把两头没有画面的区域拉出来。 */
export function clampCarouselDrag(deltaPx: number, width: number): number {
  if (!Number.isFinite(deltaPx) || !Number.isFinite(width) || width <= 0) return 0;
  return Math.max(-width, Math.min(width, deltaPx));
}

/** 松手方向：+1 下一张（向左），-1 上一张（向右），0 回弹。 */
export function resolveCarouselSwipe(
  deltaPx: number,
  velocity: number,
  width: number,
  count: number,
): -1 | 0 | 1 {
  if (count <= 1 || width <= 0 || !Number.isFinite(deltaPx)) return 0;
  const distanceThreshold = Math.min(96, Math.max(44, width * 0.14));
  if (Math.abs(deltaPx) >= distanceThreshold) return deltaPx < 0 ? 1 : -1;
  if (Number.isFinite(velocity) && Math.abs(velocity) >= CAROUSEL_FLICK_VELOCITY) {
    // 只有手势方向与速度方向一致才算轻甩；快速折返不该触发翻页。
    if (velocity * deltaPx > 0) return velocity < 0 ? 1 : -1;
  }
  return 0;
}
