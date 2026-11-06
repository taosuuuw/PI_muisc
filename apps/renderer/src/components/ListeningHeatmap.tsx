import { type ReactNode } from 'react';
import type { ListeningDay } from '@pi/ipc';
import { formatListenDuration, heatLevel } from '../lib/heatmap';
import { useListeningStats } from '../lib/queries';

/**
 * 听歌时长热点图（主人本轮：「在快捷设置页的账号界面中，头像下面加一个听歌时长的热点图」）。
 *
 * 形状照图 2：一列一周、一行一天（周一在上），每一格是那天听了多久，颜色由浅到深四档。
 * 数据来自主进程的本地记账（`apps/desktop/src/main/listening-stats.ts`）——
 * 网易云只有「累计总时长 / 年度足迹」这类汇总，没有按天的序列，画不出这张图。
 *
 * 只画最近 26 周（半年）：快捷设置卡内宽约 348px，26 列 × 12px 刚好铺满、格子也还看得清；
 * 想放一整年会细到 5px，反而看不清。
 */
export function ListeningHeatmap({ enabled }: { enabled: boolean }): ReactNode {
  const stats = useListeningStats(enabled);
  const data = stats.data;
  const days: readonly ListeningDay[] = data?.days ?? [];
  const maxSeconds = data?.maxSeconds ?? 0;

  // days 从某个周一开始、逐日连续，所以按 7 个一组切开就是一周一列。
  const columns: ListeningDay[][] = [];
  for (let index = 0; index < days.length; index += 7) {
    columns.push(days.slice(index, index + 7));
  }

  return (
    <div className="pi-heatmap" data-heatmap="true" data-heatmap-weeks={data?.weeks ?? 0}>
      <div className="pi-heatmap__head">
        <span className="pi-quick-head__label">听歌时长</span>
        <span className="pi-heatmap__total" data-heatmap-total={data?.totalSeconds ?? 0}>
          {data === undefined
            ? '正在读取…'
            : data.totalSeconds > 0
              ? `近半年 ${formatListenDuration(data.totalSeconds)}`
              : '近半年还没有记录'}
        </span>
      </div>

      {days.length === 0 ? (
        <p className="pi-heatmap__hint">还没有数据：开始播放后就会按天记账。</p>
      ) : (
        <>
          <div className="pi-heatmap__grid" data-heatmap-grid="true">
            {columns.map((week, columnIndex) => (
              <div className="pi-heatmap__col" key={week[0]?.date ?? columnIndex}>
                {week.map((day) => {
                  const level = heatLevel(day.seconds, maxSeconds);
                  return (
                    <span
                      key={day.date}
                      className="pi-heatmap__cell"
                      data-heatmap-cell={day.date}
                      data-level={level}
                      title={
                        day.seconds > 0
                          ? `${day.date} · ${formatListenDuration(day.seconds)}`
                          : `${day.date} · 没有听歌`
                      }
                    />
                  );
                })}
              </div>
            ))}
          </div>
          <div className="pi-heatmap__legend" aria-hidden="true">
            <span className="pi-heatmap__legend-label">少</span>
            {[1, 2, 3, 4].map((level) => (
              <span key={level} className="pi-heatmap__cell" data-level={level} />
            ))}
            <span className="pi-heatmap__legend-label">多</span>
            <span className="pi-heatmap__hint">每天听了多久</span>
          </div>
        </>
      )}
    </div>
  );
}
