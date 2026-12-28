/**
 * 「关注歌手」星系的纯几何：平面布点、视角中心平移与径向近大远小（不碰 DOM / React）。
 *
 * 所有歌手都铺在同一张平铺的 2D 平面上（单位：设计像素）：第 0 位在原点，其余按同心圈错开。
 * 拖拽空白处只移动「视角中心」（focus），歌手在平面上的坐标不动；
 * 离视角中心越近，头像按同一套深度曲线放大，越远越小；靠舞台边缘自然淡出。
 */
export type Vec2 = readonly [number, number];

export const FLAT_STAGE_WIDTH = 760;
export const FLAT_STAGE_HEIGHT = 680;
export const FLAT_CENTER_X = 380;
export const FLAT_CENTER_Y = 340;
/** 视角中心处（最近）的头像直径。 */
export const FLAT_FRONT_DIAMETER = 196;
/** 远近曲线的有效半径：到中心这么远时缩到最小。 */
export const FLAT_FOCUS_RANGE = 1300;
const MIN_SIZE_FACTOR = 0.13;
const DEPTH_POWER = 5.5;

interface FlatRing {
  radius: number;
  capacity: number;
}

/**
 * 平面上的同心圈：半径与容量按「任意一位转到视角中心时都不和邻居打架」来排。
 * 相邻点最小间距约 167～175 设计像素，36 位为 6 + 12 + 17；外圈在画面外，拖到外圈头像时再显露。
 */
const FLAT_RINGS: readonly FlatRing[] = [
  { radius: 175, capacity: 6 },
  { radius: 320, capacity: 12 },
  { radius: 490, capacity: 18 },
  { radius: 660, capacity: 24 },
  { radius: 830, capacity: 30 },
  { radius: 1000, capacity: 36 },
];

export function flatPlanePoints(count: number): Vec2[] {
  if (count <= 0) return [];
  const points: Vec2[] = [[0, 0]];
  let remaining = count - 1;
  let ringIndex = 0;
  while (remaining > 0) {
    const preset = FLAT_RINGS[ringIndex];
    const radius = preset?.radius ?? 1000 + (ringIndex - FLAT_RINGS.length + 1) * 170;
    const capacity = preset?.capacity ?? 42;
    const take = Math.min(remaining, capacity);
    // 奇数圈错开半格，平铺出来像错落的小岛而不是整齐的靶心。
    const phase = -Math.PI / 2 + (ringIndex % 2 === 1 ? Math.PI / take : 0);
    for (let i = 0; i < take; i += 1) {
      const angle = phase + (i * Math.PI * 2) / take;
      points.push([scaleCoordinate(radius, Math.cos(angle)), scaleCoordinate(radius, Math.sin(angle))]);
    }
    remaining -= take;
    ringIndex += 1;
  }
  return points;
}

function scaleCoordinate(radius: number, unit: number): number {
  return Math.round(radius * unit * 100) / 100;
}

/** 拖拽产生的视角中心移动（平面 1:1 跟手）：手指往右，平面内容往右，视角中心往左。 */
export function panFocus(start: Vec2, deltaX: number, deltaY: number): Vec2 {
  return [start[0] - deltaX, start[1] - deltaY];
}

export interface FlatProjection {
  index: number;
  /** 舞台设计坐标里的圆心与直径。 */
  x: number;
  y: number;
  /** 到视角中心的平面距离。 */
  distance: number;
  diameter: number;
  opacity: number;
  visible: boolean;
}

export function projectFlatPoint(index: number, point: Vec2, focus: Vec2): FlatProjection {
  const dx = point[0] - focus[0];
  const dy = point[1] - focus[1];
  const distance = Math.hypot(dx, dy);
  const x = FLAT_CENTER_X + dx;
  const y = FLAT_CENTER_Y + dy;
  const nearness = Math.max(0, 1 - distance / FLAT_FOCUS_RANGE);
  const sizeFactor = MIN_SIZE_FACTOR + (1 - MIN_SIZE_FACTOR) * Math.pow(nearness, DEPTH_POWER);
  const diameter = FLAT_FRONT_DIAMETER * sizeFactor;
  // 只按「是否越过舞台边界」淡出，平面内部不再做球面遮挡/背面隐藏。
  const half = diameter / 2;
  const inset = Math.min(x, FLAT_STAGE_WIDTH - x, y, FLAT_STAGE_HEIGHT - y);
  const overflow = Math.max(0, half - inset);
  const opacity = Math.min(1, Math.max(0, 1 - overflow / Math.max(1, half * 0.9)));
  return { index, x, y, distance, diameter, opacity, visible: opacity >= 0.2 };
}

export function projectArtists(points: readonly Vec2[], focus: Vec2): FlatProjection[] {
  return points.map((point, index) => projectFlatPoint(index, point, focus));
}

/** 当前离视角中心最近的那位。 */
export function nearestArtistIndex(projections: readonly FlatProjection[]): number {
  let best = -1;
  let bestDistance = Infinity;
  for (const projection of projections) {
    if (projection.distance < bestDistance) {
      bestDistance = projection.distance;
      best = projection.index;
    }
  }
  return best;
}

/** 松手吸附：视角中心平滑移到离当前中心最近的那位歌手所在的平面坐标。 */
export function nearestFocusTarget(
  points: readonly Vec2[],
  focus: Vec2,
): { index: number; focus: Vec2 } {
  const projections = projectArtists(points, focus);
  const index = nearestArtistIndex(projections);
  if (index < 0) return { index, focus };
  return { index, focus: points[index]! };
}