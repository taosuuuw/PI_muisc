/**
 * 听歌时长记账（主人本轮：「在快捷设置页的账号界面中，头像下面加一个听歌时长的热点图」）。
 *
 * 为什么自己记、不接网易云：内嵌 API 里跟听歌时长有关的只有
 * `listen/data/total`（累计总时长）和 `listen/data/year/report`（年度足迹）这类**汇总**，
 * 没有「按天」的时间序列；热点图恰恰要每天的数字。所以主进程自己按本地日期结账。
 *
 * 记账在**主进程**做（不在渲染层）：窗口收进托盘、播放页铺到桌面上、渲染层崩溃重载，
 * 这些时候播放都还在继续，账不能断。结账周期与上限见 `index.ts` 的 `startListeningMeter()`。
 *
 * 存的是 `<domain>.<name>` 里的 `stats.listening`（`packages/store` 的 JSON 驱动），
 * 形态是 `{ 'YYYY-MM-DD': 秒数 }`，只留最近 400 天。
 */
import type { StorageDriver } from '@pi/store';
import {
  buildHeatmapWindow,
  dayKey,
  pruneBuckets,
  type HeatmapWindow,
} from './listening-stats-pure.js';

/** 存储键（域 `stats` → userData 里的 stats.json）。 */
const STORAGE_KEY = 'stats.listening';

/** 保留多少天：一年多，够画一整年热点图，又不至于让文件无限长。 */
const KEEP_DAYS = 400;

/** 两次落盘至少隔这么久：每 30 秒记一次账，但不必每次都写文件。 */
const WRITE_INTERVAL_MS = 60_000;

export class ListeningStats {
  private buckets: Record<string, number> = {};
  private loaded = false;
  private dirty = false;
  private lastWrite = 0;

  constructor(
    private readonly store: StorageDriver,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 读一次盘（只读一次；之后都在内存里改）。读失败就当没有历史，绝不阻断播放。 */
  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const stored = await this.store.get<Record<string, number>>(STORAGE_KEY);
      if (stored !== null && typeof stored === 'object') {
        const sanitized: Record<string, number> = {};
        for (const [date, seconds] of Object.entries(stored)) {
          if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0) {
            sanitized[date] = seconds;
          }
        }
        this.buckets = sanitized;
      }
    } catch (error) {
      console.warn('[pi/listening] 读取听歌时长失败（当作没有历史）：', error);
    }
  }

  /** 记一笔（秒）。同时顺带把过老的日子剪掉，并最多每分钟落一次盘。 */
  async record(seconds: number): Promise<void> {
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    await this.ensureLoaded();
    const key = dayKey(this.now());
    this.buckets[key] = (this.buckets[key] ?? 0) + seconds;
    this.buckets = pruneBuckets(this.buckets, KEEP_DAYS, this.now());
    this.dirty = true;
    if (Date.now() - this.lastWrite >= WRITE_INTERVAL_MS) await this.flush();
  }

  /** 立即落盘（退出前调用）。写失败就留着 dirty，下次再写。 */
  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    this.lastWrite = Date.now();
    try {
      await this.store.set(STORAGE_KEY, this.buckets);
    } catch (error) {
      this.dirty = true;
      console.warn('[pi/listening] 写入听歌时长失败（下次再试）：', error);
    }
  }

  /** 给渲染层的快照：最近 N 周、按天补齐、带窗口内的总计与单日峰值。 */
  async snapshot(weeks = 26): Promise<HeatmapWindow> {
    await this.ensureLoaded();
    return buildHeatmapWindow(this.buckets, weeks, this.now());
  }
}
