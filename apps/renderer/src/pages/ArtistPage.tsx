import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { ArtistAlbum } from '@pi/shared';
import { Icon } from '../components/Icons';
import { ArtistCarousel, ARTIST_CAROUSEL_LIKED_LIMIT } from '../components/ArtistCarousel';
import { SongList } from '../components/SongList';
import { errorMessage } from '../bridge';
import { ARTIST_PAGE_LIMIT } from '../lib/artist-albums';
import { useArtistAmbient } from '../lib/artist-palette';
import { useArtistFavorites } from '../lib/use-artist-favorites';
import {
  ARTIST_BIO_COLLAPSE_AT,
  HOT_SONGS_PREVIEW,
  artistAlbumMeta,
  artistDiscography,
  artistInitial,
  latestArtistAlbum,
} from '../lib/artist-profile';
import { coverAt } from '../lib/cover';
import {
  useAccount,
  useArtistAlbums,
  useArtistFollowed,
  useArtistProfile,
  useArtistSongs,
  useSetArtistFollowed,
} from '../lib/queries';
import { usePlayer } from '../state/player';
import { useUi, type SongPageTarget } from '../state/ui';

/**
 * 歌手主页（Apple Music 式艺人页）：顶部肖像与名字，往下是歌手详情、最新发行入口、
 * 热门歌曲与官方专辑。数据分别来自热歌、公开档案、官方专辑三条独立查询，互不阻塞。
 * 只改歌手页自己的 `.pi-artist*` 命名空间，专辑页继续沿用 `.pi-songpage*` 外壳样式。
 */
export interface ArtistPageProps {
  target: SongPageTarget;
}

const ARTIST_SCROLL_MEMORY_LIMIT = 24;
const artistScrollMemory = new Map<number, number>();

function rememberArtistScroll(artistId: number, scrollTop: number): void {
  artistScrollMemory.delete(artistId);
  artistScrollMemory.set(artistId, scrollTop);
  while (artistScrollMemory.size > ARTIST_SCROLL_MEMORY_LIMIT) {
    const oldest = artistScrollMemory.keys().next().value;
    if (oldest === undefined) break;
    artistScrollMemory.delete(oldest);
  }
}

const ignoreSelect = (): void => undefined;
const albumMetaOf = (song: { album?: { name: string } }): string => song.album?.name ?? '未知专辑';

export function ArtistPage({ target }: ArtistPageProps): ReactNode {
  const songsQuery = useArtistSongs(target.id, true, ARTIST_PAGE_LIMIT);
  const profileQuery = useArtistProfile(target.id, true);
  const albumsQuery = useArtistAlbums(target.id, true, 100);
  const accountQuery = useAccount();
  const loggedIn = accountQuery.data?.loggedIn === true;
  const userId = loggedIn ? accountQuery.data?.userId : undefined;
  const followQuery = useArtistFollowed(target.id, userId);
  const setFollow = useSetArtistFollowed(userId);
  const openLogin = useUi((s) => s.openLogin);
  const favorites = useArtistFavorites(target.id, loggedIn);
  const play = usePlayer((s) => s.play);
  const openSongPage = useUi((s) => s.openSongPage);
  const returned = useUi((s) => s.songPageReturned);
  const [bioExpanded, setBioExpanded] = useState(false);
  const [songsExpanded, setSongsExpanded] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);

  const songs = songsQuery.data?.tracks ?? [];
  const hasMore = songsQuery.data?.hasMore === true;
  const profile = profileQuery.data ?? null;
  const officialAlbums = albumsQuery.data?.albums ?? [];
  const { albums, derivedFromSongs } = artistDiscography(officialAlbums, songs);
  const latest = officialAlbums.length > 0 ? latestArtistAlbum(officialAlbums) : undefined;
  const likedTracks = loggedIn ? favorites.songs : [];
  const likedTotal = loggedIn ? favorites.total : undefined;
  const likedHasMore = likedTotal !== undefined && likedTotal > ARTIST_CAROUSEL_LIKED_LIMIT;
  const artistName = profile?.name ?? target.title;
  const avatarUrl = profile?.avatarUrl;
  const showAvatar = avatarUrl !== undefined && !avatarFailed;
  const bio = profile?.description ?? '';
  const bioLong = bio.length > ARTIST_BIO_COLLAPSE_AT;
  const visibleSongs = songsExpanded ? songs : songs.slice(0, HOT_SONGS_PREVIEW);
  const stats: { label: string; value: number }[] = [];
  if (profile?.songCount !== undefined) stats.push({ label: '首歌曲', value: profile.songCount });
  if (profile?.albumCount !== undefined) stats.push({ label: '张专辑', value: profile.albumCount });
  if (profile?.mvCount !== undefined) stats.push({ label: '支 MV', value: profile.mvCount });
  if (stats.length === 0 && songs.length > 0)
    stats.push({ label: '首热门歌曲', value: songs.length });
  const officialTotal = albumsQuery.data?.total ?? albums.length;
  const contentReady = !songsQuery.isPending && !profileQuery.isPending && !albumsQuery.isPending;
  const ambientStyle = useArtistAmbient(avatarUrl, showAvatar);

  // 关注歌手：状态以网易云账号为准；操作中锁住按钮，失败保留原状态并在按钮下说明原因。
  const followed = loggedIn && followQuery.data?.followed === true;
  const followChecking =
    accountQuery.isPending || (loggedIn && (userId === undefined || followQuery.isPending));
  const followUnknown =
    loggedIn && !followChecking && followQuery.isError && followQuery.data === undefined;
  const followPending = setFollow.isPending;
  const followTarget = setFollow.variables?.follow;
  const followState = followPending
    ? 'pending'
    : accountQuery.isPending
      ? 'checking'
      : !loggedIn
        ? 'guest'
        : followChecking
          ? 'checking'
          : followUnknown
            ? 'unknown'
            : followed
              ? 'followed'
              : 'unfollowed';
  const followLabel = followPending
    ? followTarget === false
      ? '取消中…'
      : '关注中…'
    : followUnknown
      ? '重新读取'
      : followed
        ? '已关注'
        : '关注歌手';
  const followIcon = followPending || followUnknown ? 'refresh' : followed ? 'check' : 'userPlus';
  const followError = setFollow.isError && !followPending ? setFollow.error : null;
  const followHint = followError
    ? `${followTarget === false ? '取消关注' : '关注'}失败：${errorMessage(followError)}`
    : followUnknown
      ? '关注状态没读到，点一下重试'
      : null;
  const onFollowClick = (): void => {
    if (!loggedIn) {
      openLogin();
      return;
    }
    if (followChecking || followPending) return;
    if (followUnknown) {
      void followQuery.refetch();
      return;
    }
    setFollow.mutate({ artistId: target.id, follow: !followed });
  };

  useEffect(() => setAvatarFailed(false), [avatarUrl]);

  const scrollRef = useRef<HTMLElement>(null);
  const scrollTopRef = useRef(0);
  const restoredRef = useRef(false);
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return undefined;
    scrollTopRef.current = element.scrollTop;
    const onScroll = (): void => {
      scrollTopRef.current = element.scrollTop;
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
      rememberArtistScroll(target.id, scrollTopRef.current);
    };
  }, [target.id]);

  // 从专辑页返回时，等三路数据都落定再把滚动位置放回，避免内容还没撑开就被夹回顶部。
  useEffect(() => {
    if (restoredRef.current) return undefined;
    if (!returned) {
      restoredRef.current = true;
      return undefined;
    }
    const saved = artistScrollMemory.get(target.id);
    const element = scrollRef.current;
    if (saved === undefined || element === null) {
      restoredRef.current = true;
      return undefined;
    }
    if (!contentReady) return undefined;
    restoredRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      element.scrollTop = saved;
      scrollTopRef.current = element.scrollTop;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [contentReady, returned, target.id]);

  const openAlbum = (album: Pick<ArtistAlbum, 'id' | 'name' | 'coverUrl'>): void => {
    openSongPage({
      kind: 'album',
      id: album.id,
      title: album.name,
      subtitle: artistName,
      ...(album.coverUrl === undefined ? {} : { coverUrl: album.coverUrl }),
    });
  };

  return (
    <section
      className="pi-artist"
      ref={scrollRef}
      style={ambientStyle}
      data-artist-page="true"
      data-artist-id={target.id}
      data-artist-songs={songs.length}
      data-artist-albums={albums.length}
      data-artist-more={hasMore ? 'true' : 'false'}
      data-artist-profile={profile === null ? 'false' : 'true'}
      data-artist-avatar={showAvatar ? 'image' : 'initial'}
      data-artist-ambient={ambientStyle === undefined ? 'false' : 'true'}
      data-artist-latest={latest?.id ?? ''}
    >
      <header className="pi-artist__hero" data-artist-hero="true">
        {showAvatar ? (
          <img
            className="pi-artist__ambient"
            src={avatarUrl}
            alt={`${artistName} 头像`}
            onError={() => setAvatarFailed(true)}
          />
        ) : null}
        <div className="pi-artist__hero-content">
          {showAvatar ? null : (
            <div className="pi-artist__portrait" aria-hidden="true">
              <span>{artistInitial(artistName)}</span>
            </div>
          )}
          <div className="pi-artist__identity">
            <h2 className="pi-artist__name">{artistName}</h2>
            {stats.length > 0 ? (
              <dl className="pi-artist__stats" aria-label="歌手数据">
                {stats.map((item) => (
                  <div key={item.label}>
                    <dt>{item.label}</dt>
                    <dd>{item.value.toLocaleString('zh-CN')}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </div>
        </div>
      </header>

      <div className="pi-artist__content">
        <div className="pi-artist__overview">
          <section
            className="pi-artist__panel pi-artist__details"
            data-artist-section="details"
            aria-label="关于歌手"
          >
            <h3 className="pi-artist__heading">关于歌手</h3>
            {profileQuery.isPending && profile === null ? (
              <p className="pi-artist__bio pi-artist__bio--empty">正在读取歌手详情…</p>
            ) : bio !== '' ? (
              <p
                className="pi-artist__bio"
                data-artist-bio="true"
                data-expanded={bioExpanded ? 'true' : 'false'}
              >
                {bio}
              </p>
            ) : (
              <p className="pi-artist__bio pi-artist__bio--empty">
                {profileQuery.isError
                  ? '歌手详情暂时没有加载出来，先看看热门歌曲和专辑吧。'
                  : '这位歌手还没有公开的简介。'}
              </p>
            )}
            {bioLong ? (
              <button
                type="button"
                className="pi-artist__more"
                data-artist-bio-toggle="true"
                aria-expanded={bioExpanded}
                onClick={() => setBioExpanded((value) => !value)}
              >
                {bioExpanded ? '收起详情' : '展开详情'}
                <Icon name={bioExpanded ? 'chevronUp' : 'chevronDown'} size={15} />
              </button>
            ) : null}
            <div className="pi-artist__follow">
              <button
                type="button"
                className="pi-artist__follow-btn"
                data-artist-follow="true"
                data-artist-follow-state={followState}
                aria-pressed={followed}
                aria-busy={followChecking || followPending}
                aria-label={followPending || followUnknown ? followLabel : undefined}
                title={
                  followState === 'guest'
                    ? '登录后关注歌手'
                    : followed
                      ? '点击取消关注（与网易云账号同步）'
                      : '关注这个歌手（与网易云账号同步）'
                }
                disabled={followChecking || followPending}
                onClick={onFollowClick}
              >
                <Icon name={followIcon} size={15} />
                <span>{followLabel}</span>
              </button>
              {followHint !== null ? (
                <p
                  className="pi-artist__follow-hint"
                  data-artist-follow-hint="true"
                  role={followError ? 'alert' : 'status'}
                >
                  {followHint}
                </p>
              ) : null}
            </div>
          </section>

          <ArtistCarousel
            latest={latest}
            latestPending={albumsQuery.isPending}
            latestError={albumsQuery.isError}
            onOpenLatest={openAlbum}
            liked={{
              loggedIn,
              isPending: accountQuery.isPending || (loggedIn && favorites.isPending),
              isError: loggedIn && favorites.isError,
              songs: likedTracks,
              total: likedTotal,
              hasMore: likedHasMore,
            }}
            onPlayLiked={(tracks, index) => {
              void play(tracks, index);
            }}
            onOpenLiked={() => {
              openSongPage({
                kind: 'liked',
                id: 0,
                title: '已收藏歌曲',
                subtitle: artistName,
                artistId: target.id,
              });
            }}
          />
        </div>

        <section
          className="pi-artist__section pi-artist__tracks"
          data-artist-section="hot"
          aria-label="热门歌曲"
        >
          <div className="pi-artist__section-head">
            <h3 className="pi-artist__heading">热门歌曲</h3>
          </div>
          {songsQuery.isError ? (
            <p className="pi-artist__section-empty">{errorMessage(songsQuery.error)}</p>
          ) : songsQuery.isPending ? (
            <p className="pi-artist__section-empty">正在读取热门歌曲…</p>
          ) : songs.length === 0 ? (
            <p className="pi-artist__section-empty">这位歌手还没有能播放的歌。</p>
          ) : (
            <div className="pi-artist__songs" data-artist-song-grid="true">
              <SongList
                songs={visibleSongs}
                onSelect={ignoreSelect}
                metaOf={albumMetaOf}
                hint={
                  songsExpanded && hasMore
                    ? `已载入热门前 ${songs.length} 首，还有更多歌曲可继续浏览。`
                    : undefined
                }
              />
            </div>
          )}
          {songs.length > HOT_SONGS_PREVIEW ? (
            <button
              type="button"
              className="pi-artist__toggle"
              data-artist-songs-toggle="true"
              aria-expanded={songsExpanded}
              onClick={() => setSongsExpanded((value) => !value)}
            >
              {songsExpanded ? '收起' : `查看全部 ${songs.length} 首`}
              <Icon name={songsExpanded ? 'chevronUp' : 'chevronDown'} size={15} />
            </button>
          ) : null}
        </section>

        <section className="pi-artist__section" data-artist-section="albums" aria-label="专辑">
          <div className="pi-artist__section-head">
            <h3 className="pi-artist__heading">专辑</h3>
            {albums.length > 0 ? (
              <span className="pi-artist__count">
                {derivedFromSongs ? `${albums.length} 张` : `${officialTotal} 张`}
              </span>
            ) : null}
          </div>
          {derivedFromSongs && !albumsQuery.isPending ? (
            <p className="pi-artist__album-note">
              发行资料暂时取不到，先展示热门歌曲里出现的专辑。
            </p>
          ) : null}
          {albums.length > 0 ? (
            <div className="pi-artist__album-grid" data-artist-album-grid="true">
              {albums.map((album) => {
                const albumCover = coverAt(album.coverUrl, 400);
                const meta = derivedFromSongs
                  ? `热门歌曲里的 ${album.trackCount ?? 0} 首`
                  : artistAlbumMeta(album);
                return (
                  <button
                    key={album.id}
                    type="button"
                    className="pi-artist__album"
                    data-album-card={album.id}
                    data-album-name={album.name}
                    data-album-count={album.trackCount ?? 0}
                    title={album.name}
                    onClick={() => openAlbum(album)}
                  >
                    <span className="pi-artist__album-art">
                      {albumCover === undefined ? (
                        <span className="pi-artist__album-empty">
                          <Icon name="album" size={30} />
                        </span>
                      ) : (
                        <img src={albumCover} alt="" loading="lazy" />
                      )}
                    </span>
                    <span className="pi-artist__album-name">{album.name}</span>
                    <span className="pi-artist__album-meta">{meta}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="pi-artist__section-empty">
              {albumsQuery.isPending && songsQuery.isPending
                ? '正在读取专辑…'
                : '暂时没有可展示的专辑。'}
            </p>
          )}
        </section>
      </div>
    </section>
  );
}
