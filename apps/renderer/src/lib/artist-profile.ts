/** 歌手主页的展示派生：排序、最新发行、日期/曲数文案与头像兜底。纯函数，便于单测。 */
import type { ArtistAlbum, Song } from '@pi/shared';
import { albumsOf } from './artist-albums';

/** 热门歌曲默认先展示几首；点「查看全部」再展开已载回的完整列表。 */
export const HOT_SONGS_PREVIEW = 8;
/** 简介超过这个长度才提供展开/收起，短简介完整显示。 */
export const ARTIST_BIO_COLLAPSE_AT = 160;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 官方专辑按发行时间倒序；都没有日期时保留上游顺序（稳定排序）。 */
export function sortArtistAlbums(albums: readonly ArtistAlbum[]): ArtistAlbum[] {
  return [...albums].sort((left, right) => {
    const a = left.releaseTime;
    const b = right.releaseTime;
    if (a !== undefined && b !== undefined && a !== b) return b - a;
    if (a !== undefined && b === undefined) return -1;
    if (a === undefined && b !== undefined) return 1;
    return 0;
  });
}

/** 官方列表里的最新发行；不拿热歌里派生出来的专辑冒充新发行。 */
export function latestArtistAlbum(albums: readonly ArtistAlbum[]): ArtistAlbum | undefined {
  return sortArtistAlbums(albums)[0];
}

/** 网易云发行时间是毫秒时间戳，展示日期按 Asia/Shanghai 取年月日。 */
export function formatReleaseDate(timestamp: number | undefined): string | undefined {
  if (timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const date = new Date(timestamp + SHANGHAI_OFFSET_MS);
  return `${date.getUTCFullYear()}年${date.getUTCMonth() + 1}月${date.getUTCDate()}日`;
}

export function formatReleaseYear(timestamp: number | undefined): string | undefined {
  const date = formatReleaseDate(timestamp);
  return date === undefined ? undefined : `${date.slice(0, 4)}年`;
}

/** 最新发行卡片的副信息：完整日期 + 官方曲目数；没有的字段不写。 */
export function latestReleaseMeta(album: ArtistAlbum): string {
  const date = formatReleaseDate(album.releaseTime);
  const tracks =
    album.trackCount !== undefined && album.trackCount > 0
      ? `${album.trackCount} 首歌曲`
      : undefined;
  return [date, tracks].filter((item): item is string => item !== undefined).join(' · ') || '专辑';
}

/** 专辑网格的副信息：年份 + 官方曲目数。 */
export function artistAlbumMeta(album: ArtistAlbum): string {
  const year = formatReleaseYear(album.releaseTime);
  const tracks =
    album.trackCount !== undefined && album.trackCount > 0
      ? `${album.trackCount} 首歌曲`
      : undefined;
  return [year, tracks].filter((item): item is string => item !== undefined).join(' · ') || '专辑';
}

/** 官方专辑优先；请求失败或还没回来时用热歌里出现的专辑兜底，并标明来源。 */
export function artistDiscography(
  official: readonly ArtistAlbum[],
  songs: readonly Song[],
): { albums: ArtistAlbum[]; derivedFromSongs: boolean } {
  const sorted = sortArtistAlbums(official);
  if (sorted.length > 0) return { albums: sorted, derivedFromSongs: false };
  const derived = albumsOf(songs).map((item) => ({
    id: item.id,
    name: item.name,
    ...(item.coverUrl === undefined ? {} : { coverUrl: item.coverUrl }),
    trackCount: item.count,
  }));
  return { albums: derived, derivedFromSongs: derived.length > 0 };
}

/** 当前歌手歌曲目录里真正被我喜欢的那些歌；保持歌手的目录顺序并去掉分页重叠项。 */
export function artistFavoritedSongs(
  catalog: readonly Song[],
  likedIds: ReadonlySet<number>,
): Song[] {
  const seen = new Set<number>();
  return catalog.filter((song) => {
    if (!likedIds.has(song.id) || seen.has(song.id)) return false;
    seen.add(song.id);
    return true;
  });
}

/** 没有歌手照片时的稳定兜底：取名字首个字符，不拿入口歌曲的专辑封面冒充头像。 */
export function artistInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first === undefined ? '音' : first.toUpperCase();
}
