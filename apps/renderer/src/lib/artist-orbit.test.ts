import { describe, expect, it } from 'vitest';
import {
  FLAT_CENTER_X,
  FLAT_CENTER_Y,
  FLAT_FRONT_DIAMETER,
  FLAT_STAGE_HEIGHT,
  FLAT_STAGE_WIDTH,
  flatPlanePoints,
  nearestArtistIndex,
  nearestFocusTarget,
  panFocus,
  projectArtists,
  projectFlatPoint,
  type Vec2,
} from './artist-orbit';

describe('平面布点：所有歌手铺在同一张平面上', () => {
  it('36 位都在平面内，第 0 位在视角原点；初始只看得到中心附近一圈半，并不重叠', () => {
    const points = flatPlanePoints(36);
    expect(points).toHaveLength(36);
    expect(points[0]).toEqual([0, 0]);
    const projections = projectArtists(points, [0, 0]);
    const visible = projections.filter((p) => p.visible);
    expect(visible.length).toBeGreaterThan(10);
    expect(visible.length).toBeLessThan(36);
    expect(visible[0]!.opacity).toBe(1);
    for (const p of visible) {
      expect(p.x - p.diameter / 2).toBeGreaterThanOrEqual(-0.5);
      expect(p.x + p.diameter / 2).toBeLessThanOrEqual(FLAT_STAGE_WIDTH + 0.5);
      expect(p.y - p.diameter / 2).toBeGreaterThanOrEqual(-0.5);
      expect(p.y + p.diameter / 2).toBeLessThanOrEqual(FLAT_STAGE_HEIGHT + 0.5);
    }
    for (let i = 0; i < visible.length; i += 1) {
      for (let j = i + 1; j < visible.length; j += 1) {
        const a = visible[i]!;
        const b = visible[j]!;
        expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual((a.diameter + b.diameter) / 2 - 0.15);
      }
    }
  });

  it('不管视角中心对准哪一位，它都最大且与身边可见的邻居互不重叠', () => {
    const points = flatPlanePoints(36);
    for (let index = 0; index < points.length; index += 1) {
      const settled = projectArtists(points, points[index]!);
      const hero = settled[index]!;
      expect(hero.x).toBeCloseTo(FLAT_CENTER_X, 6);
      expect(hero.y).toBeCloseTo(FLAT_CENTER_Y, 6);
      expect(hero.diameter).toBeCloseTo(FLAT_FRONT_DIAMETER, 6);
      const visible = settled.filter((p) => p.visible);
      for (const other of visible) {
        if (other.index !== index) expect(other.diameter).toBeLessThan(hero.diameter);
      }
      for (let i = 0; i < visible.length; i += 1) {
        for (let j = i + 1; j < visible.length; j += 1) {
          const a = visible[i]!;
          const b = visible[j]!;
          expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual((a.diameter + b.diameter) / 2 - 0.15);
        }
      }
    }
  });

  it('不同人数也能生成有限个平面坐标', () => {
    for (const count of [0, 1, 6, 12, 24, 36, 60]) {
      const points = flatPlanePoints(count);
      expect(points).toHaveLength(count);
      for (const point of points) {
        expect(Number.isFinite(point[0])).toBe(true);
        expect(Number.isFinite(point[1])).toBe(true);
      }
    }
  });
});

describe('平面远近透视：越靠近视角中心越大', () => {
  it('中心头像最大且落在舞台中心，离得越远越小', () => {
    const center = projectFlatPoint(0, [0, 0], [0, 0]);
    expect(center.x).toBeCloseTo(FLAT_CENTER_X, 6);
    expect(center.y).toBeCloseTo(FLAT_CENTER_Y, 6);
    expect(center.diameter).toBeCloseTo(FLAT_FRONT_DIAMETER, 6);
    expect(center.distance).toBe(0);
    const near = projectFlatPoint(1, [175, 0], [0, 0]);
    const mid = projectFlatPoint(2, [330, 0], [0, 0]);
    const far = projectFlatPoint(3, [490, 0], [0, 0]);
    expect(near.x).toBeCloseTo(FLAT_CENTER_X + 175, 6);
    expect(near.diameter).toBeLessThan(center.diameter);
    expect(mid.diameter).toBeLessThan(near.diameter);
    expect(far.diameter).toBeLessThan(mid.diameter);
    expect(far.diameter).toBeGreaterThan(25);
  });

  it('平移视角中心后所有头像按同一平面位移，原中心变小、新中心变大', () => {
    const points = flatPlanePoints(36);
    const targetIndex = 7;
    const target = points[targetIndex]!;
    const before = projectArtists(points, [0, 0]);
    const after = projectArtists(points, target);
    expect(after[targetIndex]!.x).toBeCloseTo(FLAT_CENTER_X, 6);
    expect(after[targetIndex]!.y).toBeCloseTo(FLAT_CENTER_Y, 6);
    expect(after[targetIndex]!.diameter).toBeCloseTo(FLAT_FRONT_DIAMETER, 6);
    expect(after[0]!.diameter).toBeLessThan(before[0]!.diameter);
    expect(nearestArtistIndex(after)).toBe(targetIndex);
  });

  it('手指往右拖，内容往右、视角中心往左；往下拖同理', () => {
    const focus = panFocus([10, 20], 40, -30);
    expect(focus).toEqual([-30, 50]);
    const moved = projectFlatPoint(0, [0, 0], focus);
    expect(moved.x).toBeCloseTo(FLAT_CENTER_X + 30, 6);
    expect(moved.y).toBeCloseTo(FLAT_CENTER_Y - 50, 6);
  });

  it('超出舞台的头像淡出，不把界面撑破', () => {
    const off = projectFlatPoint(0, [0, 0], [900, 0]);
    expect(off.visible).toBe(false);
    expect(off.opacity).toBe(0);
  });
});

describe('松手吸附到最近头像', () => {
  it('把视角中心对到最近那位歌手的平面坐标，误差为零且它成为最大头像', () => {
    const points = flatPlanePoints(36);
    let focus: Vec2 = [120, 70];
    const target = nearestFocusTarget(points, focus);
    expect(target.index).toBeGreaterThanOrEqual(0);
    expect(target.focus).toEqual(points[target.index]);
    focus = target.focus;
    const settled = projectArtists(points, focus);
    const hero = settled[target.index]!;
    expect(hero.x).toBeCloseTo(FLAT_CENTER_X, 6);
    expect(hero.y).toBeCloseTo(FLAT_CENTER_Y, 6);
    expect(hero.diameter).toBeCloseTo(FLAT_FRONT_DIAMETER, 6);
    expect(nearestArtistIndex(settled)).toBe(target.index);
    for (const other of settled) {
      if (other.index !== target.index) expect(other.diameter).toBeLessThan(hero.diameter);
    }
  });
});