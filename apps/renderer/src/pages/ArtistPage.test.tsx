import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtistAlbumPage, ArtistProfile, Song } from '@pi/shared';

const queries = vi.hoisted(() => ({
  songs: vi.fn(),
  profile: vi.fn(),
  albums: vi.fn(),
  account: vi.fn(),
  likedIds: vi.fn(),
  catalog: vi.fn(),
  followed: vi.fn(),
  setFollowed: vi.fn(),
}));
vi.mock('../lib/queries', () => ({
  useArtistSongs: queries.songs,
  useArtistProfile: queries.profile,
  useArtistAlbums: queries.albums,
  useAccount: queries.account,
  useLikedSongIds: queries.likedIds,
  useArtistSongCatalog: queries.catalog,
  useArtistFollowed: queries.followed,
  useSetArtistFollowed: queries.setFollowed,
}));
vi.mock('../state/ui', () => ({
  useUi: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ openSongPage: vi.fn(), songPageReturned: false, openLogin: vi.fn() }),
}));
vi.mock('../state/player', () => ({
  usePlayer: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ play: vi.fn(), currentSong: undefined, status: 'idle' }),
}));

import { ArtistPage } from './ArtistPage';

const artist = { id: 6452, name: '周杰伦' };
const songs: Song[] = Array.from({ length: 10 }, (_, index) => ({
  id: 1000 + index,
  name: `热门歌曲 ${index + 1}`,
  artists: [{ id: artist.id, name: artist.name }],
  album: { id: 200 + (index % 3), name: `热歌专辑 ${(index % 3) + 1}` },
  durationMs: 180_000 + index * 1000,
}));
const profile: ArtistProfile = {
  id: artist.id,
  name: '周杰伦',
  avatarUrl: 'https://p1.music.126.net/avatar.jpg?param=640y640',
  description: '华语流行歌手。'.repeat(30),
  aliases: ['Jay Chou', '周董'],
  identities: ['作曲', '演唱'],
  albumCount: 49,
  songCount: 591,
  mvCount: 9,
};
const albums: ArtistAlbumPage = {
  albums: [
    { id: 88, name: '范特西', releaseTime: 1_000_000_000_000, trackCount: 10 },
    {
      id: 403900711,
      name: '太阳之子',
      releaseTime: 1_774_409_488_576,
      trackCount: 13,
      company: '某唱片',
    },
  ],
  hasMore: false,
};
const likedSongs: Song[] = Array.from({ length: 4 }, (_, index) => ({
  id: 2000 + index,
  name: `收藏歌曲 ${index + 1}`,
  artists: [{ id: 900 + index, name: `收藏歌手 ${index + 1}` }],
  album: { id: 300 + index, name: `收藏专辑 ${index + 1}` },
  durationMs: 200_000 + index * 1500,
}));
const target = { kind: 'artist' as const, id: artist.id, title: '目标中的歌手名' };
const ready = (data: unknown) => ({
  data,
  isPending: false,
  isSuccess: true,
  isError: false,
  error: null,
});
const catalogPages = (tracks: readonly Song[], hasNextPage = false) => ({
  data: { pages: [{ tracks, hasMore: hasNextPage }] },
  isPending: false,
  isSuccess: true,
  isError: false,
  error: null,
  hasNextPage,
  isFetchingNextPage: false,
  isFetchNextPageError: false,
  fetchNextPage: vi.fn(),
});
const artistFavoriteIndexes = [0, 2, 4, 6, 8] as const;
const USER_ID = 1370613288;
const idleFollow = {
  mutate: vi.fn(),
  reset: vi.fn(),
  isPending: false,
  isError: false,
  error: null,
  variables: undefined,
};

describe('ArtistPage Apple Music 式信息层级', () => {
  beforeEach(() => {
    queries.songs.mockReturnValue(ready({ tracks: songs, hasMore: false }));
    queries.profile.mockReturnValue(ready(profile));
    queries.albums.mockReturnValue(ready(albums));
    queries.account.mockReturnValue(ready({ loggedIn: true, userId: USER_ID }));
    queries.likedIds.mockReturnValue(
      ready([
        ...likedSongs.map((song) => song.id),
        ...artistFavoriteIndexes.map((index) => songs[index]!.id),
      ]),
    );
    queries.catalog.mockReturnValue(catalogPages(songs));
    queries.followed.mockReturnValue(ready({ followed: false }));
    queries.setFollowed.mockReturnValue(idleFollow);
  });

  it('依次呈现英雄区、歌手详情、最新发行、折叠热歌和官方专辑', () => {
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    const order = [
      'data-artist-hero',
      'data-artist-section="details"',
      'data-artist-section="latest"',
      'data-artist-section="hot"',
      'data-artist-section="albums"',
    ];
    const positions = order.map((token) => html.indexOf(token));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(html).toContain('<h3 class="pi-artist__heading">关于歌手</h3>');
    expect(html).not.toContain('>歌手详情</h3>');
    expect(html).not.toContain('pi-artist__panel-title');
    const hotSection = html.slice(
      html.indexOf('data-artist-section="hot"'),
      html.indexOf('data-artist-section="albums"'),
    );
    expect(hotSection).not.toContain('pi-artist__count');
    const songGridAt = hotSection.indexOf('data-artist-song-grid="true"');
    const songsToggleAt = hotSection.indexOf('data-artist-songs-toggle="true"');
    expect(songGridAt).toBeGreaterThan(-1);
    expect(songsToggleAt).toBeGreaterThan(songGridAt);
    expect(hotSection).toContain('aria-expanded="false"');
    expect(hotSection).toContain('查看全部 10 首');
    expect(hotSection).not.toContain('>收起');
    expect(html).toContain('data-artist-profile="true"');
    expect(html).toContain('data-artist-avatar="image"');
    expect(html).toContain('class="pi-artist__ambient"');
    expect(html).toContain('alt="周杰伦 头像"');
    expect(html).not.toContain('pi-artist__portrait');
    expect(html).toContain('data-artist-latest="403900711"');
    expect(html).not.toContain('data-artist-subtitle');
    expect(html).not.toContain('pi-artist__subtitle');
    expect(html).not.toContain('>歌手</span>');
    expect(html).not.toContain('Jay Chou');
    expect(html).toContain('<dt>首歌曲</dt><dd>591</dd>');
    expect(html).toContain('华语流行歌手。');
    expect(html).toContain('data-artist-bio-toggle="true"');
    expect(html).toContain('2026年3月25日 · 13 首歌曲');
    expect(html).toContain('data-artist-carousel="true"');
    expect(html.match(/class="pi-artist__carousel-track"/g)?.length).toBe(1);
    expect(html).toContain('最新发行</p>');
    expect(html).toContain('已收藏歌曲</p>');
    const carouselHtml = html.slice(
      html.indexOf('data-artist-carousel="true"'),
      html.indexOf('data-artist-section="hot"'),
    );
    // 只展示当前歌手被收藏的前四首；第五首仍留在完整收藏页，其他歌手的喜欢不混入。
    for (const index of artistFavoriteIndexes.slice(0, 4)) {
      expect(carouselHtml).toContain(songs[index]!.name);
    }
    expect(carouselHtml).not.toContain(songs[8]!.name);
    expect(html).not.toContain('收藏歌曲 1');
    expect(html).not.toContain('pi-artist__latest-arrow');
    // 常规状态不带键盘焦点标记，左右键由样式保持透明且不接收指针。
    expect(html).not.toContain('data-key-focus="true"');
    expect(html).toContain('aria-label="上一项"');
    expect(html).toContain('aria-label="下一项"');
    expect(html).toContain('aria-label="查看已收藏歌曲"');
    expect(html).toContain('aria-label="查看全部已收藏歌曲"');
    expect(html).toContain('查看全部 5 首');
    expect(html).toContain('pi-artist__carousel-control--previous');
    expect(html).toContain('pi-artist__carousel-control--next');
    expect(html.match(/data-active="true"/g)?.length).toBe(1);
    expect(html).toContain('某唱片');
    expect((html.match(/class="pi-songrow"/g) ?? []).length).toBe(8);
    expect(html).toContain('data-song-list-count="8"');
    expect(html).toContain('查看全部 10 首');
    expect(html).toContain('data-album-card="403900711"');
    expect(html).toContain('data-album-card="88"');
    expect(html).toContain('2001年 · 10 首歌曲');
  });

  it('档案缺失时用名字首字兜底；官方专辑为空时明确标出热歌派生', () => {
    queries.songs.mockReturnValue(ready({ tracks: songs.slice(0, 3), hasMore: false }));
    queries.profile.mockReturnValue(ready(null));
    queries.albums.mockReturnValue(ready({ albums: [], hasMore: false }));
    queries.account.mockReturnValue(ready({ loggedIn: false }));
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(html).toContain('data-artist-profile="false"');
    expect(html).toContain('data-artist-avatar="initial"');
    expect(html).toContain('pi-artist__portrait');
    expect(html).toContain('>目标中的歌手名</h2>');
    expect(html).toContain('data-artist-latest=""');
    expect(html).toContain('暂无可展示的最新发行。');
    expect(html).toContain('登录后在这里查看你收藏的歌曲。');
    expect(html).not.toContain('收藏歌曲 1');
    expect(html).not.toContain('查看全部已收藏歌曲');
    expect(html).toContain('发行资料暂时取不到，先展示热门歌曲里出现的专辑。');
    expect(html).toContain('data-album-card="200"');
    expect(html).toContain('热门歌曲里的 1 首');
    expect(html).not.toContain('data-latest-album-card');
    expect(html).not.toContain('data-artist-songs-toggle');
  });

  it('收藏轮播先等账号落定，再区分加载、空收藏与访客提示', () => {
    const pending = { data: undefined, isPending: true, isError: false, error: null };
    queries.account.mockReturnValue(pending);
    const loading = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(loading).toContain('正在读取已收藏歌曲…');
    expect(loading).not.toContain('登录后在这里查看你收藏的歌曲。');

    queries.account.mockReturnValue(ready({ loggedIn: true, userId: USER_ID }));
    queries.likedIds.mockReturnValue(ready([]));
    const empty = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(empty).toContain('还没有收藏歌曲，去给喜欢的歌点个爱心吧。');
    expect(empty).not.toContain('登录后在这里查看你收藏的歌曲。');
  });
});

describe('歌手页关注按钮（与网易云账号同步）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queries.songs.mockReturnValue(ready({ tracks: songs, hasMore: false }));
    queries.profile.mockReturnValue(ready(profile));
    queries.albums.mockReturnValue(ready(albums));
    queries.account.mockReturnValue(ready({ loggedIn: true, userId: USER_ID }));
    queries.likedIds.mockReturnValue(ready([]));
    queries.catalog.mockReturnValue(catalogPages(songs));
    queries.followed.mockReturnValue(ready({ followed: false }));
    queries.setFollowed.mockReturnValue(idleFollow);
  });
  const buttonTag = (html: string): string =>
    html.match(/<button[^>]*data-artist-follow="true"[^>]*>/)?.[0] ?? '';

  it('按钮在「关于歌手」简介下方、原来的身份标签位置，未关注时显示「关注歌手」', () => {
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    const heroEndAt = html.indexOf('</header>');
    const detailsAt = html.indexOf('data-artist-section="details"');
    const bioAt = html.indexOf('data-artist-bio="true"');
    const followAt = html.indexOf('data-artist-follow="true"');
    const tracksAt = html.indexOf('data-artist-section="hot"');
    expect(heroEndAt).toBeGreaterThan(-1);
    expect(detailsAt).toBeGreaterThan(heroEndAt);
    expect(bioAt).toBeGreaterThan(detailsAt);
    expect(followAt).toBeGreaterThan(bioAt);
    expect(tracksAt).toBeGreaterThan(followAt);
    expect(html.slice(0, heroEndAt)).not.toContain('data-artist-follow="true"');
    expect(html).not.toContain('pi-artist__chips');
    expect(html).not.toContain('音乐身份');
    expect(html).not.toContain('>作曲<');
    expect(html).not.toContain('>演唱<');
    expect(buttonTag(html)).toContain('data-artist-follow-state="unfollowed"');
    expect(buttonTag(html)).toContain('aria-pressed="false"');
    expect(buttonTag(html)).not.toContain('disabled');
    expect(html).toContain('关注歌手');
    expect(html).not.toContain('data-artist-follow-hint');
    expect(queries.followed).toHaveBeenCalledWith(artist.id, USER_ID);
    expect(queries.setFollowed).toHaveBeenCalledWith(USER_ID);
  });

  it('档案里没有任何音乐身份标签时，关注按钮照样出现在简介下方', () => {
    queries.profile.mockReturnValue(ready({ ...profile, identities: [] }));
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(html.indexOf('data-artist-follow="true"')).toBeGreaterThan(html.indexOf('data-artist-bio="true"'));
    expect(buttonTag(html)).toContain('data-artist-follow-state="unfollowed"');
    expect(html).toContain('关注歌手');
  });

  it('网易云那边已关注时显示「已关注」与对勾，按钮仍可点（用于取消关注）', () => {
    queries.followed.mockReturnValue(ready({ followed: true }));
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(html)).toContain('data-artist-follow-state="followed"');
    expect(buttonTag(html)).toContain('aria-pressed="true"');
    expect(buttonTag(html)).not.toContain('disabled');
    expect(html).toContain('已关注');
    expect(html).toContain('M5 12.5l4.5 4.5L19 7.5');
    expect(html).not.toContain('关注歌手');
  });

  it('访客仍看得到「关注歌手」，按钮可点（交给登录弹窗），且不去问关注状态', () => {
    queries.account.mockReturnValue(ready({ loggedIn: false }));
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(html)).toContain('data-artist-follow-state="guest"');
    expect(buttonTag(html)).not.toContain('disabled');
    expect(html).toContain('关注歌手');
    expect(html).not.toContain('已关注');
    expect(queries.followed).toHaveBeenCalledWith(artist.id, undefined);
  });

  it('账号或关注状态还在读时按钮先锁住，不让人误以为没关注', () => {
    queries.account.mockReturnValue({ data: undefined, isPending: true, isError: false, error: null });
    const accountPending = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(accountPending)).toContain('data-artist-follow-state="checking"');
    expect(buttonTag(accountPending)).toContain('aria-busy="true"');
    expect(buttonTag(accountPending)).toContain('disabled');

    queries.account.mockReturnValue(ready({ loggedIn: true, userId: USER_ID }));
    queries.followed.mockReturnValue({ data: undefined, isPending: true, isError: false, error: null });
    const statePending = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(statePending)).toContain('data-artist-follow-state="checking"');
    expect(buttonTag(statePending)).toContain('disabled');
    expect(statePending).not.toContain('data-artist-follow-hint');
  });

  it('提交中锁定按钮并给出方向：关注中… / 取消中…', () => {
    queries.setFollowed.mockReturnValue({
      ...idleFollow,
      isPending: true,
      variables: { artistId: artist.id, follow: true },
    });
    const following = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(following)).toContain('data-artist-follow-state="pending"');
    expect(buttonTag(following)).toContain('aria-busy="true"');
    expect(buttonTag(following)).toContain('disabled');
    expect(following).toContain('关注中…');

    queries.followed.mockReturnValue(ready({ followed: true }));
    queries.setFollowed.mockReturnValue({
      ...idleFollow,
      isPending: true,
      variables: { artistId: artist.id, follow: false },
    });
    const unfollowing = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(unfollowing).toContain('取消中…');
    expect(buttonTag(unfollowing)).toContain('aria-pressed="true"');
  });

  it('写入失败保留原状态，并在按钮下方用 alert 说明原因', () => {
    queries.setFollowed.mockReturnValue({
      ...idleFollow,
      isError: true,
      error: new Error("Error invoking remote method 'ncm:artist-follow': Error: 这个功能需要先登录网易云账号。"),
      variables: { artistId: artist.id, follow: true },
    });
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(html)).toContain('data-artist-follow-state="unfollowed"');
    expect(buttonTag(html)).not.toContain('disabled');
    expect(html).toContain('data-artist-follow-hint="true"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('关注失败：这个功能需要先登录网易云账号。');
  });

  it('关注状态没读到时如实说明并可点一下重试，不冒充「未关注」', () => {
    queries.followed.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error('网络错误'),
    });
    const html = renderToStaticMarkup(<ArtistPage target={target} />);
    expect(buttonTag(html)).toContain('data-artist-follow-state="unknown"');
    expect(buttonTag(html)).not.toContain('disabled');
    expect(buttonTag(html)).toContain('aria-pressed="false"');
    expect(html).toContain('重新读取');
    expect(html).toContain('关注状态没读到，点一下重试');
    expect(html).toContain('role="status"');
  });
});
