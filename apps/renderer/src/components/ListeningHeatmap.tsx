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

  /*
   * 主人报过：账号这一栏「出现时会折一下」。
   *
   * 根因是这块图**加载前后高度不一样**：没拿到数据时只渲染一行提示，拿到了才铺出
   * 26 列 × 7 行的方格 —— 卡片高度会突然长一截；而切分页那一刻卡片正被 FLIP 钉着
   * 旧高度（`overflow: hidden`），于是先看到被裁掉一半的内容，钉子松开再「啪」地展开。
   *
   * 所以没数据时也画**同样尺寸的空格子**（等级 0），只有颜色等信息陆续填进来，
   * 高度从头到尾不变；「还没有记录」写在右上角那行小字里。
   */
  const weekCount = data !== undefined && data.weeks > 0 ? data.weeks : 26;
  const empty = days.length === 0;

  return (
    <div
      className="pi-heatmap"
      data-heatmap="true"
      data-heatmap-weeks={data?.weeks ?? 0}
      data-heatmap-empty={empty ? 'true' : 'false'}
    >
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

      <div className="pi-heatmap__grid" data-heatmap-grid="true">
        {empty
          ? Array.from({ length: weekCount }, (_, columnIndex) => (
              <div className="pi-heatmap__col" key={`empty-${columnIndex}`} aria-hidden="true">
                {Array.from({ length: 7 }, (_, dayIndex) => (
                  <span className="pi-heatmap__cell" data-level={0} key={dayIndex} />
                ))}
              </div>
            ))
          : columns.map((week, columnIndex) => (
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
        <span className="pi-heatmap__hint">
          {empty ? '开始播放后就会按天记账' : '每天听了多久'}
        </span>
      </div>
    </div>
  );
}
