/**
 * 听歌时长记账的**纯逻辑**（不 import Electron，单测直接跑）。
 *
 * 主人本轮：「在快捷设置页的账号界面中，头像下面加一个听歌时长的热点图」。
 *
 * 为什么是本地记账、不是接网易云的统计：网易云内嵌 API 里跟「听歌时长」沾边的只有
 * `listen/data/total`（累计总时长）、`listen/data/year/report`（年度足迹）这类**汇总**，
 * 没有「按天」的时间序列 —— 而热点图（图 2 那种方格阵）恰恰需要每一天的数字。
 * 所以这里自己按天记：播放状态在主进程就能拿到（`mediaState` 回报），每 30 秒结一次账。
 *
 * 这份文件只有三件纯事：日期键、按天补齐、热度分级。
 */

/** 一天一条记录：本地日期（`YYYY-MM-DD`）+ 当天听歌秒数。 */
export interface ListeningDay {
  date: string;
  seconds: number;
}

/** 本地日期键（不是 UTC：用户眼里的「今天」就是本地今天）。 */
export function dayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** 本地零点（同一天内所有时刻都归到这一天的桶里）。 */
export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** 本地日期加减天数（用构造函数而不是毫秒加减：夏令时切换的那天不会错位）。 */
export function addLocalDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** 两个本地日期相差几天（把时间归零后算，避免夏令时把 24h 变成 23/25h）。 */
export function daysBetween(from: Date, to: Date): number {
  const start = startOfLocalDay(from).getTime();
  const end = startOfLocalDay(to).getTime();
  return Math.round((end - start) / 86_400_000);
}

/** 那一周周一的日期（周一 = 行首，和 GitHub 那块图一致）。 */
export function mondayOf(date: Date): Date {
  const day = startOfLocalDay(date);
  const weekday = (day.getDay() + 6) % 7; // 周一 0 … 周日 6
  return addLocalDays(day, -weekday);
}

/** 只留最近 `keepDays` 天，返回新对象（老记录不该无限长下去）。 */
export function pruneBuckets(
  buckets: Readonly<Record<string, number>>,
  keepDays: number,
  now: Date,
): Record<string, number> {
  const cutoff = dayKey(addLocalDays(now, -(keepDays - 1)));
  const next: Record<string, number> = {};
  for (const [date, seconds] of Object.entries(buckets)) {
    // 键是 `YYYY-MM-DD`，按字符串比较就是按日期比较。
    if (date >= cutoff && Number.isFinite(seconds) && seconds > 0) next[date] = seconds;
  }
  return next;
}

/**
 * 热度分级：0 = 没听，1~4 = 由浅到深。
 *
 * 按「相对当天最大值」分四档（GitHub 那块图也是这么分的）。全是 0 时全部返回 0。
 */
export function heatLevel(seconds: number, maxSeconds: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(seconds) || seconds <= 0 || maxSeconds <= 0) return 0;
  const ratio = seconds / maxSeconds;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.75) return 3;
  return 4;
}

export interface HeatmapWindow {
  /** 从「N 周前的周一」到今天，按天补齐（缺的那天秒数 = 0）。 */
  days: ListeningDay[];
  /** 窗口内总秒数（不是全部历史）。 */
  totalSeconds: number;
  /** 窗口内单日最大值（给热度分级用）。 */
  maxSeconds: number;
  /** 窗口第一天的日期键（一般是个周一）。 */
  firstDate: string;
  /** 窗口列数（周数）。 */
  weeks: number;
}

/**
 * 把按天记录铺成「最近 N 周」的窗口：从 N 周前的那一周周一开始，到今天为止，逐日补齐。
 *
 * 补齐在这里做（而不是渲染层）的理由：渲染层只负责把 days 按 7 天一组切开画方格，
 * 少一天就会整列错位 —— 这种事放在有单测的这一侧更稳。
 */
export function buildHeatmapWindow(
  buckets: Readonly<Record<string, number>>,
  weeks: number,
  now: Date,
): HeatmapWindow {
  const safeWeeks = Number.isFinite(weeks) && weeks > 0 ? Math.floor(weeks) : 26;
  const today = startOfLocalDay(now);
  const firstMonday = addLocalDays(mondayOf(today), -(safeWeeks - 1) * 7);
  const total = daysBetween(firstMonday, today);
  const days: ListeningDay[] = [];
  let totalSeconds = 0;
  let maxSeconds = 0;
  for (let index = 0; index <= total; index += 1) {
    const date = addLocalDays(firstMonday, index);
    const key = dayKey(date);
    const seconds = Math.max(0, Math.round(buckets[key] ?? 0));
    days.push({ date: key, seconds });
    totalSeconds += seconds;
    if (seconds > maxSeconds) maxSeconds = seconds;
  }
  return {
    days,
    totalSeconds,
    maxSeconds,
    firstDate: dayKey(firstMonday),
    weeks: safeWeeks,
  };
}
