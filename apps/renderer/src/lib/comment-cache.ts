import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import type { Comment, CommentLikeResult, CommentPage } from '@pi/shared';

/**
 * 评论缓存的小工具（从 `queries.ts` 抽出来，为的是能被单元测试直接覆盖）。
 *
 * 这里解决的问题是「**点了红心没反应**」（2026-10-31 用户反馈）：
 * `useComments` 的缓存键是 `['comments', songId, limit]`（三段的），
 * 而点赞结果的回写用的是 `['comments', songId]`（两段）。
 * React Query 的 `getQueryData` / `setQueryData` 只做**精确匹配** —— 两段 key 取到
 * `undefined`，于是乐观更新没写、`onSuccess` 也因「拿不到原值」直接跳过，
 * 服务端就算点赞成功，界面也纹丝不动。
 *
 * 修法：回写统一走 `setQueriesData` 的**前缀过滤**（`{ queryKey: ['comments', songId] }`），
 * 同一个 songId 下不管挂着几个 limit 的缓存都会被改到。
 */

/** 在无限查询的每一页（热门 + 最新）里改一条评论。 */
export function patchCommentInPages(
  data: InfiniteData<CommentPage> | undefined,
  patch: CommentLikeResult,
): InfiniteData<CommentPage> | undefined {
  if (data === undefined) return data;
  const apply = (rows: Comment[]): Comment[] =>
    rows.map((row) =>
      row.id === patch.commentId
        ? { ...row, liked: patch.liked, likedCount: patch.likedCount }
        : row,
    );
  return {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      hot: apply(page.hot),
      comments: apply(page.comments),
    })),
  };
}

/** 在无限查询的每一页里找一条评论（找不到 = 这一页里没有它）。 */
export function findComment(
  data: InfiniteData<CommentPage> | undefined,
  commentId: number,
): Comment | undefined {
  for (const page of data?.pages ?? []) {
    const hit = [...page.hot, ...page.comments].find((row) => row.id === commentId);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * 把一条评论的点赞结果写进这个 songId 名下**所有**评论缓存（不管 limit 是多少）。
 *
 * 注意：这里**不能**用 `setQueryData(['comments', songId])` —— 那样匹配不到
 * `['comments', songId, limit]`（见本文件头部注释）。
 */
export function applyCommentLike(
  queryClient: QueryClient,
  songId: number,
  patch: CommentLikeResult,
): void {
  queryClient.setQueriesData<InfiniteData<CommentPage>>(
    { queryKey: ['comments', songId] },
    (data) => patchCommentInPages(data, patch),
  );
}
