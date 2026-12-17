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
