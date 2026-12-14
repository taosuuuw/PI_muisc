import { describe, expect, it } from 'vitest';
import type { LyricSourceId } from '@pi/shared';

import { LyricResolver } from './resolver.js';
import type { LocalLyricStore } from './store.js';
import type { LyricCandidate, LyricProvider, LyricQuery } from './types.js';

const QUERY: LyricQuery = {
  songId: 1,
  title: '测试歌曲',
  artists: ['测试歌手'],
  durationMs: 180_000,
};
const OPTIONS = {
  mode: 'auto' as const,
  enabled: { ncm: true, qq: true, kugou: true },
  minMatch: 0.62,
};

function candidate(
  source: LyricSourceId,
  overrides: Partial<LyricCandidate> = {},
): LyricCandidate {
  return {
    source,
    title: QUERY.title,
    artists: QUERY.artists,
    durationMs: QUERY.durationMs,
    lines: [{ timeMs: 1000, text: '原文' }],
    translated: [],
    roman: [],
    raw: '原文',
    ...overrides,
  };
}

function provider(id: LyricSourceId, list: LyricCandidate[]): LyricProvider {
  return {
    id,
    label: id,
    supportsWord: false,
    needsNetwork: false,
    candidates: async () => list,
  };
}

function makeResolver(...providers: LyricProvider[]): LyricResolver {
  const store = { get: async () => undefined } as unknown as LocalLyricStore;
  return new LyricResolver(providers, store);
}

describe('LyricResolver 译文偏好', () => {
  it('匹配率接近时，优先选带译文的候选', async () => {
    const resolver = makeResolver(
      provider('ncm', [candidate('ncm')]),
      provider('qq', [
        candidate('qq', {
          durationMs: 174_000,
          translated: [{ timeMs: 1000, text: '译文' }],
        }),
      ]),
    );
    const resolved = await resolver.resolve(QUERY, OPTIONS);
    expect(resolved.source).toBe('qq');
    expect(resolved.translated).toEqual([{ timeMs: 1000, text: '译文' }]);
    expect(resolved.candidates.find((item) => item.source === 'qq')?.hasTranslation).toBe(true);
  });

  it('带译文但匹配率差太多时，仍选匹配率更高的候选', async () => {
    const resolver = makeResolver(
      provider('ncm', [candidate('ncm')]),
      provider('qq', [
        candidate('qq', {
          artists: [],
          translated: [{ timeMs: 1000, text: '译文' }],
        }),
      ]),
    );
    const resolved = await resolver.resolve(QUERY, OPTIONS);
    expect(resolved.source).toBe('ncm');
    expect(resolved.translated).toEqual([]);
  });
});
