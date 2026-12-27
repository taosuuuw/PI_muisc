/**
 * 平凡风格歌单选择页 → 「我的喜欢」的共享封面过渡锁。
 *
 * 这一条曾经坏过：`PlaylistGrid` 对喜欢歌单跳过 `withPlaylistCoverTransition`，直接
 * `navigate('mine:like')`，整页硬切。这里钉住新宿主、配套 CSS 与调用点都在，防止再漏。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findPlaylistEnterHost, PLAYLIST_ENTER_HOST_SELECTOR } from './view-transition.js';

const css = readFileSync(
  new URL('../styles/playlist-cover-transition.css', import.meta.url),
  'utf8',
);

describe('findPlaylistEnterHost', () => {
  it('把浮层与平凡「我的喜欢」整页都当进入动画宿主', () => {
    expect(PLAYLIST_ENTER_HOST_SELECTOR).toContain('.pi-listoverlay[data-playlist]');
    expect(PLAYLIST_ENTER_HOST_SELECTOR).toContain('.pi-listoverlay[data-songs="daily"]');
    expect(PLAYLIST_ENTER_HOST_SELECTOR).toContain('.pi-mine-like');
  });

  it('用同一条选择器查询，并把找到的宿主原样返回', () => {
    const host = { tag: 'host' } as unknown as HTMLElement;
    const seen: string[] = [];
    const found = findPlaylistEnterHost({
      querySelector(selector: string) {
        seen.push(selector);
        return host;
      },
    });
    expect(seen).toEqual([PLAYLIST_ENTER_HOST_SELECTOR]);
    expect(found).toBe(host);
  });

  it('找不到宿主时返回 null，不抛错', () => {
    expect(findPlaylistEnterHost({ querySelector: () => null })).toBeNull();
  });
});

describe('playlist-cover-transition.css 的喜欢页契约', () => {
  it('共享封面从卡片飞到喜欢页页头封面', () => {
    expect(css).toContain('.pi-mine-like .pi-mine-hero .pi-detail__cover');
  });

  it('等待态藏住标题、副标题与歌曲，落位后再放行动画', () => {
    expect(css).toContain("[data-cover-settled='waiting'] .pi-detail__title");
    expect(css).toContain("[data-cover-settled='waiting'] .pi-mine-hero .pi-page-sub");
    expect(css).toContain("[data-cover-settled='waiting'] .pi-songlist__item");
    expect(css).toContain("[data-cover-settled='true'] .pi-detail__title");
    expect(css).toContain("[data-cover-settled='true'] .pi-mine-hero .pi-page-sub");
    expect(css).toContain("[data-cover-settled='true'] .pi-songlist__item:nth-child(11)");
  });

  it('封面共享过渡仍然同时服务普通歌单与每日推荐浮层', () => {
    expect(css).toContain(
      "[data-vt-shared='playlist-cover'] .pi-listoverlay[data-playlist] .pi-detail__cover",
    );
    expect(css).toContain(
      "[data-vt-shared='playlist-cover'] .pi-listoverlay[data-songs='daily'] .pi-songslist__cover",
    );
  });
});

describe('歌单卡片的调用点', () => {
  it('喜欢歌单不再绕过共享封面过渡', () => {
    const grid = readFileSync(new URL('../components/PlaylistGrid.tsx', import.meta.url), 'utf8');
    expect(grid).not.toContain('usesCoverTransition');
    expect(grid).toContain('withPlaylistCoverTransition(cover, () => onOpen(playlist))');
    const mine = readFileSync(new URL('../pages/MinePage.tsx', import.meta.url), 'utf8');
    expect(mine).toContain('className="pi-mine-like"');
    expect(mine).not.toContain('usesCoverTransition');
  });

  it('进入喜欢页时同步把主滚动容器复位到顶部', () => {
    const mine = readFileSync(new URL('../pages/MinePage.tsx', import.meta.url), 'utf8');
    expect(mine).toContain("if (tab !== 'like') return;");
    expect(mine).toContain('.pi-main:not(.pi-page-leaving)');
    expect(mine).toContain('main.scrollTop = 0;');
  });
});
