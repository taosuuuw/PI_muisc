/**
 * 热点图的纯逻辑（不依赖 DOM / store，单测直接跑）。
 *
 * 为什么渲染层还要留一份：`heatLevel` 在主进程那边也有一份（给快照算？不，主进程只给原始秒数）。
 * 渲染层只做两件纯事：把秒数分档（0~4）和把秒数写成人话（「2 小时 13 分」）。
 */

/**
 * 热度分级：0 = 没听，1~4 = 由浅到深，按「相对窗口内单日最大值」分四档（GitHub 那块图同款）。
 * 全零窗口不能除零，直接给 0。
 */
export function heatLevel(seconds: number, maxSeconds: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(seconds) || seconds <= 0 || maxSeconds <= 0) return 0;
  const ratio = seconds / maxSeconds;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

/** 秒数写成人话：`2 小时 13 分` / `13 分` / `不到 1 分钟`。 */
export function formatListenDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 分钟';
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes <= 0) return '不到 1 分钟';
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes} 分钟`;
  if (minutes === 0) return `${hours} 小时`;
  return `${hours} 小时 ${minutes} 分`;
}
