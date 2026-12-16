import type { AutomixResources, Song } from '@pi/shared';
import { CH, invoke } from '../../bridge';
import { analyzeSamples, downmixAndDownsample, type TrackProfileCore } from './analyze';
import { detectBeatWithModelInWorker, type BeatGridResult } from './beat-this';
import { readProfile, writeProfile } from './profile-cache';
import { PROFILE_VERSION, type TrackProfile } from './profile';
import { detectSections, type StructureResult } from './structure';

/**
 * 分析服务（P3）：把一首歌变成一份 `TrackProfile`。
 *
 * 流程：`fetch(src)` → `decodeAudioData`（直接解到 22050Hz）→ 降成单声道 → Worker 里算特征。
 *
 * 几个刻意的取舍：
 * - **完整取字节**：`decodeAudioData` 需要完整容器，截断的 mp3 会解出半首或直接失败，
 *   所以这里不玩 Range 花招；流量代价换「一定能解」。
 * - **解到 22050**：`OfflineAudioContext(1, 1, 22050)` 让浏览器在解码时就把采样率降下来，
 *   3 分钟的歌只占约 16MB，比 44.1k 立体声省四倍。
 * - **结果落 localStorage**：几百字节一条，一首歌只分析一次；换音源不重算（节拍与结构
 *   不会因为码率不同而变）。
 * - **彻底失败不影响播放**：任何一步出错都只写日志，`undefined` 返回，调用方当没有档案。
 */
export const ANALYZE_SAMPLE_RATE = 22_050;
/** 单次分析的上限：超长音频或网络卡死不该把队列拖住。 */
const ANALYZE_TIMEOUT_MS = 45_000;

const inflight = new Map<number, Promise<TrackProfile | undefined>>();
let worker: Worker | undefined;
let requestId = 0;
interface AnalysisWorkerResult {
  core: TrackProfileCore;
  structure: StructureResult;
  structureMs: number;
}
const pending = new Map<number, (result: AnalysisWorkerResult) => void>();

/** 模型地址只问一次主进程；不可用时缓存 `undefined`，之后不再反复问。 */
let resourcesPromise: Promise<AutomixResources | undefined> | undefined;

function getResources(): Promise<AutomixResources | undefined> {
  if (!resourcesPromise) {
    resourcesPromise = invoke(CH.automixResources)
      .then((resources) => {
        if (!resources.available) {
          console.info(
            `[pi/automix] Beat This! 不可用，拍点用 DSP 兜底：${resources.reason ?? '未知原因'}`,
          );
          return undefined;
        }
        return resources;
      })
      .catch((error: unknown) => {
        console.warn('[pi/automix] 询问推理资源失败，拍点用 DSP 兜底：', error);
        return undefined;
      });
  }
  return resourcesPromise;
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('分析超时')), ms);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 把 PCM 交给 Worker 算；没有 Worker（单测环境）就同步算。 */
function runWorker(samples: Float32Array, durationMs: number): Promise<AnalysisWorkerResult> {
  if (typeof Worker === 'undefined') {
    const core = analyzeSamples(samples, ANALYZE_SAMPLE_RATE, durationMs);
    const started = performance.now();
    const structure = detectSections(samples, durationMs / 1000);
    return Promise.resolve({
      core,
      structure,
      structureMs: Math.round(performance.now() - started),
    });
  }
  if (!worker) {
    worker = new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<{ id: number } & AnalysisWorkerResult>) => {
      const resolve = pending.get(event.data.id);
      pending.delete(event.data.id);
      resolve?.(event.data);
    };
  }
  const active = worker;
  return new Promise<AnalysisWorkerResult>((resolve) => {
    const id = ++requestId;
    pending.set(id, resolve);
    // transferable：把 PCM 的所有权交出去，主线程这份立刻失效（本来也不再需要）。
    active.postMessage({ id, samples, sampleRate: ANALYZE_SAMPLE_RATE, durationMs }, [
      samples.buffer,
    ]);
  });
}

async function analyze(song: Song, src: string): Promise<TrackProfile | undefined> {
  const started = performance.now();
  try {
    /*
     * **不要在主线程预热模型**。
     *
     * 推理实际跑在 Worker 里（`detectBeatWithModelInWorker`），模型 83MB 会被加载进
     * Worker 自己的 ORT/wasm 堆。以前这里还调了一次 `warmUpBeatThis`，等于主线程
     * 又建了一份 session + wasm 堆常驻着 —— 纯粹的内存翻倍（实测渲染进程因此多出几百 MB）。
     * Worker 首次推理时自己加载（约 2.7 秒），预取提前 60 秒开始，完全来得及。
     */
    const resources = await getResources();
    const response = await fetch(src);
    if (!response.ok) {
      console.warn(`[pi/automix] 分析取字节失败：${song.name}（HTTP ${response.status}）`);
      return undefined;
    }
    const bytes = await response.arrayBuffer();
    /*
     * 直接把这份 ArrayBuffer 交给 decodeAudioData（它会 detach 掉），**不再 slice(0) 复制**。
     * 原来那句副本的理由是「decodeAudioData 会 detach 传入的 buffer」，但 bytes 解码之后再没
     * 被用过 —— 等于白白多留一整首的字节（无损一首几十兆）在内存里，正好压在切歌前的预取窗口上。
     */
    const context = new OfflineAudioContext(1, 1, ANALYZE_SAMPLE_RATE);
    let buffer: AudioBuffer;
    try {
      buffer = await context.decodeAudioData(bytes);
    } finally {
      /*
       * 解码完就关掉这个离屏上下文。AudioBuffer 是独立对象，close 之后照样能读；
       * 不关的话每分析一首就留一个上下文（连同它的内部线程/缓冲），几百首之后很可观。
       * 规范里 OfflineAudioContext 有 close()，但 TS 的 DOM 类型没声明，这里断言一下。
       */
      const closable = context as unknown as { close?: () => Promise<void> };
      const result = closable.close?.();
      if (result && typeof result.catch === 'function') void result.catch(() => {});
    }
    const samples = downmixAndDownsample(buffer, ANALYZE_SAMPLE_RATE);
    const durationMs = Math.round(buffer.duration * 1000);
    /*
     * 拍点优先走 Beat This!（有模型时），结构永远走 DSP：
     * - 模型推理按块跑、每块几秒，慢但准；
     * - 尾部/头部静音是纯统计，DSP 又准又便宜，没必要喂给模型。
     * 顺序不能反：Worker 会 transfer 走 `samples` 的所有权，模型必须先用。
     */
    let beatGrid: BeatGridResult | undefined;
    if (resources) {
      try {
        // 只推理开头 30 秒（正好一块）：整曲推理 30 秒，比预取窗口还长，来不及。
        // 30 秒约 40~60 拍，估 BPM 够用；前奏太长的歌会测不出，自动退回 DSP。
        // 走 Worker：那 5 秒不该冻住界面。
        beatGrid = await detectBeatWithModelInWorker(samples, resources, { maxSeconds: 30 });
      } catch (error) {
        console.warn('[pi/automix] Beat This! 推理失败，拍点用 DSP 兜底：', error);
      }
    }
    const {
      core: dspCore,
      structure,
      structureMs,
    } = await withTimeout(runWorker(samples, durationMs), ANALYZE_TIMEOUT_MS);
    const core: TrackProfileCore = beatGrid
      ? {
          ...dspCore,
          bpm: beatGrid.bpm,
          beatOffsetSec: beatGrid.offsetSec,
          beatPeriodSec: beatGrid.periodSec,
          confidence: beatGrid.confidence,
        }
      : dspCore;
    const profile: TrackProfile = {
      ...core,
      songId: song.id,
      version: PROFILE_VERSION,
      analyzedAt: Date.now(),
      analysisMs: Math.round(performance.now() - started),
      sections: structure.sections,
      chorusClassId: structure.chorusClassId,
    };
    writeProfile(profile);
    console.info(
      `[pi/automix] 分析完成：${song.name}（id=${song.id}）` +
        ` bpm=${profile.bpm ?? '—'}（${beatGrid ? 'Beat This!' : 'DSP'}）` +
        ` 尾部静音=${profile.tail.silenceSec}s` +
        ` 头部静音=${profile.head.silenceSec}s` +
        ` 段落=${structure.sections.length}段(副歌类=${structure.chorusClassId ?? '—'}, ${structureMs}ms)` +
        ` 耗时=${profile.analysisMs}ms`,
    );
    return profile;
  } catch (error) {
    console.warn(`[pi/automix] 分析失败：${song.name}（id=${song.id}）`, error);
    return undefined;
  }
}

/**
 * 串行化同一时刻的分析（2026-11-01 内存排查）。
 *
 * 一次分析要「整首取字节 → 解码成 22.05kHz 单声道 → Worker 里跑 Beat This!」，
 * 其中模型 83MB、ORT 的 wasm 堆还会再涨一两百 MB。两首叠在一起时渲染进程的内存
 * 会瞬间翻倍（任务管理器里看到的就是「前台播放时内存破 1GB」）。
 * 串行只影响「下一首的档案什么时候算好」——预取提前 60 秒开始，够用。
 */
let analyzeChain: Promise<unknown> = Promise.resolve();

/**
 * 确保这首歌有档案：命中缓存直接返回，正在分析就复用同一个 Promise。
 *
 * 调用方不用 `await`（预取阶段是 fire-and-forget）：分析失败只会让那次过渡回退到固定窗口。
 */
export function ensureTrackProfile(song: Song, src: string): Promise<TrackProfile | undefined> {
  const cached = readProfile(song.id);
  if (cached) {
    console.debug(`[pi/automix] 档案命中：${song.name}（id=${song.id}）`);
    return Promise.resolve(cached);
  }
  const running = inflight.get(song.id);
  if (running) return running;
  const task = analyzeChain
    .catch(() => undefined)
    .then(() => analyze(song, src))
    .finally(() => {
      inflight.delete(song.id);
    });
  analyzeChain = task;
  inflight.set(song.id, task);
  return task;
}

/** 只读缓存（过渡规划用）：没有就返回 undefined，绝不触发分析。 */
export function peekTrackProfile(songId: number): TrackProfile | undefined {
  return readProfile(songId);
}
