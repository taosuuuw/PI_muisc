import { describe, expect, it } from 'vitest';
import { dominantColorFromPixels } from './artist-palette';

function pixels(
  colors: readonly (readonly [number, number, number, number?])[],
): Uint8ClampedArray {
  return Uint8ClampedArray.from(colors.flatMap(([r, g, b, a = 255]) => [r, g, b, a]));
}

describe('歌手头像环境色', () => {
  it('没有不透明像素时返回 null，供页面沿用原有玻璃材质', () => {
    expect(dominantColorFromPixels(new Uint8ClampedArray())).toBeNull();
    expect(dominantColorFromPixels(pixels([[251, 239, 225, 0]]))).toBeNull();
  });

  it('按面积取底色：少量鲜艳发色不会抢走大块米白背景', () => {
    const data = pixels([
      [251, 239, 225],
      [251, 239, 225],
      [250, 238, 224],
      [216, 129, 119],
      [216, 129, 119],
      [120, 160, 210],
    ]);
    expect(dominantColorFromPixels(data)).toBe('#fbefe1');
  });

  it('中性纯白大底不直接做环境色，改用收低亮度的全图平均色', () => {
    const data = pixels([
      ...Array.from({ length: 8 }, () => [250, 250, 250] as const),
      [100, 150, 150],
      [100, 150, 150],
    ]);
    expect(dominantColorFromPixels(data)).toBe('#b6bebe');
  });
});
