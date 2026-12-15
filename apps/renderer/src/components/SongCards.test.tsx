import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { liveCardFrame, SongCards, type SongCardModel } from './SongCards';

vi.mock('../lib/drag-snap', () => ({ useViewport: () => ({ width: 1479, height: 965 }) }));
vi.mock('../state/player', () => ({
  usePlayer: <T,>(select: (state: { play: () => void }) => T) => select({ play: () => {} }),
}));

const cards: SongCardModel[] = [
  { key: 1, title: '晨间歌单', meta: '42 首 · 小明', coverUrl: null },
  { key: 2, title: '夜间歌单', meta: '18 首 · 小红', coverUrl: null },
];

describe('SongCards 标题呈现', () => {
  it('fixed 只保留封面，并把当前歌单名固定在舞台下方', () => {
    const html = renderToStaticMarkup(<SongCards cards={cards} caption="fixed" />);

    expect(html).toContain('data-song-cards-caption="fixed"');
    expect(html).toContain('data-songcards-caption="true"');
    expect(html).toContain('>晨间歌单</div>');
    expect(html).not.toContain('pi-songcard__name');
    expect(html).not.toContain('pi-songcard__meta');
    expect(html).not.toContain('pi-songcards__bar');
    expect(html).not.toContain('42 首');
    expect(html).not.toContain('小明');
  });

  it('inline 默认仍显示卡内文字与底部计数提示', () => {
    const html = renderToStaticMarkup(<SongCards cards={cards} />);

    expect(html).toContain('class="pi-songcard__name"');
    expect(html).toContain('class="pi-songcard__meta"');
    expect(html).toContain('42 首 · 小明');
    expect(html).toContain('pi-songcards__bar');
    expect(html).toContain('1 / 2');
    expect(html).not.toContain('pi-songcards__caption');
  });
});

describe('SongCards 拖动显隐窗口', () => {
  const offset = 288;

  it('拖过最初 4 张窗口后，新卡片仍按实时中心生成可见帧', () => {
    const dragX = -6.2 * offset;
    const centerOffset = Math.round(-dragX / offset);

    expect(centerOffset).toBe(6);
    expect(liveCardFrame(6, dragX, offset, centerOffset)?.focused).toBe(true);
    expect(liveCardFrame(9, dragX, offset, centerOffset)).not.toBeNull();
    expect(Number(liveCardFrame(9, dragX, offset, centerOffset)?.opacity)).toBeGreaterThan(0);
    expect(liveCardFrame(0, dragX, offset, centerOffset)).toBeNull();
  });

  it('连续向后翻过 5 到 20 张时，每一步的新中心都可绘制', () => {
    for (let step = 5; step <= 20; step += 1) {
      const dragX = -step * offset;
      const center = liveCardFrame(step, dragX, offset, step);

      expect(center).not.toBeNull();
      expect(center?.focused).toBe(true);
      expect(Number(center?.opacity)).toBe(1);
      expect(liveCardFrame(step + 3, dragX, offset, step)).not.toBeNull();
      expect(liveCardFrame(step + 5, dragX, offset, step)).toBeNull();
    }
  });
});
