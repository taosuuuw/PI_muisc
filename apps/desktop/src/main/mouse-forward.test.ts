/**
 * `mouse-forward-script.ts` 行为锁。
 *
 * 这段脚本是「桌面上的点击能不能到达页面」的唯一通道，写错了在真机上只表现为
 * 「点了没反应」，很难看出坏在哪一层。所以把几个必须成立的形状钉住：
 * 纯 ASCII、宿主 hwnd 是唯一参数、Raw Input 注册用的是后台模式、有消息循环。
 */
import { describe, expect, it } from 'vitest';
import { mouseForwardScript } from './mouse-forward-script.js';

const script = mouseForwardScript('123456789');

describe('mouseForwardScript', () => {
  it('是纯 ASCII（经 -EncodedCommand 传输，但保持 ASCII 才能在记事本里直接读）', () => {
    const offenders = [...script].filter((ch) => ch.charCodeAt(0) > 127);
    expect(offenders).toEqual([]);
  });

  it('宿主 hwnd 只以数字形式出现（没有可注入的字符串）', () => {
    expect(script).toContain('[PiMouse]::Target = [int64]123456789');
    expect(script).not.toMatch(/'[^']*123456789[^']*'/);
  });

  it('注册的是 RIDEV_INPUTSINK（后台也能收），并有消息循环', () => {
    expect(script).toContain('RegisterRawInputDevices');
    expect(script).toContain('dwFlags = 0x00000100');
    expect(script).toContain('GetMessage');
    expect(script).toContain('TranslateMessage');
    expect(script).toContain('DispatchMessage');
  });

  it('进程级 DPI 感知：拿到的是物理像素，主进程再换算成 DIP', () => {
    expect(script).toContain('SetProcessDpiAwarenessContext');
    expect(script).toContain('GetCursorPos');
  });

  it('前台过滤与命中过滤都在（别的应用里动鼠标不该喂给页面）', () => {
    expect(script).toContain('IsDesktopForeground');
    expect(script).toContain('GetForegroundWindow');
    expect(script).toContain('PointOnDesktop');
    expect(script).toContain('WindowFromPoint');
  });

  it('按键标志从偏移 4 读（RAWMOUSE 的 union 有 4 字节对齐，读偏移 2 会把点击当移动）', () => {
    expect(script).toContain('Marshal.ReadInt32(p, off + 4)');
    expect(script).not.toContain('ReadInt16(p, off + 2)');
  });

  it('只转发左键与滚轮（右键 / 中键不碰，桌面菜单留给系统）', () => {
    expect(script).toContain('0x0001');
    expect(script).toContain('0x0002');
    expect(script).toContain('0x0400');
  });
});
