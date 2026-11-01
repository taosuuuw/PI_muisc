import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import type { Comment, CommentPage } from '@pi/shared';
import { describe, expect, it } from 'vitest';
import { applyCommentLike, findComment, patchCommentInPages } from './comment-cache';

/**
 * 回归测试：**点赞结果必须写进 `['comments', songId, limit]` 那条缓存**。
 *
 * 背景（2026-10-31 用户反馈「点赞没反应」）：旧实现用
 * `getQueryData(['comments', songId])` / `setQueryData(['comments', songId])` 回写，
 * 但真实缓存键是三段的。React Query 的精确匹配让这两步全部落空 ——
 * 服务端点赞成功，界面一点变化都没有。下面的用例按**真实键结构**种缓存，
 * 旧实现会红、现在必须绿。
 */

function makeComment(id: number, liked: boolean, likedCount: number): Comment {
  return {
    id,
    content: `${id} 号评论`,
    time: 0,
    likedCount,
    liked,
    user: { id: 1, nickname: '听歌的人' },
  };
}

function makePage(ids: readonly number[], hotIds: readonly number[] = []): CommentPage {
  return {
    total: ids.length + hotIds.length,
    hasMore: false,
    hot: hotIds.map((id) => makeComment(id, false, 3)),
    comments: ids.map((id) => makeComment(id, false, 1)),
  };
}

function seed(client: QueryClient, songId: number, limit: number, page: CommentPage): void {
  client.setQueryData(['comments', songId, limit], {
    pages: [page],
    pageParams: [0],
  });
}

describe('评论点赞缓存（applyCommentLike）', () => {
  it('同一个 songId 下所有 limit 的缓存都会更新（热门与最新都改）', () => {
    const client = new QueryClient();
    seed(client, 7, 20, makePage([42, 43], [42]));
    seed(client, 7, 50, makePage([42]));

    applyCommentLike(client, 7, { commentId: 42, liked: true, likedCount: 4 });

    const twenty = client.getQueryData<InfiniteData<CommentPage>>(['comments', 7, 20]);
    const fifty = client.getQueryData<InfiniteData<CommentPage>>(['comments', 7, 50]);
    expect(findComment(twenty, 42)).toMatchObject({ liked: true, likedCount: 4 });
    // 热门列表里的同一条也要改（同一 id 会同时出现在 hot 与 comments）。
    expect(twenty?.pages[0]?.hot[0]).toMatchObject({ liked: true, likedCount: 4 });
    expect(fifty?.pages[0]?.comments[0]).toMatchObject({ liked: true, likedCount: 4 });
    // 没被点到的那条不动。
    expect(findComment(twenty, 43)).toMatchObject({ liked: false, likedCount: 1 });
  });

  it('别的歌缓存不受影响', () => {
    const client = new QueryClient();
    seed(client, 7, 20, makePage([42]));
    seed(client, 8, 20, makePage([42]));

    applyCommentLike(client, 7, { commentId: 42, liked: true, likedCount: 2 });

    const other = client.getQueryData<InfiniteData<CommentPage>>(['comments', 8, 20]);
    expect(findComment(other, 42)).toMatchObject({ liked: false, likedCount: 1 });
  });

  it('精确 key（两段）不是真实缓存键 —— 这是旧实现失效的原因', () => {
    const client = new QueryClient();
    seed(client, 7, 20, makePage([42]));

    // 真实缓存键是三段的；两段 key 拿不到东西。
    expect(client.getQueryData(['comments', 7])).toBeUndefined();
    expect(client.getQueryData(['comments', 7, 20])).toBeDefined();
  });

  it('缓存不存在时不抛错', () => {
    const client = new QueryClient();
    expect(() =>
      applyCommentLike(client, 99, { commentId: 1, liked: true, likedCount: 1 }),
    ).not.toThrow();
  });

  it('patchCommentInPages 对 undefined 原样返回', () => {
    expect(
      patchCommentInPages(undefined, { commentId: 1, liked: true, likedCount: 1 }),
    ).toBeUndefined();
  });
});
