import { describe, expect, it } from 'vitest';
import {
  carouselPositionOf,
  clampCarouselDrag,
  resolveCarouselSwipe,
  settleCarouselPosition,
  wrapCarouselIndex,
} from './artist-carousel';

describe('歌手页轮播导航', () => {
  it('真实页首尾各留克隆位，下一页与上一页都能无缝绕回', () => {
    expect([0, 1].map((index) => carouselPositionOf(index, 2))).toEqual([1, 2]);
    expect(wrapCarouselIndex(-1, 2)).toBe(1);
    expect(wrapCarouselIndex(2, 2)).toBe(0);
    // 从第二页继续向左到克隆首页，再复位到真实首页。
    expect(settleCarouselPosition(3, 2)).toBe(1);
    // 从第一页向右到克隆末页，再复位到真实末页。
    expect(settleCarouselPosition(0, 2)).toBe(2);
    expect(settleCarouselPosition(2, 2)).toBe(2);
    expect(wrapCarouselIndex(4, 0)).toBe(0);
  });

  it('拖拽最多跨一页，异常尺寸不产生位移', () => {
    expect(clampCarouselDrag(-900, 680)).toBe(-680);
    expect(clampCarouselDrag(900, 680)).toBe(680);
    expect(clampCarouselDrag(-120, 680)).toBe(-120);
    expect(clampCarouselDrag(40, 0)).toBe(0);
  });

  it('慢拖看距离，轻甩看速度与方向，折返和单页不翻页', () => {
    expect(resolveCarouselSwipe(-100, 0, 680, 2)).toBe(1);
    expect(resolveCarouselSwipe(100, 0, 680, 2)).toBe(-1);
    expect(resolveCarouselSwipe(-40, 0, 680, 2)).toBe(0);
    expect(resolveCarouselSwipe(-20, -0.6, 680, 2)).toBe(1);
    expect(resolveCarouselSwipe(20, 0.6, 680, 2)).toBe(-1);
    expect(resolveCarouselSwipe(-20, 0.6, 680, 2)).toBe(0);
    expect(resolveCarouselSwipe(-50, 0, 300, 2)).toBe(1);
    expect(resolveCarouselSwipe(-100, 0, 680, 1)).toBe(0);
  });
});
