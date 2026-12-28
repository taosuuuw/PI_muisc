import { describe, expect, it } from 'vitest';
import { NcmClient } from './index.js';

function fakeClient(responses: Record<string, unknown>) {
  const calls: { route: string; params: Record<string, unknown> }[] = [];
  const client = new NcmClient({ getBaseUrl: () => 'http://127.0.0.1:1' });
  client.call = async (route, params = {}) => {
    calls.push({ route, params });
    return responses[route];
  };
  return { client, calls };
}

describe('歌手档案与官方专辑', () => {
  it('解析 /artist/detail：头像升级 https、别名去重、零值计数保留', async () => {
    const fake = fakeClient({
      '/artist/detail': {
        code: 200,
        data: {
          artist: {
            id: 6452,
            name: ' 周杰伦 ',
            avatar: 'http://p1.music.126.net/avatar.jpg',
            alias: ['Jay Chou', '周董', 'Jay Chou'],
            transNames: ['周董', 'Jay'],
            identities: ['作曲', '作曲', '  演唱  '],
            briefDesc: '  华语流行歌手。\n代表作品：多张专辑。  ',
            albumSize: 49,
            musicSize: 0,
            mvSize: 9,
          },
        },
      },
    });
    const profile = await fake.client.artistProfile(6452);
    expect(fake.calls).toEqual([{ route: '/artist/detail', params: { id: 6452 } }]);
    expect(profile).toEqual({
      id: 6452,
      name: '周杰伦',
      avatarUrl: 'https://p1.music.126.net/avatar.jpg?param=640y640',
      description: '华语流行歌手。\n代表作品：多张专辑。',
      aliases: ['Jay Chou', '周董', 'Jay'],
      identities: ['作曲', '演唱'],
      albumCount: 49,
      songCount: 0,
      mvCount: 9,
    });
  });

  it('档案缺 id/name 时返回 undefined，不炸整页', async () => {
    const fake = fakeClient({ '/artist/detail': { data: { artist: { id: 1, alias: [] } } } });
    await expect(fake.client.artistProfile(1)).resolves.toBeUndefined();
  });

  it('解析 /artist/album 分页：封面兜底、发行时间与官方曲目数', async () => {
    const fake = fakeClient({
      '/artist/album': {
        code: 200,
        more: true,
        hotAlbums: [
          {
            id: 403900711,
            name: ' 太阳之子 ',
            picUrl: 'http://p1.music.126.net/a.jpg',
            publishTime: 1774409488576,
            size: 13,
            company: ' 某唱片 ',
          },
          { id: 88, name: '无封面专辑', blurPicUrl: 'https://p2.music.126.net/b.jpg', size: 0 },
          { id: 0, name: '无效' },
          null,
        ],
      },
    });
    const page = await fake.client.artistAlbums(6452, 30, 20);
    expect(fake.calls).toEqual([
      { route: '/artist/album', params: { id: 6452, offset: 30, limit: 20 } },
    ]);
    expect(page).toEqual({
      albums: [
        {
          id: 403900711,
          name: '太阳之子',
          coverUrl: 'https://p1.music.126.net/a.jpg?param=400y400',
          releaseTime: 1774409488576,
          trackCount: 13,
          company: '某唱片',
        },
        {
          id: 88,
          name: '无封面专辑',
          coverUrl: 'https://p2.music.126.net/b.jpg?param=400y400',
        },
      ],
      hasMore: true,
    });
  });

  it('more 缺失时按原始条目数推断，空响应给空列表', async () => {
    const full = fakeClient({
      '/artist/album': {
        hotAlbums: [
          { id: 1, name: 'A' },
          { id: 2, name: 'B' },
        ],
      },
    });
    const page = await full.client.artistAlbums(1, 0, 2);
    expect(page.hasMore).toBe(true);
    expect(page.albums.map((album) => album.id)).toEqual([1, 2]);
    const empty = fakeClient({ '/artist/album': { hotAlbums: [] } });
    await expect(empty.client.artistAlbums(1)).resolves.toEqual({ albums: [], hasMore: false });
  });
});

describe('关注歌手（账号同步）', () => {
  function pagedClient(pages: unknown[]) {
    const calls: { route: string; params: Record<string, unknown> }[] = [];
    const client = new NcmClient({ getBaseUrl: () => 'http://127.0.0.1:1' });
    client.call = async (route, params = {}) => {
      calls.push({ route, params });
      return pages[Math.min(calls.length - 1, pages.length - 1)];
    };
    return { client, calls };
  }

  it('把 data 当数组读，按实际条数推进 offset，第二页命中', async () => {
    const fake = pagedClient([
      { code: 200, data: [{ id: 1 }, { id: 2 }], hasMore: true, count: 5 },
      { code: 200, data: [{ id: 3 }, { id: 4 }, { id: 5 }], hasMore: false, count: 5 },
    ]);
    await expect(fake.client.isArtistFollowed(4)).resolves.toBe(true);
    expect(fake.calls).toEqual([
      { route: '/artist/sublist', params: { limit: 100, offset: 0, total: 'true' } },
      { route: '/artist/sublist', params: { limit: 100, offset: 2, total: 'true' } },
    ]);
  });

  it('翻完没有就是没关注；缺 hasMore 时用 count 判断是否还有下一页', async () => {
    const fake = pagedClient([
      { code: 200, data: [{ id: 1 }], count: 2 },
      { code: 200, data: [{ id: 2 }], count: 2 },
    ]);
    await expect(fake.client.isArtistFollowed(99)).resolves.toBe(false);
    expect(fake.calls.map((c) => c.params.offset)).toEqual([0, 1]);
    const empty = pagedClient([{ code: 200, data: [], hasMore: false, count: 0 }]);
    await expect(empty.client.isArtistFollowed(1)).resolves.toBe(false);
    expect(empty.calls).toHaveLength(1);
  });

  it('读列表失败要抛错，不能把「没读到」当成「没关注」', async () => {
    const denied = pagedClient([{ code: 301, message: '需要登录' }]);
    await expect(denied.client.isArtistFollowed(1)).rejects.toThrow('需要登录');
  });

  it('关注传 t=1、取消传 t=0，code=200 才算成功', async () => {
    const ok = fakeClient({ '/artist/sub': { code: 200, message: 'success', data: null } });
    await expect(ok.client.setArtistFollowed(96237339, true)).resolves.toBe(true);
    await expect(ok.client.setArtistFollowed(96237339, false)).resolves.toBe(false);
    expect(ok.calls).toEqual([
      { route: '/artist/sub', params: { id: 96237339, t: 1 } },
      { route: '/artist/sub', params: { id: 96237339, t: 0 } },
    ]);
    const failed = fakeClient({ '/artist/sub': { code: 301, message: '需要登录' } });
    await expect(failed.client.setArtistFollowed(1, true)).rejects.toThrow('需要登录');
  });

  it('followedArtists 翻完所有页，头像升级 https、取 320，脏条目与重复 id 被跳过', async () => {
    const fake = pagedClient([
      {
        code: 200,
        data: [
          { id: 1, name: ' 乌托邦P ', picUrl: 'http://p3.music.126.net/a.jpg' },
          { id: 2, name: '   ' },
          { id: 1, name: '重复' },
        ],
        hasMore: true,
        count: 3,
      },
      {
        code: 200,
        data: [
          { id: 3, name: '月詠み', img1v1Url: 'https://p2.music.126.net/b.jpg' },
          { id: 0, name: '无效' },
          null,
        ],
        hasMore: false,
        count: 3,
      },
    ]);
    await expect(fake.client.followedArtists()).resolves.toEqual([
      { id: 1, name: '乌托邦P', avatarUrl: 'https://p3.music.126.net/a.jpg?param=320y320' },
      { id: 3, name: '月詠み', avatarUrl: 'https://p2.music.126.net/b.jpg?param=320y320' },
    ]);
    expect(fake.calls.map((c) => c.params.offset)).toEqual([0, 3]);
    expect(fake.calls.every((c) => c.route === '/artist/sublist')).toBe(true);
  });

  it('followedArtists 读列表失败同样抛错，不返回半份假名单', async () => {
    const denied = pagedClient([{ code: 301, message: '需要登录' }]);
    await expect(denied.client.followedArtists()).rejects.toThrow('需要登录');
  });
});
