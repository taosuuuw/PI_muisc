import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Song } from '@pi/shared';

const queries = vi.hoisted(() => ({ albumSongs: vi.fn() }));
vi.mock('../lib/queries', () => ({ useAlbumSongs: queries.albumSongs }));

import { AlbumPage } from './AlbumPage';

const songs: Song[] = [
  {
    id: 4101,
    name: 'koE',
    artists: [
      { id: 77, name: '23.exe' },
      { id: 78, name: '初音ミク' },
    ],
    album: { id: 88, name: 'VOICEMOTION' },
    durationMs: 248_000,
  },
  {
    id: 4102,
    name: 'M1KU',
    artists: [
      { id: 77, name: '23.exe' },
      { id: 78, name: '初音ミク' },
    ],
    album: { id: 88, name: 'VOICEMOTION' },
    durationMs: 208_000,
  },
];

describe('专辑页标题层级', () => {
  beforeEach(() => {
    queries.albumSongs.mockReturnValue({
      data: { tracks: songs, total: 2, hasMore: false },
      isPending: false,
      error: null,
    });
  });

  it('移除列表上方重复的「曲目 + 歌手 + 曲数」标题行，只保留主信息与曲目', () => {
    const html = renderToStaticMarkup(
      <AlbumPage
        target={{ kind: 'album', id: 88, title: 'VOICEMOTION', subtitle: '23.exe / 初音ミク' }}
      />,
    );
    expect(html).toContain('data-album-page="true"');
    expect(html).toContain('data-album-section="tracks"');
    expect(html).not.toContain('pi-songpage__section-head');
    expect(html).not.toContain('pi-songpage__section-title');
    expect(html).not.toContain('pi-songpage__section-count');
    expect(html).not.toContain('>曲目</h3>');
    expect(html).toContain('23.exe / 初音ミク · 2 首');
    for (const song of songs) expect(html).toContain(song.name);
    expect((html.match(/class="pi-songrow"/g) ?? []).length).toBe(2);
  });
});
