/**
 * 把译文行按时间对齐到原文行上。
 *
 * 歌词接口里原文与译文是两条独立时间轴，时间戳不一定逐行相同（常见几十毫秒偏差）。
 * 渲染层之前直接用 translated.get(line.timeMs) 精确查找，稍有偏差就会整句漏掉译文；
 * 这里按时间差从小到大一一配对，并跳过空白译文，保证每个原文行最多拿到一句译文。
 */
import type { LyricLine } from '@pi/shared';

/** 译文与原文时间戳允许的最大偏差（毫秒）。 */
export const TRANSLATION_MATCH_TOLERANCE_MS = 1200;

export function alignTranslations(
  lines: readonly LyricLine[],
  translated: readonly LyricLine[],
  toleranceMs = TRANSLATION_MATCH_TOLERANCE_MS,
): Map<number, string> {
  const aligned = new Map<number, string>();
  if (lines.length === 0 || translated.length === 0) return aligned;
  const usable = translated.filter((line) => line.text.trim() !== '');
  if (usable.length === 0) return aligned;

  const pairs: { lineIndex: number; translatedIndex: number; diff: number }[] = [];
  lines.forEach((line, lineIndex) => {
    usable.forEach((translatedLine, translatedIndex) => {
      const diff = Math.abs(translatedLine.timeMs - line.timeMs);
      if (diff <= toleranceMs) pairs.push({ lineIndex, translatedIndex, diff });
    });
  });
  pairs.sort(
    (left, right) =>
      left.diff - right.diff ||
      left.lineIndex - right.lineIndex ||
      left.translatedIndex - right.translatedIndex,
  );

  const usedLines = new Set<number>();
  const usedTranslated = new Set<number>();
  for (const pair of pairs) {
    if (usedLines.has(pair.lineIndex) || usedTranslated.has(pair.translatedIndex)) continue;
    usedLines.add(pair.lineIndex);
    usedTranslated.add(pair.translatedIndex);
    const line = lines[pair.lineIndex];
    const translatedLine = usable[pair.translatedIndex];
    if (line !== undefined && translatedLine !== undefined) {
      aligned.set(line.timeMs, translatedLine.text);
    }
  }
  return aligned;
}
