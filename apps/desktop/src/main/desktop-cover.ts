/**
 * 桌面封面（Windows）：把主窗口放进**桌面壁纸层**，让歌曲播放页成为桌面本身。
 *
 * 用户本轮原话：「在右上角三个图标的左边加入一个图标，对应一个功能——将歌曲播放页设为
 * 桌面封面的开关。作为桌面保留原有的所有功能。」
 *
 * 做法照 folia 的壁纸模式（`docs/wallpaper-mode.md` + `packaging/windows/wallpaper-helper/`）：
 * Explorer 的桌面是 `Progman`（桌面根窗口），图标层 `SHELLDLL_DefView` 和壁纸宿主 `WorkerW`
 * 都挂在它下面。把我们的窗口 `SetParent` 进**壁纸宿主 WorkerW**（图标层下面），
 * 桌面图标就保持系统原生的样子：能点、能拖、能右键、能框选，一点没动。
 *
 * 代价是页面自己收不到真实鼠标（光标物理上停在图标层上），所以挂载成功后立刻起一个
 * **常驻的鼠标转发器**：PowerShell + 内嵌 C# 用 Raw Input 抓鼠标（`mouse-forward-script.ts`），
 * 主进程把物理坐标换成 DIP 后 `webContents.sendInputEvent` 注入页面（`mouse-forward.ts`）。
 * 键盘不转发 —— 和 folia 一样，壁纸模式下页面收不到打字，要打字得用托盘把窗口叫回来。
 *
 * Electron 没有暴露 `SetParent` / `SetWindowLongPtr` 这类 Win32 接口，仓库里也没有
 * 原生插件（`node_modules` 里只有纯 JS 依赖），所以这里用**系统自带的 Windows PowerShell**
 * 做 P/Invoke：
 *   - 挂载 / 摘回是短命进程（Add-Type 编译一次 P/Invoke 外壳，约 0.3~1s），低频操作，
 *     换来的是「没有常驻的挂载进程、不会把原生模块塞进打包产物」；
 *   - 鼠标转发器是**唯一常驻**的那个子进程，只在桌面封面挂着时存在，退出即 kill；
 *   - 脚本经 `-EncodedCommand`（UTF-16LE base64）传入，不落任何临时文件，也不受代码页影响
 *     （本仓库踩过「无 BOM 的 UTF-8 .ps1 被按 GBK 读」的坑，见 docs/DEVELOPMENT.md）。
 *   - 脚本正文与纯换算在 `desktop-cover-script.ts` / `mouse-forward-script.ts`（不 import Electron）。
 *
 * 失败必须是**可回滚**的：脚本里任何一步不成就把父窗口与样式还原，绝不留一个
 * 「已经变成别人子窗口、却还没摆对位置」的窗口。主进程这边拿不到半成品状态就报错，
 * 界面照常是普通窗口。
 *
 * 已知边界（都写在这里，免得以后当成 bug 重新查）：
 * - 只在 Windows 上可用（`frame: false` 那套自绘窗口也只在 Windows 上出现）；
 * - 只铺**主显示器**：多显示器下每屏各一份壁纸，一份窗口只能占一屏。窗口会跳到主屏，
 *   退出后回到原来的位置；
 * - **键盘不可达**：页面收不到打字（搜索请先用托盘把窗口叫回来）；
 * - **点在图标上的那一下，图标层和页面都会收到**：图标保持原生就是这个代价，
 *   单击图标会顺带在页面同一点叫出 PI 键（folia 也一样）；
 * - 退出有两条常路：右上角那颗键（鼠标是靠转发喂进去的，照样点得到）、托盘菜单；
 *   全局快捷键（默认 `Alt+Q`，设置 → 界面 可改）与点托盘图标是兜底（转发器挂了的时候还能出来）；
 * - PowerShell 与 Explorer 必须**同一完整性级别**：正常双击启动（Medium）没问题；
 *   从受限上下文（Low 完整性）启动时 `SetParent` 会被 UIPI 拒绝（`err=5`），
 *   这时会如实报错、窗口保持原样，不会变成半挂载。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { screen } from 'electron';
import type { BrowserWindow } from 'electron';
import {
  attachScript,
  detachScript,
  parsePsFields,
  physicalRectOf,
  type PhysicalRect,
} from './desktop-cover-script.js';
import { startMouseForwarding, stopMouseForwarding } from './mouse-forward.js';

/** PowerShell 单次调用的上限：冷启动 + Add-Type 编译，给足 20s 再判失败。 */
const PS_TIMEOUT_MS = 20_000;

/** 等待「最大化已还原」的上限；超时也继续（宁可尺寸量得糙一点，也别卡住开关）。 */
const UNMAXIMIZE_WAIT_MS = 220;

/** 一次挂载要记住的现场，退出时按它还原。 */
interface DesktopCoverSession {
  /** 挂载前的窗口样式（`GWL_STYLE`，由 PowerShell 读出后回传）。 */
  styleBefore: number;
  /** 挂载前的窗口位置与尺寸（DIP）。 */
  bounds: Electron.Rectangle;
  /** 挂载前是不是最大化；退出后要恢复成最大化。 */
  wasMaximized: boolean;
}

let session: DesktopCoverSession | null = null;

/** 有没有正在跑的 PowerShell 子进程（退出应用时要掐掉，别留孤儿进程）。 */
let inFlight: ChildProcess | null = null;

export function desktopCoverSupported(): boolean {
  return process.platform === 'win32';
}

export function desktopCoverEnabled(): boolean {
  return session !== null;
}

/* ------------------------------------------------------------------ *
 * PowerShell 调用
 * ------------------------------------------------------------------ */

/** 一次 PowerShell 调用的结果。`fields` 是脚本按 `KEY=VALUE` 输出的那几行。 */
interface PsOutcome {
  code: number;
  stdout: string;
  stderr: string;
  fields: Record<string, string>;
}

/** 系统自带的 Windows PowerShell 5.1 路径（不走 PATH：被改过 PATH 的机器上照样找得到）。 */
function psExePath(): string {
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/**
 * 把脚本编成 `-EncodedCommand` 要的 UTF-16LE base64。
 *
 * 不落临时文件：脚本里只有 HWND、样式位、矩形这些数字；写成 .ps1 反而多一个
 * 「哪个文件是旧的」的坑，也不受控制台代码页影响（仓库踩过无 BOM UTF-8 .ps1 被按 GBK 读的坑）。
 */
function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** 跑一次脚本，收 stdout / stderr；超时（20s）算失败并掐掉子进程。 */
async function runPowerShell(script: string): Promise<PsOutcome> {
  const child = spawn(
    psExePath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      encodePowerShell(script),
    ],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  inFlight = child;
  try {
    return await new Promise<PsOutcome>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* 已经退了就算了 */
        }
        reject(new Error(`PowerShell 超过 ${PS_TIMEOUT_MS}ms 没返回（已终止）`));
      }, PS_TIMEOUT_MS);
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr, fields: parsePsFields(stdout) });
      });
    });
  } finally {
    if (inFlight === child) inFlight = null;
  }
}

/** 失败就返回一句能直接给用户看的原因；成功返回 null。 */
function failureOf(outcome: PsOutcome): string | null {
  if (outcome.fields.ERR !== undefined) return outcome.fields.ERR;
  if (outcome.fields.OK !== '1') {
    const tail = (outcome.stderr || outcome.stdout).trim().split(/\r?\n/).slice(-2).join(' ');
    return tail === '' ? `PowerShell 退出码 ${outcome.code}` : tail;
  }
  return null;
}

/** Electron 的窗口句柄（x64 上是 8 字节小端）。 */
function hwndOf(win: BrowserWindow): string {
  const handle = win.getNativeWindowHandle();
  return handle.length >= 8 ? handle.readBigUInt64LE(0).toString() : String(handle.readUInt32LE(0));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等「最大化还原」生效：`win.unmaximize()` 之后窗口尺寸不是立刻变的，
 * 紧接着量 bounds 会量到最大化时的尺寸。
 */
async function waitUnmaximized(win: BrowserWindow): Promise<void> {
  win.unmaximize();
  const deadline = Date.now() + UNMAXIMIZE_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(20);
    if (!win.isMaximized()) return;
  }
}

export async function enableDesktopCover(win: BrowserWindow): Promise<void> {
  if (!desktopCoverSupported()) throw new Error('「桌面封面」目前只在 Windows 上可用');
  if (session !== null || win.isDestroyed()) return;

  const wasMaximized = win.isMaximized();
  if (wasMaximized) await waitUnmaximized(win);
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  // 壁纸层里的窗口拿不到焦点，还是先让界面把该画的画完再挂。
  await sleep(60);

  const bounds = win.getBounds();
  const rect: PhysicalRect = physicalRectOf(screen.getPrimaryDisplay());
  const outcome = await runPowerShell(attachScript(hwndOf(win), rect));
  const failure = failureOf(outcome);
  if (failure !== null) {
    throw new Error(
      `没能把窗口放到桌面壁纸层：${failure}（宿主=${outcome.fields.MODE ?? '未知'}）`,
    );
  }

  const styleBefore = Number(outcome.fields.STYLE_BEFORE);
  if (!Number.isFinite(styleBefore)) {
    throw new Error('桌面封面挂载成功后没读到原始窗口样式，已放弃本次挂载（下次开关会重新量）');
  }
  session = { styleBefore, bounds, wasMaximized };
  /*
   * 挂好之后立刻起鼠标转发器：窗口在图标层下面，真实鼠标全被图标层吃掉，
   * 页面能点能划全靠它把事件喂回来（照 folia 的 helper）。
   */
  startMouseForwarding(win, outcome.fields.PARENT ?? '0');
  /*
   * 壁纸层是「被桌面图标整层盖住」的状态，Chromium 的后台节流会把 rAF 压到很低。
   * 桌面封面要的是「活的」页面，所以在挂着的时候关掉这个 webContents 的后台节流。
   */
  win.webContents.setBackgroundThrottling(false);
  console.info(
    `[pi/desktop-cover] 已挂到壁纸层：宿主=${outcome.fields.MODE} ` +
      `父窗口=${outcome.fields.PARENT}｜样式 ${outcome.fields.STYLE_BEFORE} → ${outcome.fields.STYLE_AFTER}｜` +
      `${rect.width}x${rect.height}@${rect.x},${rect.y}｜客户区内缩=${outcome.fields.CLIENT ?? '?'}` +
      `｜同层=${outcome.fields.KIDS ?? '-'}｜桌面=${outcome.fields.TREE ?? '-'}｜命中=${outcome.fields.HIT ?? '-'}`,
  );
}

/**
 * 从壁纸层摘回普通窗口。没挂着时是空操作。
 *
 * 即使 PowerShell 那一步失败也会把状态清掉并尽力恢复窗口 —— 留在「以为自己还在
 * 壁纸层」的状态比多亮一下更危险（那样托盘菜单会一直显示「退出桌面封面」）。
 */
export async function disableDesktopCover(win: BrowserWindow): Promise<void> {
  const current = session;
  if (current === null) return;
  session = null;
  stopMouseForwarding();
  if (win.isDestroyed()) return;

  const rect = physicalRectOf(screen.getPrimaryDisplay());
  let failure: string | null = null;
  try {
    const outcome = await runPowerShell(detachScript(hwndOf(win), current.styleBefore, rect));
    failure = failureOf(outcome);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      win.webContents.setBackgroundThrottling(true);
      win.setBounds(current.bounds);
      if (current.wasMaximized) win.maximize();
      if (!win.isVisible()) win.show();
      win.focus();
    } catch (error) {
      console.error('[pi/desktop-cover] 摘回窗口时恢复现场失败：', error);
    }
  }
  if (failure !== null) {
    console.warn(`[pi/desktop-cover] 摘回壁纸层不完整：${failure}（窗口已按常规位置恢复）`);
    return;
  }
  console.info('[pi/desktop-cover] 已从壁纸层摘回普通窗口');
}

/** 退出应用时掐掉还在跑的 PowerShell / 转发器（正常情况下没有，防呆）。 */
export function killDesktopCoverChild(): void {
  stopMouseForwarding();
  if (inFlight !== null) {
    try {
      inFlight.kill();
    } catch {
      /* 已经退了就算了 */
    }
    inFlight = null;
  }
}

/** 单元测试用：重置内部状态（生产代码不要调）。 */
export function __resetDesktopCoverForTests(): void {
  stopMouseForwarding();
  session = null;
  inFlight = null;
}
