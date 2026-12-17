import { useEffect, useMemo } from 'react';
import type { Song } from '@pi/shared';
import { artistFavoritedSongs } from './artist-profile';
import { useArtistSongCatalog, useLikedSongIds } from './queries';

export interface ArtistFavoritesState {
  /** 当前歌手作品里被当前账号喜欢的歌，保持歌手目录顺序。 */
  songs: Song[];
  /** 只有目录和喜欢 ID 都完整落定后才有确切的交集数量。 */
  total: number | undefined;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isLoadingMore: boolean;
  loadMoreFailed: boolean;
  retry: () => void;
}

const IDLE: Omit<ArtistFavoritesState, 'songs'> = {
  total: undefined,
  isPending: false,
  isError: false,
  error: null,
  isLoadingMore: false,
  loadMoreFailed: false,
  retry: () => {},
};

/**
 * 歌手页收藏内容：不是账号全部喜欢，而是「这个歌手的作品 ∩ 我喜欢」。
 * 歌手目录按页自动补齐；喜欢 ID 来自全量 likelist，增删喜欢时由缓存同步。
 */
export function useArtistFavorites(artistId: number, enabled: boolean): ArtistFavoritesState {
  const active = enabled && artistId > 0;
  const catalog = useArtistSongCatalog(artistId, active, 200);
  const likedIds = useLikedSongIds(active);
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = catalog;

  useEffect(() => {
    if (!active || !hasNextPage || isFetchingNextPage || isFetchNextPageError) return;
    void fetchNextPage();
  }, [active, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  const allSongs = useMemo(
    () => catalog.data?.pages.flatMap((page) => page.tracks) ?? [],
    [catalog.data],
  );
  const likedSet = useMemo(() => new Set(likedIds.data ?? []), [likedIds.data]);
  const matched = useMemo(() => artistFavoritedSongs(allSongs, likedSet), [allSongs, likedSet]);
  if (!active) return { ...IDLE, songs: [] };

  const complete = likedIds.isSuccess && catalog.isSuccess && !hasNextPage && !isFetchingNextPage;
  const firstError =
    (likedIds.isError && likedIds.data === undefined) || (catalog.isError && allSongs.length === 0);
  return {
    songs: matched,
    total: complete ? matched.length : undefined,
    isPending: !firstError && (likedIds.isPending || (catalog.isPending && allSongs.length === 0)),
    isError: firstError,
    error: likedIds.error ?? catalog.error,
    isLoadingMore: isFetchingNextPage,
    loadMoreFailed: isFetchNextPageError,
    retry: () => {
      void fetchNextPage();
    },
  };
}
