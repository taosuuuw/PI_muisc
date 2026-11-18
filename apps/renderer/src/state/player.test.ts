/**
 * 播放状态机的时序用例（用户本轮第 1、2 条）。
 *
 * 这两条是「**什么时候出声**」的行为，界面冒烟按约定不动播放行为，覆盖不到，所以在这里钉：
 * ① 换歌时上一首要**立刻**哑（`loadCurrent()` 里的 `pause()` 在任何 `await` 之前）；
 * ② 歌词没落定时点播放键**不出声**（`toggle()` 在 `resolving` 时直接返回；歌词还在路上时
 *    先等闸门再 `play()`）。
 *
 * 三样东西全换成假的，绝不碰真音频设备、真 IPC、真网络：
 * - `lib/audio-engine`：假 `<audio>`，只把 `play()` / `pause()` 按顺序记下来；
 * - `bridge`：`playerResolve` 挂成一个**可控的**承诺，用来停在「解析中」那一刻观察行为；
 * - `lib/lyric-prefetch`：闸门与 `isLyricPending` 都由用例摆布。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type Song } from '@pi/shared';

/** 假音频元素：`calls` 就是「谁来过了、按什么顺序」。 */
const audio = {
  calls: [] as string[],
  paused: true,
  currentTime: 0,
  src: '',
  play(): Promise<void> {
    this.calls.push('play');
    this.paused = false;
    return Promise.resolve();
  },
  pause(): void {
    this.calls.push('pause');
    this.paused = true;
  },
};

/** 用例摆布的开关（`vi.hoisted` 才能在 `vi.mock` 的工厂里引用）。 */
const h = vi.hoisted(() => ({
  /** `isLyricPending()` 的返回值：true = 歌词还在路上。 */
  lyricPending: false,
  /** 歌词闸门的放行把手（`prefetchLyric` 返回的那个承诺）。 */
  releaseLyric: null as null | (() => void),
  /** 音源解析的放行把手。 */
  releaseResolve: null as null | (() => void),
  /** 心动模式那一轮返回什么（`library:heartbeat` 的假响应）。 */
  heartbeatTracks: [] as unknown[],
}));

vi.mock('../lib/audio-engine', () => ({
  getAudio: () => audio,
  applyVolume: () => {},
  currentTimeMs: () => 0,
  // P2 双 deck：单测不跨到交叉那条路，两个 deck 都指向同一个假元素即可。
  ensureDecks: () => ({ a: audio, b: audio }),
  getActiveDeck: () => 'a',
  getDeckElement: () => audio,
  switchActiveDeck: () => {},
}));

vi.mock('../bridge', () => ({
  CH: {
    playerResolve: 'player:resolve',
    settingsPatch: 'settings:patch',
    libraryHeartbeat: 'library:heartbeat',
  },
  errorMessage: (error: unknown) => String(error),
  invoke: (channel: string): Promise<unknown> => {
    /* 心动模式那一轮：返回用例摆好的两条（默认空）。 */
    if (channel === 'library:heartbeat') {
      return Promise.resolve({ tracks: h.heartbeatTracks });
    }
    if (channel !== 'player:resolve') return Promise.resolve({});
    return new Promise((resolve) => {
      h.releaseResolve = () =>
        resolve({
          src: 'http://127.0.0.1:1/audio/x?t=y',
          audio: { container: 'mp3' },
          attempts: [],
        });
    });
  },
}));

vi.mock('../lib/lyric-prefetch', () => ({
  LYRIC_GATE_MS: 9_000,
  prefetchLyric: () =>
    new Promise<void>((resolve) => {
      h.releaseLyric = () => resolve();
    }),
  isLyricPending: () => h.lyricPending,
}));

// 必须放在 `vi.mock` 之后（工厂提升、这里取真实模块）。
const { usePlayer } = await import('./player');

function songOf(id: number): Song {
  return { id, name: `测试-${id}`, artists: [], durationMs: 200_000 } as unknown as Song;
}

/** 把两把放行把手都放掉：解析完成 + 歌词落定。 */
function releaseAll(): void {
  h.releaseResolve?.();
  h.releaseLyric?.();
  h.releaseResolve = null;
  h.releaseLyric = null;
}

beforeEach(() => {
  audio.calls.length = 0;
  audio.paused = true;
  audio.currentTime = 0;
  audio.src = '';
  h.lyricPending = false;
  h.releaseLyric = null;
  h.releaseResolve = null;
  h.heartbeatTracks = [];
  usePlayer.setState({
    currentSong: null,
    src: null,
    status: 'idle',
    loadingGate: false,
    heartbeat: false,
    heartbeatBusy: false,
    notice: null,
    mode: 'order',
  });
});

describe('换歌与出声的时序（用户本轮第 1、2 条）', () => {
  it('① 换歌时上一首立刻哑：pause 在任何 await 之前，且新歌那时还没出声', async () => {
    const first = usePlayer.getState().play([songOf(101)], 0);
    // 还在等音源解析：这一刻必须已经静音，而且**没有**放新歌。
    expect(audio.calls).toEqual(['pause']);
    expect(usePlayer.getState().status).toBe('resolving');
    releaseAll();
    await first;
    expect(audio.calls).toEqual(['pause', 'play']);

    // 换第二首：同一个道理——一进 loadCurrent 就先哑掉正在唱的那一首。
    audio.calls.length = 0;
    const second = usePlayer.getState().play([songOf(102)], 0);
    expect(audio.calls).toEqual(['pause']);
    expect(audio.paused).toBe(true);
    releaseAll();
    await second;
    expect(audio.calls).toEqual(['pause', 'play']);
  });

  it('① 解析期间按播放键不出声（第 2 条的前半）', async () => {
    const playing = usePlayer.getState().play([songOf(103)], 0);
    releaseAll();
    await playing;
    audio.calls.length = 0;

    // 切到下一首，解析挂住 ⇒ 状态是 `resolving`：这一下按播放键什么都不该发生。
    const next = usePlayer.getState().play([songOf(104)], 0);
    expect(usePlayer.getState().status).toBe('resolving');
    await usePlayer.getState().toggle();
    expect(audio.calls).toEqual(['pause']);
    releaseAll();
    await next;
    expect(audio.calls).toEqual(['pause', 'play']);
  });

  it('② 歌词还在路上时按播放键：先等闸门，期间一秒都不出声', async () => {
    const playing = usePlayer.getState().play([songOf(105)], 0);
    releaseAll();
    await playing;
    // 播起来了：暂停（这一下是用户按的，不算「等待」）。
    await usePlayer.getState().toggle();
    expect(usePlayer.getState().status).toBe('paused');
    audio.calls.length = 0;

    // 这一首的歌词还没落定 ⇒ 再按播放键必须**先等歌词**。
    h.lyricPending = true;
    const resume = usePlayer.getState().toggle();
    expect(audio.calls).toEqual([]);
    expect(usePlayer.getState().loadingGate).toBe(true);

    h.releaseLyric?.();
    await resume;
    expect(usePlayer.getState().loadingGate).toBe(false);
    expect(audio.calls).toEqual(['play']);
  });

  it('② 歌词已经落定（含「查过但没词」）：按播放键立刻出声，不多等', async () => {
    const playing = usePlayer.getState().play([songOf(106)], 0);
    releaseAll();
    await playing;
    await usePlayer.getState().toggle();
    audio.calls.length = 0;

    h.lyricPending = false;
    await usePlayer.getState().toggle();
    // 没有闸门 ⇒ 没有 `loadingGate` 这一段，直接出声。
    expect(usePlayer.getState().loadingGate).toBe(false);
    expect(audio.calls).toEqual(['play']);
  });
});

/**
 * 心动模式（2026-11-11 主人两次要求）。
 *
 * 第二次的原话：「不是要一批 30 首歌，而是把一首红心歌曲给网易云，然后拿它给的两个推荐，
 * 循环往复」。所以这里钉三件事：
 * ① 开启时**当前这首留在队首**（开模式不该把手上这首切走），后面才接网易云给的两条；
 * ② 一轮没给歌 ⇒ 不开、队列不动（开关不会「开了却没歌」）；
 * ③ 每播一首就续一轮，而且续之前把已播的摘掉 ⇒ 队列不无限长、去重才只对眼下这几首生效。
 */
describe('心动模式（链式续歌）', () => {
  it('① 开启：当前这首留在队首，后面只接两条（接口多给也按两条收）', async () => {
    // 接口不保证听 `count`：多回几首也只收两条，否则一开模式就挂出一张长歌单。
    h.heartbeatTracks = [songOf(202), songOf(203), songOf(204), songOf(205)];
    const playing = usePlayer.getState().play([songOf(201)], 0);
    releaseAll();
    await playing;
    await expect(usePlayer.getState().startHeartbeat()).resolves.toBe(true);
    const queue = usePlayer.getState().queue;
    expect([...queue.ids]).toEqual([201, 202, 203]);
    expect(queue.index).toBe(0);
    expect(usePlayer.getState().heartbeatBusy).toBe(false);
  });

  it('② 一轮没给歌：不开、队列一个字节不动、留一条人话提示', async () => {
    h.heartbeatTracks = [];
    const playing = usePlayer.getState().play([songOf(301)], 0);
    releaseAll();
    await playing;
    const before = usePlayer.getState().queue;
    await expect(usePlayer.getState().startHeartbeat()).resolves.toBe(false);
    expect(usePlayer.getState().queue).toBe(before);
    expect(usePlayer.getState().notice ?? '').toContain('没开起来');
  });

  it('③ 每播一首续一轮：留下「当前 + 未播」，已播的摘掉再追加两条', async () => {
    h.heartbeatTracks = [songOf(402), songOf(403)];
    usePlayer.setState({ heartbeat: true });
    const playing = usePlayer.getState().play([songOf(401), songOf(411)], 0);
    releaseAll();
    await playing;
    /* 续歌是后台动作（不挡出声），所以用 `waitFor` 等它落地。 */
    await vi.waitFor(() => {
      expect([...usePlayer.getState().queue.ids]).toEqual([401, 411, 402, 403]);
    });
  });

  it('④ 「播放全部」进来一长串：开播后队列就收成「当前 + 四首」', async () => {
    usePlayer.setState({ heartbeat: true });
    const playing = usePlayer.getState().play([501, 502, 503, 504, 505, 506].map(songOf), 0);
    releaseAll();
    await playing;
    /* 续歌是后台动作，队列收口也在那儿做，所以等它落地。 */
    await vi.waitFor(() => {
      expect([...usePlayer.getState().queue.ids]).toEqual([501, 502, 503, 504, 505]);
    });
    // 正在播的那首一个字节都不许动。
    expect(usePlayer.getState().currentSong?.id).toBe(501);
  });

  it('⑤ 启动恢复：设置里已经开着 ⇒ 恢复出来的长队列同样收成「当前 + 四首」', () => {
    usePlayer.getState().restoreLast(
      songOf(601),
      [601, 602, 603, 604, 605, 606, 607, 608].map((id) => songOf(id)),
    );
    // 恢复是同步的、设置稍后才到（`AudioEngine` 的 query），所以收口只能发生在 hydrate 里。
    usePlayer.getState().hydrate({ ...DEFAULT_SETTINGS, heartbeatMode: true });
    expect([...usePlayer.getState().queue.ids]).toEqual([601, 602, 603, 604, 605]);
    expect(usePlayer.getState().queue.index).toBe(0);
    expect(usePlayer.getState().heartbeat).toBe(true);
  });

  it('⑥ 交叉过渡切歌（只换 queue / currentSong，不走 loadCurrent）也会续货', async () => {
    /*
     * 默认档位下真正切歌的是 `startCrossfade()`：它只 `set({ queue, currentSong })`，
     * 压根不经过 `loadCurrent()`。补货原来只挂在 `loadCurrent` 尾巴上，
     * 所以这里钉住「只看当前这首歌换没换」这个触发点。
     */
    usePlayer.setState({ heartbeat: true });
    h.heartbeatTracks = [songOf(702), songOf(703)];
    const playing = usePlayer.getState().play([songOf(701), songOf(711)], 0);
    releaseAll();
    await playing;
    await vi.waitFor(() => {
      expect([...usePlayer.getState().queue.ids]).toEqual([701, 711, 702, 703]);
    });

    /* 模拟交叉切到第二首：一次性换掉 queue 与 currentSong，正是 `startCrossfade` 的做法。 */
    h.heartbeatTracks = [songOf(704), songOf(705)];
    usePlayer.setState({
      queue: { ...usePlayer.getState().queue, index: 1 },
      currentSong: songOf(711),
    });
    await vi.waitFor(() => {
      expect([...usePlayer.getState().queue.ids]).toEqual([711, 702, 703, 704, 705]);
    });
  });

  it('⑦ 顺序播放 + 心动模式：走到这段队列末尾不停住，回头接着放', async () => {
    usePlayer.setState({ heartbeat: true, mode: 'sequence' });
    /* 这轮续货故意给空：把「这段队列已经放完」这个边界钉死。 */
    h.heartbeatTracks = [];
    const playing = usePlayer.getState().play([songOf(801), songOf(811)], 0);
    releaseAll();
    await playing;

    const second = usePlayer.getState().next('auto');
    releaseAll();
    await second;

    /* 到这里这一段已经放完：顺序播放本该 `pause()` 停在末尾，心动模式必须继续出声。 */
    const wrapped = usePlayer.getState().next('auto');
    releaseAll();
    await wrapped;
    expect(usePlayer.getState().status).toBe('playing');
    expect(usePlayer.getState().currentSong).not.toBeNull();
  });
});
