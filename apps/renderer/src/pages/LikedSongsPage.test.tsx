import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Song } from '@pi/shared';

const queries = vi.hoisted(() => ({ favorites: vi.fn() }));
vi.mock('../lib/use-artist-favorites', () => ({
  useArtistFavorites: queries.favorites,
}));

import { LikedSongsPage } from './LikedSongsPage';

const artistName = '周杰伦';
const songs: Song[] = Array.from({ length: 4 }, (_, index) => ({
  id: 3000 + index,
  name: `这位歌手的收藏 ${index + 1}`,
  artists: [{ id: 6452, name: artistName }],
  album: { id: 400 + index, name: `收藏专辑 ${index + 1}` },
  durationMs: 205_000 + index * 1000,
}));
const target = {
  kind: 'liked' as const,
  id: 0,
  title: '已收藏歌曲',
  subtitle: artistName,
  artistId: 6452,
};
const state = (overrides: Record<string, unknown> = {}) => ({
  songs,
  total: songs.length,
  isPending: false,
  isError: false,
  error: null,
  isLoadingMore: false,
  loadMoreFailed: false,
  retry: vi.fn(),
  ...overrides,
});

describe('已收藏歌曲二级页', () => {
  it('只展示当前歌手被收藏的作品，并给出该歌手的准确数量', () => {
    queries.favorites.mockReturnValue(state());
    const html = renderToStaticMarkup(<LikedSongsPage target={target} />);
    expect(queries.favorites).toHaveBeenCalledWith(6452, true);
    expect(html).toContain('data-liked-page="true"');
    expect(html).toContain('data-liked-songs="4"');
    expect(html).toContain('data-liked-total="4"');
    expect(html).toContain('歌手收藏');
    expect(html).toContain('<h2 class="pi-songpage__title">已收藏歌曲</h2>');
    expect(html).toContain('周杰伦 · 共 4 首被你收藏');
    expect(html).toContain('已显示 4 / 4 首');
    for (const song of songs) expect(html).toContain(song.name);
    expect((html.match(/class="pi-songrow"/g) ?? []).length).toBe(4);
    expect(html).not.toContain('data-liked-load-more');
  });

  it('空收藏说明这位歌手暂未被收藏，不渲染列表', () => {
    queries.favorites.mockReturnValue(state({ songs: [], total: 0 }));
    const html = renderToStaticMarkup(<LikedSongsPage target={target} />);
    expect(html).toContain('周杰伦暂时没有被你收藏的歌曲。');
    expect(html).not.toContain('data-liked-section="tracks"');
    expect(html).not.toContain('data-liked-load-more');
  });

  it('继续读取歌手作品时显示进度，失败后可在原位重试', () => {
    queries.favorites.mockReturnValue(
      state({ songs: songs.slice(0, 2), total: undefined, isLoadingMore: true }),
    );
    const loading = renderToStaticMarkup(<LikedSongsPage target={target} />);
    expect(loading).toContain('已显示 2 首');
    expect(loading).toContain('data-liked-loading="true"');
    expect(loading).toContain('正在加载更多收藏…');

    queries.favorites.mockReturnValue(
      state({ songs: songs.slice(0, 2), total: undefined, loadMoreFailed: true }),
    );
    const failed = renderToStaticMarkup(<LikedSongsPage target={target} />);
    expect(failed).toContain('data-liked-load-more="true"');
    expect(failed).toContain('加载失败，点击重试');
  });
});
