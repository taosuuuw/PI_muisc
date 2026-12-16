import { describe, expect, it } from 'vitest';
import { collageReflowTransform } from './song-collage-reflow';

function numbersOf(transform: string | null): number[] {
  expect(transform).not.toBeNull();
  expect(transform).toMatch(/^translate\(-50%, -50%\) translate\(/);
  const pattern = /translate\((-?[\d.e-]+)px, (-?[\d.e-]+)px\) scale\(([\d.e-]+), ([\d.e-]+)\)$/;
  const match = pattern.exec(transform as string);
  expect(match).not.toBeNull();
  return (match as RegExpExecArray).slice(1).map(Number);
}

describe('拼贴换格 FLIP：只补间 transform', () => {
  it('矩形没变不产生动画', () => {
    const rect = { x: 100, y: 80, width: 264, height: 201 };
    expect(collageReflowTransform(rect, { ...rect })).toBeNull();
    expect(collageReflowTransform(rect, { ...rect, x: 100.01 })).toBeNull();
  });

  it('普通格长成放大格：从旧中心和小尺寸 translate + scale 到最终布局', () => {
    const before = { x: 120, y: 90, width: 264, height: 201 };
    const after = { x: 360, y: 280, width: 808, height: 808 };
    const [dx, dy, sx, sy] = numbersOf(collageReflowTransform(before, after));
    expect(dx).toBe(-240);
    expect(dy).toBe(-190);
    expect(sx).toBeCloseTo(264 / 808, 6);
    expect(sy).toBeCloseTo(201 / 808, 6);
  });

  it('旧放大格缩回邻居位：同样只返回合成变换', () => {
    const before = { x: 400, y: 300, width: 808, height: 808 };
    const after = { x: 250, y: 170, width: 264, height: 201 };
    const [dx, dy, sx, sy] = numbersOf(collageReflowTransform(before, after));
    expect(dx).toBe(150);
    expect(dy).toBe(130);
    expect(sx).toBeCloseTo(808 / 264, 6);
    expect(sy).toBeCloseTo(808 / 201, 6);
  });
});
