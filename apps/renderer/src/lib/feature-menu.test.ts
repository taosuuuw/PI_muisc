/**
 * 功能菜单的纯逻辑：目录 / 卡片形状档 / 选区归一化。
 *
 * 重点钉三件事：张数决定摆法（1 张独享、2~3 竖排、4 张井字）、目录里的 id 唯一、
 * 存盘里的脏数据（认不出的 id、超量、重复）会被洗干净。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEATURES,
  FEATURE_CATALOG,
  cardTierFor,
  ensureFollowingCard,
  featureDefinition,
  nextInCycle,
  normalizeFeatures,
} from './feature-menu';

describe('目录', () => {
  it('id 唯一，且主人点名的六项 + 心动模式 + 桌面透明 + 关注歌手都在', () => {
    const ids = FEATURE_CATALOG.map((definition) => definition.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([
      'search',
      'rain',
      'close',
      'intro',
      'performance',
      'background',
      'heartbeat',
      'transparent',
      'following',
    ]);
  });

  it('默认放搜索与关注歌手两张卡', () => {
    expect([...DEFAULT_FEATURES]).toEqual(['search', 'following']);
    expect(normalizeFeatures(DEFAULT_FEATURES)).toEqual([...DEFAULT_FEATURES]);
  });

  it('featureDefinition 认 id、不认别的', () => {
    expect(featureDefinition('search')?.label).toBe('搜索');
    expect(featureDefinition('nope')).toBeNull();
  });

  it('关注歌手是一张换场卡：有标题、说明与图标', () => {
    expect(featureDefinition('following')).toEqual({
      id: 'following',
      label: '关注歌手',
      hint: '拖动头像，逛逛你关注的歌手',
      icon: 'userPlus',
      navigates: true,
    });
  });
});

describe('cardTierFor', () => {
  it('1 张是大卡、2~3 张竖排、4 张起是紧凑小方块（5~6 张排 2 行 3 列）', () => {
    expect(cardTierFor(0)).toBe('hero');
    expect(cardTierFor(1)).toBe('hero');
    expect(cardTierFor(2)).toBe('row');
    expect(cardTierFor(3)).toBe('row');
    expect(cardTierFor(4)).toBe('compact');
    expect(cardTierFor(5)).toBe('compact');
    expect(cardTierFor(6)).toBe('compact');
    expect(cardTierFor(9)).toBe('compact');
  });
});

describe('normalizeFeatures', () => {
  it('去重、丢掉认不出的、截到上限', () => {
    // 老配置里可能有已经下线的 theme / uiStyle：读取时应当被丢掉。
    const raw = ['search', 'search', 'nope', 'background', 'theme', 'uiStyle', 'rain'];
    const picked = normalizeFeatures(raw);
    expect(picked).toEqual(['search', 'background', 'rain']);
  });

  it('空数组就是空菜单', () => {
    expect(normalizeFeatures([])).toEqual([]);
  });
});

describe('ensureFollowingCard（老配置迁移）', () => {
  it('老菜单有卡且没满时把关注歌手补到末尾，原顺序不动', () => {
    expect(ensureFollowingCard(['rain', 'search'])).toEqual(['rain', 'search', 'following']);
    expect(ensureFollowingCard(['following', 'search'])).toEqual(['following', 'search']);
  });

  it('已经满 6 张或刻意清空时不硬塞，原样返回新数组', () => {
    const full = ['search', 'rain', 'close', 'intro', 'performance', 'background'] as const;
    expect(ensureFollowingCard([...full])).toEqual([...full]);
    expect(ensureFollowingCard([])).toEqual([]);
    const original = ['search'] as const;
    const next = ensureFollowingCard(original);
    expect(original).toEqual(['search']);
    expect(next).not.toBe(original);
  });
});

describe('nextInCycle', () => {
  it('走到末尾回到开头；当前值不在候选里就给第一个', () => {
    expect(nextInCycle(['a', 'b', 'c'], 'a')).toBe('b');
    expect(nextInCycle(['a', 'b', 'c'], 'c')).toBe('a');
    expect(nextInCycle(['莫奈', '漫游'], '漫游')).toBe('莫奈');
    expect(nextInCycle(['a', 'b'], 'z')).toBe('a');
  });
});
