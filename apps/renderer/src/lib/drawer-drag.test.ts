import { describe, expect, it } from 'vitest';
import {
  DRAWER_DISMISS_DISTANCE,
  DRAWER_DISMISS_VELOCITY,
  drawerDragOffset,
  shouldDismissDrawer,
} from './drawer-drag.js';

describe('drawerDragOffset', () => {
  it('向下拖按实际位移跟手，向上拖不跟手', () => {
    expect(drawerDragOffset(100, 180)).toBe(80);
    expect(drawerDragOffset(100, 40)).toBe(0);
    expect(drawerDragOffset(100, 100)).toBe(0);
  });
});

describe('shouldDismissDrawer', () => {
  it('拖过收起距离就收起，不看速度', () => {
    expect(shouldDismissDrawer(DRAWER_DISMISS_DISTANCE, 0)).toBe(true);
    expect(shouldDismissDrawer(DRAWER_DISMISS_DISTANCE + 40, -1)).toBe(true);
  });

  it('拖得不够远但有明确向下轻甩也收起', () => {
    expect(shouldDismissDrawer(24, DRAWER_DISMISS_VELOCITY)).toBe(true);
    expect(shouldDismissDrawer(24, DRAWER_DISMISS_VELOCITY + 0.3)).toBe(true);
  });

  it('短距离慢拖、向上拖或速度方向不对都回弹', () => {
    expect(shouldDismissDrawer(30, 0.1)).toBe(false);
    expect(shouldDismissDrawer(10, 2)).toBe(false);
    expect(shouldDismissDrawer(40, -DRAWER_DISMISS_VELOCITY)).toBe(false);
    expect(shouldDismissDrawer(0, 2)).toBe(false);
    expect(shouldDismissDrawer(Number.NaN, 2)).toBe(false);
  });
});
