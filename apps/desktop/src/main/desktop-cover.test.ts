/**
 * `desktop-cover-script.ts` 行为锁。
 *
 * 桌面封面失败起来非常「静默」：按钮点了、日志可能一行都没写、窗口还停在原地。
 * 这一串测试钉的是**脚本本身**，因为最容易写到假绿的就是它：
 *   ① 生成出来的 PowerShell 能不能被解析（中文注释、here-string 边界、`-bnot` 的写法
 *      任何一处出错都只会得到一句 `Missing closing '}'`）；
 *   ② 挂载脚本里 `SetParent` 必须**先于**改样式（反过来会留下一个挂在桌面窗口下的孤儿）；
 *   ③ DIP → 物理像素的换算（125% 缩放）与 `KEY=VALUE` 回执的解析。
 *
 * 唯一会真的起进程的一条是「PowerShell 能解析」—— 用一个不存在的 HWND（`1`），
 * 脚本会在 `IsWindow()` 那一步就停下（`ERR=target-window-missing`），
 * 不会碰桌面上的任何窗口。
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  attachScript,
  detachScript,
  parsePsFields,
  physicalRectOf,
  type PhysicalRect,
} from './desktop-cover-script.js';

const RECT: PhysicalRect = { x: 0, y: 0, width: 1920, height: 1080 };

describe('parsePsFields', () => {
  it('把 KEY=VALUE 行解析成对象，忽略空行与没有等号的行', () => {
    const fields = parsePsFields('OK=1\nMODE=progman-workerw\n\nnoise\nPARENT=169082\n');
    expect(fields.OK).toBe('1');
    expect(fields.MODE).toBe('progman-workerw');
    expect(fields.PARENT).toBe('169082');
    expect(Object.keys(fields)).toHaveLength(3);
  });

  it('只按第一处等号切分：错误消息里的等号要原样保留', () => {
    expect(parsePsFields('ERR=set-parent err=5').ERR).toBe('set-parent err=5');
  });

  it('Windows 的 CRLF 也要吃', () => {
    expect(parsePsFields('OK=1\r\nSTYLE_BEFORE=348454912\r\n')).toEqual({
      OK: '1',
      STYLE_BEFORE: '348454912',
    });
  });
});

describe('physicalRectOf', () => {
  it('125% 缩放下把 DIP 换成物理像素（1536x864 → 1920x1080）', () => {
    expect(
      physicalRectOf({ scaleFactor: 1.25, bounds: { x: 0, y: 0, width: 1536, height: 864 } }),
    ).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });

  it('偏移的显示器也要跟着走（位置与尺寸一起换算）', () => {
    expect(
      physicalRectOf({ scaleFactor: 2, bounds: { x: 100, y: 50, width: 800, height: 600 } }),
    ).toEqual({ x: 200, y: 100, width: 1600, height: 1200 });
  });

  it('scaleFactor 非法时按 1 处理，尺寸至少是 1（0 宽的窗口 SetWindowPos 会失败）', () => {
    expect(
      physicalRectOf({ scaleFactor: 0, bounds: { x: 0, y: 0, width: 0, height: 10 } }),
    ).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 10,
    });
  });
});

describe('脚本正文', () => {
  it('是纯 ASCII（经 -EncodedCommand 传输，但保持 ASCII 才能在记事本里直接读）', () => {
    for (const script of [attachScript('12345', RECT), detachScript('12345', 348454912, RECT)]) {
      const offenders = [...script].filter((ch) => ch.charCodeAt(0) > 127);
      expect(offenders).toEqual([]);
    }
  });

  it('把 HWND 与矩形写进脚本（十进制、物理像素）', () => {
    const script = attachScript('1690824', RECT);
    expect(script).toContain('[IntPtr]1690824');
    expect(script).toContain('1920');
    expect(script).toContain('1080');
  });

  it('挂载脚本先 SetParent 再改样式', () => {
    const script = attachScript('1', RECT);
    const setParent = script.indexOf('SetParent($hwnd, $hostWnd)');
    const setStyle = script.indexOf('SetStyle($hwnd, $childStyle)');
    expect(setParent).toBeGreaterThan(-1);
    expect(setStyle).toBeGreaterThan(-1);
    expect(setParent).toBeLessThan(setStyle);
  });

  it('摘回脚本按传入的旧样式还原，并把父窗口清成 0', () => {
    const script = detachScript('1', 348454912, RECT);
    expect(script).toContain('SetParent($hwnd, [IntPtr]::Zero)');
    expect(script).toContain('[int64]348454912');
  });

  it('PowerShell 真的能解析（win32；用一个不存在的 HWND，脚本停在 IsWindow）', (ctx) => {
    if (process.platform !== 'win32') return;
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = attachScript('1', RECT);
    const out = spawnSync(
      exe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { windowsHide: true, encoding: 'utf8', timeout: 60_000 },
    );
    // 受限沙箱里 CreateProcess 会被拒（EPERM）：这条用例验的是脚本语法，跑不了就跳过，
    // 不要把它变成红叉 —— 真机 / CI 上照常执行。
    if (out.error !== undefined && (out.error as NodeJS.ErrnoException).code === 'EPERM') {
      ctx.skip();
      return;
    }
    const stdout = String(out.stdout ?? '');
    const stderr = String(out.stderr ?? '');
    // 判据是「脚本跑到了业务分支」，而不是「PowerShell 起没起来」：
    // 解析失败 / Add-Type 编译失败都会是别的输出（带 Missing closing / error CS 字样）。
    expect(stderr).not.toMatch(/Missing closing|Unexpected token|error CS/);
    expect(parsePsFields(stdout).ERR).toBe('target-window-missing');
  }, 70_000);
});
