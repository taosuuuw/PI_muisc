/**
 * 鼠标转发（照 folia 的 `windowsWallpaperMouse.cjs`）：把桌面上的真实鼠标喂给页面。
 *
 * 为什么需要：桌面封面把窗口放进图标层**下面的 WorkerW**，桌面图标因此保持系统原生
 * （能点、能拖、能右键）；代价是页面收不到任何真实鼠标 —— 光标物理上停在图标层上。
 * 所以起一个常驻的 PowerShell（内嵌 C#，见 `mouse-forward-script.ts`）用 Raw Input 抓鼠标，
 * 这里把物理坐标换成 Chromium 的 DIP，再用 `webContents.sendInputEvent` 注入。
 *
 * 为什么必须 `sendInputEvent`、不能给窗口投递 `WM_MOUSEMOVE`：真实光标在图标层上，
 * Chromium 一处理 move 就 arm `TrackMouseEvent`，系统立刻回 `WM_MOUSELEAVE`，
 * hover 在两条 move 之间被反复清掉（folia 实测每秒 300~500 对 enter/leave）。
 *
 * 已知边界：
 * - **键盘不转发**（folia 也不转）：壁纸模式下页面收不到打字，搜索要靠托盘把窗口叫回来；
 * - 点在图上的那一下，图标层和页面**都会收到**（这是「图标保持原生」的直接代价，
 *   也是 folia 取舍的那一半）：单击图标会顺带在页面同一点叫出 PI 键。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { screen, type BrowserWindow } from 'electron';
import { mouseForwardScript } from './mouse-forward-script.js';

/** 注入事件的统计（冒烟里拿它证明「转发器真的把事件送到页面了」）。 */
interface ForwardStats {
  moves: number;
  downs: number;
  ups: number;
  wheels: number;
}

const stats: ForwardStats = { moves: 0, downs: 0, ups: 0, wheels: 0 };

/** 读一份当前统计（返回拷贝，调用方改不动内部状态）。 */
export function mouseForwardStats(): ForwardStats {
  return { ...stats };
}

/** 重置统计（冒烟里每轮从零开始数）。 */
export function resetMouseForwardStats(): void {
  stats.moves = 0;
  stats.downs = 0;
  stats.ups = 0;
  stats.wheels = 0;
}

let child: ChildProcess | null = null;
/** 正在被转发的窗口（窗口被销毁后就不再注入）。 */
let target: BrowserWindow | null = null;
/** 鼠标左键按下中：拖拽期间的 move 要带上 `leftButtonDown` 修饰符。 */
let pressed = false;
/** 双击合成：两次按下在 500ms / 4DIP 内算第二击（Chromium 自己不会数）。 */
let lastDownAt = 0;
let lastDownX = 0;
let lastDownY = 0;
let clickCount = 1;

function psExePath(): string {
  return path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

interface ForwardEvent {
  e: 'hello' | 'info' | 'move' | 'down' | 'up' | 'wheel' | 'error' | 'down-rejected';
  x?: number;
  y?: number;
  dy?: number;
  msg?: string;
  hit?: string;
  root?: string;
  shell?: number;
  hostRoot?: number;
}

/** 把物理屏幕坐标换成注入用的内容坐标；落在窗口外返回 null。 */
function toContentPoint(
  win: BrowserWindow,
  x: number,
  y: number,
): { x: number; y: number; dipX: number; dipY: number } | null {
  // helper 给的是物理像素；`sendInputEvent` 要的是窗口内容区的 DIP。
  const dip = screen.screenToDipPoint({ x, y });
  const bounds = win.getContentBounds();
  const localX = Math.round(dip.x - bounds.x);
  const localY = Math.round(dip.y - bounds.y);
  if (localX < 0 || localY < 0 || localX > bounds.width || localY > bounds.height) return null;
  return { x: localX, y: localY, dipX: dip.x, dipY: dip.y };
}

function handleLine(win: BrowserWindow, line: string): void {
  const text = line.trim();
  if (text === '') return;
  let event: ForwardEvent;
  try {
    event = JSON.parse(text) as ForwardEvent;
  } catch {
    return;
  }
  if (event.e === 'hello') {
    console.info('[pi/mouse-forward] 转发器就绪（Raw Input 已注册，后台也收）');
    return;
  }
  if (event.e === 'info') {
    console.info(
      `[pi/mouse-forward] 桌面根窗口 shell=${String(event.shell)} hostRoot=${String(event.hostRoot)}`,
    );
    return;
  }
  if (event.e === 'down-rejected') {
    console.warn(
      `[pi/mouse-forward] 按下被过滤：光标 (${String(event.x)},${String(event.y)}) 下面是 ${event.hit ?? '?'}（根 ${event.root ?? '?'}）`,
    );
    return;
  }
  if (event.e === 'error') {
    console.warn(`[pi/mouse-forward] 转发器报错：${event.msg ?? '未知'}`);
    return;
  }
  if (win.isDestroyed() || !win.isVisible()) return;
  const rawX = event.x ?? 0;
  const rawY = event.y ?? 0;

  switch (event.e) {
    case 'move': {
      const point = toContentPoint(win, rawX, rawY);
      if (point === null) return;
      stats.moves += 1;
      win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: point.x,
        y: point.y,
        modifiers: pressed ? ['leftbuttondown'] : [],
      });
      return;
    }
    case 'down': {
      const point = toContentPoint(win, rawX, rawY);
      if (point === null) return;
      const now = Date.now();
      clickCount =
        now - lastDownAt <= 500 &&
        Math.abs(point.dipX - lastDownX) <= 4 &&
        Math.abs(point.dipY - lastDownY) <= 4
          ? clickCount + 1
          : 1;
      lastDownAt = now;
      lastDownX = point.dipX;
      lastDownY = point.dipY;
      pressed = true;
      stats.downs += 1;
      win.webContents.sendInputEvent({
        type: 'mouseDown',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount,
      });
      return;
    }
    case 'up': {
      const point = toContentPoint(win, rawX, rawY);
      pressed = false;
      stats.ups += 1;
      // 松开一律放行：坐标越界也要发，否则渲染端会卡在「按下」状态。
      win.webContents.sendInputEvent({
        type: 'mouseUp',
        x: point?.x ?? rawX,
        y: point?.y ?? rawY,
        button: 'left',
        clickCount,
      });
      return;
    }
    case 'wheel': {
      const point = toContentPoint(win, rawX, rawY);
      if (point === null) return;
      stats.wheels += 1;
      // 一格滚轮 = ±120；Chromium 这边按像素算，folia 取的也是 ~100px/格。
      win.webContents.sendInputEvent({
        type: 'mouseWheel',
        x: point.x,
        y: point.y,
        deltaX: 0,
        deltaY: ((event.dy ?? 0) / 120) * 100,
      });
      return;
    }
    default:
      return;
  }
}

/**
 * 启动转发器（桌面封面挂载成功后调用）。重复调用会先停掉旧的。
 *
 * `hostHwnd` 是窗口现在的父窗口（WorkerW）：转发器用它判断「前台是不是桌面」。
 */
export function startMouseForwarding(win: BrowserWindow, hostHwnd: string): void {
  stopMouseForwarding();
  target = win;
  resetMouseForwardStats();
  const script = mouseForwardScript(hostHwnd);
  const proc = spawn(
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
  child = proc;
  const lines = readline.createInterface({ input: proc.stdout ?? process.stdin });
  lines.on('line', (line) => {
    if (target === win) handleLine(win, line);
  });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    const text = chunk.trim();
    if (text !== '') console.warn('[pi/mouse-forward] 转发器 stderr：', text.slice(0, 400));
  });
  proc.on('error', (error) => {
    console.error('[pi/mouse-forward] 起不来：', error);
  });
  proc.on('close', (code) => {
    if (child === proc && !(code === 0)) {
      console.warn(
        `[pi/mouse-forward] 转发器意外退出（code=${String(code)}），桌面上的页面将收不到鼠标`,
      );
    }
    if (child === proc) child = null;
  });
  console.info(`[pi/mouse-forward] 已启动转发器（宿主=${hostHwnd}）`);
}

/** 停掉转发器（退出桌面封面 / 退出应用时调用）。 */
export function stopMouseForwarding(): void {
  const dying = child;
  child = null;
  target = null;
  pressed = false;
  if (dying === null) return;
  try {
    dying.stdin?.end();
    dying.kill();
  } catch {
    /* 已经退了就算了 */
  }
}

/** 单元测试 / 冒烟：转发器还在不在跑。 */
export function mouseForwardRunning(): boolean {
  return child !== null;
}
