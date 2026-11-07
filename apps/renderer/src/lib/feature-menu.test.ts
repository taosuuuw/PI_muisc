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
  FEATURE_MENU_MAX,
  cardTierFor,
  featureDefinition,
  nextInCycle,
  normalizeFeatures,
} from './feature-menu';

describe('目录', () => {
  it('id 唯一，且主人点名的「搜索 / 背景样式」都在', () => {
    const ids = FEATURE_CATALOG.map((definition) => definition.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('search');
    expect(ids).toContain('background');
  });

  it('默认选区是合法子集，且不超过上限', () => {
    expect(normalizeFeatures(DEFAULT_FEATURES)).toEqual([...DEFAULT_FEATURES]);
    expect(DEFAULT_FEATURES.length).toBeLessThanOrEqual(FEATURE_MENU_MAX);
  });

  it('featureDefinition 认 id、不认别的', () => {
    expect(featureDefinition('search')?.label).toBe('搜索');
    expect(featureDefinition('nope')).toBeNull();
  });
});

describe('cardTierFor', () => {
  it('1 张是大卡、2~3 张竖排、4 张井字', () => {
    expect(cardTierFor(0)).toBe('hero');
    expect(cardTierFor(1)).toBe('hero');
    expect(cardTierFor(2)).toBe('row');
    expect(cardTierFor(3)).toBe('row');
    expect(cardTierFor(4)).toBe('compact');
    expect(cardTierFor(9)).toBe('compact');
  });
});

describe('normalizeFeatures', () => {
  it('去重、丢掉认不出的、截到上限', () => {
    const raw = ['search', 'search', 'nope', 'background', 'theme', 'uiStyle', 'rain'];
    const picked = normalizeFeatures(raw);
    expect(picked).toEqual(['search', 'background', 'theme', 'uiStyle']);
    expect(picked.length).toBe(FEATURE_MENU_MAX);
  });

  it('空数组就是空菜单', () => {
    expect(normalizeFeatures([])).toEqual([]);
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
