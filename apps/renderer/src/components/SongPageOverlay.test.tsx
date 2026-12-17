import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { SongPageTarget } from '../state/ui';

const ui = vi.hoisted(() => ({ target: null as SongPageTarget | null }));
vi.mock('../state/ui', () => ({
  useUi: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      openedSongPage: ui.target,
      songPageHistory: [],
      closeSongPage: vi.fn(),
      backSongPage: vi.fn(),
    }),
}));
vi.mock('../pages/AlbumPage', () => ({ AlbumPage: () => null }));
vi.mock('../pages/ArtistPage', () => ({ ArtistPage: () => null }));
vi.mock('../pages/LikedSongsPage', () => ({ LikedSongsPage: () => null }));

import { SongPageOverlay } from './SongPageOverlay';

describe('SongPageOverlay 的材质归属', () => {
  it('专辑页使用暖棕材质修饰类，歌手与收藏页不受影响', () => {
    ui.target = { kind: 'album', id: 88, title: '范特西', subtitle: '周杰伦' };
    const album = renderToStaticMarkup(<SongPageOverlay />);
    expect(album).toContain('class="pi-songpage-overlay pi-songpage-overlay--album"');
    expect(album).not.toContain('pi-songpage-overlay--artist');

    ui.target = { kind: 'artist', id: 6452, title: '周杰伦' };
    const artist = renderToStaticMarkup(<SongPageOverlay />);
    expect(artist).toContain('class="pi-songpage-overlay pi-songpage-overlay--artist"');
    expect(artist).not.toContain('pi-songpage-overlay--album');

    ui.target = { kind: 'liked', id: 0, title: '已收藏歌曲', subtitle: '周杰伦', artistId: 6452 };
    const liked = renderToStaticMarkup(<SongPageOverlay />);
    expect(liked).toContain('class="pi-songpage-overlay"');
    expect(liked).not.toContain('pi-songpage-overlay--album');
  });
});
