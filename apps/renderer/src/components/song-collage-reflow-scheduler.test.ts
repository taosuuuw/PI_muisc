import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CollageInstance } from './song-collage-geometry';
import {
  animateCollageReflow,
  COLLAGE_REFLOW_EASE,
  COLLAGE_REFLOW_ID,
  COLLAGE_REFLOW_MS,
  stopCollageReflow,
} from './song-collage-reflow';

class FakeAnimation {
  currentTime = 0;
  paused = false;
  canceled = false;
  effect = { getComputedTiming: () => ({ progress: this.currentTime / COLLAGE_REFLOW_MS }) };
  pause(): void {
    this.paused = true;
  }
  cancel(): void {
    this.canceled = true;
  }
}

function itemAt(
  key: string,
  rect: { x: number; y: number; width: number; height: number },
): CollageInstance {
  return {
    key,
    ref: { blockCol: 0, blockRow: 0, slotIndex: 0 },
    queueIndex: 0,
    ...rect,
    expanded: false,
    reflowed: true,
    delay: 0,
  };
}

function fixture() {
  const animations: FakeAnimation[] = [];
  const calls: Array<{ frames: Keyframe[]; options: KeyframeAnimationOptions }> = [];
  const element = {
    animate: vi.fn((frames: Keyframe[], options: KeyframeAnimationOptions) => {
      calls.push({ frames, options });
      const a = new FakeAnimation();
      animations.push(a);
      return a;
    }),
  };
  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++nextId, cb);
    return nextId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const world = { querySelector: () => element } as unknown as HTMLElement;
  const pump = (now: number): void => {
    const callback = [...frames.values()][0];
    frames.clear();
    callback?.(now);
  };
  return { animations, calls, element, frames, pump, world };
}

afterEach(() => {
  stopCollageReflow();
  vi.unstubAllGlobals();
});

describe('拼贴换格补间的时间轴', () => {
  it('首帧停在起点，由统一时钟按镜头时长推进并在结束时释放', () => {
    const { animations, calls, frames, pump, world } = fixture();
    const from = { x: 100, y: 80, width: 200, height: 200 };
    const to = { x: 300, y: 180, width: 400, height: 300 };
    animateCollageReflow(world, [itemAt('a', to)], new Map([['a', from]]), null);
    const [animation] = animations;
    expect(COLLAGE_REFLOW_EASE).toBe('cubic-bezier(0.33, 1, 0.68, 1)');
    expect(calls[0]?.options).toMatchObject({
      duration: COLLAGE_REFLOW_MS,
      easing: COLLAGE_REFLOW_EASE,
      id: COLLAGE_REFLOW_ID,
      fill: 'both',
    });
    expect(animation?.paused).toBe(true);
    expect(animation?.currentTime).toBe(0);
    expect(frames.size).toBe(1);
    pump(1000);
    expect(animation?.currentTime).toBe(0);
    pump(1330);
    expect(animation?.currentTime).toBe(330);
    expect(animation?.canceled).toBe(false);
    pump(1460);
    expect(animation?.canceled).toBe(true);
    expect(frames.size).toBe(0);
  });
  it('终点未变时保留正在跑的补间，不重新创建', () => {
    const { animations, element, pump, world } = fixture();
    const from = { x: 100, y: 80, width: 200, height: 200 };
    const to = { x: 300, y: 180, width: 400, height: 300 };
    animateCollageReflow(world, [itemAt('a', to)], new Map([['a', from]]), null);
    pump(1000);
    pump(1230);
    animateCollageReflow(world, [itemAt('a', to)], new Map([['a', to]]), null);
    expect(animations).toHaveLength(1);
    expect(animations[0]?.canceled).toBe(false);
    expect(animations[0]?.currentTime).toBe(230);
    expect(element.animate).toHaveBeenCalledTimes(1);
  });
});
