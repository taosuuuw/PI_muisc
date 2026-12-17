import type { ReactNode } from 'react';
import { Icon } from '../components/Icons';
import { SongList } from '../components/SongList';
import { errorMessage } from '../bridge';
import { useArtistFavorites } from '../lib/use-artist-favorites';
import type { SongPageTarget } from '../state/ui';

/** SongList 点行时就自己播放，独立页保留现场，不再额外发一次播放。 */
const noop = (): void => {};

export interface LikedSongsPageProps {
  target: SongPageTarget;
}

/**
 * 「已收藏歌曲」二级页：从某位歌手的轮播查看全部进入，复用现有二级页玻璃外壳。
 * 数据是该歌手曲库与当前账号全量喜欢 ID 的交集，只列出这位歌手里被我喜欢的作品。
 */
export function LikedSongsPage({ target }: LikedSongsPageProps): ReactNode {
  const artistId = target.artistId ?? 0;
  const favorites = useArtistFavorites(artistId, true);
  const songs = favorites.songs;
  const total = favorites.total;
  const artistName = target.subtitle?.trim() || '这位歌手';
  const loadedCount = songs.length.toLocaleString('zh-CN');
  const countLabel =
    total === undefined
      ? `已显示 ${loadedCount} 首`
      : `已显示 ${loadedCount} / ${total.toLocaleString('zh-CN')} 首`;
  const fatalError = favorites.isError && songs.length === 0;

  return (
    <section
      className="pi-songpage pi-liked"
      data-liked-page="true"
      data-liked-songs={songs.length}
      data-liked-total={total === undefined ? '' : total}
    >
      <header className="pi-songpage__hero">
        <div className="pi-songpage__cover pi-liked__cover" aria-hidden="true">
          <Icon name="heart" size={62} />
        </div>
        <div className="pi-songpage__heading">
          <span className="pi-songpage__kind">歌手收藏</span>
          <h2 className="pi-songpage__title">{target.title}</h2>
          <p className="pi-songpage__meta" data-liked-subtitle>
            {total === undefined
              ? `${artistName} · 正在核对收藏…`
              : `${artistName} · 共 ${total.toLocaleString('zh-CN')} 首被你收藏`}
          </p>
        </div>
      </header>

      <div className="pi-songpage__body">
        {fatalError ? (
          <p className="pi-placeholder">{errorMessage(favorites.error)}</p>
        ) : favorites.isPending ? (
          <p className="pi-placeholder">正在读取这位歌手的已收藏歌曲…</p>
        ) : songs.length === 0 ? (
          <p className="pi-placeholder">{artistName}暂时没有被你收藏的歌曲。</p>
        ) : (
          <section className="pi-songpage__section pi-liked__section" data-liked-section="tracks">
            <div className="pi-songpage__section-head">
              <h3 className="pi-songpage__section-title">收藏曲目</h3>
              <span className="pi-songpage__section-count">{countLabel}</span>
            </div>
            <SongList songs={songs} onSelect={noop} />
            {favorites.loadMoreFailed ? (
              <button
                type="button"
                className="pi-liked__load-more"
                data-liked-load-more="true"
                onClick={favorites.retry}
              >
                加载失败，点击重试
                <Icon name="refresh" size={15} />
              </button>
            ) : favorites.isLoadingMore ? (
              <p className="pi-liked__hint" data-liked-loading="true">
                正在加载更多收藏…
              </p>
            ) : null}
          </section>
        )}
      </div>
    </section>
  );
}
