import type { QueueState } from '@pi/player-core';

/**
 * 预览队列里的下一首 id（不改状态）。
 *
 * 语义与 `advance` 对齐，四种模式各有说法：
 * - `order`：`ids[(index + 1) % count]`，到尾回头（列表循环）；
 * - `shuffle`：随机排列里的下一个游标。排列没建全（`shuffleOrder.length !== count`）
 *   就返回 `null`——那说明下一个是谁还没定，宁可不显示，也别预告错人；
 * - `repeat-one`：自动播完还是这一首，「下一首」根本不存在，返回 `null`；
 * - `sequence`（顺序播放）：最后一首后面没有下一首了，返回 `null`，与 `advance()`
 *   走到末尾就停的行为一致。
 *
 * 从 `components/UpNextCard.tsx` 挪到这里：播放状态机也要用它（提前预取下一首的
 * 歌词 / 档案），而状态机不该 import 一个 React 组件。
 */
export function peekNextId(queue: QueueState): number | null {
  const count = queue.ids.length;
  if (count === 0 || queue.index < 0) return null;
  if (queue.mode === 'repeat-one') return null;
  if (queue.mode === 'sequence' && queue.index >= count - 1) return null;
  if (queue.mode === 'shuffle') {
    if (queue.shuffleOrder.length !== count) return null;
    const cursor = (queue.shuffleCursor + 1) % count;
    return queue.shuffleOrder[cursor] ?? null;
  }
  return queue.ids[(queue.index + 1) % count] ?? null;
}
