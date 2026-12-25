/**
 * @pi/shared —— 全仓共享的领域模型与常量。
 *
 * 约束：此包**零依赖**、不含任何 IO，可以被渲染进程、主进程、Node 脚本同时引用。
 * 只放「跨进程共享的数据形状」，不放实现。
 */

/* ------------------------------------------------------------------ *
 * 音质
 * ------------------------------------------------------------------ */

/**
 * 音质标识。
 * - `standard` / `higher` / `exhigh` / `lossless` / `hires` / `jymaster`：网易云官方等级
 * - `flac` / `flac24bit`：LX Music 自定义音源协议使用的等级
 */
export type Quality =
  'standard' | 'higher' | 'exhigh' | 'lossless' | 'hires' | 'jymaster' | 'flac' | 'flac24bit';

/** 由低到高。用于「取不超过账号上限的最高可用音质」这类比较。 */
export const QUALITY_ORDER: readonly Quality[] = [
  'standard',
  'higher',
  'exhigh',
  'lossless',
  'hires',
  'jymaster',
  'flac',
  'flac24bit',
] as const;

export const QUALITY_LABEL: Readonly<Record<Quality, string>> = {
  standard: '标准',
  higher: '较高',
  exhigh: '极高',
  lossless: '无损',
  hires: 'Hi-Res',
  jymaster: '超清母带',
  flac: '无损',
  flac24bit: 'Hi-Res 无损',
};

/** 是否属于需要 VIP 才能走的官方等级。 */
export const QUALITY_REQUIRES_VIP: Readonly<Record<Quality, boolean>> = {
  standard: false,
  higher: false,
  exhigh: false,
  lossless: true,
  hires: true,
  jymaster: true,
  flac: false,
  flac24bit: false,
};

export function qualityRank(q: Quality): number {
  return QUALITY_ORDER.indexOf(q);
}

/** 返回「不超过 cap 的最高音质」，用于在账号能力内挑选请求等级。 */
export function clampQuality(wanted: Quality, cap: Quality): Quality {
  return qualityRank(wanted) <= qualityRank(cap) ? wanted : cap;
}

/** 非 VIP 账号的官方上限。见 docs/PLAN.md §4.2 双能力设计。 */
export const NON_VIP_MAX_QUALITY: Quality = 'exhigh';

/* ------------------------------------------------------------------ *
 * 播放
 * ------------------------------------------------------------------ */

/**
 * 播放模式。四种，和网易云一致（用户 m03805 第 4 条）。
 * - `order`：列表循环（播到最后一首回到第一首）
 * - `repeat-one`：单曲循环（自动播放结束时重复本曲，手动「下一首」仍然换歌）
 * - `shuffle`：随机播放（一轮之内不重复）
 * - `sequence`：顺序播放（按列表顺序播到最后一首就停，**不回头**）
 *
 * 队列与模式的推进逻辑在 `@pi/player-core`，那边是纯函数、可单测。
 */
export type PlayMode = 'order' | 'repeat-one' | 'shuffle' | 'sequence';

/* ------------------------------------------------------------------ *
 * 音源解析
 * ------------------------------------------------------------------ */

export type AudioContainer = 'flac' | 'mp3' | 'm4a' | 'ogg' | 'wav' | 'aac' | 'unknown';

/** 实测音频特征。**不信任接口自称的音质**，一律以字节嗅探结果为准。 */
export interface AudioProbe {
  container: AudioContainer;
  sampleRate?: number;
  /** 仅在能算出时提供（如按字节数/时长估算）。 */
  bitrateKbps?: number;
  /** 字节嗅探的原始判定依据，便于排障。 */
  evidence: string;
}

/** 音源 id：`wy` 官方，`unm:*` UnblockNeteaseMusic 上游，`lx:*` 自定义音源脚本，`local` 本地文件。 */
export type SourceId = string;

export interface ResolvedAudio {
  url: string;
  /** 请求时实际使用的音质等级（官方阶梯可能降级）。 */
  quality: Quality;
  /**
   * 来源**自称**的档位，只在探针实测结果与它不一致时存在。
   *
   * 第三方源普遍虚标（128k 的 mp3 标成 flac），所以 UI 必须能同时说清
   * 「它自称什么」和「实测是什么」——只报实测会让人以为是我们给它降的级，
   * 只报自称就是帮着一起骗用户。
   */
  claimedQuality?: Quality;
  probe: AudioProbe;
  via: SourceId;
  /** 直链过期时间（ms epoch），部分上游会带。 */
  expiresAt?: number;
  /**
   * 回源请求头。**只在主进程里流转，绝不发给渲染进程**（`Services.publish` 会剥掉）。
   *
   * 官方直链必须带网易 Referer；第三方直链反过来绝不能带（会被上游当成盗链拒绝）。
   * 所以这个是 per-source 的，而不是全局一份。
   */
  upstreamHeaders?: Record<string, string>;
  /**
   * 本地文件（L4 本地源）在磁盘上的绝对路径。
   *
   * **同样只在主进程里流转**：媒体代理要用它去读文件，渲染进程只需要一个
   * `http://127.0.0.1:<port>/audio/<key>`，把本机路径发给网页是没必要的暴露。
   */
  localPath?: string;
  /** 官方对 VIP 歌曲只给试听片段时标记为 true——UI 必须如实告诉用户，不能假装是一首完整的歌。 */
  trial?: boolean;
}

/** 一次解析尝试的记录，用于 UI 上显示「这条歌是从哪来的」。 */
export interface ResolveAttempt {
  sourceId: SourceId;
  ok: boolean;
  /** 失败原因或跳过原因，直接面向排障。 */
  detail?: string;
  elapsedMs: number;
}

export interface ResolveResult {
  audio: ResolvedAudio | null;
  attempts: readonly ResolveAttempt[];
}

/* ------------------------------------------------------------------ *
 * 账号能力
 * ------------------------------------------------------------------ */

export interface AccountCapability {
  loggedIn: boolean;
  userId?: number;
  nickname?: string;
  avatarUrl?: string;
  vip: boolean;
  /** 网易云的 vipType：0 非会员，11 黑胶 VIP，10 音乐包等。 */
  vipType: number;
  /** 当前账号在**官方音源**上能拿到的最高等级。 */
  maxQuality: Quality;
  /** 该账号能否走第三方音源补齐无损（登录与否都允许，但需用户开关）。 */
  thirdPartyEnabled: boolean;
}

export const ANONYMOUS_CAPABILITY: AccountCapability = {
  loggedIn: false,
  vip: false,
  vipType: 0,
  maxQuality: 'higher',
  thirdPartyEnabled: true,
};

/* ------------------------------------------------------------------ *
 * 业务实体（与后端字段解耦的「我们自己的」模型）
 * ------------------------------------------------------------------ */

export interface ArtistRef {
  id: number;
  name: string;
}

export interface AlbumRef {
  id: number;
  name: string;
  coverUrl?: string;
}

/** 歌手主页的公开档案。上游没给的字段就留空，不用猜测补齐。 */
export interface ArtistProfile {
  id: number;
  name: string;
  avatarUrl?: string;
  /** 歌手简介（上游 briefDesc，保留原有分段）。 */
  description?: string;
  aliases: string[];
  identities: string[];
  albumCount?: number;
  songCount?: number;
  mvCount?: number;
}

/** 当前账号关注的一位歌手（关注歌手星系里的圆形头像）。 */
export interface FollowedArtist {
  id: number;
  name: string;
  avatarUrl?: string;
}

/** 歌手官方专辑列表里的一张专辑。 */
export interface ArtistAlbum {
  id: number;
  name: string;
  coverUrl?: string;
  /** 发行时间（毫秒时间戳）；缺失时不要按「最新发行」展示日期。 */
  releaseTime?: number;
  /** 官方专辑曲目数。 */
  trackCount?: number;
  company?: string;
}

export interface ArtistAlbumPage {
  albums: ArtistAlbum[];
  total?: number;
  hasMore: boolean;
}

export interface Song {
  id: number;
  name: string;
  artists: ArtistRef[];
  album?: AlbumRef;
  durationMs?: number;
  /** 是否可播放（网易云会下发版权状态，无版权时提前在 UI 上灰掉）。 */
  playable?: boolean;
  /** 该歌曲在网易云上可用的最高音质（用于灰化不可选的音质按钮）。 */
  maxQuality?: Quality;
}

export interface Playlist {
  id: number;
  name: string;
  coverUrl?: string;
  trackCount: number;
  creator?: string;
  /** 歌单简介（推荐歌单/私人雷达的副标题用它）。 */
  description?: string;
  /** 特殊歌单（我喜欢的音乐 / 最近播放等）的标记。 */
  specialType?: number;
  subscribed?: boolean;
}

/** yrc 行内一个「词」的逐字时间戳（LRC 只有行级时间戳，没有这个）。 */
export interface LyricWord {
  /** 相对歌曲开头的毫秒数。 */
  timeMs: number;
  /** 这个词唱多久；上游没给就由渲染层按字素均分。 */
  durationMs?: number;
  text: string;
}

export interface LyricLine {
  /** 相对歌曲开头的毫秒数。 */
  timeMs: number;
  text: string;
  /**
   * 这一行**真实**唱多久（毫秒）。
   *
   * 第十一轮第 1 条（用户 m03279「有和声的地方歌词进度不对」）：只有 yrc 的行首才带它
   * （`[开始毫秒,持续毫秒]`）。LRC 没有，渲染层就按「下一行的时间戳」推算——但和声行
   * 可能与主唱**同一时间戳**或**时间重叠**，那种推算会得到 0 或远小于真实长度的值，
   * 于是逐字点亮速度整体错位。有这个字段时以它为准。
   */
  durationMs?: number;
  /** yrc 的逐字时间戳；LRC 没有这个字段，渲染层退回「按行时长均分」。 */
  words?: LyricWord[];
}

export interface Lyrics {
  /** 逐行歌词（含翻译的合并结果）。 */
  lines: LyricLine[];
  /** 纯文本，作为解析失败时的兜底展示。 */
  raw: string;
  hasTranslation: boolean;
}

/**
 * 一首歌的歌词（`ncm:lyric` 通道的返回体）。
 *
 * `lines` 是原文、`translated` 是译文，两者各自按 `timeMs` 排好序、时间轴相互独立，
 * 渲染进程只要按播放进度找当前行即可，不需要自己做对齐。
 *
 * `hasLyric` 是**必填**的：上游对纯音乐/未收录的歌会回一份「合法但没有歌词」的响应，
 * 那不是错误。没有它，界面就只能靠 `lines.length` 猜「是没歌词还是还没加载出来」。
 *
 * 第五轮（多歌词源）起 `lines` 里可能带 `words`（逐字时间轴，来自网易云 yrc /
 * AMLLDB TTML / 酷狗 KRC），所以「有没有逐字」不再是二选一的常量，
 * 而是**每个源、每首歌都不一样**：界面上的「逐字」标签由 `lines` 现算（见渲染层的
 * `hasWordTiming()`），不在这里冗余存一份。
 */
export interface Lyric {
  lines: LyricLine[];
  translated: LyricLine[];
  hasLyric: boolean;
  /** 音译行（罗马音等，目前只有 AMLLDB 的 TTML 会给）；没有就是空数组。 */
  roman?: LyricLine[];
  /** 这份歌词实际来自哪个源。 */
  source?: LyricSourceId;
  /** 用户当前的选源档位（`auto` 时是自动挑中的那一个）。 */
  mode?: LyricSourceMode;
  /** 匹配率 0~1：这一份与「正在播的那首歌」有多像（歌名 / 歌手 / 时长三路加权）。 */
  match?: number;
  /**
   * 跨平台匹配到的**那一首**的名字（只有和正在播的歌名不完全一样时才带上）。
   *
   * 存在的意义是「让人一眼看出是不是撞了别的版本」：搜「晴天」匹配到「晴天 (Live)」
   * 不算错，但用户有权知道他听到的不是原版那一份。
   */
  matchedTitle?: string;
  /** 「一份都没挑中」时给界面的一句人话（匹配率太低 / 所有源都没有）。 */
  reason?: string;
  /**
   * 这一跑里**每个源**的候选与结果。
   *
   * 存在的理由是界面要能回答「为什么现在用的是这个源」：
   * 每个源各匹配到哪一首、匹配率多少、有没有翻译与逐字、没命中的原因是什么。
   */
  candidates?: LyricCandidateInfo[];
}

/**
 * 歌词来源（图 1 那一排）：网易云音乐 / AMLLDB / QQ 音乐 / 酷狗音乐 / Lrclib / 本地导入。
 *
 * `lrclib` 是**兜底源**（主人本轮要求）：前四个都拿不到词时才轮到它 ——
 * 它的作用是「别让一首本来有词的歌空着」，而不是抢前四个的活。
 */
export type LyricSourceId = 'ncm' | 'amll' | 'qq' | 'kugou' | 'lrclib' | 'local';

/**
 * 歌词源的选源档位。
 *
 * `auto` = 把每个源都问一遍，按匹配率挑最高的（默认）；
 * 其余值是用户**钉死**某一个源——钉死时不看别的源，哪怕它匹配率更低，
 * 这样界面上显示的永远是用户自己选的那一个（可预期比「更聪明」重要）。
 */
export type LyricSourceMode = 'auto' | LyricSourceId;

export const LYRIC_SOURCE_IDS: readonly LyricSourceId[] = [
  'ncm',
  'amll',
  'qq',
  'kugou',
  'lrclib',
  'local',
];

export const LYRIC_SOURCE_MODE_LABEL: Readonly<Record<LyricSourceMode, string>> = {
  auto: '自动匹配',
  ncm: '网易云音乐',
  amll: 'AMLLDB',
  qq: 'QQ 音乐',
  kugou: '酷狗音乐',
  lrclib: 'Lrclib',
  local: '本地导入',
};

/** 界面上给每个源的一行说明（选择器里的副标题）。 */
export const LYRIC_SOURCE_NOTE: Readonly<Record<LyricSourceId, string>> = {
  ncm: '官方歌词，多数带逐字与翻译',
  amll: '社区的 TTML 逐词词库，打轴最准',
  qq: '按歌名歌手跨平台匹配，QQ 的逐字（QRC）也在这里',
  kugou: '按歌名歌手跨平台匹配，KRC 逐字',
  lrclib: '社区公共词库，前四个都没词时才兜底（逐行）',
  local: '你自己导入的歌词文件，优先级最高',
};

/** 一个源返回给界面的候选摘要（不含歌词正文，只够画一张候选列表）。 */
export interface LyricCandidateInfo {
  source: LyricSourceId;
  /** 是否被这一跑选中。 */
  used: boolean;
  /** 源上匹配到的那一首；没匹配到就没有。 */
  title?: string;
  artists?: readonly string[];
  /** 匹配率 0~1（0 = 没命中）。 */
  match: number;
  /** 这份候选有没有翻译 / 逐字。 */
  hasTranslation: boolean;
  hasWord: boolean;
  /** 逐行总行数。 */
  lineCount: number;
  /** 没命中/失败的原因（给用户看的一句话）。 */
  reason?: string;
  /** 用了多久（毫秒）。 */
  elapsedMs: number;
}

/** 评论作者。`avatarUrl` 已经过 CDN 尺寸参数与 https 升级（见 ncm-client 的 `coverUrl`）。 */
export interface CommentUser {
  id: number;
  nickname: string;
  avatarUrl?: string;
}

/** 被回复的那条评论。只留渲染进程要展示的两个字段，回复链再深也不展开。 */
export interface CommentReply {
  nickname: string;
  content: string;
}

export interface Comment {
  id: number;
  content: string;
  /** 毫秒时间戳 */
  time: number;
  likedCount: number;
  user: CommentUser;
  beReplied?: CommentReply[];
  location?: string;
  /** 我已经点过赞了吗（接口给了才带；没给就是不知道，界面上按「没点过」画）。 */
  liked?: boolean;
}

export interface CommentPage {
  total: number;
  hasMore: boolean;
  /** 热门评论，只有第一页才有 */
  hot: Comment[];
  comments: Comment[];
}

/** 发表评论 / 回复的结果（用户第五轮第 8 条）。 */
export interface CommentPostResult {
  commentId?: number;
  /** 接口给的原始提示（网易云偶尔会回「操作过于频繁」这一类）。 */
  notice?: string;
}

/** 给评论点赞 / 取消点赞的结果。 */
export interface CommentLikeResult {
  commentId: number;
  liked: boolean;
  /** 点完之后接口报的赞数（拿不到就回原值，界面上自己 ±1 兜底）。 */
  likedCount: number;
}

export interface SearchResult {
  songs: Song[];
  playlists: Playlist[];
  artists: ArtistRef[];
  albums: AlbumRef[];
}

/* ------------------------------------------------------------------ *
 * 登录（二维码）
 * ------------------------------------------------------------------ */

export interface QrLoginTicket {
  /** 轮询用的 unikey。 */
  key: string;
  /** 二维码图片，形如 `data:image/png;base64,...`，渲染进程可直接填进 `<img src>`。 */
  image: string;
  /** 扫码链接。二维码图裂时的兜底，也方便用户复制到手机。 */
  url?: string;
}

/**
 * 二维码轮询状态码（网易云约定）：
 * 800 二维码过期 / 801 等待扫码 / 802 已扫码待确认 / 803 授权成功。
 */
export type QrCheckCode = 800 | 801 | 802 | 803;

export interface QrLoginState {
  code: QrCheckCode;
  message?: string;
  /** 802/803 时后端会带昵称与头像，可即时给用户「是你吗」的反馈。 */
  nickname?: string;
  avatarUrl?: string;
}

/* ------------------------------------------------------------------ *
 * 曲库列表
 * ------------------------------------------------------------------ */

/** 带播放统计的歌曲（最近听过）。 */
export interface PlayedTrack {
  song: Song;
  playCount: number;
  /** 最后一次播放时间（ms epoch）。 */
  lastPlayedAt: number;
}

/** 分页歌曲列表。 */
export interface TrackPage {
  tracks: Song[];
  /** 后端给得出总数时才带（`/likelist` 能给出，`/playlist/track/all` 给不出）。 */
  total?: number;
  hasMore: boolean;
}

/* ------------------------------------------------------------------ *
 * 本地设置
 * ------------------------------------------------------------------ */

export type ThemeMode = 'light' | 'dark' | 'system';

/**
 * 歌词动效主题（用户 m08768 第 4 条）。
 *
 * 每个键都对齐 folia-major 的目录名/模式名（`src/components/visualizer/<key>/`），
 * 方便以后对照它们的 `tuning.ts`：
 * `classic` 流光（folia 的默认主题，我们第六轮已复刻）、`fume` 浮名、`cadenza` 心象、
 * `partita` 云阶、`tilt` 倾诉、`pendolo` 时计、`monet` 莫奈（第七批：海报式「左歌词 + 右肖像」）。
 * **只借鉴设计数值与做法（AGPL），不复制代码**。
 */
export type LyricTheme =
  'classic' | 'fume' | 'cadenza' | 'partita' | 'tilt' | 'pendolo' | 'monet' | 'tempera' | 'sonnet';

/**
 * 歌词动效的帧率上限档位。
 *
 * 120 / 90 / 60 是**上限**而不是目标帧率：显示器刷新率比它低时以显示器为准，
 * 因为 rAF 本来就不会快过刷新率。`off` = 不设限。
 */
export type LyricFpsCap = 'off' | '120' | '90' | '60';

/**
 * 歌词动效参数（用户「加一套和 folia 一样的歌词动效设置」）。
 *
 * folia 是**每个主题各有一套 tuning**；这里只抽出六套主题都吃得到的公共量，
 * 否则设置页会变成一张参数墙。取值的边界照抄 folia 的默认值——`1` 一律等于
 * 改造前的观感，这样老用户升级后画面不会莫名其妙变样。
 *
 * **每一个字段都必须真的改变画面**：只落盘不改观感的开关一概不收。
 */
export interface LyricTuning {
  /** 主题舞台的整体不透明度 0.4~1。classic（流光）一个像素都不动。 */
  themeOpacity: number;
  /** 字号倍率 0.8~1.3；各主题在自己的字号计算点上乘它。 */
  fontScale: number;
  /** 动效幅度 0.4~1.6；缩放「随机错落 / 飘移幅值」，`1` = 改造前的观感。 */
  motionAmount: number;
  /** 辉光强度 0~1.6；缩放 text-shadow 的模糊半径与透明度，默认 1.5（见下面默认值处的说明）。 */
  glowIntensity: number;
  /**
   * 背景氛围光（用户本轮第 3 条后半段）：「我指的不是歌词的，是背景的光」。
   *
   * 控制**播放页背景**里的光（都跟主题无关，属于沉浸式背景）：
   * `__aura`（跟着当前这句歌词情绪走的氛围光晕）、`__bloom`（按封面推导的暖光，
   * **含烤进底图 `leftBloom` 的那一份**）、`__sidelight`（暗档从左侧打进来的侧光）、
   * 以及 `.pi-home__stage` 那两团从封面取色的环境光。
   * 默认开；关掉之后背景只剩封面本身与几何浮层，不再有光。
   *
   * **本轮修正**：这一项原先只关得掉 CSS 那几层，落在**位图**里的暖光（公共底图的烤图、
   * 莫奈主题自己那张烤图）与那两团环境光渐变都不听它的 —— 现在这四处一起跟着走。
   * 凝彩（`tempera`）例外：它的底是一整幅不透明的纸，这几层光在它下面本来就看不到。
   */
  backgroundGlow: boolean;
  /** 逐帧主题（fume / cadenza / pendolo / tilt）的帧率上限。 */
  fpsCap: LyricFpsCap;
  /**
   * 每首歌按 id 稳定地挑一套主题。
   *
   * **默认关**：舞台的 `data-theme` 必须等于设置里的 `lyricTheme`
   * （主进程冒烟就是这么核对的），随机只有在用户明确打开后才允许两者不一致。
   */
  randomThemePerSong: boolean;
  /**
   * 浮名（fume）的镜头追焦方式（用户 m05281 第 3 条）：
   * `smooth` = 弹簧插值跟住当前句（默认），`snap` = 定格式直跳（切句瞬间换机位）。
   */
  fumeCameraFollow: 'smooth' | 'snap';
  /** 浮名（fume）的镜头移动速度倍率 0.4~2.5；越大越跟手，`1` = 改造前的观感。 */
  fumeCameraSpeed: number;
  /** 流光（classic）的逐字旋转开关（用户 m05281 第 4 条）：字亮起时按行内位置轻微旋转。 */
  classicWordSpin: boolean;
  /** 云阶（partita）的引导线（十字细线）开关（用户 m05281 第 6 条）。 */
  partitaGuides: boolean;
  /** 云阶（partita）行错位的最小绝对值（px）；越接近最大值，行与行越对齐。 */
  partitaStaggerMin: number;
  /** 云阶（partita）行错位的最大绝对值（px）。 */
  partitaStaggerMax: number;
  /** 时计（pendolo）的轮盘半径占舞台短边的百分比 30~60（用户 m05281 第 7 条）。 */
  pendoloDialRadius: number;
  /** 时计（pendolo）歌词弧的张角（度）60~160。 */
  pendoloArcAngle: number;
  /** 时计（pendolo）的擒纵咬合力倍率 0.5~3：小齿轮转速与弹簧回弹的力度。 */
  pendoloEscapeForce: number;
  /** 时计（pendolo）当前焦点句的缩放 1~1.7。 */
  pendoloFocusScale: number;
  /** 时计（pendolo）表盘中心是否显示歌曲封面。 */
  pendoloCoverOnDial: boolean;
  /*
   * === 商籁（sonnet）/ 凝彩（tempera）的专属参数（2026-10-30 主人本轮）===
   *
   * 两套主题在详细设置页各有一张卡，字段名带主题前缀，和已有的 `fume*` / `partita*` /
   * `pendolo*` 同一套约定：一张卡只写自己那几个键，互不串味。
   *
   * 数值与量纲照 folia-major 的同名 tuning（本地快照 `.folia-ref/folia__types.ts`
   * 的 `DEFAULT_SONNET_TUNING` / `DEFAULT_TEMPERA_TUNING`）：三档运动参数 0~2（默认 1）、
   * 纹理分辨率 0.5~4（默认 1.5）、后处理各滑杆见各自注释。后处理另有一个总开关，
   * 关掉时各滑杆的值仍然存着，只是不参与渲染 —— 与上游 `postProcessEnabled` 同义。
   */

  /** 商籁镜头运动强度 0~2：乘在运镜幅度、轴心混合与取景追踪上，`1` = 上游默认档。 */
  sonnetCameraIntensity: number;
  /** 商籁文字动势 0~2：缩放逐字入场位移，同时喂发光层的强度与不透明度。 */
  sonnetTypographyMotion: number;
  /** 商籁背景短线密度 0~2：短线条数 = `round(4 + 密度 × 5)`（上游同式；默认 9 条）。 */
  sonnetMgDensity: number;
  /**
   * 商籁画布纹理分辨率 0.5~4（默认 1.5）。
   *
   * 单位是**每个 CSS 像素画几个设备像素**（绝对分辨率，与屏幕 DPR 无关）；
   * 真正下发给 Pixi 之前会经 `snapResolutionToTexturePool` 吸附到更省显存的档位 ——
   * 与上游 `textureResolution` 同义。低性能模式一律压到 1。
   */
  sonnetTextureResolution: number;
  /**
   * 商籁后处理总开关。
   *
   * **默认关**：老用户第一次升级时画面与之前逐像素一致；想看印刷感自己去设置里打开。
   * （上游默认也是关，见 `DEFAULT_SONNET_TUNING.postProcessEnabled`。）
   */
  sonnetPostProcessEnabled: boolean;
  /** 商籁胶片颗粒 0~1（实际噪声 = 值 × 0.35，上游把上限压到 0.35 以免糊字）。 */
  sonnetPostProcessGrain: number;
  /** 商籁对比度增强 0~1（Pixi 的对比度是加量：0 = 不变，0.5 = 1.5 倍矩阵）。 */
  sonnetPostProcessContrast: number;
  /** 商籁 RGB 色差 0~1。 */
  sonnetPostProcessRgbShift: number;
  /** 商籁透镜扭曲（桶形畸变）0~2。 */
  sonnetPostProcessLensDistortion: number;
  /** 商籁透镜色散（彩色边缘）0~1。 */
  sonnetPostProcessLensDispersion: number;
  /** 商籁半调网点 0~1。 */
  sonnetPostProcessHalftone: number;
  /** 商籁暗角 0~2（2 = 基础压暗的两倍）。 */
  sonnetPostProcessVignette: number;

  /** 凝彩镜头运动强度 0~2。 */
  temperaCameraIntensity: number;
  /** 凝彩逐字动势 0~2：缩放逐字入场的位移与时长。 */
  temperaGlyphMotion: number;
  /** 凝彩画布纹理分辨率 0.5~4（默认 1.5），语义与商籁那一项完全相同。 */
  temperaTextureResolution: number;
  /** 凝彩后处理总开关。**默认开**：凝彩的印刷感本来就靠这一层（与上游默认一致）。 */
  temperaPostProcessEnabled: boolean;
  /** 凝彩胶片颗粒 0~1（噪声 = 值 × 0.35）。 */
  temperaPostProcessGrain: number;
  /** 凝彩对比度增强 0~1。 */
  temperaPostProcessContrast: number;
  /** 凝彩 RGB 色差 0~1。 */
  temperaPostProcessRgbShift: number;
  /** 凝彩暗角 0~2。 */
  temperaPostProcessVignette: number;
  /** 凝彩透镜扭曲 0~2。 */
  temperaPostProcessLensDistortion: number;
}

export const DEFAULT_LYRIC_TUNING: LyricTuning = {
  themeOpacity: 1,
  fontScale: 1,
  motionAmount: 1,
  /*
   * 辉光强度默认 `1.5`（用户第二十五轮第 1 条：「辉光的默认强度调到如图 1 所示」）。
   *
   * 那张图里的辉光又宽又亮（晕散半径约等于字高的三成、alpha 也高），比改造前的观感明显重，
   * 所以默认不再等于「改造前的 1」，而是取滑杆高位 1.5（上限是 1.6，留一档余量）。
   * 注意：**已经存过盘的 profile 不受影响** —— 默认值只在没存过 / 复位后才生效，
   * 想看这一档的效果要在设置里点一下复位键（或把滑杆拉过去）。
   */
  glowIntensity: 1.5,
  // 背景氛围光默认开（关掉是这一轮新给的选项，不该改变老用户的观感）。
  backgroundGlow: true,
  fpsCap: 'off',
  randomThemePerSong: false,
  fumeCameraFollow: 'smooth',
  fumeCameraSpeed: 1,
  classicWordSpin: true,
  partitaGuides: true,
  // 参考图 4 的读数就是 20px / 100px，也是改造前错落幅度的上下界。
  partitaStaggerMin: 20,
  partitaStaggerMax: 100,
  // 参考图 5 的读数 42% / 100° / 2.0x / 1.25x 与原实现一致。
  pendoloDialRadius: 42,
  pendoloArcAngle: 100,
  pendoloEscapeForce: 2,
  pendoloFocusScale: 1.25,
  pendoloCoverOnDial: true,
  /*
   * 商籁与凝彩的默认值直接照上游（`.folia-ref/folia__types.ts` 的 DEFAULT_SONNET_TUNING /
   * DEFAULT_TEMPERA_TUNING），也就是参考图的读数：
   * · 图 1（质量/构图）：纹理 1.50x、镜头 1.00x、文字 1.00x、短线 1.00x；
   * · 图 3（商籁后处理）：颗粒 0.20 / 对比 0.00 / 色差 0.00 / 扭曲 0.30 / 色散 0.60 / 网点 0.00 / 暗角 0.85；
   * · 图 2（凝彩后处理）：颗粒 0.20 / 对比 0.00 / 色差 0.00 / 暗角 0.85 / 扭曲 0.30。
   * 两个总开关的默认不同（商籁关、凝彩开）也是上游的行为：商籁的默认画面是"干净的印刷排版"，
   * 凝彩的印刷质感本来就建立在后处理之上。
   */
  sonnetCameraIntensity: 1,
  sonnetTypographyMotion: 1,
  sonnetMgDensity: 1,
  sonnetTextureResolution: 1.5,
  sonnetPostProcessEnabled: false,
  sonnetPostProcessGrain: 0.2,
  sonnetPostProcessContrast: 0,
  sonnetPostProcessRgbShift: 0,
  sonnetPostProcessLensDistortion: 0.3,
  sonnetPostProcessLensDispersion: 0.6,
  sonnetPostProcessHalftone: 0,
  sonnetPostProcessVignette: 0.85,
  temperaCameraIntensity: 1,
  temperaGlyphMotion: 1,
  temperaTextureResolution: 1.5,
  temperaPostProcessEnabled: true,
  temperaPostProcessGrain: 0.2,
  temperaPostProcessContrast: 0,
  temperaPostProcessRgbShift: 0,
  temperaPostProcessVignette: 0.85,
  temperaPostProcessLensDistortion: 0.3,
};

/** 音源层级（docs/ADR/0001-音源解析链.md 的链序）。 */
export type SourceTier = 'official' | 'unm' | 'aggregator' | 'lx' | 'local';

/**
 * Beat This! 推理资源的地址（P3）。
 *
 * 模型与 WASM 走主进程的本地代理（渲染进程是 `file://`，不能 fetch 本地文件），
 * 所以这里给的是带 token 的 http 地址；`available=false` 时渲染进程回退到 DSP 拍点。
 */
export interface AutomixResources {
  /** 三个文件都在才算可用。 */
  available: boolean;
  modelUrl: string;
  /**
   * wasm 目录前缀（不带 token）：ONNX Runtime 会自己拼 `ort-wasm-simd-threaded.{mjs,wasm}`，
   * 带查询串的目录前缀会被它拼坏，所以静态路由在 token 校验之前放行（仅 loopback）。
   */
  wasmBase: string;
  /** 不可用的原因（缺哪个文件），给日志用。 */
  reason?: string;
}

export interface Settings {
  theme: ThemeMode;
  /** 默认请求音质；实际会被账号能力与实测结果夹逼。 */
  preferredQuality: Quality;
  /**
   * 是否允许第三方音源兜底。
   *
   * **默认关闭**（docs/ADR/0001 第 6 条）：第三方源要用你的 IP 去别人的平台匹配音源，
   * 属于账号红线之外的风险，必须由用户明确开启。
   */
  enableThirdPartySources: boolean;
  /**
   * 用户是否已经读过并确认「开启第三方源」的风险提示。
   *
   * 与 `enableThirdPartySources` 是**与**关系：老版本设置里可能存着 true，
   * 但没确认过就不能真的启用。确认过一次后不再打扰。
   */
  thirdPartyAcknowledged: boolean;
  /** 当官方源拿不到无损时，是否允许第三方源补无损。 */
  allowThirdPartyLossless: boolean;
  /** 是否把播放记录回传网易云（/scrobble），默认开，尊重用户隐私时可关。 */
  scrobbleEnabled: boolean;
  /** 音量 0-1。 */
  volume: number;
  /** 播放模式；跟着设置一起持久化，重启后保持用户上次的选择。 */
  playMode: PlayMode;
  /**
   * 心动模式（2026-11-11 主人要求：把网易云的心动模式加进来，开关放在下滑功能菜单与详情设置页）。
   *
   * 它**不是** `PlayMode` 的第五档 —— 那四档管的是「队列怎么走」（顺序 / 单曲 / 随机 / 列表），
   * 心动模式管的是「队列从哪来」：开着的时候播放器会用网易云的 `/playmode/intelligence/list`
   * 一批批地补歌（你红心过的歌 + 相似推荐），关掉就停止补、当前队列照旧播完。
   * 所以两样东西可以同时成立（「心动模式 + 随机播放」是有意义的组合）。
   *
   * 两个入口（下滑菜单的自定义功能、设置 → 播放）读写的是同一个字段，见
   * `apps/renderer/src/lib/heartbeat.ts`。
   */
  heartbeatMode: boolean;
  /**
   * 桌面透明（2026-11-11 主人要求：「把播放页设为桌面时，播放页背景变为透明以显示原桌面背景」）。
   *
   * 只在**桌面封面**挂着时生效：那会儿窗口被塞进 Windows 的桌面壁纸层，页面把背景层让开，
   * 桌面原本的壁纸（包括 Wallpaper Engine 这类动态壁纸）就从下面透上来；普通窗口里页面照旧
   * 不透明 —— 否则会把别的应用透到脸上。
   *
   * 窗口能不能透明只能在创建时决定，所以切换这个开关时**应用会自动重启一次**（关掉也一样）。
   * 实测透明窗口并不比不透明慢（桌面模式播放中：142 对 144fps），只是阴影、缩放这些边角表现
   * 可能不同，所以默认关着、窗口按不透明的方式创建。
   * 渲染层靠 `RuntimeInfo.desktopTransparentWindow` 判断「这一次启动到底透不透明」。
   */
  desktopTransparent: boolean;
  /** 下载目录；空表示使用默认目录。 */
  downloadDir: string;
  /**
   * 本地音乐文件夹（L4 本地源的曲库）；空表示不使用本地兜底。
   *
   * 责任链的最后一层：前面所有源都拿不到时，才会去这里按「歌名 + 歌手 + 时长」找。
   * 扫描只读文件名、不解析音频标签，所以路径填错最坏结果是「没有本地兜底」，不会坏事。
   */
  localLibraryDir: string;
  /** 播放器主页歌词用哪套动效主题（m08768 第 4 条）；设置页里选。 */
  lyricTheme: LyricTheme;
  /** 歌词动效的细调参数；和 `lyricTheme` 一样只影响歌词怎么画。 */
  lyricTuning: LyricTuning;
  /**
   * 歌词来源档位（用户第五轮第 3 条：加歌词选择功能）。
   *
   * `auto` = 每个源都问一遍，按匹配率挑最高的；其余值是钉死某一个源。
   * 默认 `auto`：多数用户不关心歌词从哪来，只关心「有没有、准不准」。
   */
  lyricSource: LyricSourceMode;
  /**
   * 钉死的源里，哪些允许被自动挑选。
   *
   * 与 `lyricSource` 是**两个不同的问题**：前者「用哪个」，这个「自动时允许考虑哪些」。
   * 关掉的源不会发请求（省流量、也省得用户看到它一次次失败）。
   */
  lyricSourceEnabled: Record<LyricSourceId, boolean>;
  /**
   * 自动挑选的门槛（0~1）。
   *
   * 低于这一档的候选宁可不显示，也不显示「另一首歌的歌词」——错歌词比没歌词更糟。
   * 默认 0.62：歌名完全对上、歌手对上一位、时长差几秒，大致就是这个量级。
   */
  lyricMinMatch: number;
  /**
   * 队列拼贴页的「边缘暗角」（用户第五轮第 9 条）。
   *
   * 在拼贴页四周压一层淡淡的暗角，让视线落在中间那张海报上；打开时鼠标悬停某一格
   * 还会给它一圈柔和高光（暗角把四周压暗之后，原来的 `hover` 放大不够显眼）。
   *
   * **只在深色档生效**：亮色档把四周压暗会显得像没擦干净的脏污（用户明确要求），
   * 判定在 CSS 里按 `<html data-theme>` 做，不在这里分叉。
   */
  edgeVignette: boolean;
  /**
   * 播放页的「雨窗」效果（主人本轮：「给歌曲播放页加上雨窗的视觉效果，在详情设置页里添加
   * 对应的开关」）。
   *
   * 打开时播放页会多一层纯装饰的雨：玻璃上的水汽、几百颗大小不一的静态水珠、水痕与
   * 串珠；钉在玻璃上的大水珠会**真实折射**底下的页面（歌词、封面、底色都在），另有几颗
   * 会慢慢下滑并拖出湿痕。它铺在**歌词舞台之上、左下角名片与进度条之下**
   * （见 `components/RainWindow.tsx`），所以九套歌词主题下都看得见，而控件文字上不落水珠；
   * `pointer-events: none`，不接鼠标。关掉之后播放页与没加这个效果时一个像素都不差。
   *
   * 默认**开**：这是用户明确要的效果，装上就该看得见；不喜欢的人可以在设置里关。
   * 窗口切到后台时动画自己停住，`prefers-reduced-motion` 下只留静态的水汽与水珠。
   */
  rainWindow: boolean;
  /**
   * 应用启动时的品牌开场动画（主人本轮：「在 app 启动时加入一个开场动画，可以在详情设置页里
   * 开关」）。
   *
   * 只在**窗口第一次挂载**时播一次：从蓝色 π 标记、PI 字标到一句「正在打开你的音乐」，
   * 约 1.4 秒后自己淡出；点击任意处 / 按任意键可以提前跳过。它盖在整个应用之上、
   * 不接键盘焦点，播完就卸载，不影响后面的页面与浮层。
   *
   * 默认开；关掉之后启动时**不会出现任何开场层**。`prefers-reduced-motion` 下直接跳过。
   */
  startupIntro: boolean;
  /**
   * 点窗口右上角那枚「关闭」时干什么（主人本轮第 4 条：「加入一个退出到后台的功能，
   * 可以在详情设置页选择退出是直接退出还是退出到后台」）。
   *
   * - `quit`（默认）：**直接退出**，跟前几版一模一样 —— 老用户不点这一项的话行为不变；
   * - `background`：**退出到后台** —— 窗口收起来、进程继续跑（音乐不断），
   *   托盘里留一枚 π 图标，点它可以再显示主窗口或真正退出。
   *
   * 判定写在主进程（`apps/desktop/src/main/index.ts` 的 `closeActionRef`）：渲染层那枚关闭键
   * 只是调 `window:close`，到底关窗还是收窗由这里决定，所以托盘菜单里的「退出」和窗口的
   * 关闭键走的是同一条路。**「托盘菜单 → 退出」与「系统关机」永远真退出**，不会被这项拦住。
   */
  closeAction: 'quit' | 'background';
  /**
   * 播放页自定义背景（主人本轮第 1 条）；`null` = 用这首歌的封面（默认，行为与之前一致）。
   * 字段与裁切语义见 `PlayerBackground` 的注释。
   */
  playerBackground: PlayerBackground | null;
  /**
   * **封面海报背景**（2026-11-01 用户要求）：「增加如图所示的歌曲封面背景显示风格，
   * 可以在详情设置页里开关，这个封面显示时不会有呼吸浮动是静止的」。
   *
   * 开启后播放页背景改用**封面做的双色网点海报**：封面灰度化、按当前歌曲的主题色双色化、
   * 叠一层打印网点，并且**整棵封面层静止**（不呼吸、不漂移、不缩放）——就像一张贴在墙上的海报。
   *
   * 三条边界：
   * - 只在**没有自定义背景图**时生效：`playerBackground` 是用户明确挑的图，优先级更高；
   * - 与歌词主题无关：六套主题共用这一层背景，开不开都影响；
   * - 默认 **false**：老用户升级后观感不变（还是那张会呼吸的封面）。
   */
  coverPosterBackground: boolean;
  /**
   * 歌曲之间的过渡方式（`docs/PLAN-AUTOMIX.md` 的档位）。
   *
   * - `crossfade`（默认）：歌尾前 12 秒解析下一首、装到备用 deck，最后 5 秒两条等功率曲线交叉重叠；
   * - `automix`：在交叉的基础上按拍网格/段落对齐（智能档）；
   * - `off`：关掉，行为与加这个开关之前完全一致（硬切）。
   *
   * 原来的 `fade`（只做淡入淡出、不重叠）已下线：它和 `crossfade` 的实际听感太接近，
   * 留着只是让设置项变成四选一。老设置里的 `fade` 会在读取时归一到 `crossfade`。
   */
  songTransition: 'off' | 'crossfade' | 'automix';
  /**
   * 降低性能开销（2026-10-30 用户要求）。
   *
   * 开启后：装饰层（雨窗 / Rhine 3D 场景 / 沉浸背景）不渲染、canvas 按 1x 而不是
   * 屏幕 DPR 渲染、合成层与重滤镜削减。代价是画面没那么华丽，换来更低的 GPU 与内存占用。
   */
  lowPerformanceMode: boolean;
  /**
   * 全局快捷键（主人本轮：「在详情设置页加入切换托盘/前台 和 切换背景播放页模式的快捷键设置，
   * 分别是 Ctrl+D 和 Alt+Q」）。
   *
   * 两条都必须是**系统级**热键（窗口藏进托盘、或者播放页铺在桌面上时也要生效），所以只能由
   * 主进程 `globalShortcut` 注册、由这里持久化 —— 不能像窗口内的九条快捷键那样放在
   * renderer 的 localStorage（主进程读不到它）。
   *
   * 值是 Electron 的加速键字符串（`'Ctrl+D'` / `'Alt+Q'`）；空字符串 = 不注册这一条。
   */
  globalShortcuts: GlobalShortcuts;
}

/** 两条全局快捷键的键位（主人本轮给的名字：切换托盘/前台、切换背景播放页模式）。 */
export interface GlobalShortcuts {
  /** 切换托盘 / 前台：窗口可见时收进托盘，藏着（或在桌面封面里）时拿到前台。 */
  toggleWindow: string;
  /** 切换「背景播放页模式」（桌面封面）：把播放页铺成桌面 / 收回来。 */
  toggleDesktopCover: string;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'light',
  preferredQuality: 'lossless',
  // 第三方源默认关闭——这是账号安全红线，不是默认值偏好。
  enableThirdPartySources: false,
  thirdPartyAcknowledged: false,
  allowThirdPartyLossless: true,
  scrobbleEnabled: true,
  volume: 0.8,
  playMode: 'order',
  // 心动模式默认关：它会让队列被一批批替换成网易云给的推荐流，属于「用户明确想开才开」的行为。
  heartbeatMode: false,
  // 桌面透明默认关：它会把播放页的背景换成桌面壁纸，属于个性化，老用户升级后观感不该变。
  desktopTransparent: false,
  downloadDir: '',
  // 默认不扫任何目录：本地曲库可能是几万首歌，未经用户指定不该去读磁盘。
  localLibraryDir: '',
  // 默认还是 folia 的 classic（我们已经一比一复刻过的那套「流光」）。
  lyricTheme: 'classic',
  // 展开一份副本：`DEFAULT_SETTINGS` 与 `DEFAULT_LYRIC_TUNING` 是两个导出的常量，
  // 直接共享同一个对象会让「改默认值」和「改某次设置」互相串味。
  lyricTuning: { ...DEFAULT_LYRIC_TUNING },
  // 歌词源默认「自动匹配」，且五个源全开：官方给逐字、AMLLDB 给最准的打轴、
  // QQ 与酷狗在官方没收录这首歌时兜底；本地导入的如果没有文件就是一个空候选。
  lyricSource: 'auto',
  lyricSourceEnabled: { ncm: true, amll: true, qq: true, kugou: true, lrclib: true, local: true },
  lyricMinMatch: 0.62,
  // 边缘暗角默认开：它只在深色档生效，用户第一次进拼贴页就能看到那个效果。
  edgeVignette: true,
  // 雨窗默认开：主人本轮点名要的播放页效果，装上就该看得见（设置 → 界面 → 播放页背景可关）。
  rainWindow: true,
  // 开场动画默认开：第一次打开应用时先看到品牌；觉得拖沓可以在设置 → 界面里关。
  startupIntro: true,
  // 关闭窗口默认「直接退出」：这是前几版的行为，新增的「退出到后台」要用户自己去设置页开。
  closeAction: 'quit',
  // 默认不用自定义背景：背景仍跟着当前这首歌的封面走。
  playerBackground: null,
  // 封面海报背景默认关：它是个性化风格，老用户升级后背景观感不该变。
  coverPosterBackground: false,
  // 歌曲过渡默认「交叉」：装上就该听得出来；不喜欢可以在设置里关或换成智能。
  songTransition: 'crossfade',
  // 性能默认全开：画面效果是卖点，觉得吃力的人自己会在设置里开「降低性能开销」。
  lowPerformanceMode: false,
  // 全局快捷键（主人本轮）：托盘/前台 Ctrl+D、背景播放页模式 Alt+Q。
  // 两条都不带 Shift / Win，和常见输入法、浏览器热键冲突面最小。
  globalShortcuts: { toggleWindow: 'Ctrl+D', toggleDesktopCover: 'Alt+Q' },
};

/**
 * 播放页自定义背景（主人本轮第 1 条：「在设置详情页加入封面自定义设定，可以从本地文件夹导入背景图
 * 设为歌曲播放页背景。支持裁切和多种形式的图片」）。
 *
 * 只存**参数**，图本身不在这里：字节由主进程写到 `userData/player-background/<id>.<ext>`，
 * 设置里留一个文件名（`id`），渲染层通过 `background:read` 把字节取回来变成 `data:` 地址。
 * 这样做的两个理由：
 *   ① 设置文件是每次都整份落盘的 JSON，塞几十 MB 的 base64 进去会让它既慢又脆；
 *   ② 图换个地方（换目录、换电脑）也能用 —— 存的是我们自己的副本，不是用户随手放的那个路径。
 *
 * **裁切是非破坏性的**：不改图、不重编码，只记「放大多少、往哪边平移」，
 * 由渲染层映射成 CSS 的 `--pi-cover-scale` 与 `object-position`。
 * 好处是连动图（GIF/WebP）都能保留动画 —— 真裁一刀就只能存成静态图了。
 */
export interface PlayerBackground {
  /** 存在 `userData/player-background/` 里的文件名（含扩展名），主进程按它取字节。 */
  readonly id: string;
  /** 用户导入时的原文件名，只在设置页显示「当前用的是哪张」。 */
  readonly name: string;
  /** 放大倍率：1 = 刚好铺满（内部还会乘封面那支 1.14 的基准，保证漂移不会露边），上限 4。 */
  readonly zoom: number;
  /** 平移量（-1~1，相对可视范围的比例）：`0` 居中，`1` 贴到该方向的一端。 */
  readonly offsetX: number;
  readonly offsetY: number;
}

/**
 * 一个音源在 UI 上的可见状态。
 *
 * 「这条歌到底是从哪来的」必须能回答，否则第三方源出问题时用户只会看到「播放失败」。
 */
export interface SourceStatus {
  id: SourceId;
  label: string;
  tier: SourceTier;
  /** 当前是否在链上（官方永远在；第三方取决于设置与健康度）。 */
  enabled: boolean;
  /** 是否依赖网易 cookie（只有官方为 true）。 */
  needsCookie: boolean;
  /** 能提供的档位。 */
  qualities: readonly Quality[];
  /** 连续失败次数（成功一次即清零）。 */
  consecutiveFailures: number;
  /** 被临时降权的到期时间（ms epoch）；未降权则无。 */
  demotedUntil?: number;
  /** 最近一次失败原因，直接给用户看。 */
  lastError?: string;
  /** 最近一次成功时间（ms epoch）。 */
  lastOkAt?: number;
  ok: number;
  /** 累计「这个源没有这首歌」。 */
  missed: number;
  /** 累计「有货但不够好」（试听片段、虚标降级）——和 missed 分开，排障方向不同。 */
  rejected: number;
}

/**
 * 一个已导入的自定义源插件（L3）的对外摘要。
 *
 * **不带脚本文本**：那份脚本可能几十 KB，UI 只需要知道「是谁、声明了哪些平台、开没开」。
 * 想看全文可以去数据目录里的 sources.plugins 存储项，或者重新导入一份。
 */
export interface LxPluginSummary {
  id: string;
  name: string;
  version?: string;
  author?: string;
  description?: string;
  /** 插件声明的平台（`kw|kg|tx|wy|mg` 的子集，按 LX 的键名）。 */
  sources: readonly string[];
  /** 是否启用。禁用的插件不参与解析，但保留在列表里。 */
  enabled: boolean;
  importedAt: number;
}

/**
 * 一条音质日志。
 *
 * 存在的唯一理由：**音源说的音质不算数**。第三方源普遍虚标（拿 128k 冒充 flac），
 * 探针的实测结果才是真的；把「要求什么 → 走了哪些源 → 最后实测到了什么」留成可查的记录，
 * 用户遇到「这歌明明是会员却只有 30 秒」「说是无损其实是 mp3」时不用截图求助。
 */
export interface QualityLogEntry {
  at: number;
  songId: number;
  title: string;
  /** 歌手拼接串（`、` 分隔），仅用于展示。 */
  artist?: string;
  /** 用户要求的档位（设置的「首选音质」）。 */
  requested: Quality;
  /** 最终采用的来源；全部失败时无。 */
  via?: SourceId;
  /** 最终实测档位（不是来源自称的那个）。 */
  quality?: Quality;
  /** 实测容器：flac/mp3/m4a/ogg/wav/unknown… */
  container?: string;
  sampleRate?: number;
  bitrate?: number;
  /** 是否只是试听片段。 */
  trial?: boolean;
  /** 该来源自称的档位（与实测不一致时，日志里能一眼看出被降级标注了）。 */
  claimed?: Quality;
  /** 总共花了多久（含所有失败源的白等时间）。 */
  elapsedMs: number;
  /** 完整尝试轨迹：每个源的成败与原因。 */
  attempts: readonly ResolveAttempt[];
}

/* ------------------------------------------------------------------ *
 * 运行时能力（跨环境可运行性，见 docs/PLAN.md §2.6）
 * ------------------------------------------------------------------ */

/** Electron `safeStorage` 的可用性。不可用时必须降级，绝不能因此启动失败。 */
export type SafeStorageStatus = 'available' | 'unavailable' | 'error';

/**
 * 运行平台。
 * 刻意不写 `NodeJS.Platform`——本包要被渲染进程引用，而渲染进程的 tsconfig
 * 不引入 @types/node（引入等于给渲染进程开 Node 类型后门）。
 */
export type PiPlatform = 'win32' | 'darwin' | 'linux' | (string & {});

export interface RuntimeInfo {
  platform: PiPlatform;
  arch: string;
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  chromeVersion: string;
  /** 数据目录（app.getPath('userData')）。 */
  userDataDir: string;
  safeStorage: SafeStorageStatus;
  /** 是否因渲染环境异常而回退到软件渲染。 */
  softwareRendering: boolean;
  /**
   * GPU 进程崩溃的累计次数（用户第五轮第 17 条）。
   *
   * 连续两次就会自动关掉硬件加速（`bootstrap.json` 的兜底机制），而软件渲染会让**每一页都卡**
   * —— 设置页把这两个数显示出来，「卡」这件事才一眼能定位到根因。
   */
  gpuCrashes: number;
  /**
   * 这一次启动的窗口是不是用透明方式创建的（桌面透明的开关要重启才生效，
   * 渲染层据此判断「页面背景现在让开到底有没有意义」）。
   */
  desktopTransparentWindow: boolean;
}

/* ------------------------------------------------------------------ *
 * 本地数据存储与缓存（用户第五轮第 2 条）
 * ------------------------------------------------------------------ */

/**
 * 一项**可清理**的缓存。
 *
 * 「可清理」是这个类型的一部分语义：这些目录/文件删掉之后应用能自己重建，
 * 所以界面上可以把它们放进「一键清理」。用户自己的音乐文件绝不进这个列表。
 */
export interface CacheGroup {
  id: string;
  label: string;
  /** 删了会发生什么（界面上的那一行说明）。 */
  effect: string;
  bytes: number;
}

/** 一条**只读**的存储路径（用户自己的东西，只展示、不清理）。 */
export interface MusicPath {
  label: string;
  path: string;
  hint: string;
}

/** `data:storage-info` 的返回体：数据存在哪、占了多少。 */
export interface DataStorageInfo {
  /** 应用数据根目录（`app.getPath('userData')`）。 */
  userDataDir: string;
  /** 听歌数据（曲库缓存 / 播放历史 / 设置 / 账号）的目录。 */
  dataDir: string;
  downloadDir: string;
  /** 本地曲库目录；设置里空着就是空串。 */
  localLibraryDir: string;
  /** `dataDir` 占用的字节数。 */
  musicBytes: number;
  /** 歌词（含用户导入的那份）占用的字节数。 */
  lyricsBytes: number;
  /** 可清理的那几项之和。 */
  cacheBytes: number;
  groups: CacheGroup[];
  musicPaths: MusicPath[];
}

/** `data:clear-cache` 的返回体。 */
export interface CacheClearResult {
  freedBytes: number;
  info: DataStorageInfo;
}
