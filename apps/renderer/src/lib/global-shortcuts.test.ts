import { describe, expect, it } from 'vitest';
import {
  acceleratorFromKeyEvent,
  acceleratorLabel,
  isValidGlobalAccelerator,
} from './global-shortcuts';

const ev = (
  key: string,
  mods: Partial<Record<'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey', boolean>> = {},
) => ({
  key,
  ctrlKey: mods.ctrlKey ?? false,
  altKey: mods.altKey ?? false,
  shiftKey: mods.shiftKey ?? false,
  metaKey: mods.metaKey ?? false,
});

describe('acceleratorFromKeyEvent', () => {
  it('主人本轮给的两个默认键位', () => {
    expect(acceleratorFromKeyEvent(ev('d', { ctrlKey: true }))).toBe('Ctrl+D');
    expect(acceleratorFromKeyEvent(ev('q', { altKey: true }))).toBe('Alt+Q');
  });

  it('多个修饰键按固定顺序拼', () => {
    expect(acceleratorFromKeyEvent(ev('q', { altKey: true, ctrlKey: true, shiftKey: true }))).toBe(
      'Ctrl+Alt+Shift+Q',
    );
    expect(acceleratorFromKeyEvent(ev('a', { metaKey: true, altKey: true }))).toBe('Alt+Super+A');
  });

  it('没有 Ctrl / Alt / Win 一律不收（否则等于占掉普通按键）', () => {
    expect(acceleratorFromKeyEvent(ev('d'))).toBeNull();
    expect(acceleratorFromKeyEvent(ev('d', { shiftKey: true }))).toBeNull();
  });

  it('纯修饰键按下不算一次绑定', () => {
    expect(acceleratorFromKeyEvent(ev('Control', { ctrlKey: true }))).toBeNull();
    expect(acceleratorFromKeyEvent(ev('Alt', { altKey: true }))).toBeNull();
  });

  it('命名键映射成 Electron 认的名字', () => {
    expect(acceleratorFromKeyEvent(ev(' ', { ctrlKey: true }))).toBe('Ctrl+Space');
    expect(acceleratorFromKeyEvent(ev('ArrowUp', { altKey: true }))).toBe('Alt+Up');
    expect(acceleratorFromKeyEvent(ev('Escape', { ctrlKey: true }))).toBe('Ctrl+Esc');
    expect(acceleratorFromKeyEvent(ev('Enter', { altKey: true }))).toBe('Alt+Return');
    expect(acceleratorFromKeyEvent(ev('F5', { ctrlKey: true }))).toBe('Ctrl+F5');
  });

  it('标点原样保留', () => {
    expect(acceleratorFromKeyEvent(ev(',', { ctrlKey: true }))).toBe('Ctrl+,');
    expect(acceleratorFromKeyEvent(ev('=', { altKey: true }))).toBe('Alt+=');
  });

  it('认不出来的键返回 null（输入法组合键等）', () => {
    expect(acceleratorFromKeyEvent(ev('Process', { ctrlKey: true }))).toBeNull();
    expect(acceleratorFromKeyEvent(ev('Unidentified', { ctrlKey: true }))).toBeNull();
    expect(acceleratorFromKeyEvent(ev('中', { ctrlKey: true }))).toBeNull();
  });
});

describe('isValidGlobalAccelerator', () => {
  it('默认键位是合法的', () => {
    expect(isValidGlobalAccelerator('Ctrl+D')).toBe(true);
    expect(isValidGlobalAccelerator('Alt+Q')).toBe(true);
    expect(isValidGlobalAccelerator('CommandOrControl+Shift+X')).toBe(true);
  });

  it('没有修饰键 / 只有 Shift / 残缺字符串都不合法', () => {
    expect(isValidGlobalAccelerator('D')).toBe(false);
    expect(isValidGlobalAccelerator('Shift+D')).toBe(false);
    expect(isValidGlobalAccelerator('Ctrl+')).toBe(false);
    expect(isValidGlobalAccelerator('')).toBe(false);
    expect(isValidGlobalAccelerator('Hyper+D')).toBe(false);
  });

  it('重复修饰键不合法（Ctrl+Ctrl+D）', () => {
    expect(isValidGlobalAccelerator('Ctrl+Ctrl+D')).toBe(false);
  });
});

describe('acceleratorLabel', () => {
  it('空值显示「未设置」', () => {
    expect(acceleratorLabel('')).toBe('未设置');
    expect(acceleratorLabel('  ')).toBe('未设置');
    expect(acceleratorLabel('Ctrl+D')).toBe('Ctrl+D');
  });
});
