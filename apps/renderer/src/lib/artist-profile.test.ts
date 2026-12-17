import { describe, expect, it } from 'vitest';
import type { ArtistAlbum, Song } from '@pi/shared';
import {
  artistAlbumMeta,
  artistDiscography,
  artistFavoritedSongs,
  artistInitial,
  formatReleaseDate,
  latestArtistAlbum,
  latestReleaseMeta,
  sortArtistAlbums,
} from './artist-profile';

const album = (
  id: number,
  name: string,
  releaseTime?: number,
  trackCount?: number,
): ArtistAlbum => ({
  id,
  name,
  ...(releaseTime === undefined ? {} : { releaseTime }),
  ...(trackCount === undefined ? {} : { trackCount }),
});

const song = (albumId: number | undefined, albumName: string): Song => ({
  id: albumId === undefined ? 9 : albumId + 100,
  name: '某首歌',
  artists: [{ id: 1, name: '某歌手' }],
  ...(albumId === undefined
    ? {}
    : { album: { id: albumId, name: albumName, coverUrl: 'https://img/a.jpg' } }),
});

describe('歌手主页展示派生', () => {
  it('官方专辑按发行时间倒序，缺失日期的保留在原相对位置并排在日期之后', () => {
    const sorted = sortArtistAlbums([
      album(1, '未知一'),
      album(2, '新', 2000),
      album(3, '未知二'),
      album(4, '旧', 1000),
    ]);
    expect(sorted.map((item) => item.id)).toEqual([2, 4, 1, 3]);
    expect(latestArtistAlbum(sorted)?.id).toBe(2);
    expect(latestArtistAlbum([])).toBeUndefined();
  });

  it('发行日期按北京时间取年月日，非法时间返回 undefined', () => {
    expect(formatReleaseDate(1774409488576)).toBe('2026年3月25日');
    expect(formatReleaseDate(1749139200000)).toBe('2025年6月6日');
    expect(formatReleaseDate(undefined)).toBeUndefined();
    expect(formatReleaseDate(0)).toBeUndefined();
    expect(formatReleaseDate(Number.NaN)).toBeUndefined();
  });

  it('官方曲目数只写真实数字，零/缺失不冒充曲数', () => {
    expect(latestReleaseMeta(album(1, 'A', 1749139200000, 13))).toBe('2025年6月6日 · 13 首歌曲');
    expect(artistAlbumMeta(album(1, 'A', 1749139200000))).toBe('2025年');
    expect(artistAlbumMeta(album(1, 'A', undefined, 0))).toBe('专辑');
  });

  it('官方专辑优先；没有官方数据时由热歌派生并标出来源', () => {
    const songs = [
      song(20, '热歌专辑乙'),
      song(10, '热歌专辑甲'),
      song(20, '热歌专辑乙'),
      song(undefined, '无专辑'),
    ];
    const official = artistDiscography([album(99, '官方专辑')], songs);
    expect(official.derivedFromSongs).toBe(false);
    expect(official.albums.map((item) => item.id)).toEqual([99]);
    const fallback = artistDiscography([], songs);
    expect(fallback.derivedFromSongs).toBe(true);
    expect(fallback.albums).toEqual([
      { id: 20, name: '热歌专辑乙', coverUrl: 'https://img/a.jpg', trackCount: 2 },
      { id: 10, name: '热歌专辑甲', coverUrl: 'https://img/a.jpg', trackCount: 1 },
    ]);
  });

  it('歌手收藏只取当前歌手目录与喜欢 ID 的交集，保序并去重', () => {
    const first = { ...song(1, '甲'), id: 11 };
    const second = { ...song(2, '乙'), id: 12 };
    const third = { ...song(3, '丙'), id: 13 };
    const catalog = [first, second, third, second];
    // 99 是其他歌手的喜欢，不出现在目录里，自然被排除。
    expect(artistFavoritedSongs(catalog, new Set([13, 99, 11])).map((item) => item.id)).toEqual([
      11, 13,
    ]);
    expect(artistFavoritedSongs(catalog, new Set())).toEqual([]);
    expect(artistFavoritedSongs([], new Set([11]))).toEqual([]);
  });

  it('头像占位取名字首字符', () => {
    expect(artistInitial('周杰伦')).toBe('周');
    expect(artistInitial('  justice ')).toBe('J');
    expect(artistInitial('   ')).toBe('音');
  });
});
