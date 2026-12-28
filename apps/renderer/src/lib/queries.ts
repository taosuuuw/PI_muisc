import { useEffect } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import type {
  CommentLikeResult,
  CommentPage,
  Lyric,
  LyricSourceMode,
  PlayerBackground,
  Quality,
  Settings,
  Song,
} from '@pi/shared';
import { CH, EVT, invoke, subscribeEvent } from '../bridge';
import { applyCommentLike, findComment, patchCommentInPages } from './comment-cache';

/**
 * 数据访问层：把 IPC 通道包装成 React Query 的查询。
 *
 * 为什么全部走 React Query 而不是自己写 useState + useEffect：
 * 缓存、去重、加载态、失败重试、窗口切换后的复用全都是白拿的，
 * 而且「登录态变了要重新拉数据」只需要 invalidateQueries。
 */

/** 当前账号能力（是否登录、昵称头像、VIP、音质上限）。 */
export function useAccount() {
  const queryClient = useQueryClient();

  // 主进程在登录成功后主动推送，渲染进程不需要轮询。
  useEffect(
    () =>
      subscribeEvent(EVT.accountChanged, (capability) => {
        queryClient.setQueryData(['capability'], capability);
        void queryClient.invalidateQueries({ queryKey: ['library'] });
        void queryClient.invalidateQueries({ queryKey: ['like-check', 'all'] });
      }),
    [queryClient],
  );

  return useQuery({
    queryKey: ['capability'],
    queryFn: () => invoke(CH.accountCapability),
    // 账号信息变化不频繁，且登录成功会推送；30 秒内不重复问。
    staleTime: 30_000,
  });
}

/** 退出登录。 */
export function useLogout(): () => void {
  const queryClient = useQueryClient();
  return () => {
    void invoke(CH.authLogout).then(() => queryClient.invalidateQueries());
  };
}

/** 最近听过（最近一周）。 */
export function useRecentTracks(enabled: boolean, limit = 100) {
  return useQuery({
    queryKey: ['library', 'recent', limit],
    queryFn: () => invoke(CH.libraryRecent, { offset: 0, limit }),
    enabled,
  });
}

/** 当前账号全部已喜欢歌曲的 ID；供歌手页求「该歌手歌曲 ∩ 我喜欢」的交集。 */
export function useLikedSongIds(enabled: boolean) {
  return useQuery({
    queryKey: ['like-check', 'all'],
    queryFn: async () => (await invoke(CH.ncmLikeCheck, { songIds: [] })).liked,
    enabled,
    staleTime: 30_000,
  });
}

/**
 * 我喜欢的音乐（可翻页）。
 *
 * 第十六轮第 4 条(c)：用户要求拼贴视图里「可以一直拖拽看其他歌曲的拼贴，直到没有歌曲可以加载」。
 * 一次 `limit` 最多 200（`PagedRequestSchema` 的上限，见 `packages/ipc/src/index.ts:246-249`），
 * 所以「一直拖」必须靠 offset 翻页，而不是把 limit 一路调大。
 *
 * 拼贴墙专用的无限列表。offset 用**已拿到的曲目数**推进（不是页数 × limit），
 * 这样最后一页不满时也不会跳号漏歌。
 */
export function useLikedTracksPaged(enabled: boolean, limit = 100) {
  return useInfiniteQuery({
    queryKey: ['library', 'liked', 'paged', limit],
    queryFn: ({ pageParam }) => invoke(CH.libraryLiked, { offset: pageParam, limit }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.hasMore
        ? allPages.reduce((count, page) => count + page.tracks.length, 0)
        : undefined,
    enabled,
  });
}

/** 我的歌单（含收藏来的）。 */
export function useMyPlaylists(enabled: boolean) {
  return useQuery({
    queryKey: ['library', 'playlists'],
    queryFn: () => invoke(CH.libraryMyPlaylists),
    enabled,
  });
}

/**
 * 新建歌单（用户 m06982 第 1 条：空白卡片点一下命名就建）。
 *
 * 成功后只让歌单列表失效：新歌单的封面/曲目数由列表接口下一次请求给出，
 * 不在本地拼一个可能与云端不一致的对象。
 */
export function useCreatePlaylist() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => invoke(CH.libraryPlaylistCreate, { name }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['library', 'playlists'] });
    },
  });
}

/** 往歌单里加歌 / 从歌单里删歌。改完让这个歌单的曲目页与歌单列表都失效。 */
export function useEditPlaylistTracks() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { playlistId: number; trackIds: number[]; op?: 'add' | 'del' }) =>
      invoke(CH.libraryPlaylistEditTracks, args),
    onSuccess: (_result, args) => {
      void queryClient.invalidateQueries({ queryKey: ['library', 'playlist', args.playlistId] });
      void queryClient.invalidateQueries({ queryKey: ['library', 'playlists'] });
    },
  });
}

/** 每日推荐。 */
export function useRecommend(enabled: boolean) {
  return useQuery({
    queryKey: ['library', 'recommend'],
    queryFn: () => invoke(CH.libraryRecommend),
    enabled,
  });
}

/** 推荐歌单（`/personalized`）。 */
export function usePersonalizedPlaylists(enabled: boolean, limit = 12) {
  return useQuery({
    queryKey: ['library', 'personalized', limit],
    queryFn: () => invoke(CH.libraryPersonalized, { limit }),
    enabled,
  });
}

/**
 * 私人雷达。
 *
 * 它和「每日推荐」不是一回事：每日推荐每天零点换一批固定歌曲，
 * 私人雷达是**同一个歌单 id、内容按你的历史实时生成**，所以不设 staleTime 之外的缓存。
 */
export function useRadar(enabled: boolean) {
  return useQuery({
    queryKey: ['library', 'radar'],
    queryFn: () => invoke(CH.libraryRadar),
    enabled,
  });
}

/** 推荐新音乐（`/personalized/newsong`）。 */
export function useNewSongs(enabled: boolean, limit = 10) {
  return useQuery({
    queryKey: ['library', 'new-songs', limit],
    queryFn: () => invoke(CH.libraryNewSongs, { limit }),
    enabled,
  });
}

/**
 * 歌手的歌曲（用户第九轮第 2 条：点播放页名片里的歌手名）。
 *
 * `enabled` 由调用方给（浮层没开就不发请求），另外 `id <= 0` 一律不发：
 * 上游没有 id 时拿名字去搜是另一条路（搜索页），不该在这里偷偷发请求。
 */
export function useArtistSongs(id: number, enabled: boolean, limit = 50) {
  return useQuery({
    queryKey: ['library', 'artist-songs', id, limit],
    queryFn: () => invoke(CH.libraryArtistSongs, { id, limit }),
    enabled: enabled && id > 0,
  });
}

/** 歌手完整歌曲目录分页；接口每次上限 200，用于按歌手精确筛选已收藏作品。 */
export function useArtistSongCatalog(id: number, enabled: boolean, limit = 200) {
  return useInfiniteQuery({
    queryKey: ['library', 'artist-catalog', id, limit],
    queryFn: ({ pageParam }) => invoke(CH.libraryArtistSongs, { id, offset: pageParam, limit }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) => {
      if (!lastPage.hasMore || lastPage.tracks.length === 0) return undefined;
      return allPages.reduce((count, page) => count + page.tracks.length, 0);
    },
    enabled: enabled && id > 0,
  });
}

/** 歌手公开档案：头像、简介与作品计数；与热歌查询互不阻塞。 */
export function useArtistProfile(id: number, enabled: boolean) {
  return useQuery({
    queryKey: ['library', 'artist-profile', id],
    queryFn: () => invoke(CH.libraryArtistProfile, { id }),
    enabled: enabled && id > 0,
  });
}

/** 歌手官方专辑列表（含发行时间），歌手主页资料区与专辑区共用。 */
export function useArtistAlbums(id: number, enabled: boolean, limit = 50) {
  return useQuery({
    queryKey: ['library', 'artist-albums', id, limit],
    queryFn: () => invoke(CH.libraryArtistAlbums, { id, limit }),
    enabled: enabled && id > 0,
  });
}

/** 专辑的曲目（用户第九轮第 2 条：点播放页名片里的专辑名）。 */
export function useAlbumSongs(id: number, enabled: boolean, limit = 100) {
  return useQuery({
    queryKey: ['library', 'album-songs', id, limit],
    queryFn: () => invoke(CH.libraryAlbumSongs, { id, limit }),
    enabled: enabled && id > 0,
  });
}

/* ------------------------------------------------------------------ *
 * 设置与音源
 * ------------------------------------------------------------------ */

/** 应用设置。多处读同一份缓存，所以 key 是固定的 `['settings']`。 */
export function useSettings() {
  return useQuery({
    queryKey: ['settings'],
    queryFn: () => invoke(CH.settingsGet),
    staleTime: 30_000,
  });
}

/**
 * 听歌时长热点图（主人本轮）：「快捷设置 → 账号」里那块方格阵的数据。
 *
 * 数据是主进程按天记的（见 `apps/desktop/src/main/listening-stats.ts`），
 * 每 30 秒结一次账，所以这里 60 秒内不重复问；打开账号分页时才会启用。
 */
export function useListeningStats(enabled: boolean) {
  return useQuery({
    queryKey: ['listening-stats'],
    queryFn: () => invoke(CH.listeningStats),
    enabled,
    staleTime: 60_000,
  });
}

/**
 * 播放页自定义背景（主人本轮第 1 条）。
 *
 * 设置里存的是**文件名**（`playerBackground.id`），图本身的字节在主进程那边
 * （`userData/player-background/`），所以这里把字节取回来变成 `data:` 地址，
 * 直接就能塞进 `<img src>`（CSP 的 `img-src` 白名单里有 `data:`）。
 *
 * key 里带 id：这张图不会自己变，换了图必然换 id，所以 `staleTime: Infinity` 是安全的。
 */
export function usePlayerBackground(): {
  readonly dataUrl: string | null;
  readonly setting: PlayerBackground | null;
  readonly missing: boolean;
} {
  const settings = useSettings();
  const setting = settings.data?.playerBackground ?? null;
  const id = setting?.id ?? '';
  const query = useQuery({
    queryKey: ['playerBackground', id],
    queryFn: () => invoke(CH.backgroundRead, { id }),
    enabled: id !== '',
    staleTime: Infinity,
  });
  if (id === '' || setting === null) return { dataUrl: null, setting: null, missing: false };
  return {
    dataUrl: query.data?.dataUrl ?? null,
    setting,
    missing: query.data?.missing === true,
  };
}

/**
 * 裁切参数 → 封面层的内联样式（非破坏性裁切）。
 *
 * 两个自由度映射到两个现成的 CSS 口子，一行都不新加渲染路径：
 *   · `zoom` → `--pi-cover-scale`。封面那支漂移动画的每一帧都是
 *     `transform: … scale(var(--pi-cover-scale))`，所以把它换掉就等于「连漂移一起放大」，
 *     不会出现「放大被动画覆盖掉」。基准仍乘 1.14（封面层本来那点余量，漂移不会露边）。
 *   · `offsetX/Y` → `object-position`。`object-fit: cover` 之下图是溢出盒子的，
 *     挪 `object-position` 就是把可视窗口在图上游走，纯平移、不重采样。
 */
export function playerBackgroundStyle(setting: PlayerBackground): Record<string, string> {
  const percent = (value: number): string => `${(50 + clampUnit(value) * 50).toFixed(2)}%`;
  return {
    '--pi-cover-scale': (1.14 * clampZoom(setting.zoom)).toFixed(3),
    objectPosition: `${percent(setting.offsetX)} ${percent(setting.offsetY)}`,
  };
}

function clampUnit(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(-1, value)) : 0;
}

function clampZoom(value: number): number {
  return Number.isFinite(value) ? Math.min(4, Math.max(1, value)) : 1;
}

/**
 * 改设置。
 *
 * 主进程返回**改完之后的完整设置**，所以直接写进缓存即可，不必再拉一次；
 * 同时让音源列表失效——音源是否入链取决于设置。
 */
export function usePatchSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<Settings>) => invoke(CH.settingsPatch, patch),
    onSuccess: (next) => {
      queryClient.setQueryData(['settings'], next);
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
    },
  });
}

/**
 * 音源列表 + 健康度。
 *
 * 3 秒轮询：健康度是**播放时**在主进程里累加的，渲染进程没有推送事件，
 * 这个页面又是低频页面，轮询是最省事且够用的做法。
 */
export function useSources() {
  return useQuery({
    queryKey: ['sources'],
    queryFn: () => invoke(CH.sourcesList),
    refetchInterval: 3000,
  });
}

/** 手动恢复某个音源的健康度（传 undefined 表示全部）。 */
export function useResetSourceHealth() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sourceId?: string) => invoke(CH.sourcesResetHealth, { sourceId }),
    onSuccess: (data) => queryClient.setQueryData(['sources'], data),
  });
}

/* ------------------------------------------------------------------ *
 * 自定义源插件（L3）
 * ------------------------------------------------------------------ */

/** 已导入的插件列表（不含脚本文本）。 */
export function usePlugins() {
  return useQuery({
    queryKey: ['plugins'],
    queryFn: () => invoke(CH.sourcesPlugins),
    staleTime: 10_000,
  });
}

/**
 * 导入一份自定义源脚本。
 *
 * 主进程会在沙箱里真跑一次：语法错误、没有可用平台，都会让这个 mutation 失败，
 * 界面直接把原因显示出来（比「导入成功但点歌全失败」诚实得多）。
 */
export function useImportPlugin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (script: string) => invoke(CH.sourcesImportPlugin, { script }),
    onSuccess: (data) => {
      queryClient.setQueryData(['plugins'], data);
      // 插件会改变责任链，音源列表里的 L3 行要跟着刷新。
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
    },
  });
}

export function useTogglePlugin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; enabled: boolean }) => invoke(CH.sourcesTogglePlugin, args),
    onSuccess: (data) => {
      queryClient.setQueryData(['plugins'], data);
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
    },
  });
}

export function useRemovePlugin() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => invoke(CH.sourcesRemovePlugin, { id }),
    onSuccess: (data) => {
      queryClient.setQueryData(['plugins'], data);
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
    },
  });
}

/** 音质日志：每次解析的实测结果，最新在前。 */
export function useQualityLog(enabled: boolean) {
  return useQuery({
    queryKey: ['quality-log'],
    queryFn: () => invoke(CH.sourcesQualityLog),
    enabled,
    // 播放一首歌就多一条，打开页面时拉一次就够（不需要实时刷）。
    staleTime: 5_000,
  });
}

/**
 * 歌曲评论（热门 + 最新）。
 *
 * 用 `useInfiniteQuery` 而不是自己攒 offset：翻页失败时 React Query 会保留
 * 已经拿到的页，不会把用户已经读过的评论清空。
 */
export function useComments(songId: number | null | undefined, limit = 20) {
  const ready = typeof songId === 'number' && songId > 0;
  return useInfiniteQuery({
    queryKey: ['comments', songId, limit],
    queryFn: ({ pageParam }) =>
      invoke(CH.ncmComments, { songId: songId as number, offset: pageParam, limit }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.hasMore ? allPages.length * limit : undefined,
    enabled: ready,
  });
}

/**
 * 查这些歌有没有被我点过喜欢。
 *
 * 网易云没有「单曲喜欢状态」这种接口，只能拿整个已喜欢 id 列表来对；
 * 所以这里缓存久一点（30 秒），并且在喜欢/取消之后直接写缓存，不再多问一次。
 */
export function useLikeCheck(songId: number | null | undefined, enabled: boolean) {
  const ready = enabled && typeof songId === 'number' && songId > 0;
  return useQuery({
    queryKey: ['like-check', songId],
    queryFn: () => invoke(CH.ncmLikeCheck, { songIds: [songId as number] }),
    enabled: ready,
    staleTime: 30_000,
  });
}

/** 喜欢 / 取消喜欢一首歌。 */
export function useToggleLike() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { songId: number; like: boolean }) => invoke(CH.ncmLike, args),
    onSuccess: (data, variables) => {
      // 接口回的就是最新已喜欢列表，直接写进缓存，省一次往返。
      queryClient.setQueryData(['like-check', variables.songId], data);
      // 全量喜欢 ID 的缓存也立即增删，歌手页的收藏交集无需等下一次网络往返。
      queryClient.setQueryData<number[]>(['like-check', 'all'], (ids) => {
        if (ids === undefined) return ids;
        return variables.like
          ? ids.includes(variables.songId)
            ? ids
            : [variables.songId, ...ids]
          : ids.filter((id) => id !== variables.songId);
      });
      // 「我的喜欢」页面要跟着变。
      void queryClient.invalidateQueries({ queryKey: ['library'] });
    },
  });
}

/**
 * 当前账号有没有关注这个歌手。
 *
 * 状态每次打开歌手页都向网易云现取（staleTime 0 + 挂载/回到窗口时重取），
 * 所以在官方客户端改了关注，回到这里能对上。缓存键带上账号 id，换号不会串状态。
 */
export function useArtistFollowed(artistId: number, userId: number | undefined) {
  const ready = artistId > 0 && typeof userId === 'number' && userId > 0;
  return useQuery({
    queryKey: ['artist-follow', userId ?? 0, artistId],
    queryFn: () => invoke(CH.ncmArtistFollowed, { id: artistId }),
    enabled: ready,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
}

/**
 * 关注 / 取消关注歌手。成功后直接写缓存，**不**立刻回查关注列表：
 * 上游 sublist 有短暂延迟，写完马上重拉会把旧状态盖回来。
 */
export function useSetArtistFollowed(userId: number | undefined) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { artistId: number; follow: boolean }) => invoke(CH.ncmArtistFollow, args),
    onSuccess: (data, variables) => {
      if (typeof userId !== 'number' || userId <= 0) return;
      const key = ['artist-follow', userId, variables.artistId];
      // 先停掉可能在途的重取（例如刚切回窗口触发的），免得它带着旧列表晚一步盖回来。
      void queryClient.cancelQueries({ queryKey: key, exact: true }).then(() => {
        queryClient.setQueryData(key, data);
        // 关注歌手星系的名单跟着失效；下次打开（或已打开时）会重取最新关注列表。
        void queryClient.invalidateQueries({ queryKey: ['library', 'followed-artists'] });
      });
    },
  });
}

/** 当前账号关注的歌手列表（关注歌手星系的数据源）。每次打开界面都向网易云重取。 */
export function useFollowedArtists(userId: number | undefined) {
  const ready = typeof userId === 'number' && userId > 0;
  return useQuery({
    queryKey: ['library', 'followed-artists', userId ?? 0],
    queryFn: () => invoke(CH.libraryFollowedArtists),
    enabled: ready,
    staleTime: 0,
    refetchOnMount: 'always',
  });
}

/**
 * 发表评论 / 回复评论（用户第五轮第 8 条）。
 *
 * 成功后把**这首歌的评论列表**作废重拉：新评论要出现在列表里，而网易云的返回体
 * 只给一个 id、不给整条评论，所以没法直接往缓存里塞。
 */
export function usePostComment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: {
      songId: number;
      content: string;
      replyTo?: { commentId: number; nickname?: string };
    }) => invoke(CH.ncmCommentPost, args),
    onSuccess: (_result, variables) => {
      void queryClient.invalidateQueries({ queryKey: ['comments', variables.songId] });
    },
  });
}

/**
 * 给评论点赞 / 取消点赞（用户第五轮第 8 条）。
 *
 * **用户第五轮第 11 条**：「红心点赞显示有延迟，优化一下」。
 * 优化成**乐观更新**：按下那颗心的同一帧就把数字与高亮改掉，请求在后台跑；
 * 万一失败（没登录 / 操作频繁）再回滚成原样，并重拉列表校准。
 *
 * 为什么不是「等接口回来再改缓存」（上一版就是这么写的）：那条路要等一个
 * 跨进程 + 跨公网的往返，手感上就是「点了没反应，一秒后才亮」。
 */
export function useLikeComment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { songId: number; commentId: number; like: boolean; likedCount?: number }) =>
      invoke(CH.ncmCommentLike, args),
    onMutate: (args) => {
      /*
       * ⚠ **必须用前缀过滤（`{ queryKey: ['comments', songId] }`），不能用精确 key**。
       * `useComments` 的缓存键是 `['comments', songId, limit]`（见本文件下面那个 hook），
       * 而 `getQueryData(['comments', songId])` 只做**精确匹配** —— 取到 `undefined`，
       * 于是乐观更新没写、`onSuccess` 也因「没有原值」直接 return。
       * 结果就是**服务端点赞成功、界面却纹丝不动**（正是用户反馈的「点了没反应」）。
       * 发评论为什么没事：那里用的是 `invalidateQueries`，它本来就按前缀匹配。
       */
      const filter = { queryKey: ['comments', args.songId] } as const;
      const snapshots = queryClient.getQueriesData<InfiniteData<CommentPage>>(filter);
      // 本地先算：赞数按「点之前那个数字 ±1」，服务端结果回来时再校准。
      const optimistic: CommentLikeResult = {
        commentId: args.commentId,
        liked: args.like,
        likedCount: Math.max(0, (args.likedCount ?? 0) + (args.like ? 1 : -1)),
      };
      applyCommentLike(queryClient, args.songId, optimistic);
      return { filter, snapshots };
    },
    onError: (_error, _args, context) => {
      // 回滚：把刚才那几页原样放回去（同一个 songId 可能同时有多个 limit 的缓存）。
      for (const [key, data] of context?.snapshots ?? []) {
        queryClient.setQueryData(key, data);
      }
    },
    onSuccess: (result, _args, context) => {
      if (context === undefined) return;
      // 服务端的权威数字（主进程算好的 ±1）落回缓存；值一样时 updater 返回原对象，不触发重渲染。
      queryClient.setQueriesData<InfiniteData<CommentPage>>(context.filter, (data) => {
        if (data === undefined) return data;
        const shown = findComment(data, result.commentId);
        if (shown === undefined) return data;
        if (shown.liked === result.liked && shown.likedCount === result.likedCount) return data;
        return patchCommentInPages(data, result);
      });
    },
  });
}

/**
 * 歌词（原文 + 翻译 + 逐字），解析在主进程完成（渲染层不碰网络）。
 *
 * 第五轮第 3 条起是**多源**的：入参要带上歌名 / 歌手 / 时长，
 * 否则 QQ 与酷狗无法跨平台匹配（它们没有网易云的歌曲 id）。
 * 设源档位也进 queryKey —— 用户在设置里换了源，这一条必须立刻重取，
 * 而不是沿用 10 分钟内那份「上一个源」的缓存。
 *
 * 拿不到歌词不是错误（纯音乐、没有翻译、所有源都没收录），`hasLyric` 会是 false。
 */
export function useLyric(song: LyricSongRef | null | undefined) {
  const songId = song?.id;
  const ready = typeof songId === 'number' && songId > 0;
  const settings = useSettings().data;
  const mode = settings?.lyricSource ?? 'auto';
  return useQuery({
    queryKey: lyricQueryKey(song, mode),
    queryFn: () => fetchLyric(song as LyricSongRef),
    enabled: ready,
    staleTime: 10 * 60_000,
  });
}

/**
 * 歌词的 query key。
 *
 * 抽出来给两条路共用：`useLyric`（渲染树内）与 `prefetchLyric`（播放状态机，
 * 在渲染树外预取）。**口径只有一份**——两边如果各算各的，预取进缓存的那一份
 * 与界面要读的那一份会撞不上，于是「预取了还是转圈」。
 */
export function lyricQueryKey(
  song: LyricSongRef | null | undefined,
  mode: LyricSourceMode,
): readonly unknown[] {
  return ['lyric', song?.id, mode, song?.name ?? ''];
}

function fetchLyric(song: LyricSongRef): Promise<Lyric> {
  return invoke(CH.ncmLyric, {
    songId: song.id,
    title: song.name ?? '',
    artists: (song.artists ?? []).map((artist) => artist.name),
    ...(song.durationMs !== undefined && song.durationMs > 0
      ? { durationMs: Math.round(song.durationMs) }
      : {}),
  });
}

/**
 * 「队列拼贴页要不要画边缘暗角」（用户第五轮第 9 条）。
 *
 * 抽成一个 hook 而不是把 `useSettings().data?.edgeVignette` 抄到四个调用方：
 * 缺省值的口径只有一份（读不到设置时按**开**，与 `DEFAULT_SETTINGS` 一致），
 * 免得某一路漏写 `?? true` 导致「设置关了它还在」或者反过来。
 */
export function useEdgeVignette(): boolean {
  return useSettings().data?.edgeVignette !== false;
}

/** `useLyric` 只要这几个字段；`Song` 天然满足，测试里也不必拼一整首。 */
export interface LyricSongRef {
  id: number;
  name: string;
  artists?: readonly { name: string }[];
  durationMs?: number;
}

/** 已导入歌词的歌曲 id 列表。 */
export function useLyricImports() {
  return useQuery({
    queryKey: ['lyric-imports'],
    queryFn: () => invoke(CH.lyricsImports),
    staleTime: 30_000,
  });
}

/**
 * 导入 / 删除导入歌词。
 *
 * 成功后要做两件事：刷新「已导入」清单，并让**歌词本体**那条查询作废
 * （换了一份歌词却还显示旧的，是最容易被当成「导入没生效」的 bug）。
 */
export function useImportLyric() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { songId: number; fileName: string; content: string; base64?: boolean }) =>
      invoke(CH.lyricsImport, { base64: false, ...args }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['lyric-imports'] });
      void queryClient.invalidateQueries({ queryKey: ['lyric'] });
    },
  });
}

export function useRemoveLyric() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (songId: number) => invoke(CH.lyricsRemove, { songId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['lyric-imports'] });
      void queryClient.invalidateQueries({ queryKey: ['lyric'] });
    },
  });
}

/**
 * 本地数据存储与占用（用户第五轮第 2 条）。
 *
 * `staleTime` 给 0：目录大小是会变的（刚下载完一首歌、刚清完缓存），
 * 用户点开设置就想看到**现在**的数，不是 5 分钟前那个。
 */
export function useDataStorage() {
  return useQuery({
    queryKey: ['data-storage'],
    queryFn: () => invoke(CH.dataStorage),
    staleTime: 0,
  });
}

export function useClearCache() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (only?: string[]) => invoke(CH.dataClearCache, { ...(only ? { only } : {}) }),
    onSuccess: (result) => {
      // 主进程已经把清理后的最新占用算好带回来了，直接写缓存，省一次往返。
      queryClient.setQueryData(['data-storage'], result.info);
    },
  });
}

/* ------------------------------------------------------------------ *
 * M5：下载与本地库（渲染层这一半）
 * ------------------------------------------------------------------ */

/**
 * 下载任务列表（`我的下载` 页的数据源）。
 *
 * 主进程在队列有任何变化（入队 / 进度 / 状态）之后都会推一份**完整**列表
 * （`EVT.downloadsChanged`，那边节流到约 4 次/秒），所以推送本身就是最新快照：
 * 直接 `setQueryData` 覆盖缓存即可，**不要**再 `invalidateQueries` ——
 * 那等于在每次进度推送之后再问主进程一遍，请求量翻倍而数据一模一样。
 *
 * 订阅在 cleanup 里退订：这一页不是常驻页面，切走之后没必要继续收推送。
 */
export function useDownloads() {
  const queryClient = useQueryClient();

  useEffect(
    () =>
      subscribeEvent(EVT.downloadsChanged, (list) => {
        queryClient.setQueryData(['downloads'], list);
      }),
    [queryClient],
  );

  return useQuery({
    queryKey: ['downloads'],
    queryFn: () => invoke(CH.downloadsList),
  });
}

/**
 * 把一首歌加入下载队列。
 *
 * `level` 不传 = 主进程按设置里的 `preferredQuality` 下载（渲染层不替用户决定档位）。
 * 五个下载动作的出参都是**整份列表**，所以成功后直接写缓存，不再是「先写缓存再失效」。
 */
export function useAddDownload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { song: Song; level?: Quality }) => invoke(CH.downloadsAdd, args),
    onSuccess: (list) => queryClient.setQueryData(['downloads'], list),
  });
}

/** 暂停某个任务（`downloading` 时把连接收掉，已落盘的字节留在 `.part` 里）。 */
export function usePauseDownload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => invoke(CH.downloadsPause, { id }),
    onSuccess: (list) => queryClient.setQueryData(['downloads'], list),
  });
}

/** 继续某个已暂停的任务（上游支持 `Range` 才是真续传，否则主进程从头下，见 `DownloadTask` 注释）。 */
export function useResumeDownload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => invoke(CH.downloadsResume, { id }),
    onSuccess: (list) => queryClient.setQueryData(['downloads'], list),
  });
}

/** 重试失败 / 文件缺失的任务。 */
export function useRetryDownload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => invoke(CH.downloadsRetry, { id }),
    onSuccess: (list) => queryClient.setQueryData(['downloads'], list),
  });
}

/**
 * 移除一条下载记录。
 *
 * `deleteFile` 由调用方决定（界面上的口径：`done` 的行连磁盘文件一起删，其余只删记录）——
 * 不在这里替用户猜，删文件是不可逆的。
 */
export function useRemoveDownload() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (args: { id: string; deleteFile?: boolean }) => invoke(CH.downloadsRemove, args),
    onSuccess: (list) => queryClient.setQueryData(['downloads'], list),
  });
}

/**
 * 本地库清单（磁盘上那个目录里扫出来的音频文件，只读）。
 *
 * 和下载队列不是一回事：下载队列是「我们拉下来的任务」（有状态、能暂停），本地库是
 * 「这个目录里有什么文件」。所以这里没有事件推送（主进程只在扫描时读一次目录，
 * 没有 watcher），想让清单变新只能显式 `refetch()`——界面上的「重新扫描」就是干这个的。
 *
 * 出参里的 `tracks` 为空数组是**正常态**（目录没设 / 不存在 / 里面没有音频），
 * 不是错误，所以界面要区分 `error` 与「空」。
 */
export function useLocalLibrary() {
  return useQuery({
    queryKey: ['local-library'],
    queryFn: () => invoke(CH.libraryList),
  });
}
