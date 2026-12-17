/** 歌手头像环境色：按整张头像的像素面积找底色，不能用封面的「鲜艳色优先」口径（它会把米白大底过滤掉）。 */
import { useEffect, useState, type CSSProperties } from 'react';

const SAMPLE_SIZE = 50;
const MIN_ALPHA = 128;
const NEUTRAL_WHITE_MIN = 244;
const NEUTRAL_WHITE_CHROMA = 12;
const SOFT_AMBIENT_MAX_CHANNEL = 190;
const CACHE_LIMIT = 64;
const ambientCache = new Map<string, Promise<string | null>>();

function hexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

/**
 * 纯像素算法：每通道粗分 16 档找面积主色。透明像素不参与。
 * 若主色只是中性纯白（灰白底的渐变/高光），改用全图平均色并收低亮度，作为玻璃的柔和染色；暖米白保留原色。
 */
export function dominantColorFromPixels(pixels: Uint8ClampedArray): string | null {
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
  let total = 0;
  let totalR = 0;
  let totalG = 0;
  let totalB = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if ((pixels[i + 3] ?? 0) < MIN_ALPHA) continue;
    const r = pixels[i] ?? 0;
    const g = pixels[i + 1] ?? 0;
    const b = pixels[i + 2] ?? 0;
    total += 1;
    totalR += r;
    totalG += g;
    totalB += b;
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const entry = buckets.get(key);
    if (entry) {
      entry.count += 1;
      entry.r += r;
      entry.g += g;
      entry.b += b;
    } else {
      buckets.set(key, { count: 1, r, g, b });
    }
  }
  let best: { count: number; r: number; g: number; b: number } | undefined;
  for (const bucket of buckets.values()) {
    if (best === undefined || bucket.count > best.count) best = bucket;
  }
  if (best === undefined) return null;
  const dominantR = best.r / best.count;
  const dominantG = best.g / best.count;
  const dominantB = best.b / best.count;
  const dominantMax = Math.max(dominantR, dominantG, dominantB);
  const dominantMin = Math.min(dominantR, dominantG, dominantB);
  if (dominantMax >= NEUTRAL_WHITE_MIN && dominantMax - dominantMin <= NEUTRAL_WHITE_CHROMA) {
    const avgR = totalR / total;
    const avgG = totalG / total;
    const avgB = totalB / total;
    const avgMax = Math.max(avgR, avgG, avgB);
    const scale = avgMax > SOFT_AMBIENT_MAX_CHANNEL ? SOFT_AMBIENT_MAX_CHANNEL / avgMax : 1;
    return `#${hexChannel(avgR * scale)}${hexChannel(avgG * scale)}${hexChannel(avgB * scale)}`;
  }
  return `#${hexChannel(dominantR)}${hexChannel(dominantG)}${hexChannel(dominantB)}`;
}

async function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('artist avatar probe failed'));
    image.src = url;
  });
}

async function readDominantColor(url: string): Promise<string | null> {
  try {
    const image = await loadImage(url);
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const pixels = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
    return dominantColorFromPixels(pixels);
  } catch {
    // 加载失败、跨源污染或读不到像素：交给调用方沿用原玻璃材质。
    return null;
  }
}

function extractArtistAmbientColor(url: string): Promise<string | null> {
  const cached = ambientCache.get(url);
  if (cached) return cached;
  const task = readDominantColor(url).catch(() => null);
  ambientCache.set(url, task);
  while (ambientCache.size > CACHE_LIMIT) {
    const oldest = ambientCache.keys().next().value;
    if (oldest === undefined) break;
    ambientCache.delete(oldest);
  }
  return task;
}

/** 渲染层取色；SSR、无头像、取色失败时返回 undefined，沿用原暖棕玻璃材质。 */
export function useArtistAmbient(
  avatarUrl: string | undefined,
  enabled: boolean,
): CSSProperties | undefined {
  const [tone, setTone] = useState<{ url: string; color: string } | null>(null);

  useEffect(() => {
    let alive = true;
    if (!enabled || avatarUrl === undefined) {
      setTone(null);
      return () => {
        alive = false;
      };
    }
    void extractArtistAmbientColor(avatarUrl).then((color) => {
      if (!alive) return;
      setTone(color === null ? null : { url: avatarUrl, color });
    });
    return () => {
      alive = false;
    };
  }, [avatarUrl, enabled]);

  const color = enabled && tone !== null && tone.url === avatarUrl ? tone.color : null;
  return color === null ? undefined : ({ '--pi-artist-ambient': color } as CSSProperties);
}
