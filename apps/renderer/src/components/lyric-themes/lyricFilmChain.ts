/**
 * 商籁 / 凝彩共用的**后处理链**（胶片颗粒 + 对比度 + 色差 + 网点 + 暗角 + 镜头）。
 *
 * 来源：folia-major 的 `sonnet/sonnetPostProcess.ts`（AGPL-3.0，**只取取值与做法**；
 * 上游快照见 `.folia-ref/` 与 `docs/CREDITS.md`）。上游把这条链做成
 * `createSonnetPostProcessFilters(pixi, amounts, seed)`，两套主题各自填自己的 amounts；
 * 我们同样只保留一份实现，差别是本仓的滤镜工厂已经拆成独立文件（`sonnetPrintFilters.ts`
 * / `sonnetLensFilter.ts`），所以这里只负责**拼装、量化、挂/摘**。
 *
 * 链序（上游原序，逐条保留）：
 *   透镜 → 胶片颗粒 → 对比度 → RGB 色差 → 半调网点 → 暗角
 * 先畸变再调色、最后印刷：这样网点与暗角框住的是**已经被镜头弯过**的画面；
 * 反过来网点会先钉在屏幕坐标上、再被畸变拖走，网角就不再做 15°/75°/0° 的那三套。
 *
 * 三个上游语义原样保留：
 * 1. **颗粒 = 值 × 0.35**（`NoiseFilter` 的 `noise` 上限压到 0.35，再高字就糊）；
 * 2. **对比度 = 值 × 0.5**（Pixi 的 `contrast(amount)` 是加量：0 中性、0.5 → 1.5 倍矩阵）；
 * 3. **某个量归零时这个滤镜不进数组**（不是留在数组里 `enabled = false`）。
 *    第 3 条不是洁癖：Pixi 会把"挂着但禁用"的滤镜当成一条 **skipped entry** 推进滤镜栈，
 *    嵌套的 `blendRequired` 滤镜（凝彩的文字反色）会照它量 backdrop 拷贝，
 *    拿到 `Infinity` 的边界就把整层反色画到左上角去（上游 `temperaSceneFilters.ts` 记过这个坑）。
 *
 * 与本仓其余滤镜文件的关系：`Filter.resolution` **一律由调用方给**（商籁给画布分辨率、
 * 凝彩给 `resolveTemperaPassResolution` 的结果）。同一条数组里混用不同分辨率时 Pixi 取最小值，
 * 凝彩的反色滤镜必须与它渲染到的 surface 同分辨率，所以这个值不能在这里写死。
 */

import { ColorMatrixFilter, Filter, NoiseFilter } from 'pixi.js';
import { snapResolutionToTexturePool } from './pixiTextureBudget';
import { createSonnetLensFilter } from './sonnetLensFilter';
import {
  createSonnetHalftoneFilter,
  createSonnetRgbShiftFilter,
  createSonnetVignetteFilter,
} from './sonnetPrintFilters';

/** 胶片颗粒的换算系数（上游 `postProcessGrain * 0.35`）。 */
export const LYRIC_FILM_GRAIN_SCALE = 0.35;
/** 对比度的换算系数（上游 `postProcessContrast * 0.5`，即 0.5 → 1.5 倍矩阵）。 */
export const LYRIC_FILM_CONTRAST_SCALE = 0.5;
/** 低于这个量就当"没有效果"：既不进链，也不占一条 pass。 */
const LYRIC_FILM_ACTIVE_EPSILON = 0.001;

/** 一条后处理链要读的全部量（已经过总开关：关掉时调用方传全 0）。 */
export interface LyricFilmAmounts {
  /** 胶片颗粒 0~1。 */
  readonly grain: number;
  /** 对比度增强 0~1。 */
  readonly contrast: number;
  /** RGB 色差 0~1。 */
  readonly rgbShift: number;
  /** 半调网点 0~1（凝彩不用，传 0）。 */
  readonly halftone: number;
  /** 暗角 0~2。 */
  readonly vignette: number;
  /** 桶形畸变 0~2。 */
  readonly lensDistortion: number;
  /** 径向色散 0~1。 */
  readonly lensDispersion: number;
}

/** 关掉总开关时用的全零档。 */
export const LYRIC_FILM_OFF: LyricFilmAmounts = {
  grain: 0,
  contrast: 0,
  rgbShift: 0,
  halftone: 0,
  vignette: 0,
  lensDistortion: 0,
  lensDispersion: 0,
};

export interface LyricFilmChain {
  /**
   * 当前**该挂**的滤镜（只含有效果的那几条，顺序即链序）。
   *
   * 引用只在 `update()` 真的改变了集合时才会换；调用方据此决定要不要重设
   * `container.filters`（每帧重设会触发 Pixi 重建整条滤镜栈，很贵）。
   */
  readonly filters: readonly Filter[];
  /** 写入新的量；返回**集合有没有变**（数值变了但集合没变时返回 false）。 */
  update(amounts: LyricFilmAmounts): boolean;
  /** 统一设置每条 pass 的分辨率（`'inherit'` = 跟随它渲染到的 surface）。 */
  setResolution(resolution: number | 'inherit'): void;
  /** 释放内部滤镜（主题销毁时调；重复调用安全）。 */
  destroy(): void;
}

const clamp01 = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);
const safe = (value: number): number => (Number.isFinite(value) ? value : 0);

/**
 * 造一条后处理链。
 *
 * 所有滤镜**只建一次**：滑杆拖动时只改 uniform，不重建 GL program；
 * 集合（哪几条在链上）变了才由调用方重设 `container.filters`。
 */
export function createLyricFilmChain(): LyricFilmChain {
  /** 镜头滤镜（畸变 + 色散）。 */
  const lens = createSonnetLensFilter({ distortion: 0, dispersion: 0 });
  /*
   * `antialias: 'on'`：与 `sonnetPrintFilters.ts` 同一理由 —— 画布是 MSAA，
   * 但滤镜 pass 渲染到的离屏纹理默认没有多重采样，细笔画会丢抗锯齿。
   */
  const noise = new NoiseFilter({ noise: 0, seed: 0.37, antialias: 'on' });
  const colorMatrix = new ColorMatrixFilter({ antialias: 'on' });
  colorMatrix.contrast(0, false);
  const rgbShift = createSonnetRgbShiftFilter(0);
  const halftone = createSonnetHalftoneFilter(0);
  const vignette = createSonnetVignetteFilter(0);
  /*
   * 单条工厂造出来的滤镜默认 `enabled = false`（给"手工挂/摘"的旧用法留的）。
   * 这里只把**有效的**放进数组，所以统一打开 —— 否则数组里全是失效滤镜、等于没挂。
   */
  for (const effect of [lens, rgbShift, halftone, vignette]) effect.filter.enabled = true;

  let active: Filter[] = [];
  let signature = '';
  let destroyed = false;

  const pick = (amounts: LyricFilmAmounts): Filter[] => {
    const next: Filter[] = [];
    if (
      Math.abs(amounts.lensDistortion) > LYRIC_FILM_ACTIVE_EPSILON ||
      Math.abs(amounts.lensDispersion) > LYRIC_FILM_ACTIVE_EPSILON
    ) {
      next.push(lens.filter);
    }
    if (clamp01(amounts.grain) > LYRIC_FILM_ACTIVE_EPSILON) next.push(noise);
    if (clamp01(amounts.contrast) > LYRIC_FILM_ACTIVE_EPSILON) next.push(colorMatrix);
    if (clamp01(amounts.rgbShift) > LYRIC_FILM_ACTIVE_EPSILON) next.push(rgbShift.filter);
    if (clamp01(amounts.halftone) > LYRIC_FILM_ACTIVE_EPSILON) next.push(halftone.filter);
    if (Math.abs(amounts.vignette) > LYRIC_FILM_ACTIVE_EPSILON) next.push(vignette.filter);
    return next;
  };

  /** 集合的指纹：用固定的名字串，比"数组引用"稳，比逐条 `===` 便宜。 */
  const fingerprint = (filters: readonly Filter[]): string =>
    filters
      .map((filter) => {
        if (filter === lens.filter) return 'lens';
        if (filter === noise) return 'noise';
        if (filter === colorMatrix) return 'contrast';
        if (filter === rgbShift.filter) return 'rgb';
        if (filter === halftone.filter) return 'halftone';
        if (filter === vignette.filter) return 'vignette';
        return '?';
      })
      .join('|');

  return {
    get filters() {
      return active;
    },
    update(amounts: LyricFilmAmounts): boolean {
      if (destroyed) return false;
      const distortion = Math.max(0, safe(amounts.lensDistortion));
      const dispersion = clamp01(safe(amounts.lensDispersion));
      lens.update({ distortion, dispersion });
      noise.noise = clamp01(safe(amounts.grain)) * LYRIC_FILM_GRAIN_SCALE;
      colorMatrix.contrast(clamp01(safe(amounts.contrast)) * LYRIC_FILM_CONTRAST_SCALE, false);
      rgbShift.update(clamp01(safe(amounts.rgbShift)));
      halftone.update(clamp01(safe(amounts.halftone)));
      vignette.update(Math.max(0, safe(amounts.vignette)));

      const next = pick(amounts);
      const nextSignature = fingerprint(next);
      if (nextSignature === signature) return false;
      signature = nextSignature;
      active = next;
      return true;
    },
    setResolution(resolution: number | 'inherit'): void {
      for (const filter of [
        lens.filter,
        noise,
        colorMatrix,
        rgbShift.filter,
        halftone.filter,
        vignette.filter,
      ]) {
        filter.resolution = resolution;
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      for (const filter of [
        lens.filter,
        noise,
        colorMatrix,
        rgbShift.filter,
        halftone.filter,
        vignette.filter,
      ]) {
        filter.destroy();
      }
      active = [];
      signature = '';
    },
  };
}

/**
 * 画布纹理分辨率（商籁 / 凝彩共用）。
 *
 * 取值 = **用户设置**（每个 CSS 像素几个设备像素），再经
 * `snapResolutionToTexturePool` 吸附到更省显存的纹理池档位 —— 与上游
 * `snapResolutionToTexturePool(width, height, tuning.textureResolution)` 同式。
 * 吸附只让出"能换到更小档位"的那部分，所以画质代价有上限（见 `pixiTextureBudget.ts`）。
 *
 * 低性能模式（2026-10-30 那枚开关）一律 **1x**：那时候要的就是省 GPU，
 * 不该让一个更早存下来的高分辨率设置把省下来的开销又吃回去。
 */
export function resolveLyricTextureResolution(
  width: number,
  height: number,
  requested: number,
  lowPerformance: boolean,
): number {
  if (lowPerformance) return 1;
  const base = Number.isFinite(requested) ? Math.min(4, Math.max(0.5, requested)) : 1.5;
  return snapResolutionToTexturePool({ width, height, resolution: base });
}
