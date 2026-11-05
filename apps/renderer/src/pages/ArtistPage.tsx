import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../components/Icons';
import { errorMessage } from '../bridge';
import { ARTIST_PAGE_LIMIT, albumsOf, artistSubtitle } from '../lib/artist-albums';
import { coverAt } from '../lib/cover';
import { artistNames } from '../lib/format';
import { useArtistSongs } from '../lib/queries';
import { usePlayer } from '../state/player';
import { useUi, type SongPageTarget } from '../state/ui';

/**
 * 歌手独立页（M4 剩余项：以前点歌手名只是开浮层，拿不到 id 时还会跳搜索页）。
 *
 * 上半部：头像 + 歌手名 + 副标题；下半部是「歌曲 / 专辑」两档，**切着看**、
 * 都用封面平铺（`.pi-grid` + `.pi-plcard`）。
 *
 * 为什么「专辑」区是从歌曲里派生的：`library:artist-songs` 只返回歌，
 * `packages/shared/src/index.ts` 的 `ArtistRef` 只有 `{ id, name }`，没有任何
 * 「歌手的专辑列表」通道；`packages/ncm-client/src/index.ts` 的 `artistSongs`
 * 甚至注释明说总数接口不给。所以只能拿已载回的歌曲按 `song.album` 去重
 * （`lib/artist-albums.ts` 的 `albumsOf`，纯函数 + 单测），点专辑卡进专辑页。
 *
 * 「歌手简介」这一格**故意不写**：没有数据源，编一段介绍比留白更糟。
 */
export interface ArtistPageProps {
  target: SongPageTarget;
}

/**
 * 歌手页的「回到这里」记忆（2026-11-04 用户：「专辑页点击某个专辑进去后，有退出键
 * 回到之前歌手页所在位置」）。
 *
 * 为什么放模块级而不是 React 状态：点进专辑页时歌手页会整块卸载（`SongPageOverlay`
 * 按 id 换 `key`），状态留不住；退回来是一次**重新挂载**，只能从外面把「看的是哪一档 +
 * 滚到哪」取回来。键是歌手 id，上限 24 个，别让它跟着逛过的歌手无限长。
 */
const ARTIST_VIEW_MEMORY_LIMIT = 24;
const artistViewMemory = new Map<
  number,
  { view: 'songs' | 'albums'; scrollTop: number }
>();

function rememberArtistView(
  artistId: number,
  view: 'songs' | 'albums',
  scrollTop: number,
): void {
  artistViewMemory.delete(artistId);
  artistViewMemory.set(artistId, { view, scrollTop });
  while (artistViewMemory.size > ARTIST_VIEW_MEMORY_LIMIT) {
    const oldest = artistViewMemory.keys().next().value;
    if (oldest === undefined) break;
    artistViewMemory.delete(oldest);
  }
}

export function ArtistPage({ target }: ArtistPageProps): ReactNode {
  const query = useArtistSongs(target.id, true, ARTIST_PAGE_LIMIT);
  const openSongPage = useUi((s) => s.openSongPage);
  /** 这次是「从专辑页返回」还是「新打开」：只有返回才把上次的档位与滚动位置放回去。 */
  const returned = useUi((s) => s.songPageReturned);
  const play = usePlayer((s) => s.play);
  /**
   * 「歌曲 / 专辑」切着看（用户 2026-11-02：「歌手页的热门歌曲显示有上百首歌时就太长了，
   * 很难翻到底下的专辑页…应该可以切换查看歌曲和专辑，都用封面平铺显示」）。
   *
   * 两个区**都留在 DOM 里**、只按 `hidden` 收起：冒烟脚本要在同一次读取里同时数
   * 「热门歌曲」的行数与专辑卡（`apps/desktop/src/main/index.ts` 的 `readSongPage`），
   * 把没选中的那一档卸载掉会让它读不到专辑卡。
   */
  const [view, setView] = useState<'songs' | 'albums'>(() =>
    returned && artistViewMemory.get(target.id)?.view === 'albums' ? 'albums' : 'songs',
  );

  /* 数据先算出来：下面的滚动恢复 effect 的依赖里要用 `songs.length`（放后面会踩 TDZ）。 */
  const songs = query.data?.tracks ?? [];
  const hasMore = query.data?.hasMore === true;
  const albums = albumsOf(songs);
  const cover = coverAt(target.coverUrl, 400);
  const failure = query.error;
  const subtitle = artistSubtitle(songs.length, albums.length, hasMore);

  const viewRef = useRef(view);
  viewRef.current = view;
  const bodyRef = useRef<HTMLDivElement>(null);
  /** 滚到哪儿了（卸载时存进 `artistViewMemory`）。 */
  const scrollRef = useRef(0);
  /**
   * 切换条随滚动收起（用户 2026-11-04：「歌手页往下划的时候，隐藏切换条的显示」）。
   * 往下滚就滑出去、往上滚再滑回来；停在顶部时一直可见。
   */
  const [viewsHidden, setViewsHidden] = useState(false);

  useEffect(() => {
    const element = bodyRef.current;
    if (element === null) return undefined;
    scrollRef.current = element.scrollTop;
    /**
     * 方向按**累计位移**判，不按单次事件：触控板 / 平滑滚动的每帧位移常常只有 1px 不到，
     * 原来「一次跳 2px 以上才算」的写法会漏掉慢速上划，结果切换条一直藏着不出来。
     */
    let travel = 0;
    const onScroll = (): void => {
      const next = element.scrollTop;
      const delta = next - scrollRef.current;
      scrollRef.current = next;
      if (next <= 64) {
        // 已经回到顶部：无条件露出来。
        travel = 0;
        setViewsHidden(false);
        return;
      }
      travel += delta;
      if (travel > 6) {
        // 累计往下 6px：收起。
        travel = 0;
        setViewsHidden(true);
      } else if (travel < -6) {
        // 累计往上 6px：放出。
        travel = 0;
        setViewsHidden(false);
      }
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => element.removeEventListener('scroll', onScroll);
  }, []);

  /* 从专辑页退回来：等内容有了高度再把滚动位置放回去（内容没出来时设 scrollTop 会被夹回 0）。 */
  const restoredRef = useRef(false);
  useEffect(() => {
    if (restoredRef.current) return;
    if (!returned) {
      // 新打开的歌手页从头看起：不还原旧位置（`songPageReturned` 的注释里写了理由）。
      restoredRef.current = true;
      return;
    }
    const saved = artistViewMemory.get(target.id);
    const element = bodyRef.current;
    if (saved === undefined || element === null || songs.length === 0) return;
    restoredRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      element.scrollTop = saved.scrollTop;
      scrollRef.current = element.scrollTop;
      // 回到歌手页时**先把切换条露出来**（2026-11-05 用户反馈「没上划到顶部也不显示」）：
      // 想切档得先看得到；用户再往下滑才会收起。
      setViewsHidden(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [songs.length, target.id, returned]);

  /* 卸载（点进专辑页 / 关闭整页）时把「看哪一档 + 滚到哪」记下来。 */
  useEffect(
    () => () => {
      rememberArtistView(target.id, viewRef.current, scrollRef.current);
    },
    [target.id],
  );

  /** 点专辑卡：换的是**同一层页面**里的目标（外壳不重播进出场，见 `SongPageOverlay` 的注释）。 */
  const openAlbum = (id: number, name: string, coverUrl: string | undefined): void => {
    openSongPage({
      kind: 'album',
      id,
      title: name,
      subtitle: target.title,
      ...(coverUrl === undefined ? {} : { coverUrl }),
    });
  };

  return (
    <section
      className="pi-songpage"
      data-artist-page="true"
      data-artist-id={target.id}
      data-artist-songs={songs.length}
      data-artist-albums={albums.length}
      data-artist-more={hasMore ? 'true' : 'false'}
    >
      <header className="pi-songpage__hero">
        {cover === undefined ? (
          <div className="pi-songpage__cover pi-songpage__cover--artist pi-plcard__cover--empty">
            <Icon name="artist" size={44} />
          </div>
        ) : (
          <img className="pi-songpage__cover pi-songpage__cover--artist" src={cover} alt="" />
        )}
        <div className="pi-songpage__heading">
          <span className="pi-songpage__kind">歌手</span>
          <h2 className="pi-songpage__title">{target.title}</h2>
          <p className="pi-songpage__meta" data-artist-subtitle>
            {subtitle}
          </p>
        </div>
      </header>

      <div className="pi-songpage__body" ref={bodyRef}>
        {failure !== null && failure !== undefined ? (
          <p className="pi-placeholder">{errorMessage(failure)}</p>
        ) : query.isPending ? (
          <p className="pi-placeholder">正在加载…</p>
        ) : songs.length === 0 ? (
          <p className="pi-placeholder">这位歌手还没有能播放的歌。</p>
        ) : (
          <>
            {/* 视图切换：数字放在按钮里，省掉原来每区一行「热门歌曲 144 首 / 专辑 63 张」的小标题。
                往下滚时整条滑出去（`data-hidden`），别挡着封面。 */}
            <div
              className="pi-songpage__views"
              role="group"
              aria-label="查看方式"
              data-hidden={viewsHidden ? 'true' : 'false'}
            >
              <button
                type="button"
                className="pi-songpage__view"
                data-artist-view="songs"
                data-active={view === 'songs' ? 'true' : 'false'}
                aria-pressed={view === 'songs'}
                onClick={() => setView('songs')}
              >
                歌曲
                <span className="pi-songpage__view-count">{songs.length}</span>
              </button>
              {albums.length > 0 ? (
                <button
                  type="button"
                  className="pi-songpage__view"
                  data-artist-view="albums"
                  data-active={view === 'albums' ? 'true' : 'false'}
                  aria-pressed={view === 'albums'}
                  onClick={() => setView('albums')}
                >
                  专辑
                  <span className="pi-songpage__view-count">{albums.length}</span>
                </button>
              ) : null}
            </div>

            {/*
              歌曲档：封面平铺。点一块就播这一首（和 `SongList` 一样由页面自己发播放，
              不经过浮层那套 onSelect）。
            */}
            <section
              className="pi-songpage__section pi-songpage__tracks"
              data-artist-section="hot"
              hidden={view !== 'songs'}
            >
              <div className="pi-grid pi-songpage__songgrid" data-artist-song-grid="true">
                {songs.map((song, index) => {
                  const songCover = coverAt(song.album?.coverUrl, 400);
                  return (
                    <button
                      key={`${song.id}-${index}`}
                      type="button"
                      className="pi-plcard"
                      data-artist-song-card={song.id}
                      title={song.name}
                      onClick={() => play(songs, index)}
                    >
                      {songCover === undefined ? (
                        <div className="pi-plcard__cover pi-plcard__cover--empty">
                          <Icon name="music" size={26} />
                        </div>
                      ) : (
                        <img className="pi-plcard__cover" src={songCover} alt="" loading="lazy" />
                      )}
                      <span className="pi-plcard__name">{song.name}</span>
                      <span className="pi-plcard__meta">{artistNames(song) || '未知歌手'}</span>
                    </button>
                  );
                })}
              </div>
            </section>

            {albums.length > 0 ? (
              <section
                className="pi-songpage__section"
                data-artist-section="albums"
                hidden={view !== 'albums'}
              >
                {/* 复用歌单那套卡片外观（`.pi-grid` + `.pi-plcard`，见 styles/playlist-cards.css），
                    只换数据来源与 `data-*` 钩子：`data-album-card` 给冒烟数卡 / 认专辑名。 */}
                <div className="pi-grid" data-artist-album-grid="true">
                  {albums.map((album) => {
                    const albumCover = coverAt(album.coverUrl, 400);
                    return (
                      <button
                        key={album.id}
                        type="button"
                        className="pi-plcard"
                        data-album-card={album.id}
                        data-album-name={album.name}
                        data-album-count={album.count}
                        title={album.name}
                        onClick={() => openAlbum(album.id, album.name, album.coverUrl)}
                      >
                        {albumCover === undefined ? (
                          <div className="pi-plcard__cover pi-plcard__cover--empty">
                            <Icon name="album" size={26} />
                          </div>
                        ) : (
                          <img className="pi-plcard__cover" src={albumCover} alt="" loading="lazy" />
                        )}
                        <span className="pi-plcard__name">{album.name}</span>
                        <span className="pi-plcard__meta">{album.count} 首在这里</span>
                      </button>
                    );
                  })}
                </div>
              </section>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
