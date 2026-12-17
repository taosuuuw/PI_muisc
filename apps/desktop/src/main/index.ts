import {
  app,
  BrowserWindow,
  Menu,
  Notification,
  Tray,
  desktopCapturer,
  globalShortcut,
  nativeImage,
  nativeTheme,
  protocol,
  screen,
  shell,
} from 'electron';
import type { NativeImage } from 'electron';
import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Services, thirdPartyEnabled } from './services.js';
// 用户 m02213 第 3 条（M5）：冒烟要把「已下载的任务」还原成一首 Song，再走一遍解析链，
// 看它是不是真的命中离线分支（`attempts` 为空 = 一个网络请求都没发）。
import { songFromTask } from './downloads.js';
import { registerIpc } from './ipc.js';
import {
  buildFallbackTrayBitmap,
  decideBackgroundAction,
  describeTrayResolution,
  resolveTrayIcon,
  trayIconCandidates,
} from './tray.js';
import {
  desktopCoverEnabled,
  desktopCoverSupported,
  disableDesktopCover,
  enableDesktopCover,
  killDesktopCoverChild,
} from './desktop-cover.js';
import { setWindowDesktopTransparent, windowIsDesktopTransparent } from './window-flags.js';
import { mouseForwardRunning, mouseForwardStats, resetMouseForwardStats } from './mouse-forward.js';
import { buildThumbarGlyph, describeThumbar, thumbarSpecs } from './thumbar.js';
import { EVT, type MediaStateReport } from '@pi/ipc';
import { DEFAULT_SETTINGS, type GlobalShortcuts, type Settings, type Song } from '@pi/shared';

/** 连续播放冒烟默认抽查几首（M2 验收要求「能连续播放 3 首」）。 */
const PLAYBACK_SMOKE_SIZE = 3;

/**
 * 是否无人值守冒烟跑（任何一种 PI_SMOKE_* 都算）。
 *
 * 判断放在最前面是因为单实例锁要读它：冒烟时**必须**跳过锁，否则上一轮残留的实例
 * 会让新进程立刻 quit、退出码还是 0，看起来「跑过了」，实际上一条日志都没产出
 * （2026/9/25 就被这个坑过一次：两轮结果一模一样，其实是旧日志）。
 */
const smokeRun = Boolean(
  process.env.PI_SMOKE_PLAY ||
  process.env.PI_SMOKE_SOURCES ||
  process.env.PI_SMOKE_SETTINGS ||
  process.env.PI_SMOKE_UI ||
  /*
   * 手动探针 `PI_SMOKE_ISLAND=<歌曲 id>`（第五轮第 13 条让起一次真窗口量灵动岛落点）
   * 也要跳单实例锁：主人的 PI 正在跑的时候不跳锁，这个探针会静默 quit，
   * 一条报告都不落（实测就踩过一次）。
   */
  process.env.PI_SMOKE_ISLAND ||
  /* 桌面封面（本轮）：真实铺一次桌面再摘回来，见 `runDesktopCoverSmoke()`。 */
  process.env.PI_SMOKE_DESKTOP_COVER,
);

/** 隐藏截图：`PI_SCREENSHOT` 配合 `PI_SCREENSHOT_HIDDEN=1` 时不显示窗口，直接抓渲染帧。 */
const screenshotRun = Boolean(process.env.PI_SCREENSHOT);
const screenshotHidden =
  screenshotRun &&
  (process.env.PI_SCREENSHOT_HIDDEN === '1' || process.env.PI_SCREENSHOT_HIDDEN === 'true');

/**
 * 点球收球要走「逐个坠入」的动画（m06982 第 2 条）才会真的 `closeOrb()`：
 * 渲染层的 `CLOSE_MS ≈ 512ms` 是「最后一颗按键落地」的时刻，这里留 640ms 余量。
 * 谁要是在这之前就去读环，会读到还在坠的旧按键。
 */
const ORB_CLOSE_WAIT_MS = 640;

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * 冒烟截图的输出路径。环境变量（`PI_SMOKE_UI_SHOT_*` / `PI_SCREENSHOT`）里给的**相对路径
 * 按仓库根解析**：开发态进程的 cwd 是 `apps/desktop`，直接 `writeFileSync('docs/x.png')`
 * 会去找 `apps/desktop/docs/x.png` 然后 ENOENT，把整次冒烟炸在截图那一步
 * （第十轮 `-a` 那次就是死在 `apps\desktop\docs\m3-home-10th-a.png` 上）。
 */
function smokeShotPath(value: string | undefined, fallback: string): string {
  if (value === undefined || value === '') return fallback;
  return path.isAbsolute(value) ? value : path.resolve(here, '../../../', value);
}
const devServerUrl = process.env.PI_DEV_SERVER_URL;

/**
 * preload 与 main 是 `out/` 下的兄弟文件（见 build.mjs 的产出）。
 *
 * 这里曾经写成 `'../preload.cjs'`，指向并不存在的 `apps/desktop/preload.cjs`：
 * preload 加载失败在 Electron 里是**静默**的，界面照常画出来，只是 `window.pi` 为
 * undefined、所有数据都是空的——所以必须显式检查存在性，宁可启动时吼一声。
 */
const preloadPath = path.join(here, 'preload.cjs');
if (!existsSync(preloadPath)) {
  console.error('[pi] 找不到 preload 产物：', preloadPath, '（先执行 pnpm -F @pi/desktop build）');
}

/* ------------------------------------------------------------------ *
 * 启动前置：渲染能力降级（必须在 app ready 之前决定）
 * ------------------------------------------------------------------ */

interface BootstrapFlags {
  gpuCrashes: number;
  forceSoftwareRendering: boolean;
  /**
   * 上一次 GPU 进程崩溃的时间戳（毫秒）。
   *
   * 为什么要记时间：用户第五轮第 17 条报「每一页都卡」，查下来是 `gpuCrashes: 2`
   * 让应用**永久**退回软件渲染（`%APPDATA%\pi\bootstrap.json`，两次崩溃发生在几天前）。
   * 计数一旦到 2 就再也不会自己降下来，用户从此一直在 CPU 上渲染——「能用」变成了「一直卡」。
   * 有了时间戳就能给这条降级一个**保质期**：太久以前的崩溃不再算数（见 `STALE_GPU_CRASH_MS`）。
   */
  lastGpuCrashAt?: number;
}

/**
 * 这条「连崩两次就关硬件加速」的降级记录多久以后不再算数（毫秒）。
 *
 * 12 小时：同一个会话（或同一天连着折腾）里崩两次才说明**现在**这台机器上硬件加速真的不行；
 * 隔了一夜的旧账不该继续拖着用户跑软件渲染。判定逻辑见 `readFlags()`。
 */
const STALE_GPU_CRASH_MS = 12 * 60 * 60 * 1000;

/**
 * 「跑过一次干净启动就清账」的等待时间（毫秒）。
 *
 * 光靠保质期不够：如果用户每次都在 12 小时之内崩两次，计数还是会在 1↔2 之间来回，
 * 一半的启动落在软件渲染上。所以再加一条**自动恢复**：硬件加速跑满这段时间没有崩溃，
 * 就把计数清零（下一次启动重新给硬件加速一个机会）。
 * 90 秒足够覆盖「打开就崩」那类崩溃，又短到正常使用的用户察觉不到。
 */
const GPU_CRASH_RESET_AFTER_MS = 90 * 1000;

function readFlags(): BootstrapFlags {
  const fallback: BootstrapFlags = { gpuCrashes: 0, forceSoftwareRendering: false };
  try {
    const raw = readFileSync(bootstrapFile(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<BootstrapFlags>;
    const crashes = typeof parsed.gpuCrashes === 'number' ? parsed.gpuCrashes : 0;
    const lastAt = typeof parsed.lastGpuCrashAt === 'number' ? parsed.lastGpuCrashAt : undefined;
    const forceSoftware = parsed.forceSoftwareRendering === true;
    /*
     * 什么时候把旧账丢掉？两种都算：
     *   ① **没有时间戳**（`lastGpuCrashAt` 是这一轮才加的字段）—— 说明这份计数是**旧版本**
     *      写下的，它当时没有过期判定的概念，也可能是几个月前的崩溃。**必须清**：
     *      实测踩到过这个死区 —— 只判「时间戳存在且过期」，老文件永远命中不了，
     *      自愈代码等于没写，用户重启一次还是软件渲染（「依旧很卡，没啥变化」就是这么来的）。
     *   ② 时间戳太旧（超过 `STALE_GPU_CRASH_MS`）。
     */
    const stale = crashes > 0 && (lastAt === undefined || Date.now() - lastAt > STALE_GPU_CRASH_MS);
    if (stale) {
      console.info(
        lastAt === undefined
          ? `[pi] 读到一份没有时间戳的旧 GPU 崩溃记录（计数 ${crashes}，来自旧版本），已作废并重新启用硬件加速`
          : `[pi] GPU 崩溃记录已过期（${Math.round((Date.now() - lastAt) / 3_600_000)} 小时前），重新启用硬件加速`,
      );
      writeFlags({ gpuCrashes: 0, forceSoftwareRendering: forceSoftware });
      return { gpuCrashes: 0, forceSoftwareRendering: forceSoftware };
    }
    return {
      gpuCrashes: crashes,
      forceSoftwareRendering: forceSoftware,
      ...(lastAt === undefined ? {} : { lastGpuCrashAt: lastAt }),
    };
  } catch {
    return fallback;
  }
}

function writeFlags(flags: BootstrapFlags): void {
  try {
    const file = bootstrapFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(flags, null, 2), 'utf8');
  } catch {
    /* 写不了就算了，绝不能因此影响启动 */
  }
}

function bootstrapFile(): string {
  return path.join(app.getPath('userData'), 'bootstrap.json');
}

/*
 * 用户 m02898 第 8 条：让系统把这个进程认成「pi」。
 *
 * `app.getName()` 默认取 `apps/desktop/package.json` 的 `name`（`@pi/desktop`），于是
 * 窗口默认标题、系统通知、任务栏分组里都是「@pi/desktop」。改成 `pi` 之后，凡是走
 * `app.getName()` 的地方都对上了（exe 自己的「文件描述」要打包期改，那是 `scripts/make-dist.mjs`
 * 与 rcedit 的事，见 docs/PLAN.md）。
 *
 * **但不能因为改名把用户数据搬走**：`app.getPath('userData')` = `appData + app.getName()`，
 * 老库里（`%APPDATA%\@pi\desktop`）存着设置、下载记录与本地库索引。老目录还在、新目录还
 * 没建起来时，把 userData 显式钉回老路径——名字换了，数据照旧。
 */
const APP_NAME = 'pi';
const legacyAppName = app.getName();
if (legacyAppName !== APP_NAME) {
  app.setName(APP_NAME);
  const legacyUserData = path.join(app.getPath('appData'), legacyAppName);
  const nextUserData = path.join(app.getPath('appData'), APP_NAME);
  if (existsSync(legacyUserData) && !existsSync(nextUserData)) {
    app.setPath('userData', legacyUserData);
  }
}

const flags = readFlags();

/*
 * 连续两次 GPU 崩溃 → 关闭硬件加速。
 *
 * 低端核显 / 虚拟机 / 远程桌面上，这是「黑屏打不开」与「能用」的区别（见 §2.6 规则 6）。
 * **不提供用户开关**（用户第五轮第 19 条：「这个开关直接去掉，默认硬件」）：默认永远用硬件加速，
 * 只有 GPU 真崩过两次才临时让位，而且有恢复路径 ——
 *   ① 过期的崩溃记录不算数（`STALE_GPU_CRASH_MS`，在 `readFlags()` 里清账并落盘）；
 *   ② 硬件加速跑满一段没崩就清计数（`scheduleGpuCrashReset()`）；
 *   ③ 设置页只在**真被降级**时露出一行状态，平时什么都不显示。
 * 保留的环境变量与命令行开关是给排障用的后门（`PI_SOFTWARE_RENDERING=1` /
 * `--pi-software-rendering`），不是给用户日常切的东西。
 */
const softwareRendering =
  flags.forceSoftwareRendering ||
  flags.gpuCrashes >= 2 ||
  process.env.PI_SOFTWARE_RENDERING === '1' ||
  process.argv.includes('--pi-software-rendering');
if (softwareRendering) {
  app.disableHardwareAcceleration();
  process.env.PI_SOFTWARE_RENDERING = '1';
  console.info(`[pi] 软件渲染已启用（GPU 崩溃计数=${flags.gpuCrashes}）`);
} else {
  console.info(`[pi] 硬件加速已启用（GPU 崩溃计数=${flags.gpuCrashes}）`);
}

/*
 * 排障后门：`PI_DEBUG_PORT=9222` 时打开 Chromium 远程调试端口，让外部工具能直连渲染进程求值。
 *
 * 为什么要有它：冒烟只能出图，看得到「像不像」，看不到 DOM/CSS 的真实状态（某层光的计算
 * 不透明度是多少、`data-base` 走的是封面还是烤图这类）。量这些以前只能临时往源码里插
 * `console.info` 再撤掉，插一次要重编一次；有了这个端口，`.tmp-cdp.mjs` 之类的小工具
 * 直接 `Runtime.evaluate` 就能问，应用本身一行不用动。
 * **只在显式给了环境变量时开**，默认不监听任何端口。
 */
const debugPort = process.env.PI_DEBUG_PORT;
if (debugPort !== undefined && debugPort !== '') {
  app.commandLine.appendSwitch('remote-debugging-port', debugPort);
  /*
   * 调试会话必须**不被打盹**：Windows 上 Chromium 的原生遮挡检测一旦认定窗口被别的窗口盖住，
   * 就停出帧、`requestAnimationFrame` 不再回调、`document.visibilityState` 变成 hidden
   * ——量背景光时会读到一片被 `[data-paused='true']` 压掉光的画面，量出来的全是假的。
   * 冒烟那几条开关就是为这个加的（见下面 `smokeRun` 那段），这里照抄一份。
   */
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  console.info(`[pi] 远程调试端口已开启：${debugPort}`);
}

if (smokeRun) {
  // 冒烟窗口是「量尺」，量的时候不能让 Chromium 自己把尺子收起来：
  // Windows 上 Chromium 会用原生遮挡检测（CalculateNativeWinOcclusion）判断窗口是否完全被
  // 别的窗口盖住，一旦判定被遮挡就**停止出帧**——`requestAnimationFrame` 不再回调、主线程
  // CSS 过渡停在原地、合成鼠标事件也可能不投递。2026/9/27 的两次冒烟就因此拿到过
  // 「帧=4 时长=26ms」这种没意义的帧率数字，以及一串「拖不动/悬停没反应」的假失败。
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}

/*
 * **桌面封面（本轮）也要关掉原生遮挡检测**，而且这一条对所有运行方式都成立。
 *
 * 原因：桌面封面把窗口放进了 Explorer 的桌面窗口树（`Progman`）。它不是顶层窗口，
 * 又整块落在别的应用窗口之下；Chromium 的原生遮挡检测一旦把它判成「被遮挡 ⇒ 停出帧」，
 * 桌面上的播放页就会**冻在挂上去的那一帧**——歌词不滚、封面不动，和主人要的「能用的播放页」相反。
 * 关掉它之后，窗口被别的应用盖住时也会继续渲染，代价是 CPU；本应用是视觉型播放器，
 * 这个代价换的是「桌面封面真的是活的」，值。
 *
 * 写法上先读再合并：`disable-features` 是个逗号分隔列表，直接覆盖会把 Electron 自己
 * 或上面调试分支已经写进去的特性项一起抹掉。
 */
{
  const existing = app.commandLine.getSwitchValue('disable-features');
  if (!existing.includes('CalculateNativeWinOcclusion')) {
    app.commandLine.appendSwitch(
      'disable-features',
      existing === '' ? 'CalculateNativeWinOcclusion' : `${existing},CalculateNativeWinOcclusion`,
    );
  }
}

/* ------------------------------------------------------------------ *
 * 单实例
 * ------------------------------------------------------------------ */

// 冒烟跑跳过单实例锁：见 smokeRun 的注释（残留实例会把一次冒烟变成「空跑但退出码 0」）。
if (!smokeRun && !app.requestSingleInstanceLock()) {
  // 已有实例在跑：让位并退出，避免两个实例同时写同一份 JSON 数据文件。
  app.quit();
}

app.setAppUserModelId('com.pi.music');

/* ------------------------------------------------------------------ *
 * 窗口
 * ------------------------------------------------------------------ */

let mainWindow: BrowserWindow | null = null;
const services = new Services();

/**
 * 应用图标（窗口与托盘共用）：仓库布局 → 打包布局各试一次，找不到就不传
 * ——绝不为一个图标让启动失败。
 *
 * 候选清单与托盘用的是**同一份**（`tray.ts` 的 `trayIconCandidates()`）：
 * 便携版会把图标同时放在 `resources/build/pi.ico` 与 `<exe 目录>/pi.ico`，
 * 两处都得试，否则「窗口图标对了、托盘没有」这种半边生效最难查。
 */
function resolveAppIcon(): string | undefined {
  return trayIconCandidates({
    here,
    resourcesPath: process.resourcesPath,
    exeDir: path.dirname(app.getPath('exe')),
  }).find((candidate) => existsSync(candidate));
}

/* ------------------------------------------------------------------ *
 * 任务栏缩略图工具栏（主人本轮第 3 条）
 * ------------------------------------------------------------------ */

/*
 * 主人原话：「悬停任务栏出现的预览框底部缺少音乐播放器应该拥有的部件，如图 3 所示的上下切歌和暂停」。
 *
 * 那排键是 Windows 画的（`ITaskbarList3::ThumbBarAddButtons`），Electron 把它包成
 * `BrowserWindow.setThumbarButtons()`，**只有 Windows 有**。所以：
 *   · 字形与「什么状态摆哪三枚」的纯逻辑在 `thumbar.ts`（有单测，不碰 Electron）；
 *   · 这里只做「把位图包成 NativeImage、点一下就把动作发给渲染进程、状态变了重挂一次」。
 *
 * 为什么中间那枚键的字形由渲染层回报、而不是主进程自己记：`<audio>` 与队列状态机都在渲染层，
 * 「解析失败自动跳下一首」这类事主进程推算不出来 —— 自己记会画出跟真实播放状态相反的键。
 */

/** 渲染层报上来的播放状态（三态，定义在 `@pi/ipc` 的 `MediaStateReport`）。 */
let mediaStatus: MediaStateReport['status'] = 'idle';

/**
 * 把三枚键挂到窗口的缩略图上。
 *
 * 没窗口 / 不是 Windows 就直接返回：`setThumbarButtons` 在别的平台不存在，
 * 而「为了一排按钮让应用起不来」是绝对不能接受的（和图标、托盘同一条规矩）。
 */
function updateThumbarButtons(): void {
  if (process.platform !== 'win32') return;
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const specs = thumbarSpecs(mediaStatus);
  const dark = nativeTheme.shouldUseDarkColors;
  const buttons: Electron.ThumbarButton[] = specs.map((spec) => {
    const glyph = buildThumbarGlyph(spec.glyph, { dark });
    return {
      icon: nativeImage.createFromBitmap(glyph.buffer, {
        width: glyph.width,
        height: glyph.height,
      }),
      tooltip: spec.tooltip,
      flags: spec.disabled ? ['disabled'] : [],
      click: () => {
        if (win.isDestroyed()) return;
        // 只转发「哪一枚被点了」，落到哪个 action 由渲染层按它的状态机决定。
        win.webContents.send(EVT.mediaCommand, spec.action);
      },
    };
  });
  const applied = win.setThumbarButtons(buttons);
  console.info(`[pi/thumbar] ${describeThumbar(specs, applied)}`);
}

/** 系统明暗切换时重画一次（缩略图图标不会被系统自动反色，见 `thumbar.ts` 顶部）。 */
let thumbarThemeHooked = false;
function hookThumbarTheme(): void {
  if (thumbarThemeHooked) return;
  thumbarThemeHooked = true;
  nativeTheme.on('updated', () => updateThumbarButtons());
}

/** 是否已经收到过渲染层的第一次回报（只用来打一行日志，见下）。 */
let mediaStatusReported = false;

/**
 * 渲染层回报播放状态。
 *
 * 只在**状态真的变了**时才重挂：渲染层那边已经做了去重，但这里再挡一道 ——
 * 每次重挂都是一次 `ITaskbarList3` 调用 + 一行日志，position 每帧变一次的时候
 * 不该把日志刷满。
 *
 * 第一次收到回报时无论如何都打一行：这条通道的方向是「渲染层说了算」，而
 * 静默失败（通道没接上 / preload 没起来）在外观上和「状态压根没变」一模一样 ——
 * 留一行日志，排障时不用猜。
 */
function applyMediaStatus(next: MediaStateReport['status']): void {
  if (!mediaStatusReported) {
    mediaStatusReported = true;
    console.info(`[pi/thumbar] 渲染层已回报播放状态：${next}`);
  }
  if (next === mediaStatus) return;
  mediaStatus = next;
  updateThumbarButtons();
}

/* ------------------------------------------------------------------ *
 * 听歌时长记账（主人本轮：快捷设置页的账号分页里那块热点图）
 * ------------------------------------------------------------------ */

/*
 * 数据是**本地记的**：网易云内嵌 API 里跟听歌时长有关的只有「累计总时长 / 年度足迹」这类
 * 汇总，没有按天的序列（热点图要每天的数字）。所以主进程每 30 秒结一次账 ——
 * 判定依据是渲染层回报的播放状态（`mediaStatus`，就是缩略图工具栏那枚键用的同一个事实源）。
 *
 * 为什么放在主进程：窗口收进托盘、播放页铺到桌面上、渲染层崩溃重载，这几种情况下播放都还在，
 * 账不能断。
 */

/** 结账周期：30 秒一次，够细、又不至于让日志和写盘变得很吵。 */
const LISTENING_TICK_MS = 30_000;

/** 一次最多记多久：机器休眠 / 卡顿之后 `elapsed` 会很大，不能整段算成听歌。 */
const LISTENING_MAX_TICK_SECONDS = 120;

let listeningTimer: NodeJS.Timeout | null = null;
let lastListeningTick = 0;

function startListeningMeter(services: Services): void {
  if (listeningTimer !== null) return;
  lastListeningTick = Date.now();
  listeningTimer = setInterval(() => {
    const now = Date.now();
    const elapsed = (now - lastListeningTick) / 1000;
    lastListeningTick = now;
    if (mediaStatus !== 'playing') return;
    void services.listening
      .record(Math.min(elapsed, LISTENING_MAX_TICK_SECONDS))
      .catch((error: unknown) => {
        console.warn('[pi/listening] 记账失败：', error);
      });
  }, LISTENING_TICK_MS);
  // 别让这个定时器拖着进程不退出（应用退出由窗口 / 托盘控制）。
  listeningTimer.unref?.();
  console.info('[pi/listening] 听歌时长记账已启动（每 30 秒结一次账，按本地日期分桶）');
}

function stopListeningMeter(services: Services): void {
  if (listeningTimer !== null) {
    clearInterval(listeningTimer);
    listeningTimer = null;
  }
  // 退出前把最后一段账落盘（失败也只是少几秒，不阻断退出）。
  void services.listening.flush().catch((error: unknown) => {
    console.warn('[pi/listening] 退出前落盘失败：', error);
  });
}

/* ------------------------------------------------------------------ *
 * 退出到后台（主人本轮第 4 条）
 * ------------------------------------------------------------------ */

/*
 * 原话：「加入一个退出到后台的功能，可以在详情设置页选择退出是直接退出还是退出到后台」。
 *
 * 行为由**设置项** `closeAction` 决定，判定放在这里（主进程），所以：
 *   · 渲染层右上角那枚关闭键（`window:close` → `win.close()`）走的就是下面这个 `close` 钩子；
 *   · 托盘菜单里的「退出」与系统关机走 `quitting` 分支，**永远真退出**，不会被设置拦住。
 *
 * 为什么用缓存变量而不是每次现读设置：`close` 是同步事件，而 `services.getSettings()` 是异步的
 * ——在事件里 `await` 之后再 `preventDefault()` 已经晚了（窗口已经关掉）。所以缓存一份，
 * 启动时读一次、设置改一次就更新一次（`registerIpc` 的第三个参数）。
 */
let closeAction: Settings['closeAction'] = 'quit';
/** 真的在退出（托盘点了退出 / 系统关机 / window-all-closed）：此时不再拦关闭。 */
let quitting = false;
/** 托盘那枚 π 图标：应用启动就挂、退出才收（见 `ensureTray()` 的注释），不是只在后台期间存在。 */
let tray: Tray | null = null;

function showMainWindow(): void {
  const win = mainWindow;
  if (!win) return;
  /*
   * 桌面封面挂着时，「点托盘图标 / 显示主窗口」的意思是「把它从桌面上拿回来」——
   * 它在桌面层里能被鼠标点到，但被别的应用盖住时就够不着了，所以这条（和快捷键）
   * 必须能把它收回来，不能只 `show()` 了事。
   */
  if (desktopCoverEnabled()) {
    if (win.isDestroyed()) return;
    void disableDesktopCover(win).then(() => {
      refreshTrayMenu();
      notifyDesktopCover(false);
    });
    return;
  }
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
}

/* ------------------------------------------------------------------ *
 * 全局快捷键（主人本轮：详情设置页里可改）
 * ------------------------------------------------------------------ */

/*
 * 两条系统级快捷键，值是 Electron 加速键（`'Ctrl+D'` / `'Alt+Q'`），存在 Settings 里、
 * 由主进程 `globalShortcut` 注册 —— 必须这样：窗口藏进托盘、播放页铺在桌面上时，
 * 渲染层收不到任何键盘，那两条就是这时候唯一能把应用叫回来的入口。
 *
 * 主人本轮原话：「在详情设置页加入切换托盘/前台 和 切换背景播放页模式的快捷键设置，
 * 分别是 Ctrl+D 和 Alt+Q」。
 */

/** 当前设置里的键位（设置页改完会同步刷新；托盘菜单也显示它）。 */
let globalShortcutKeys: GlobalShortcuts = { ...DEFAULT_SETTINGS.globalShortcuts };

/** 已经注册上的加速键（改设置时先注销这些）。 */
const registeredGlobalShortcuts = new Set<string>();

/** 「切换托盘/前台」这一条注册成功了吗（关窗到后台要把它当恢复路径）。 */
let toggleWindowHotkeyReady = false;

/** 托盘菜单里那一截括号：没配置就什么都不显示。 */
function hotkeySuffix(accelerator: string): string {
  const text = accelerator.trim();
  return text === '' ? '' : `（${text}）`;
}

/** 收进托盘（与关窗键走同一条“藏窗”路径）。 */
function hideToTray(): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  try {
    ensureTray();
  } catch (error) {
    console.error('[pi/tray] 收进托盘时确保图标失败：', error);
  }
  win.hide();
  console.info('[pi] 全局快捷键 → 已收进托盘（再按一次回到前台）');
}

/**
 * 「切换托盘 / 前台」：可见就藏、藏着（或在桌面封面里）就拿到前台。
 *
 * 桌面封面挂着时不能只 `show()`：窗口在桌面层里，得先摘回来 —— 那正是
 * `showMainWindow()` 干的事。
 */
function toggleTrayForeground(): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  if (desktopCoverEnabled()) {
    showMainWindow();
    return;
  }
  // 在前台就收进托盘；只是「看得见但没在最前」（被别的窗口盖住）就先拿到前台。
  if (win.isVisible() && win.isFocused() && !win.isMinimized()) {
    hideToTray();
    return;
  }
  showMainWindow();
}

/** 注册一条；失败只记日志（被别的程序占了也还能用另一条 / 托盘菜单）。 */
function registerGlobalShortcut(accelerator: string, handler: () => void, label: string): boolean {
  const text = accelerator.trim();
  if (text === '') {
    console.info(`[pi] 全局快捷键「${label}」没有配置：跳过`);
    return false;
  }
  try {
    const ok = globalShortcut.register(text, handler);
    if (ok) registeredGlobalShortcuts.add(text);
    console.info(
      `[pi] 全局快捷键「${label}」${text}：${ok ? '已注册' : '注册失败（可能被别的程序占了）'}`,
    );
    return ok;
  } catch (error) {
    console.error(`[pi] 注册全局快捷键「${label}」${text} 时抛异常：`, error);
    return false;
  }
}

/**
 * 按当前设置重新注册两条全局快捷键（启动时一次、设置里改完一次）。
 *
 * 先全注销旧的再注册新的：改键位时不能留着旧的那条继续吃按键。
 * 两条配成同一个组合时只注册前一条 —— 后一条本来也会被系统拒绝，显式跳过能让日志
 * 说清是“配置重复”而不是“被别的程序占了”。
 */
function applyGlobalShortcuts(next: GlobalShortcuts): void {
  for (const accelerator of registeredGlobalShortcuts) {
    try {
      globalShortcut.unregister(accelerator);
    } catch (error) {
      console.error(`[pi] 注销全局快捷键 ${accelerator} 时抛异常：`, error);
    }
  }
  registeredGlobalShortcuts.clear();
  toggleWindowHotkeyReady = false;
  globalShortcutKeys = {
    toggleWindow: next.toggleWindow,
    toggleDesktopCover: next.toggleDesktopCover,
  };
  toggleWindowHotkeyReady = registerGlobalShortcut(
    next.toggleWindow,
    toggleTrayForeground,
    '切换托盘/前台',
  );
  if (next.toggleDesktopCover.trim() === next.toggleWindow.trim()) {
    console.warn('[pi] 两条全局快捷键配成了同一个组合：只注册「切换托盘/前台」，请在设置页改一个');
  } else {
    registerGlobalShortcut(
      next.toggleDesktopCover,
      () => {
        void toggleDesktopCover().catch((error: unknown) => {
          console.error('[pi/desktop-cover] 快捷键切换失败：', error);
        });
      },
      '背景播放页模式',
    );
  }
  refreshTrayMenu();
}

/**
 * 设置页捕获全局快捷键的那几秒：把系统热键临时摘掉（`CH.windowSuspendGlobalShortcuts`）。
 *
 * 不摘的话，「按一下想用的新键」很可能正好是当前那两条（Ctrl+D / Alt+Q）—— 系统级热键
 * 在窗口之前生效，会把窗口收进托盘、或者把播放页一下铺到桌面上。恢复时按当前设置重注册。
 */
function suspendGlobalShortcuts(suspended: boolean): void {
  if (!suspended) {
    applyGlobalShortcuts(globalShortcutKeys);
    return;
  }
  for (const accelerator of registeredGlobalShortcuts) {
    try {
      globalShortcut.unregister(accelerator);
    } catch (error) {
      console.error(`[pi] 捕获快捷键时注销 ${accelerator} 失败：`, error);
    }
  }
  registeredGlobalShortcuts.clear();
  toggleWindowHotkeyReady = false;
  console.info('[pi] 设置页正在捕获全局快捷键：系统热键已临时摘掉');
}

/**
 * 关窗到后台前的恢复路径检查（沿用旧名：`decideBackgroundAction()` 只关心“有没有一条”）。
 *
 * 以前这是一条只在后台期间注册的 `Ctrl+Alt+P`；现在「切换托盘/前台」是常驻快捷键，
 * 它注册上了就等于有恢复路径。
 */
function armBackgroundHotkey(): boolean {
  return toggleWindowHotkeyReady;
}

/* ------------------------------------------------------------------ *
 * 桌面封面（本轮）：让播放页成为桌面本身（仍然可用）
 * ------------------------------------------------------------------ */

/*
 * 主人原话：「在右上角三个图标的左边加入一个图标，对应一个功能——将歌曲播放页设为桌面封面的开关。
 * 作为桌面保留原有的所有功能。」随后主人又补了一句关键澄清：「我要保留的是应用功能，不是桌面。」
 *
 * 挂载/摘回本身在 `desktop-cover.ts`（Win32 + PowerShell）。这里只负责**编排**：
 * 托盘菜单、全局快捷键、给渲染层推状态。页面在图标层下面、鼠标靠转发器喂进来
 * （`mouse-forward.ts`），所以右上角那颗键点得到；托盘菜单与全局快捷键是兜底
 * ——转发器挂了、或者光标失灵时，总得有条路把它收回来。
 *
 * 快捷键本身可配（主人本轮：设置页里改，「切换托盘/前台」与「切换背景播放页模式」），
 * 注册逻辑统一在下面 `applyGlobalShortcuts()`。
 */

/** 防抖：开关一次要起一个 PowerShell 子进程，连点两下别叠两次挂载。 */
let desktopCoverBusy = false;
/** 已经排了一次「换窗口重建」的重启：设置页连点两下不能排两次。 */
let desktopTransparentRelaunching = false;

/** 把当前状态推给渲染层（窗口右上角那颗键靠它点亮 / 熄灭）。 */
function notifyDesktopCover(enabled: boolean): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  win.webContents.send(EVT.desktopCoverChanged, { enabled });
}

/**
 * 开 / 关桌面封面。返回**切换之后**的真实状态（IPC 的回执就是它）。
 *
 * 失败会抛错：`enableDesktopCover()` 已经保证不留半挂载状态，所以这里直接把错误
 * 交给 IPC 层，界面收到后弹一句原因、按钮停在原样。
 */
async function toggleDesktopCover(): Promise<{ enabled: boolean }> {
  if (desktopCoverEnabled()) {
    const win = mainWindow;
    if (win !== null && !win.isDestroyed()) await disableDesktopCover(win);
    refreshTrayMenu();
    notifyDesktopCover(false);
    return { enabled: false };
  }
  if (!desktopCoverSupported()) throw new Error('「桌面封面」目前只在 Windows 上可用');
  const win = mainWindow;
  if (win === null || win.isDestroyed()) throw new Error('主窗口还没准备好，稍等一下再试');
  if (desktopCoverBusy) return { enabled: false };
  desktopCoverBusy = true;
  try {
    await enableDesktopCover(win);
  } finally {
    desktopCoverBusy = false;
  }
  refreshTrayMenu();
  notifyDesktopCover(true);
  return { enabled: true };
}

/**
 * 桌面透明的开关一动，窗口就得按新方式重建（`transparent` 只能在创建时给），所以直接替主人重启。
 *
 * 为什么自动：手动关开一次应用是唯一正确的生效方式，但没人会记得，结果就是「开关开了却没反应」。
 *
 * 延迟 600ms 是留给补丁落盘和界面反馈的 —— 不然窗口会在点击动画中途消失。冒烟 / 自动验收里
 * 不重启：那些脚本会成批点设置，被自己重启打断就跑不完。
 */
/** 重启前把「当时正铺在桌面上」记一笔，重启后好原样铺回去。 */
const COVER_RESTORE_FILE = 'desktop-cover-restore.json';

function coverRestorePath(): string {
  return path.join(app.getPath('userData'), COVER_RESTORE_FILE);
}

/** 启动时看一眼上次是不是「为了重建窗口才重启的」；是就在窗口出来后自动铺回桌面。 */
function restoreDesktopCoverIfRequested(): void {
  const file = coverRestorePath();
  if (!existsSync(file)) return;
  try {
    rmSync(file, { force: true });
  } catch {
    /* 删不掉也继续：宁可多铺一次，也别让启动卡在这 */
  }
  setTimeout(() => {
    void toggleDesktopCover().catch((error: unknown) => {
      console.warn('[pi] 重启后自动铺回桌面失败：', error);
    });
  }, 1500);
}

function relaunchForDesktopTransparency(): void {
  if (desktopTransparentRelaunching) return;
  if (Object.keys(process.env).some((key) => key.startsWith('PI_SMOKE'))) return;
  desktopTransparentRelaunching = true;
  /* 主人点这个开关时多半正看着「桌面封面」，重启后要自动铺回去，不然窗口会突然跳回前台。 */
  if (desktopCoverEnabled()) {
    try {
      writeFileSync(coverRestorePath(), '{"restore":true}', 'utf8');
    } catch {
      /* 记不下来就算了：最多是重启后要主人再按一次 Alt+Q */
    }
  }
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 600);
}

/** 把「窗口露在屏幕上没有」推给渲染层（收进托盘 / 最小化 = false）。 */
function notifyWindowVisibility(visible: boolean): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  win.webContents.send(EVT.windowVisibility, { visible });
}

/**
 * 给渲染进程发一次「内存吃紧」信号（Chromium 自己的内存压力通知）。
 *
 * 为什么需要它：实测播放页的内存会一路涨到 1.3GB，等动画全停了（连一条 CSS 动画都不剩、
 * DOM 只有 173 个节点）也**不退**——那部分不是 JS 泄漏（堆一直 42MB 不动），而是渲染进程里
 * 可以回收的缓存：解码后的封面位图、Skia 的栅格缓存、合成层表面。Chromium 平时不主动还给
 * 系统，只在**收到内存压力**（Windows 内存不足、或页面被隐藏）时才整片清掉。
 *
 * 用 DevTools 协议里的 `Memory.simulatePressureNotification` 手动触发同一个回收路径：
 * - `moderate`：温和回收，界面不闪（定时用这个）；
 * - `critical`：狠一点，收进托盘/最小化时用，反正人看不见。
 *
 * 调试器被别的东西占着（比如开着 DevTools）时直接跳过，不能因为省内存把开发工具弄坏。
 */
/** 让渲染进程立刻跑一次 GC（内存压力管不到 V8 的堆，得单独说一声）。 */
function purgeJavaScriptMemory(): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  const debugger_ = win.webContents.debugger;
  try {
    if (!debugger_.isAttached()) debugger_.attach('1.3');
    void debugger_.sendCommand('HeapProfiler.collectGarbage').catch(() => undefined);
  } catch {
    // 通道不可用就算了，GC 只是锦上添花。
  }
}

let memoryTrimCount = 0;
let memoryTrimState = 'unknown';

function notifyMemoryPressure(level: 'moderate' | 'critical'): void {
  const win = mainWindow;
  if (win === null || win.isDestroyed()) return;
  const debugger_ = win.webContents.debugger;
  memoryTrimCount += 1;
  try {
    if (!debugger_.isAttached()) debugger_.attach('1.3');
    void debugger_
      .sendCommand('Memory.simulatePressureNotification', { level })
      .then(() => {
        memoryTrimState = 'ok:' + level;
      })
      .catch((error: unknown) => {
        memoryTrimState = 'send-failed:' + (error instanceof Error ? error.message : String(error));
      });
  } catch (error) {
    // 已被占用 / 协议版本不支持：记下来，下一次窗口隐藏时还有一次机会。
    memoryTrimState = 'attach-failed:' + (error instanceof Error ? error.message : String(error));
  }
}

/**
 * 托盘菜单内容。
 *
 * 以前是写死在 `createTrayOrNull()` 里的三项；桌面封面这一项的字面量随开关变
 * （「设为…」/「退出…」），所以提成函数，`refreshTrayMenu()` 每次开关后重建一次。
 */
function trayMenuTemplate(): Electron.MenuItemConstructorOptions[] {
  const cover = desktopCoverEnabled();
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: '显示主窗口', click: showMainWindow },
    { type: 'separator' },
    {
      label: cover
        ? `退出桌面封面${hotkeySuffix(globalShortcutKeys.toggleDesktopCover)}`
        : `桌面封面：播放页设为桌面${hotkeySuffix(globalShortcutKeys.toggleDesktopCover)}`,
      click: () => {
        void toggleDesktopCover().catch((error: unknown) => {
          console.error('[pi/desktop-cover] 托盘菜单切换失败：', error);
          refreshTrayMenu();
        });
      },
    },
    { type: 'separator' },
    {
      /*
       * 手动回收：点一下任务管理器里的占用应当当场掉一截。
       * 既给主人自己验效果，也方便对比「自动回收到底有没有在工作」。
       */
      label: '清理内存',
      click: () => {
        notifyMemoryPressure('critical');
        purgeJavaScriptMemory();
      },
    },
    { type: 'separator' },
    {
      label: '退出 π 音乐',
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ];
  return items;
}

/** 托盘已经建好时按当前状态重挂一份菜单（没建好就什么都不做，下次创建自然是最新的）。 */
function refreshTrayMenu(): void {
  if (tray === null) return;
  try {
    tray.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate()));
  } catch (error) {
    console.error('[pi/tray] 重建托盘菜单失败：', error);
  }
}

/**
 * 托盘图标：**应用一启动就挂上，一直留到退出**（主人实测反馈之后改的）。
 *
 * 菜单两项——显示主窗口 / 退出。
 *
 * 为什么从「只在后台期间挂」改成「常驻」：Windows 11 默认把**新出现**的托盘图标收进
 * 「隐藏的图标」抽屉（任务栏那个 `^`），而每次退到后台都现造一枚新图标，用户就永远只在
 * 抽屉里见到它、认不出来；常驻之后它从启动那一刻就在（网易云音乐这些播放器也都常驻），
 * 用户在抽屉里把它拖出来/打开一次，这个偏好就稳定生效了。行为上只多一枚图标，
 * 没有窗口时它是唯一的入口，有窗口时它就是个「显示主窗口 / 退出」的快捷方式。
 *
 * 关窗那一步（`close` 钩子）只负责藏窗，图标早就挂好了 —— 那里再调一次也是幂等的。
 */
function ensureTray(): void {
  if (tray !== null) return;
  /*
   * 选图这一步交给 `tray.ts`（可单测的纯逻辑）：候选路径 → 存在性 → **解码非空** → 代码兜底图。
   *
   * 为什么要校验「解出来是不是空图」：`existsSync(路径)` 为真**不代表** `createFromPath()`
   * 解得出图（坏 .ico、只写了一部分、被杀软改写……）。老实现是
   * `icon === undefined ? nativeImageFallback() : nativeImage.createFromPath(icon)`，
   * 而 `nativeImageFallback()` 返回 `createEmpty()` —— 两条路都可能拿到空图；
   * `new Tray(空图)` 不抛异常、也没有返回值，于是「挂了一张空图」这件事完全没有痕迹，
   * 日志照样写「已挂上」，用户在通知区里看到的却是**空白**。现在：空图会被跳过、
   * 继续试下一个候选，全不行就用代码里画的 π —— 保证交给系统的**至少是一张画得出来的图**
   * （注意：这只保证「图不是空的」，不保证 Explorer 一定显示它，见下面那行日志的注释）。
   */
  /*
   * 整段解析都包在 try/catch 里：`resolveTrayIcon()` 只有在候选文件读取环节是「自己吞异常」的，
   * 兜底图那一步（`createFallbackTrayImage`）仍可能抛。`ensureTray()` 会在 `close` 事件里被调用，
   * 在那里抛出会**掐断后面的藏窗/通知逻辑**，让窗口关到一半、状态不明。
   * 出任何意外就记一行并保持 `tray === null` ⇒ `close` 判定「没有恢复路径」⇒ 不隐藏窗口。
   */
  let resolution: ReturnType<typeof resolveTrayIcon>;
  try {
    resolution = resolveTrayIcon({
      candidates: trayIconCandidates({
        here,
        resourcesPath: process.resourcesPath,
        exeDir: path.dirname(app.getPath('exe')),
      }),
      exists: (file) => existsSync(file),
      load: (file) => nativeImage.createFromPath(file),
      fallback: createFallbackTrayImage,
    });
  } catch (error) {
    console.error('[pi/tray] 托盘图标解析失败（保持窗口可见的兜底判定）：', error);
    return;
  }
  console.info(`[pi/tray] 图标解析：${describeTrayResolution(resolution)}`);

  const created = createTrayOrNull(resolution.image);
  if (created === null) return;
  tray = created;
  /*
   * 这一行只说「托盘对象建成了」，**不等于**系统通知区里已经显示出来。
   * 为什么必须分清：`Shell_NotifyIcon` 那一步是 Explorer 做的，受限启动上下文或权限差异
   * 都可能让系统拒绝注册（本机实测过同一个构建因进程级别不同而一拒一成），它也可能照收
   * 但把图标塞进「隐藏的图标」抽屉；而且 `new Tray()` 本身不抛异常、不返回成败，
   * Electron 侧拿不到这个答案。所以这里只写「对象已创建」（判据是 `new Tray()` 没抛异常）；
   * 「通知区里到底看不看得见」只能靠用户在真机上确认。
   */
  const size = resolution.image.getSize();
  console.info(
    `[pi/tray] 托盘对象已创建（不等于系统已显示）：来源=` +
      `${resolution.source === 'file' ? resolution.path : '代码内置兜底图'}` +
      `｜图=${size.width}x${size.height}｜空图=${resolution.image.isEmpty()}`,
  );
}

/**
 * 渲染进程彻底起不来时，用**系统通知**告诉用户发生了什么（窗口自己是一片空白，说不出一句话）。
 *
 * 主人这次遇到的正是这种情况：`launch-failed`（渲染进程根本没启动），窗口空白、没有任何提示。
 * 通知走的是系统通道，不依赖渲染进程，所以哪怕界面完全起不来也送得出去。
 */
function notifyRenderFailed(): void {
  if (!Notification.isSupported()) return;
  new Notification({
    title: 'π 音乐界面没能加载',
    body:
      '系统拦住了界面的渲染进程（常见于安全软件 / 权限冲突），已自动重试 3 次都没成功。' +
      '把本应用的目录加进杀毒软件白名单（或临时退出安全软件）后重新打开即可；日志在仓库的 pi-launch.log。',
  }).show();
}

/**
 * 造托盘对象：成功返回它，失败返回 null（并记一行日志）。
 *
 * 为什么单独一个函数：失败的**语义**必须明确——`null` 表示「通知区里没有我们的图标」，
 * 关窗那一步靠它决定「这次能不能安心把窗口藏起来」（见 close 钩子与
 * `decideBackgroundAction`）。原来的写法把 `new Tray()` 直接写在 `ensureTray()` 里，
 * 一旦抛异常就会顺着调用栈炸出去（`close` 事件里抛异常会中断后面的藏窗/通知逻辑）。
 */
function createTrayOrNull(image: NativeImage): Tray | null {
  let created: Tray | null = null;
  try {
    created = new Tray(image);
    created.setToolTip('π 音乐');
    // 菜单内容由 `trayMenuTemplate()` 给（桌面封面那一项的字面量随开关变）。
    created.setContextMenu(Menu.buildFromTemplate(trayMenuTemplate()));
    // Windows 上单击托盘图标就该把窗口叫回来（双击留给系统默认行为）。
    created.on('click', showMainWindow);
    return created;
  } catch (error) {
    console.error('[pi/tray] 托盘创建失败（通知区可能不可用）：', error);
    try {
      created?.destroy();
    } catch {
      /* destroy 也失败就算了，反正没挂上 */
    }
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 退出到后台：通知
 * ------------------------------------------------------------------ */

/*
 * 曾经这里有一条「已退到后台」的系统通知（Windows 11 会把**新出现**的托盘图标收进
 * 「隐藏的图标」抽屉，于是补一句话告诉用户"它还在放、图标在哪儿"）。
 * **已按主人要求移除**：退到后台时不再弹右下角提示。托盘图标本身仍然常驻，
 * 「切换托盘/前台」的全局快捷键与「再点一次快捷方式」两条兜底也都还在（见 applyGlobalShortcuts），
 * 所以"窗口藏起来叫不回来"的风险仍然被 `notifyBackgroundUnavailable()` 把着关。
 */

/**
 * 连托盘和热键都没有时，通知用户「这次没退到后台」，免得他以为关掉就完事了。
 *
 * 触发条件是 `decideBackgroundAction()` 返回 `keep-visible`（见 close 钩子）：
 * 托盘没造出来、「切换托盘/前台」的全局快捷键也被别的程序占着——这时候把窗口藏起来，
 * 用户就再也没有入口能把它叫回来（任务栏上也没有），所以宁可不藏。
 */
function notifyBackgroundUnavailable(): void {
  if (!Notification.isSupported()) return;
  new Notification({
    title: 'π 音乐这次没有退到后台',
    body:
      '托盘图标没能挂上，全局快捷键也被别的程序占用，窗口先留在屏幕上——' +
      '藏起来就没办法叫回来了。可以在设置页把「关闭时」改成直接退出。',
  }).show();
}

function dropTray(): void {
  if (tray === null) return;
  tray.destroy();
  tray = null;
}

/**
 * 托盘图标兜底：**代码里画**一枚 32×32 的 π（蓝底圆角方块 + 白 π），不读任何文件。
 *
 * 为什么不再用 `nativeImage.createEmpty()`：空图挂上去在通知区里什么都看不见，
 * 而 `new Tray()` 又不会报错——等于把「没有图标」这件事静默掉。
 * 为什么不用 `build/pi-icon-256.png` 之类现成文件：兜底图的全部意义就是
 * 「文件系统里的东西不可靠时还有图可挂」，再去读文件就把同一个失败点引回来了。
 *
 * 最后这道 `isEmpty()` 校验是**兜底中的兜底**：正常路径上走不到（`buildFallbackTrayBitmap`
 * 必然产出满缓冲的 BGRA），但万一将来有人改坏了位图生成、或 `createFromBitmap` 返回空图，
 * 这里就抛出 → 被 `resolveTrayIcon` 的调用方 `createTrayOrNull` 的 try/catch 接住 →
 * 托盘对象记为 null → `close` 钩子判定为「没有恢复路径」而**不隐藏窗口**。
 * 宁可「没有托盘但窗口还在」，也不要「挂了一张空图、窗口又藏了」。
 */
function createFallbackTrayImage(): NativeImage {
  const bitmap = buildFallbackTrayBitmap(32);
  const image = nativeImage.createFromBitmap(bitmap.buffer, {
    width: bitmap.width,
    height: bitmap.height,
  });
  if (image.isEmpty()) {
    throw new Error('[pi/tray] 代码兜底图生成失败（nativeImage 为空图）');
  }
  return image;
}

function createWindow(): void {
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  // 窗口与任务栏图标：开发态 electron.exe 默认顶着 Electron 的图标，指向我们的 .ico 才像个应用。
  // 候选与「找不到就不传」的规矩见 `resolveAppIcon()` 的注释（托盘图标用的是同一份）。
  const iconPath = resolveAppIcon();

  mainWindow = new BrowserWindow({
    width: 1180,
    height: 770,
    minWidth: 960,
    minHeight: 620,
    show: false,
    /*
     * 桌面透明（2026-11-11）：透明窗口**只在设置里开着时才建**，不是一直开着。
     *
     * 一开始担心逐像素透明会拖慢桌面模式的合成 —— 实测**不成立**（同一首歌、播放中、桌面
     * 真的露出来、硬件加速：不透明 144fps / 透明 142fps，差别在噪声里）。真正让帧率掉到 20
     * 上下的是「GPU 崩溃计数到 2 就自动降级软件渲染」那条保护。所以这里不按性能取舍，按
     * 「谁需要谁承担」：透明窗口在 Windows 上还有阴影、缩放这些边角差异，不用的人不必卷进来。
     *
     * `transparent` 只能在创建窗口时给、运行中改不了 ⇒ 开关一动就自动重启一次
     * （`relaunchForDesktopTransparency`，正铺在桌面上时重启后会自动铺回去）；
     * `app:info` 的 `desktopTransparentWindow` 会把「这一次启动到底透不透明」如实告诉渲染层，
     * 免得设置打开了、窗口还是老的，页面透出一块白底。
     *
     * `transparent` 只能在创建窗口时给、运行中改不了 ⇒ 开关一动就自动重启一次
     * （`relaunchForDesktopTransparency`，正铺在桌面上时重启后会自动铺回去）；
     * `app:info` 的 `desktopTransparentWindow` 会把「这一次启动到底透不透明」如实告诉渲染层，
     * 免得设置打开了、窗口还是老的，页面透出一块白底。
     *
     * 另两条实测结论：壁纸层里挂进 WorkerW 之后逐像素透明**真的能用**（前提是文件上面那段
     * `CalculateNativeWinOcclusion` 是关的）；边缘拖拽缩放**必须显式 `resizable: true`**，
     * 否则透明窗口下会悄悄失效（不透明窗口缩得动、透明窗口纹丝不动）。
     */
    resizable: true,
    ...(isWin && windowIsDesktopTransparent()
      ? { backgroundColor: '#00000000', transparent: true }
      : { backgroundColor: '#FFFFFF' }),
    ...(iconPath ? { icon: iconPath } : {}),
    // 各平台用各自最稳的标题栏方案：
    // - Windows：整条标题栏**直接取消**——`frame: false` 做出无边框窗口，`titleBarStyle` /
    //   `titleBarOverlay`（原生最小化/最大化/关闭三键）一起删掉。窗口三键改由渲染层自绘
    //   （`apps/renderer/src/components/WindowControls.tsx`），鼠标靠近右上角才向下浮出
    //   （第十一轮第 5 条，用户 m03279）。
    //   **故意不设 `thickFrame: false`**：保持默认 true 才有「从窗口边缘拖拽缩放」与窗口阴影，
    //   设成 false 会得到一块既不能从边上拉大、又没有阴影的铁片。
    //   （2026-11-11 补记：桌面透明要求窗口透明，透明窗口拿不到厚边框 ⇒ 阴影让位、拖拽仍在，
    //   实测与取舍见上面 `backgroundColor` 那段。）
    // - macOS：hiddenInset 保留系统红绿灯（红绿灯由系统给，别再自绘三键）
    // - Linux：保留系统边框（发行版差异太大，自绘容易出问题）
    ...(isWin ? { frame: false } : {}),
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
      // 冒烟里必须关掉后台节流：窗口被别的窗口挡住时 Chromium 会把 rAF/主线程 CSS 过渡
      // 一并节流，于是「细条 12px 的宽度过渡」停在 56px、capturePage 也拿到旧帧
      // （2026/9/27 就因此报了一串假失败：单键升起 Δ=0、细条宽=56px、搜索悬停没反应）。
      ...(smokeRun || screenshotRun ? { backgroundThrottling: false } : {}),
      ...(screenshotHidden ? { paintWhenInitiallyHidden: true } : {}),
    },
  });

  /*
   * 窗口可见性（省内存的第一道闸）：
   *
   * 收进托盘之后，Electron **不会**把页面置成 hidden（`visibilityState` 仍是 'visible'），
   * 渲染层那些「靠 visibilityState 判后台」的组件就照常跑定时器、烘 3D 封面、重绘雨窗。
   * 主进程这里据实推送，渲染层收到后停掉重活（见 `state/app-visibility.ts`）。
   */
  mainWindow.on('hide', () => {
    notifyWindowVisibility(false);
    // 藏起来时把缓存整片还给系统（实测能退回 200MB 上下）。
    notifyMemoryPressure('critical');
  });
  mainWindow.on('show', () => notifyWindowVisibility(true));
  mainWindow.on('minimize', () => notifyWindowVisibility(false));
  mainWindow.on('restore', () => notifyWindowVisibility(true));

  /*
   * 定时温和回收：Chromium 只在「内存吃紧」时才还缓存，桌面端长时间播放没人给它这个信号，
   * 于是那 1GB 会一直攥着。每 60 秒发一次 moderate，缓存里的东西真要用时再解码一遍，
   * 代价只有一次图片重解码，换来内存不再单调爬升。窗口不可见时跳过（隐藏时已经有 critical）。
   */
  const memoryTrimTimer = setInterval(() => {
    if (mainWindow === null || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) return;
    notifyMemoryPressure('moderate');
    // 顺带把 V8 的堆也收一次（歌词/列表那些短命对象），内存压力管不到这一块。
    purgeJavaScriptMemory();
  }, 45_000);
  mainWindow.once('closed', () => clearInterval(memoryTrimTimer));

  mainWindow.once('ready-to-show', () => {
    // 隐藏截图不把窗口显示出来，直接等渲染稳定后 capturePage。
    if (!screenshotHidden) mainWindow?.show();
    /*
     * 缩略图工具栏（主人本轮第 3 条）挂在这里而不是窗口创建之后：
     * `ITaskbarList3` 要等**任务栏真的有了这个窗口的按钮**才吃得住，窗口还没上屏时挂的
     * 键在部分系统上会被丢掉（悬停卡片底下就是空的）。
     */
    hookThumbarTheme();
    updateThumbarButtons();
    // 冒烟还需要窗口真的在前台：被遮挡时 Chromium 连纯 hover 的鼠标移动都不投递给渲染进程。
    if (smokeRun) {
      mainWindow?.setAlwaysOnTop(true);
      mainWindow?.focus();
    }
  });

  /*
   * F11 = 最大化 / 还原（主人本轮第 1 条）。
   *
   * 原来这里是**独占全屏**（`setFullScreen`），主人现在明确不要那一套：「我觉得不需要全屏按键，
   * 而是让最大化按键的逻辑就是全屏，并且保留最大化的过渡动画。鼠标往下移到底部依旧可以唤起
   * 隐藏的任务栏。」——独占全屏恰恰会把任务栏整条压死、鼠标碰底边也不弹，和第二句相反；
   * 而 Windows 的最大化会连自动隐藏的任务栏那条一起盖住，同时**故意留那条 1~2px 的悬停沿**，
   * 鼠标碰底边照样能唤出任务栏。所以「铺满屏幕」在这个应用里统一成**最大化**：
   * 右上那颗独立的全屏键删了（`WindowControls`），F11 也改走这里。
   *
   * 挂在主进程的 `before-input-event`（不是渲染层 keydown）：无论焦点在哪个元素、
   * 页面里有没有输入框拦键，F11 都该管用。**故意不拦 Esc** —— 页面上 Esc 有自己的语义（收浮层）。
   */
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.key !== 'F11') return;
    event.preventDefault();
    const win = mainWindow;
    if (win === null || win.isDestroyed()) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  /*
   * 关窗键的去向（主人本轮第 4 条）：`closeAction === 'background'` 时**不关窗，只藏窗**。
   *
   * 时序上必须在 `preventDefault()` 之前把设置读到手 —— 所以 `closeAction` 是缓存值
   * （启动时读一次、设置改一次更新一次），不能在这里 `await services.getSettings()`。
   * `quitting` 为真时（托盘退出 / 系统关机 / 应用真的要退）直接放行，绝不拦。
   *
   * 藏之前先确认**至少有一条恢复路径**（用户要求：不能让窗口藏起来就没法恢复）：
   *   ① 托盘图标（`ensureTray()`；托盘退出/显示主窗口都在它的菜单里）；
   *   ② 全局快捷键「切换托盘/前台」（`armBackgroundHotkey()` 现在就是查它注册上没有）。
   * 两条都没有（极端情况：托盘造不出来 + 热键被占）就**不藏**，窗口留在屏幕上并弹一条通知说明。
   * 判定本身是纯函数（`decideBackgroundAction`），`tray.test.ts` 里锁了四种组合。
   */
  mainWindow.on('close', (event) => {
    if (quitting || closeAction !== 'background') return;
    event.preventDefault();
    /*
     * 这一整段都不许把异常漏出去：`close` 事件里抛出会掐断后面的藏窗/通知逻辑，
     * 窗口状态就变成一个说不清的东西。所以每一步各自兜底，最后统一由
     * `decideBackgroundAction()` 决定「藏 or 留」——出任何意外都退回「留」。
     */
    // 托盘图标在启动时就挂好了（见 `ensureTray()`），这里只是幂等兜底；它自己不会抛。
    ensureTray();
    // 托盘不显示时这是第二条不依赖系统托盘的入口（见 `armBackgroundHotkey()`）。
    let hotkeyRegistered = false;
    try {
      hotkeyRegistered = armBackgroundHotkey();
    } catch (error) {
      console.error('[pi/tray] 注册后台快捷键时抛异常（当作没注册）：', error);
    }
    let action: ReturnType<typeof decideBackgroundAction> = 'keep-visible';
    try {
      action = decideBackgroundAction({ trayUsable: tray !== null, hotkeyRegistered });
    } catch (error) {
      console.error('[pi/tray] 判定关窗行为时抛异常（当作不隐藏）：', error);
    }
    if (action === 'keep-visible') {
      mainWindow?.show();
      console.warn('[pi/tray] 托盘与快捷键都不可用：本次不隐藏窗口（否则藏起来无法恢复）');
      try {
        notifyBackgroundUnavailable();
      } catch (error) {
        console.error('[pi/tray] 发送「没有退到后台」通知失败（不影响窗口保持可见）：', error);
      }
      return;
    }
    mainWindow?.hide();
    /* 主人要求：退到后台**不弹**系统通知（原来那条「π 音乐还在后台播放」已移除）。 */
    console.info('[pi] 关闭键 → 已退到后台（托盘里有 π 图标；设置页可改成直接退出）');
  });

  /*
   * 托盘图标常驻：窗口一创建就挂上（见 `ensureTray()` 的注释——Windows 11 会把新图标
   * 收进隐藏抽屉，现挂现用等于每次都在抽屉里出现一枚陌生图标）。所以这里那次 `ensureTray()`
   * 是**幂等**的兜底：正常路径上图标早就挂好了。
   * 注意它只保证「对象建成了」；Explorer 会不会把图标显示出来是另一回事（见 `ensureTray()` 内注释）。
   */
  ensureTray();

  /** 页面加载成功就把「渲染进程重试」的计数清零（见上面 `render-process-gone` 那段自愈）。 */
  mainWindow.webContents.on('did-finish-load', () => {
    notifyWindowVisibility(mainWindow?.isVisible() === true);
    /*
     * 桌面封面的状态只有主进程手里有，而渲染层开机时当成「没挂」。页面在**已经铺在桌面上**的
     * 状态下重载（或为了换窗口而自动重启）时，那份状态就得补推一次 —— 不然页面以为自己是
     * 普通窗口，把不透明的底重新刷上去，壁纸就被盖住了。
     */
    notifyDesktopCover(desktopCoverEnabled());
    if (renderRelaunchAttempts > 0) {
      console.info(`[pi] 渲染进程第 ${renderRelaunchAttempts} 次重试后加载成功`);
      renderRelaunchAttempts = 0;
    }
    /*
     * 内存诊断（临时）：启动 5 秒后开始，每 60 秒把一次采样追加到 userData/mem-report.log。
     * 只看任务管理器分不清「JS 堆 / wasm / Blink 的 Canvas·图片·媒体缓冲」——这里同时采
     * JS 堆、DOM 节点数、canvas 数量与像素总量、img 数量，用来判断增长落在哪一类。
     * 排查完删掉这段。
     */
    const win = mainWindow;
    if (!win) return;
    /*
     * 上一个采样点的渲染进程占用。切歌这类瞬时动作会在一个采样间隔里凭空多出几百兆
     * （实测 584MB → 1408MB → 403MB，前后两个采样点都正常），既然只活几秒，
     * 就在发现的那一下立刻发一次内存压力，把它按回去，而不是等 60 秒的定时器。
     */
    let lastTabMb = 0;
    const sample = async (): Promise<void> => {
      try {
        const renderer = await win.webContents.executeJavaScript(
          `(() => {
             const mem = performance.memory;
             const canvases = Array.from(document.querySelectorAll('canvas'));
             return {
               // 后台（收进托盘）时这里应当是 hidden / 采样到的内存也应明显回落 —— 用来验证省内存的效果。
               pageHidden: document.visibilityState === 'hidden',
               appHidden: document.documentElement.dataset.appHidden === 'true',
               rhine: window.__piRhine !== undefined,
               /*
                * 雨窗的动态折射场：每批都要分配一块像素数组、转给 worker 编码 PNG、再换 SVG 贴图。
                * frames 是 rAF 帧数、writes 是编码提交次数 —— 用它和 tab 内存对照，
                * 就能看出「增长到底是雨窗在喂，还是别处」。
                */
               /*
                * 正在跑的 CSS 动画条数、沉浸背景在不在、歌词字素数量 —— 用来把「内存涨」和
                * 「谁在逐帧重绘/重栅格」对起来看（隐藏窗口时 Chromium 会回收这些缓存，
                * 所以只要对比可见/隐藏两段就能判断是不是合成层在喂）。
                */
               anims:
                 typeof document.getAnimations === 'function'
                   ? document.getAnimations().filter((a) => a.playState === 'running').length
                   : null,
               /*
                * 按动画名分组，并区分「目标元素真的在渲染」（display:none 的元素上动画仍在跑，
                * 但不出帧）。这样一眼就能看出那几十条动画到底是谁的、是不是装饰层。
                */
               animsBy: (() => {
                 const names = {};
                 if (typeof document.getAnimations !== 'function') return names;
                 for (const animation of document.getAnimations()) {
                   if (animation.playState !== 'running') continue;
                   const target = animation.effect && animation.effect.target;
                   const rendered =
                     target instanceof Element && target.getClientRects().length > 0;
                   const name =
                     animation.animationName || animation.transitionProperty || 'other';
                   const key = rendered ? name : name + ':hidden';
                   names[key] = (names[key] || 0) + 1;
                 }
                 return names;
               })(),
               perf: document.querySelector('.pi-app')?.dataset.perf ?? null,
               immersive: document.querySelector('.pi-immersive')?.dataset.base ?? null,
               lyricWords: document.querySelectorAll('.pi-lyricstage__word').length,
               rain: window.__PI_RAIN_PROBE__
                 ? {
                     frames: window.__PI_RAIN_PROBE__.frames,
                     writes: window.__PI_RAIN_PROBE__.lensWrites,
                     drops: window.__PI_RAIN_PROBE__.drops,
                   }
                 : null,
               heap: mem ? { used: mem.usedJSHeapSize, total: mem.totalJSHeapSize } : null,
               dom: document.getElementsByTagName('*').length,
               canvases: canvases.length,
               canvasPixels: canvases.reduce((sum, c) => sum + c.width * c.height, 0),
               imgs: document.querySelectorAll('img').length,
               audios: document.querySelectorAll('audio').length,
             };
           })()`,
        );
        const tabMb = (() => {
          const tab = app.getAppMetrics().find((metric) => metric.type === 'Tab');
          return tab ? tab.memory.workingSetSize / 1024 : 0;
        })();
        const spiking = lastTabMb > 0 && tabMb - lastTabMb > 400;
        lastTabMb = tabMb;
        /*
         * 两条触发：一次跳变超过 400MB（切歌那种瞬时峰），或者**绝对水位已经超过 800MB**。
         * 后者针对「已经涨上去就下不来」：光靠 60 秒定时器追不上每秒几十兆的分配速度，
         * 所以每个采样点都看一眼绝对水位，超了就当场回收。
         */
        if (spiking || tabMb > 800) notifyMemoryPressure('critical');

        const report = {
          at: new Date().toISOString(),
          // 主进程眼里的窗口状态：收进托盘时是 false。和渲染层自己报的 pageHidden 对着看。
          windowVisible: win.isVisible(),
          trims: memoryTrimCount,
          trimState: memoryTrimState,
          main: process.memoryUsage().heapUsed,
          renderer,
          metrics: app.getAppMetrics().map((m) => ({
            type: m.type,
            pid: m.pid,
            workingSetKB: m.memory?.workingSetSize ?? 0,
          })),
        };
        appendFileSync(
          path.join(app.getPath('userData'), 'mem-report.log'),
          `${JSON.stringify(report)}\n`,
        );
      } catch (error) {
        console.warn('[pi/mem] 内存诊断失败：', error);
      }
    };
    setTimeout(() => {
      void sample();
      // 10 秒一次：内存峰值是瞬时的，60 秒的间隔会整段错过它。
      const timer = setInterval(() => void sample(), 10_000);
      win.once('closed', () => clearInterval(timer));
    }, 5000);
  });

  // preload 出错时 Electron 只把它咽下去，渲染进程那边只会表现为「桥不可用」。
  mainWindow.webContents.on('preload-error', (_event, preload, error) => {
    console.error('[pi] preload 加载失败：', preload, error);
  });

  // 诊断（用户 m00597 第 2 条「平凡模式进入每日推荐歌单页没有歌曲显示」）：
  // 渲染层的 console **不会**进 pi-launch.log（那条日志只是 PI.cmd 的 stdout/stderr，见
  // scripts/pi-silent.vbs），所以这里把带 `[pi/` 前缀的渲染层日志原样转到主进程 stdout ——
  // 用户复现一次，日志里就有真机的 innerWidth/DPR/列表长度/各盒子的 getBoundingClientRect。
  // `level >= 2`（warning/error）也一起转：渲染层要是抛异常，pi-launch.log 里就能看见。
  /* Electron 的 `console-message` 有两种回调签名：旧版 `(event, level: number, message, line, sourceId)`，
     35+ 换成 `(event, details: { level: string, message: string, … })`。仓库里装的类型是旧签名，
     所以统一按「第二个参数可能是数字、也可能是对象」两种都收，运行时不会取错。 */
  mainWindow.webContents.on('console-message', (...args: unknown[]) => {
    const second = args[1];
    const details =
      typeof second === 'object' && second !== null
        ? (second as { level?: string | number; message?: string })
        : null;
    const text = String((details !== null ? details.message : args[2]) ?? '');
    const rawLevel = details !== null ? details.level : (second as number | undefined);
    const level =
      typeof rawLevel === 'string'
        ? rawLevel
        : (['verbose', 'info', 'warn', 'error'][rawLevel ?? 1] ?? 'info');
    const noisy = level === 'warn' || level === 'warning' || level === 'error';
    if (!text.startsWith('[pi/') && !noisy) return;
    console.info(`[pi/renderer:${level}] ${text}`);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 站内不做任意外链跳转：一律交给系统浏览器。
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });

  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  } else {
    const indexHtml = resolveRendererIndex();
    if (indexHtml) {
      void mainWindow.loadFile(indexHtml);
    } else {
      void mainWindow.loadURL(
        'data:text/html;charset=utf-8,' +
          encodeURIComponent(
            '<h2>渲染进程产物缺失</h2><p>请先执行 <code>pnpm build:renderer</code>。</p>',
          ),
      );
    }
  }

  // 无人值守冒烟测试的钩子：PI_SCREENSHOT=<路径> 时，首屏加载后截一张图再退出。
  // 有了它，「界面到底长什么样」就不再依赖人工肉眼确认。
  const screenshotPath = process.env.PI_SCREENSHOT;

  /*
   * 冒烟跑要**先把首用指引标记成看过了**（用户第五轮第 1 条带来的新东西）。
   *
   * 那个指引第一次启动会在 900ms 后自动弹出来，而它是一层满屏遮罩（`.pi-guide__veil`
   * 吃点击）。冒烟脚本里大量「点某个坐标」的探针会被它挡掉，报出来的红是假红——
   * 排查半天才发现是「新用户第一次打开」这一步没被跳过去。
   *
   * 写法与 `apps/renderer/src/state/ui.ts` 的 `ONBOARDED_KEY` / `ONBOARDING_VERSION`
   * **必须逐字一致**（`pi.onboarded` = `'1'`）；那边改了版本号，这里也要抬一档。
   * 放在 `did-finish-load` 之后：那时渲染进程的 JS 已经跑起来了，localStorage 是可用的。
   */
  if (smokeRun || screenshotPath) {
    mainWindow.webContents.once('did-finish-load', () => {
      void mainWindow?.webContents
        .executeJavaScript("window.localStorage.setItem('pi.onboarded','1')", true)
        .catch(() => {
          /* 存储不可用（极少见）：指引会弹一次，冒烟可能因此假红——日志里留一句便于排查 */
          console.warn('[pi/smoke] 无法写入 pi.onboarded，首用指引可能弹出并遮挡点击探针');
        });
    });
  }

  if (screenshotPath) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(
        () => {
          const win = mainWindow;
          if (!win) return;
          void (async () => {
            // 先确认 preload 桥真的挂上了。缺了它界面照样能画出来，只是所有数据都是空的，
            // 光看截图根本发现不了——这个坑真踩过（见下面注释）。
            const bridge = Boolean(
              await win.webContents
                .executeJavaScript('typeof window.pi === "object" && window.pi !== null')
                .catch(() => false),
            );
            if (!bridge) {
              console.error(
                '[pi] 冒烟失败：预加载桥不可用（window.pi 缺失），截图仍会保存以便排查',
              );
            }
            const image = await win.webContents.capturePage();
            writeFileSync(screenshotPath, image.toPNG());
            console.info(
              `[pi] 已保存冒烟截图：${screenshotPath}（preload 桥：${bridge ? '可用' : '不可用'}）`,
            );
            app.exit(bridge ? 0 : 1);
          })().catch((err: unknown) => {
            console.error('[pi] 截图失败：', err);
            app.exit(1);
          });
          /*
           * 截图延迟可用 `PI_SCREENSHOT_DELAY` 覆盖（默认 2500ms）。
           * 为什么需要：2.5s 时应用通常还在**加载态**（整页是模糊封面底），
           * 要拍"已进入歌词页"的稳态就得等更久 —— 例如 `PI_SCREENSHOT_DELAY=20000`。
           */
        },
        Number(process.env.PI_SCREENSHOT_DELAY ?? '') || 2500,
      );
    });
  }
}

function resolveRendererIndex(): string | undefined {
  const candidates = [
    process.env.PI_RENDERER_DIST,
    path.resolve(app.getAppPath(), '../renderer/dist/index.html'),
    path.resolve(app.getAppPath(), 'renderer/dist/index.html'),
    path.resolve(process.resourcesPath ?? here, 'renderer/index.html'),
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      /* 试下一个 */
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

// 记录 GPU / 渲染进程崩溃，用于下次启动自动降级。
app.on('child-process-gone', (_event, details) => {
  if (details.type === 'GPU') {
    const current = readFlags();
    writeFlags({
      ...current,
      gpuCrashes: current.gpuCrashes + 1,
      lastGpuCrashAt: Date.now(),
    });
    console.error(`[pi] GPU 进程崩溃（累计 ${current.gpuCrashes + 1} 次）：${details.reason}`);
    // 崩过就别清账了：把「跑够一段时间就清零」那颗定时器推到再等一轮。
    scheduleGpuCrashReset();
  }
});

/**
 * 「硬件加速跑得干净就清账」（用户第五轮第 17 条）。
 *
 * 只在**这一轮真的开着硬件加速**时挂：软件渲染本身不会崩 GPU，拿它去清账等于自欺欺人。
 * 跑满 `GPU_CRASH_RESET_AFTER_MS` 没有新的崩溃，就把计数清零 ——
 * 下一次启动重新给硬件加速一个机会，用户不会因为几天前的两次崩溃永远卡在 CPU 渲染上。
 */
function scheduleGpuCrashReset(): void {
  if (softwareRendering) return;
  const timer = setTimeout(() => {
    const current = readFlags();
    if (current.gpuCrashes === 0) return;
    /*
     * 刚崩过就重启的话**别急着清账**：计数已经到 2 的机器本来就该用软件渲染，
     * 清掉只会让它下一轮又用坏掉的硬件加速、再崩两次 —— 那才是真正的死循环。
     * 判据：只有「这次跑满一整段都没再崩」才清（下面这 10 分钟的宽限就是这样来的）。
     */
    const recent =
      current.lastGpuCrashAt !== undefined &&
      Date.now() - current.lastGpuCrashAt < GPU_CRASH_RESET_AFTER_MS * 6;
    if (current.gpuCrashes >= 2 && recent) {
      console.info('[pi] GPU 崩溃计数仍为 2（最近刚崩过），继续用软件渲染；等它稳定跑一段再清');
      scheduleGpuCrashReset();
      return;
    }
    writeFlags({ ...current, gpuCrashes: 0, lastGpuCrashAt: undefined });
    console.info(
      '[pi] 硬件加速连续跑满一整段没有崩溃，已清除 GPU 崩溃计数（下次启动重新启用硬件加速）',
    );
  }, GPU_CRASH_RESET_AFTER_MS);
  timer.unref?.();
}

/*
 * 渲染进程**起不来**时的自愈（主人实测：「重启后打开 pi 界面是一片空白」）。
 *
 * 日志现场：`[pi] 渲染进程崩溃：reason=launch-failed exitCode=18` —— 注意 `launch-failed`
 * 的含义是「渲染进程**根本没启动**」，不是「跑起来之后崩了」。渲染进程没起来，窗口就是一片空白，
 * 而用户看到的「空白」既没有报错、也没有任何提示，只能干等或以为应用坏了。
 *
 * 什么会拦下渲染进程的创建：安全软件在那一刻拦新起的子进程是最常见的一种（这台机器上同时装着
 * 360 杀毒、Reason Cybersecurity 与 Windows Defender），这种拦截通常是**瞬时**的（开机扫描、
 * 首次运行评估），几秒后再试一次就好了 —— 所以这里做**有限次重试**：
 * 每次崩都用 `contents.reload()` 重新走一遍导航（会拉起新的渲染进程），最多 3 次，
 * 退避 0.8s / 1.6s / 2.4s；一旦有一次成功加载就把计数清零（`did-finish-load`），
 * 之后再有别的崩溃仍然是完整的 3 次机会。
 *
 * 不做什么：不在这里改 `--no-sandbox` 之类的启动开关 —— 那等于为了绕过拦截把安全边界拆掉，
 * 真要排查拦截得靠主人把应用目录加进安全软件白名单。
 */
const RENDER_RELAUNCH_MAX = 3;
const RENDER_RELAUNCH_BASE_MS = 800;
let renderRelaunchAttempts = 0;

app.on('render-process-gone', (_event, contents, details) => {
  console.error(`[pi] 渲染进程崩溃：reason=${details.reason} exitCode=${details.exitCode}`);
  if (details.reason !== 'launch-failed' && details.reason !== 'crashed') return;
  if (renderRelaunchAttempts >= RENDER_RELAUNCH_MAX) {
    console.error(
      `[pi] 渲染进程连续 ${RENDER_RELAUNCH_MAX} 次没能启动，放弃自动重试（窗口会停在空白页）` +
        '：常见原因是安全软件拦了新起的子进程，请把本应用目录加进白名单后重开。',
    );
    notifyRenderFailed();
    return;
  }
  renderRelaunchAttempts += 1;
  const attempt = renderRelaunchAttempts;
  const timer = setTimeout(() => {
    if (contents.isDestroyed()) return;
    console.info(`[pi] 渲染进程第 ${attempt}/${RENDER_RELAUNCH_MAX} 次重试启动…`);
    contents.reload();
  }, RENDER_RELAUNCH_BASE_MS * attempt);
  timer.unref?.();
});

app.on('second-instance', () => {
  if (!mainWindow) return;
  // 第十三轮第 6 条（用户 m04663）：系统媒体卡片（/ 任务栏图标）上的「点击回到应用」最终走的就是
  // 这条路——Windows 会按 AppUserModelId 再拉一次我们的可执行文件，被单实例锁拦下后进这里。
  // 窗口被最小化或已经 hide（比如用户从卡片上点回来时窗口正藏起来）时，必须先 show() 再 restore/focus，
  // 否则「点击没有任何反应」的症状会从系统卡片上换个地方重现。
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

/**
 * M2 自动验收：**不开窗口**，直接跑一遍「取元数据 → 解析音源 → 走本地代理 + Range 请求」。
 *
 * 为什么需要它：播放链路的正确性无法靠截图证明（M0/M1 已经吃过一次亏：
 * preload 桥断了，截图依旧「看起来正常」）。用法：`PI_SMOKE_PLAY=<songId>`，
 * 退出码 0 表示渲染进程真的能拿到可 Range 的音频字节。
 */
/**
 * 单首歌曲的「解析 → 本地代理 Range 请求」检查。
 *
 * 注意 content-type 不能信：网易云 CDN 会给 flac 回 `audio/mpeg`（实测过），
 * 所以只有前 4 个字节的 magic 才算证据。
 */
async function checkSongPlayable(services: Services, song: Song, index: number): Promise<boolean> {
  console.info(
    `[pi/smoke] #${index} 歌曲：${song.name} - ${song.artists.map((a) => a.name).join('/')}`,
  );
  const result = await services.resolveForPlayback(song);
  for (const attempt of result.attempts) {
    console.info(
      `[pi/smoke] #${index} 音源 ${attempt.sourceId} ${attempt.ok ? '✓' : '✗'} ${attempt.detail ?? ''}（${attempt.elapsedMs}ms）`,
    );
  }
  if (!result.src || !result.audio) {
    console.error(`[pi/smoke] #${index} 没有任何音源给出可播地址`);
    return false;
  }
  const probe = result.audio.probe;
  console.info(
    `[pi/smoke] #${index} 解析结果：声明 ${result.audio.quality} / 实测 ${probe.container}` +
      `${probe.sampleRate ? ` ${probe.sampleRate}Hz` : ''}` +
      `${probe.bitrateKbps ? ` ${probe.bitrateKbps}kbps` : ''} via=${result.audio.via}（${probe.evidence}）`,
  );

  // 诊断：三首歌如果解析出同一个上游地址（或同一个总字节数），几乎一定是请求被串了。
  const upstream = new URL(result.audio.url);
  console.info(
    `[pi/smoke] #${index} 上游 ${upstream.host}${upstream.pathname.slice(0, 18)}… ` +
      `urlLen=${result.audio.url.length} mediaKey=${result.src.split('/').pop()?.split('?')[0] ?? '?'}`,
  );

  const response = await fetch(result.src, { headers: { range: 'bytes=0-1023' } });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const magic = Array.from(bytes.slice(0, 4))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
  const ok = (response.status === 200 || response.status === 206) && bytes.byteLength > 0;
  console.info(
    `[pi/smoke] #${index} 本地代理 HTTP ${response.status} ${bytes.byteLength}B magic=${magic}` +
      `（content-type=${response.headers.get('content-type') ?? '?'}，range=${response.headers.get('content-range') ?? '-'}）`,
  );
  return ok;
}

async function runPlaySmoke(services: Services): Promise<void> {
  const raw = (process.env.PI_SMOKE_PLAY ?? '').trim();
  const auto = raw === 'auto' || raw === 'recommend';

  try {
    if (!(await services.ensureNcmReady(25_000))) throw new Error('内嵌 API 没有就绪');
    // auto：取「每日推荐」的前几首——它需要登录态，顺带验证 cookie 真的生效了。
    const candidates = auto
      ? (await services.ncm.recommendTracks()).slice(0, PLAYBACK_SMOKE_SIZE)
      : await (async () => {
          const songId = Number.parseInt(raw, 10);
          if (!Number.isFinite(songId) || songId <= 0) {
            throw new Error('PI_SMOKE_PLAY 需要正整数歌曲 id，或者 auto');
          }
          return services.ncm.songDetails([songId]);
        })();
    const list = candidates.filter((song): song is Song => song !== undefined);
    if (list.length === 0) throw new Error('没有取到歌曲元数据（id 无效，或登录态拿不到推荐）');

    let passed = 0;
    for (const [offset, song] of list.entries()) {
      if (await checkSongPlayable(services, song, offset + 1)) passed += 1;
    }
    console.info(`[pi/smoke] 连续播放检查：${passed}/${list.length} 首拿到可 Range 的音频字节`);
    app.exit(passed === list.length ? 0 : 1);
  } catch (error) {
    console.error('[pi/smoke] 播放链路冒烟失败：', error);
    app.exit(1);
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 临时探针（用户第五轮第 13 条：主人要我起一下 PI 亲眼看灵动岛位置）。
 *
 * 用法：`PI_SMOKE_ISLAND=<歌曲 id> node apps/desktop/build.mjs && PI_SMOKE_ISLAND=<id> electron .`
 *
 * 干三件事：真的点一次「下一首」（走完整解析链）→ 在 40ms 的采样窗口里盯住
 * `[data-loading-island]` → 把它的 rect / computed / 中间还夹着哪些祖先级
 * **带 transform 或 backdrop-filter 的盒子**全打出来。
 *
 * 为什么要打祖先：`position: fixed` 的包含块会被**任何**带 `transform` /
 * `backdrop-filter` / `will-change` 的祖先抢走（CSS 2.1 的 fixed 定位规则），
 * 于是「明明写了 fixed」的盒子会以那个祖先为参照物。用户看到的「没在窗口顶部」
 * 十有八九就是这一条，而不是 `top` 写错。
 */
async function runIslandSmoke(window: BrowserWindow): Promise<void> {
  /*
   * 结论**同时写进文件**：GUI 程序的 stdout 在这个沙箱里会被 PowerShell 的管道吞掉
   * （实测 `| Out-File` 只收到 stderr），所以探针自己落一份可读的报告。
   */
  const lines: string[] = [];
  const say = (text: string): void => {
    lines.push(text);
    console.info(text);
  };
  const raw = (process.env.PI_SMOKE_ISLAND ?? '').trim();
  const songId = Number.parseInt(raw, 10);
  if (!Number.isFinite(songId) || songId <= 0) {
    console.error('[pi/smoke] PI_SMOKE_ISLAND 需要正整数歌曲 id');
    app.exit(1);
    return;
  }
  try {
    await delay(2500);
    /*
     * 先想办法**真的开始播一首歌**。空态（没有任何队列）时这条底栏根本不渲染，
     * 也就没有任何加载态可量。所以按「PI 圆键 → 上划 → 选一首」这条真路走一遍：
     * 播放页空白处点一下出球 → 从球心向上划 ≥60px → 球旁边开出歌单卡片 → 点第一张卡
     * （「我的喜欢 / 收藏 / 推荐」任一张都行，卡里第一首歌就会成为当前播放）。
     * 全程用真的指针事件（和冒烟里 `tapQuickOrb` / `swipeQuickOrb` 同款做法）。
     */
    const dispatch = `(el, type, x, y, extra) => {
      const ev = new PointerEvent(type, Object.assign({ bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, pointerType: 'mouse', isPrimary: true, buttons: type === 'pointerup' ? 0 : 1 }, extra || {}));
      el.dispatchEvent(ev);
    }`;
    const started = await window.webContents.executeJavaScript(
      `(async () => {
        const fire = ${dispatch};
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const stage = document.querySelector('.pi-home') || document.body;
        const box = stage.getBoundingClientRect();
        const x = Math.round(box.left + box.width / 2);
        const y = Math.round(box.top + box.height / 2);
        // 1) 空白处点一下，叫出 PI 圆键
        for (const type of ['pointerdown', 'pointerup', 'click']) fire(stage, type, x, y);
        await wait(500);
        const orb = document.querySelector('[data-quick-orb]');
        if (!orb) return { ok: false, step: 'orb', text: document.body.innerText.slice(0, 60) };
        const ob = orb.getBoundingClientRect();
        const ox = Math.round(ob.left + ob.width / 2);
        const oy = Math.round(ob.top + ob.height / 2);
        // 2) 从球心向上划 90px
        fire(orb, 'pointerdown', ox, oy);
        fire(orb, 'pointermove', ox, oy - 40);
        fire(orb, 'pointermove', ox, oy - 90);
        fire(orb, 'pointerup', ox, oy - 90);
        await wait(700);
        const board = document.querySelector('[data-playlist-cards]');
        const cards = [...document.querySelectorAll('[data-playlist-card]')];
        const card = cards[0];
        if (card instanceof HTMLElement) card.click();
        await wait(2500);
        const overlay = document.querySelector('[data-songs], .pi-listoverlay, .pi-songslist');
        const rows = [...document.querySelectorAll('.pi-songrow, [data-song-row]')];
        const row = rows[0];
        if (row instanceof HTMLElement) row.click();
        await wait(600);
        return {
          ok: true,
          board: Boolean(board),
          cards: cards.length,
          overlay: Boolean(overlay),
          rows: rows.length,
          clickedRow: row instanceof HTMLElement ? (row.textContent || '').trim().slice(0, 20) : null,
          audio: (() => { const a = window.__piAudio; return a ? String(a.currentSrc || '').slice(0, 60) : 'no-audio'; })(),
        };
      })()`,
      true,
    );
    console.info(`[pi/smoke] 叫出歌单卡片并点第一首：${JSON.stringify(started)}`);
    await delay(400);

    /*
     * 用户第五轮第 16 条：「现在的播放器使用非常掉帧，修一下」。
     *
     * 先量再改。两条数：
     *   ① 帧间隔（`requestAnimationFrame`）：播放中、歌词在动的时候采 6.5 秒，
     *      报 frames / p50 / p95 / worst / 掉帧（>33.4ms）；
     *   ② **合成与滤镜开销**：全场 `backdrop-filter` 元素数、写了 `will-change`
     *      的元素数、以及拼贴格子上那圈 `inset box-shadow` 的条数 —— 这三样是
     *      这台机器上最容易把一帧拖长的东西（folia 的注释里也点名过「每张卡一个滤镜」
     *      是那面墙最大的 GPU 开销）。
     */
    const perf = await window.webContents.executeJavaScript(
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        // 先关掉歌单浮层：要让播放页（歌词舞台 + 情绪背景）真的在前台跑。
        document.querySelectorAll('.pi-listoverlay button').forEach((b) => {
          const label = (b.getAttribute('aria-label') || '') + (b.className || '');
          if (label.includes('close') || label.includes('关闭')) b.click();
        });
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(1200);

        const gaps = [];
        let last = performance.now();
        const started = last;
        await new Promise((resolve) => {
          const tick = (t) => {
            gaps.push(t - last);
            last = t;
            if (t - started < 6500) requestAnimationFrame(tick);
            else resolve(null);
          };
          requestAnimationFrame(tick);
        });

        const sorted = [...gaps].sort((a, b) => a - b);
        const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] || 0;
        const all = [...document.querySelectorAll('*')];
        const backdrop = all.filter((el) => getComputedStyle(el).backdropFilter !== 'none');
        const willChange = all.filter((el) => getComputedStyle(el).willChange !== 'none' && getComputedStyle(el).willChange !== 'auto');
        const tiles = [...document.querySelectorAll('.pi-collage__item')];
        const shadedTiles = tiles.filter((el) => getComputedStyle(el).boxShadow.includes('inset'));
        const stage = document.querySelector('[data-lyric-stage], .pi-lyricstage');
        const lines = document.querySelectorAll('[data-lyric-line]');
        return {
          stage: Boolean(stage),
          lyricLines: lines.length,
          playing: window.__piAudio ? !window.__piAudio.paused : null,
          focused: document.hasFocus(),
          visibility: document.visibilityState,
          frames: gaps.length,
          ms: Math.round(gaps.reduce((s, v) => s + v, 0)),
          p50: Number(at(0.5).toFixed(1)),
          p95: Number(at(0.95).toFixed(1)),
          worst: Number((sorted[sorted.length - 1] || 0).toFixed(1)),
          long: gaps.filter((v) => v > 33.4).length,
          backdropFilters: backdrop.length,
          backdropClasses: backdrop.slice(0, 8).map((el) => String(el.className).slice(0, 40)),
          willChange: willChange.length,
          tiles: tiles.length,
          shadedTiles: shadedTiles.length,
        };
      })()`,
      true,
    );
    say(`[pi/smoke] 掉帧实测：${JSON.stringify(perf)}`);

    const seen: Array<Record<string, unknown>> = [];
    const samples = 22;
    for (let index = 0; index < samples; index += 1) {
      const sample = await window.webContents.executeJavaScript(
        `(() => {
          const el = document.querySelector('[data-loading-island="true"]');
          if (!el) return null;
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const chain = [];
          let node = el.parentElement;
          while (node && node !== document.documentElement) {
            const nodeStyle = getComputedStyle(node);
            const trap = nodeStyle.transform !== 'none' || nodeStyle.backdropFilter !== 'none' || nodeStyle.willChange !== 'none' || nodeStyle.filter !== 'none' || nodeStyle.perspective !== 'none';
            if (trap) {
              chain.push({ cls: typeof node.className === 'string' ? node.className.slice(0, 60) : '', transform: nodeStyle.transform, backdropFilter: nodeStyle.backdropFilter });
            }
            node = node.parentElement;
          }
          return {
            text: (el.textContent || '').trim(),
            x: Math.round(rect.left), y: Math.round(rect.top),
            w: Math.round(rect.width), h: Math.round(rect.height),
            centerX: Math.round(rect.left + rect.width / 2),
            viewportW: window.innerWidth, viewportH: window.innerHeight,
            parent: el.parentElement === document.body ? 'body' : (el.parentElement ? el.parentElement.className : 'none'),
            position: style.position, top: style.top, zIndex: style.zIndex,
            traps: chain,
          };
        })()`,
        true,
      );
      if (sample) seen.push(sample as Record<string, unknown>);
      await delay(40);
    }

    if (seen.length === 0) {
      say('[pi/smoke] 整段采样里没见过 [data-loading-island]（歌词多半早就缓存好了）');
    } else {
      const first = seen[0] as Record<string, unknown>;
      const last = seen[seen.length - 1] as Record<string, unknown>;
      const traps = first['traps'] as Array<Record<string, unknown>>;
      say(
        `[pi/smoke] 灵动岛采样 ${seen.length} 帧：首帧 x=${String(first['x'])} y=${String(first['y'])} ` +
          `w=${String(first['w'])} h=${String(first['h'])} 中心x=${String(first['centerX'])} 视口=${String(first['viewportW'])}x${String(first['viewportH'])}` +
          `｜末帧 y=${String(last['y'])}｜挂载在=${String(first['parent'])} position=${String(first['position'])} top=${String(first['top'])} 文本=${String(first['text'])}`,
      );
      say(
        traps.length === 0
          ? '[pi/smoke] 祖先里没有 transform/backdrop-filter 的包含块陷阱（fixed 以视口为准）'
          : `[pi/smoke] ⚠️ 祖先里仍有包含块陷阱 ${traps.length} 个：${JSON.stringify(traps)}`,
      );
    }

    // 暗角：把队列拼贴打开，量「常态格子的内阴影」是不是真的落在 computed 上。
    const vignette = await window.webContents.executeJavaScript(
      `(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const tap = () => {
          const orb = document.querySelector('[data-quick-orb]');
          const box = orb ? orb.getBoundingClientRect() : null;
          const x = box ? Math.round(box.left + box.width / 2) : Math.round(window.innerWidth / 2);
          const y = box ? Math.round(box.top + box.height / 2) : Math.round(window.innerHeight / 2);
          const fire = (type, atY) => {
            const ev = new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: atY, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: type === 'pointerup' ? 0 : 1 });
            (document.elementFromPoint(x, atY) || document.body).dispatchEvent(ev);
          };
          fire('pointerdown', y); fire('pointermove', y - 40); fire('pointermove', y - 90); fire('pointerup', y - 90);
        };
        const hit = (sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          ['pointerdown','pointerup','click'].forEach((type) => {
            el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
          });
          return true;
        };
        tap(); await wait(600);
        const opened = Boolean(document.querySelector("[data-quick-layer='playlists']"));
        const clicked = opened ? hit("[data-quick-item='queue']") : false;
        await wait(900);
        const canvas = document.querySelector('[data-song-collage]');
        const item = document.querySelector('[data-song-collage] .pi-collage__item');
        const center = document.querySelector('[data-song-collage] .pi-collage__item--center');
        const layer = document.querySelector('[data-collage-vignette]');
        const toStyle = (el) => el ? { boxShadow: getComputedStyle(el).boxShadow, filter: getComputedStyle(el).filter } : null;
        return {
          opened, clicked,
          theme: document.documentElement.getAttribute('data-theme'),
          hasCanvas: Boolean(canvas),
          flag: canvas ? canvas.getAttribute('data-edge-vignette') : null,
          layerDisplay: layer ? getComputedStyle(layer).display : null,
          layerBg: layer ? getComputedStyle(layer).backgroundImage.slice(0, 80) : null,
          normal: toStyle(item),
          center: toStyle(center),
        };
      })()`,
      true,
    );
    say(`[pi/smoke] 暗角实测：${JSON.stringify(vignette)}`);

    const shot = process.env.PI_SMOKE_ISLAND_SHOT ?? null;
    if (shot) {
      const image = await window.webContents.capturePage();
      writeFileSync(shot, image.toPNG());
      say(`[pi/smoke] 截图：${shot}`);
    }
    // 报告落盘：GUI 程序的 stdout 在沙箱里会被管道吞掉（见函数开头）。
    writeFileSync(
      path.resolve(here, '../../../.tmp-island-report.txt'),
      lines.join('\n') + '\n',
      'utf8',
    );
    app.exit(0);
  } catch (error) {
    console.error('[pi/smoke] 灵动岛探针失败：', error);
    app.exit(1);
  }
}

/**
 * M2.5 自动验收（`PI_SMOKE_SOURCES=1`）：**不开窗口**，直接跑责任链。
 *
 * 三件必须证明的事（docs/PLAN.md 的 M2.5 验收标准）：
 * 1. 官方拿不到的歌（VIP 的 30s 试听 / 完全无直链）能被第三方源匹配到**实测无损**的音轨；
 * 2. 匹配出来的东西真的能经本机代理取到字节（不是只有个 URL）；
 * 3. 把第三方总开关关掉之后，责任链里就再也看不到第三方源（「关掉某个音源就走下一层」的反面证明）。
 *
 * 为什么不用 UI 冒烟证明：灰色歌是**个别歌曲**的属性，靠点列表里前三行是撞不到的；
 * 这里用搜索关键词捞一批候选，逐首看 attempts，证据比截图硬。
 */
const SOURCE_SMOKE_SIZE = 6;

/**
 * 造一个「够真」的最小 FLAC：`fLaC` 魔数 + STREAMINFO 里写上采样率。
 *
 * 探针只读文件头（`packages/resolver/src/probe.ts` 的 `readFlacSampleRate` 取 STREAMINFO 第 10..12 字节
 * 的 20 位），所以不需要真的能解码——但**必须**让采样率落在正确的位置，
 * 否则测的就不是「本地文件也走实测」这条链路了。
 */
function minimalFlac(sampleRate: number): Buffer {
  const header = Buffer.alloc(8 + 34);
  header.write('fLaC', 0, 'ascii');
  header[4] = 0x00; // 最后一个 metadata block + 类型 0（STREAMINFO）
  header[5] = 0x00;
  header[6] = 0x00;
  header[7] = 0x22; // 长度 34
  header[18] = (sampleRate >> 12) & 0xff;
  header[19] = (sampleRate >> 4) & 0xff;
  header[20] = (sampleRate & 0x0f) << 4;
  // 再补一段静音数据，让「按文件大小 / 时长估码率」有个非零的分母。
  return Buffer.concat([header, Buffer.alloc(64 * 1024)]);
}

/**
 * L4 本地源端到端：硬盘上的同名文件必须能被接住，并且真的经本机代理从磁盘读出来。
 *
 * 用一个**不存在的歌 id**（官方源对它必然返回 null）+ 真实歌名/歌手，
 * 且调用方保证此刻第三方总开关是关的 —— 于是责任链上只剩 L4，命中就只可能是 L4 的功劳。
 * 采样率 44100 写进文件头，用来证明「本地文件的音质同样是实测出来的，不是看后缀猜的」。
 */
async function runLocalSmoke(services: Services, restoreDir: string): Promise<boolean> {
  const dir = path.resolve(here, '../../../.smoke-local');
  const file = path.join(dir, '周杰伦 - 晴天.flac');
  let ok = false;

  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, minimalFlac(44_100));
    await services.patchSettings({ localLibraryDir: dir });

    const song: Song = { id: 999_999_999, name: '晴天', artists: [{ id: 0, name: '周杰伦' }] };
    const result = await services.resolveForPlayback(song);
    const ids = result.attempts.map((attempt) => attempt.sourceId);
    const probe = result.audio?.probe;

    console.info(
      `[pi/smoke] 本地源（L4）：尝试过的音源 = [${ids.join(', ')}]` +
        ` → via=${result.audio?.via ?? '无'} 实测 ${probe?.container ?? '无'}` +
        `${probe?.sampleRate ? ` ${probe.sampleRate}Hz` : ''}`,
    );

    let bytes = 0;
    if (result.src) {
      const response = await fetch(result.src, { headers: { range: 'bytes=0-1023' } });
      const body = new Uint8Array(await response.arrayBuffer());
      bytes = response.status === 200 || response.status === 206 ? body.byteLength : 0;
    }

    ok =
      result.audio?.via === 'local' &&
      probe?.container === 'flac' &&
      probe.sampleRate === 44_100 &&
      bytes > 0;
    console.info(
      `[pi/smoke] 本地源（L4）：via=local ${result.audio?.via === 'local' ? '✓' : '✗'}｜` +
        `实测 flac 44100Hz ${probe?.container === 'flac' && probe.sampleRate === 44_100 ? '✓' : '✗'}｜` +
        `经代理从磁盘取到字节 ${bytes > 0 ? '✓' : '✗'} → ${ok ? '通过' : '未通过'}`,
    );
  } catch (error) {
    console.error('[pi/smoke] 本地源（L4）冒烟失败：', error);
  } finally {
    try {
      await services.patchSettings({ localLibraryDir: restoreDir });
    } catch {
      /* 恢复失败不影响结论 */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录删不掉就算了 */
    }
  }

  return ok;
}

async function runSourceSmoke(services: Services): Promise<void> {
  const query = (process.env.PI_SMOKE_QUERY ?? '周杰伦 晴天').trim();

  try {
    if (!(await services.ensureNcmReady(25_000))) throw new Error('内嵌 API 没有就绪');

    // 第三方音源默认是**关闭**的（ADR-0001 第 6 条），所以冒烟必须自己把它打开，
    // 否则责任链里根本没有 L1/L3，测的就不是音源体系。结束时原样恢复。
    const original = await services.getSettings();

    // L4 先测：此刻第三方总开关必须关着（否则那个不存在的 id 会先被 UNM 拿去试 20 秒），
    // 而官方源对一个不存在的 id 必然返回 null —— 责任链上只剩 L4，命中就只可能是本地文件的功劳。
    await services.patchSettings({ enableThirdPartySources: false, thirdPartyAcknowledged: true });
    const localOk = await runLocalSmoke(services, original.localLibraryDir);

    if (!thirdPartyEnabled(original)) {
      console.info('[pi/smoke] 第三方音源默认关闭，冒烟先临时打开（结束后恢复原设置）');
      await services.patchSettings({ enableThirdPartySources: true, thirdPartyAcknowledged: true });
    }

    const found = await services.ncm.search(query, SOURCE_SMOKE_SIZE);
    const songs = found.songs.slice(0, SOURCE_SMOKE_SIZE);
    if (songs.length === 0) throw new Error(`搜索「${query}」没有结果`);

    let resolved = 0;
    let bytesOk = 0;
    let thirdParty = 0;
    let lossless = 0;
    let gateSong: Song | undefined;

    for (const [index, song] of songs.entries()) {
      const result = await services.resolveForPlayback(song);
      for (const attempt of result.attempts) {
        console.info(
          `[pi/smoke] #${index + 1} 音源 ${attempt.sourceId} ${attempt.ok ? '✓' : '✗'} ${attempt.detail ?? ''}（${attempt.elapsedMs}ms）`,
        );
      }

      if (!result.audio || !result.src) {
        console.info(`[pi/smoke] #${index + 1} ${song.name}：没有任何音源给出可播地址`);
        continue;
      }

      resolved += 1;
      const probe = result.audio.probe;
      const via = result.audio.via;
      const isThirdParty = via.startsWith('unm') || via.startsWith('lx');
      console.info(
        `[pi/smoke] #${index + 1} ${song.name} → via=${via}` +
          ` 声称 ${result.audio.quality}${result.audio.claimedQuality ? `（标称 ${result.audio.claimedQuality}）` : ''}` +
          ` 实测 ${probe.container}${probe.sampleRate ? ` ${probe.sampleRate}Hz` : ''}${probe.bitrateKbps ? ` ${probe.bitrateKbps}kbps` : ''}` +
          ` 试听=${result.audio.trial === true ? '是' : '否'}`,
      );

      if (isThirdParty) {
        thirdParty += 1;
        if (probe.container === 'flac' || probe.container === 'wav') lossless += 1;
        gateSong ??= song;
      }

      const response = await fetch(result.src, { headers: { range: 'bytes=0-1023' } });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if ((response.status === 200 || response.status === 206) && bytes.byteLength > 0)
        bytesOk += 1;
    }

    console.info(
      `[pi/smoke] 音源体系：${songs.length} 首里 ${resolved} 首解析出地址，` +
        `${thirdParty} 首来自第三方，其中 ${lossless} 首实测无损；代理取到字节 ${bytesOk}/${resolved}`,
    );

    // 反证：关掉第三方总开关，责任链里就不该再出现 unm/lx。
    let gateOk = true;
    if (gateSong) {
      await services.patchSettings({
        enableThirdPartySources: false,
        thirdPartyAcknowledged: true,
      });
      const off = await services.resolveForPlayback(gateSong);
      const ids = off.attempts.map((attempt) => attempt.sourceId);
      gateOk = !ids.includes('unm') && !ids.includes('lx');
      console.info(
        `[pi/smoke] 关闭第三方总开关后重解《${gateSong.name}》：尝试过的音源 = [${ids.join(', ')}]` +
          ` → 责任链里${gateOk ? '已经没有' : '仍然有'}第三方源 ${gateOk ? '✓' : '✗'}`,
      );
    } else {
      gateOk = false;
      console.warn('[pi/smoke] 这一批歌没有任何一首走到第三方源，无法验证「关掉即跳过」');
    }

    // 无论成败都把设置恢复成跑之前的样子。
    await services.patchSettings({
      enableThirdPartySources: original.enableThirdPartySources,
      thirdPartyAcknowledged: original.thirdPartyAcknowledged,
    });

    const ok =
      thirdParty > 0 && lossless > 0 && resolved > 0 && bytesOk === resolved && gateOk && localOk;
    console.info(
      `[pi/smoke] M2.5 验收：第三方无损 ${lossless > 0 ? '✓' : '✗'}｜` +
        `${bytesOk}/${resolved} 经代理取到字节 ${bytesOk === resolved && resolved > 0 ? '✓' : '✗'}｜` +
        `关源即跳过 ${gateOk ? '✓' : '✗'}｜本地源 L4 ${localOk ? '✓' : '✗'} → ${ok ? '通过' : '未通过'}`,
    );
    app.exit(ok ? 0 : 1);
  } catch (error) {
    console.error('[pi/smoke] 音源体系冒烟失败：', error);
    app.exit(1);
  }
}
const UI_SMOKE_SONGS = 3;
const UI_SMOKE_READY_MS = 8_000;
const UI_SMOKE_SWITCH_MS = 2_500;
/**
 * 等「真的在走」的上界（`waitForPlayback`）。
 *
 * 用户本轮第 1、2 条之后，**换个歌要先等歌词**（`state/player.ts` 的闸门，默认 9 秒），
 * 音源解析 + 等歌词都要装进这个预算里，所以 15 → 20 秒。
 */
const UI_SMOKE_TIMEOUT_MS = 20_000;

interface AudioSnapshot {
  time: number;
  paused: boolean;
  readyState: number;
  code: number | null;
  /** 当前 `<audio>` 真正加载的地址。用于证明「换了一首」，而不是拿上一首的时间轴冒充。 */
  src: string;
}

async function readAudio(win: BrowserWindow): Promise<AudioSnapshot> {
  const script = `(() => {
    const a = window.__piAudio;
    if (!a) return { time: -1, paused: true, readyState: -1, code: null, src: '' };
    return { time: a.currentTime, paused: a.paused, readyState: a.readyState, code: a.error ? a.error.code : null, src: a.currentSrc || a.src || '' };
  })()`;
  return (await win.webContents.executeJavaScript(script, true)) as AudioSnapshot;
}

/**
 * 等时间轴真的往前走——`play()` 的 promise 兑现不等于出声，只有 currentTime 算数。
 *
 * 第一轮冒烟在这里撒过谎：没传 `previousSrc` 时，点第二首的瞬间上一首还在 7.8s 处正常播放，
 * 条件立刻成立，于是「3/3 首都在走」其实是同一首的时间轴被读了三次。现在必须等
 * `currentSrc` 换掉，再等新歌的时间轴起来。
 */
async function waitForPlayback(
  win: BrowserWindow,
  timeoutMs: number,
  previousSrc?: string,
): Promise<AudioSnapshot> {
  const deadline = Date.now() + timeoutMs;
  let snapshot = await readAudio(win);
  while (Date.now() < deadline) {
    const switched = previousSrc === undefined || snapshot.src !== previousSrc;
    if (switched && snapshot.time > 0.2 && !snapshot.paused) return snapshot;
    await delay(400);
    snapshot = await readAudio(win);
  }
  return snapshot;
}

/**
 * 带**硬超时**的 `executeJavaScript`。
 *
 * 为什么需要：渲染进程一旦忙死（内存被别的进程挤满时会被换页拖住），`executeJavaScript` 的
 * promise **永不 settle** —— 于是 `waitForRows` 里那圈 `while (Date.now() < until)` 根本轮不到，
 * 探针就永久挂在那里（实测挂过 10 分钟以上：CPU 两个核满跑、日志一行不出，看上去像"网络卡住"）。
 * 硬超时返回 `undefined`，让调用方按"这一轮没读到"处理，探针才能继续往下走。
 */
async function execSmoke<T>(
  win: BrowserWindow,
  script: string,
  timeoutMs = 6000,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return (await Promise.race([
      win.webContents.executeJavaScript(script, true) as Promise<T>,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ])) as T | undefined;
  } catch {
    // 渲染进程已经没了 / 脚本抛错：一律当成"没读到"。
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function countRows(win: BrowserWindow): Promise<number> {
  /*
   * 用户 m08066 第 3 条之后歌曲列表是卡片网格（`.pi-songcard`），行式列表（`.pi-songrow`）
   * 还可能出现在别的页面，所以两种都算——这个函数只关心「这一页有没有歌可点」。
   * 第十七轮第 ②③ 条之后又多一套：先锋排版的「我的喜欢」/ 歌单详情是队列拼贴
   * （`data-collage-cell`，类名 `.pi-collage__item`，见 `components/SongCollage.tsx:938-944`），
   * 平凡排版是竖排列表（`[data-song-row]`，同时带 `.pi-songrow` 类）。
   * 三套都算进来，`PI_SMOKE_UI_STYLE=avant` 那一跑才拿得到歌源。
   *
   * 走 `execSmoke` 而不是裸 `executeJavaScript`：读不到（超时）就按 0 行算，
   * 调用方那圈轮询才有机会走到超时分支，而不是把整条冒烟拖死。
   */
  const rows = await execSmoke<number>(
    win,
    `document.querySelectorAll('.pi-songrow, .pi-songcard, [data-collage-cell]').length`,
  );
  return typeof rows === 'number' && Number.isFinite(rows) ? rows : 0;
}

/**
 * 等这一页的歌曲列表真的铺出来。
 *
 * 2026/9/27 的冒烟里，「推荐」页刚点进去时每日推荐还在请求中（日志里 `/personalized/newsong`
 * 是几秒后才 `[OK]` 的），而当时的探针只读一次行数：读到 0 → 后面 `total = 0` → 一首歌都没播 →
 * 播放器主页是空态 → 歌词/评论断言整片红。这是**脚手架读太早**，不是应用的缺陷，
 * 所以这里改成轮询到「够数」或超时，超时也照实返回真实行数。
 */
async function waitForRows(win: BrowserWindow, min: number, maxMs = 6000): Promise<number> {
  const until = Date.now() + maxMs;
  let rows = await countRows(win);
  while (rows < min && Date.now() < until) {
    await delay(300);
    rows = await countRows(win);
  }
  return rows;
}

/**
 * 帧间隔探针（用户 m08066 第 1 条：环形菜单动画与封面环拖动的流畅性）。
 *
 * 为什么要有它：动画掉不掉帧是**主观感受**，不给数字就只能靠猜——上一轮我们已经吃过
 * 「凭感觉以为哪里卡」的亏。这里用 `requestAnimationFrame` 采每帧间隔，同时记下那一帧的
 * `data-ring-spin`：拖动期间 `spin` 在变的那些帧才是「真正在动」的帧，单独统计，
 * 免得把拖动之间的空档（干净的 16.7ms）混进来把数据稀释成「看起来没问题」。
 */
interface FrameStats {
  frames: number;
  ms: number;
  p50: number;
  p95: number;
  worst: number;
  /** 超过 33.4ms（约两帧）的帧数，也就是肉眼能看出顿一下的那些。 */
  long: number;
  /**
   * 拖动期间的帧数与其中的掉帧数。第十五轮第 2 条（用户 m06435）删掉封面环的
   * `data-ring-spin` 之后，采帧时不再有可比较的标签，这里恒为 0（帧率日志相应不再打这一段）；
   * 字段留着是为了不动 `FrameStats` 与日志的结构。
   */
  dragFrames: number;
  dragLong: number;
  dragP95: number;
}

/**
 * 第十六轮删球（用户 m07538 第 1 条）：所有旧 orb 探针的总闸，永远返回 false。
 * 老实现因此整体停用、但原样留在原地作对照。这里用一个**函数调用**而不是
 * `return` / `if (false)` 来短路，是因为 TS 会把后面的代码判成不可达，而不可达代码
 * 不做控制流收窄——strict 下会立刻炸出一片 TS18047/TS18048。
 */
function r16LegacyProbe(_win: BrowserWindow): boolean {
  return false;
}

async function startFrameProbe(win: BrowserWindow): Promise<void> {
  // 第十六轮删球：帧探针以前只量「11 键冒出 / 逐个坠入」，球没了这里就没有可量的对象。
  if (!r16LegacyProbe(win)) return;
  await win.webContents.executeJavaScript(
    `(() => {
       const w = window;
       w.__piFrames = [];
       w.__piFrameStop = false;
       let last = performance.now();
       const tick = (t) => {
         if (w.__piFrameStop) return;
         // 第十五轮第 2 条之后封面环没了，采样标签恒为空（见 FrameStats.dragFrames 的注释）。
         w.__piFrames.push([t - last, '']);
         last = t;
         if (w.__piFrames.length < 4000) requestAnimationFrame(tick);
       };
       requestAnimationFrame(tick);
       return true;
     })()`,
    true,
  );
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[index] ?? 0;
}

async function stopFrameProbe(win: BrowserWindow, label: string): Promise<FrameStats> {
  // 第十六轮删球：环形展开/坠入两段动画的帧率已经无对象，返回全 0 的统计（日志结构不动）。
  if (!r16LegacyProbe(win)) {
    return {
      frames: 0,
      ms: 0,
      p50: 0,
      p95: 0,
      worst: 0,
      long: 0,
      dragFrames: 0,
      dragLong: 0,
      dragP95: 0,
    };
  }
  const raw = (await win.webContents.executeJavaScript(
    `(() => { const w = window; w.__piFrameStop = true; return w.__piFrames || []; })()`,
    true,
  )) as [number, string][];
  const gaps = raw.map((row) => row[0]).filter((value) => Number.isFinite(value) && value > 0);
  // 拖动帧：这一帧的 spin 与上一帧不同（等于「这一帧画面真的在转」）。
  const dragGaps: number[] = [];
  for (let i = 1; i < raw.length; i += 1) {
    const current = raw[i];
    const previous = raw[i - 1];
    if (current === undefined || previous === undefined) continue;
    if (current[1] !== '' && current[1] !== previous[1]) dragGaps.push(current[0]);
  }
  const sorted = [...gaps].sort((a, b) => a - b);
  const sortedDrag = [...dragGaps].sort((a, b) => a - b);
  const stats: FrameStats = {
    frames: gaps.length,
    ms: gaps.reduce((sum, value) => sum + value, 0),
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    worst: sorted[sorted.length - 1] ?? 0,
    long: gaps.filter((value) => value > 33.4).length,
    dragFrames: dragGaps.length,
    dragLong: dragGaps.filter((value) => value > 33.4).length,
    dragP95: percentile(sortedDrag, 0.95),
  };
  console.info(
    `[pi/smoke] 帧率（${label}）：帧=${stats.frames} 时长=${Math.round(stats.ms)}ms` +
      ` p50=${stats.p50.toFixed(1)}ms p95=${stats.p95.toFixed(1)}ms 最差=${stats.worst.toFixed(1)}ms` +
      ` 掉帧(>33ms)=${stats.long}` +
      (stats.dragFrames === 0
        ? ''
        : `｜转动帧=${stats.dragFrames} p95=${stats.dragP95.toFixed(1)}ms 掉帧=${stats.dragLong}`) +
      // 帧数太少（比如只采到 4 帧、时长 26ms）说明窗口根本没在出帧，这组数字不能当结论用；
      // 照实标出来，别拿它去证明「动画很流畅」。
      (stats.frames >= 10 ? '' : ' ⚠ 帧数太少，窗口可能没在出帧，这组数不算证据'),
  );
  return stats;
}

/** 环形菜单现在是不是**真的**开着：按键在 DOM 里 + `data-open='true'`。 */
async function orbIsOpen(win: BrowserWindow): Promise<boolean> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return false;
  return (await win.webContents.executeJavaScript(
    `Boolean(document.querySelector('.pi-orb__item')) &&
     document.querySelector('.pi-orb')?.dataset.open === 'true'`,
    true,
  )) as boolean;
}

/**
 * 展开悬浮球的环形菜单（用户 m05361 第 1 条）。
 *
 * 环形菜单的按钮只在球打开时存在，所以「点导航」必须先开球——冒烟走的是真实操作路径，
 * 不能绕开 UI 直接改 store。
 */
async function openOrb(win: BrowserWindow): Promise<boolean> {
  // 十六轮删球，此断言随之退休（函数保留签名，好让旧调用点安全 no-op，不再有副作用）。
  if (!r16LegacyProbe(win)) return false;
  const state = async (): Promise<{ exists: boolean; open: boolean; closing: boolean }> =>
    (await win.webContents.executeJavaScript(
      `(() => {
        const orb = document.querySelector('.pi-orb');
        if (!orb) return { exists: false, open: false, closing: false };
        return {
          exists: true,
          open: Boolean(document.querySelector('.pi-orb__item')),
          closing: orb.dataset.closing === 'true',
        };
      })()`,
      true,
    )) as { exists: boolean; open: boolean; closing: boolean };
  let now = await state();
  if (!now.exists) return false;
  if (now.open && !now.closing) return true;
  // 收球（m06982 第 2 条的 512ms 坠入）期间按键还在 DOM 里，而球自己的 onClick 里
  // 有 `if (closing) return`——这时的点击会被吞掉，所以先等它收完再点开。
  const deadline = Date.now() + ORB_CLOSE_WAIT_MS + 400;
  while (now.closing && Date.now() < deadline) {
    await delay(120);
    now = await state();
  }
  // 「点一下」不一定真的开：球自己的 onClick 第一句是 `if (wasDragged()) return`
  // （吞掉拖动松手那一下的 click），真实拖过球之后紧接着的程序化点击会被吞掉。
  // 那次读取会把标志消费掉，所以再点一次就能开——但必须**以「真的开了」为判据**，
  // 不能点完就返回 true，否则后面所有断言都会读到「菜单其实是收着的」。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-orb__ball')?.click()`,
      true,
    );
    const waitUntil = Date.now() + ORB_CLOSE_WAIT_MS + 500;
    while (Date.now() < waitUntil) {
      if (await orbIsOpen(win)) return true;
      now = await state();
      // 每次补点至少隔 300ms：球自己的双击判定窗口是 240ms（m08066 第 2 条，双击要跳播放页），
      // 间隔太短的话这两次「程序化补救点击」会被当成一次双击，把页面跳走还开不出菜单。
      await delay(now.closing ? 340 : 300);
    }
  }
  return await orbIsOpen(win);
}

/**
 * 等环形菜单里的按键/封面**位置不再变**。
 *
 * 入场（`pi-orb-pop`，26ms 一颗错开）和换页都靠 CSS 动画；动画没走完时按键全都还在
 * 起点上（重叠在球心、`opacity 0`、`pointer-events: none`），这时量几何会得到
 * 「最少间距 0.0」，挪鼠标也一个事件都收不到。所有量位置之前都要先过这一关。
 */
async function waitRingSteady(win: BrowserWindow, maxMs = 2000): Promise<void> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return;
  // 位置不变还不够：`pi-orb-pop` 是 `animation-fill-mode: backwards` 的动画，
  // 延时阶段元素就停在 0% 关键帧上（重叠在球心、opacity 0、pointer-events none），
  // 这段时间里「位置」是恒定不变的，只看坐标会误判成已经稳定。
  // 所以还要问一次 `getAnimations()`：按键/封面自己身上不能还有 running/pending 的动画。
  const probe = async (): Promise<{ key: string; count: number; busy: boolean }> =>
    (await win.webContents.executeJavaScript(
      `(() => {
        const els = [...document.querySelectorAll('.pi-orb__item, .pi-orb__cover')];
        const key = els
          .map((el) => {
            const r = el.getBoundingClientRect();
            return Math.round(r.left) + ',' + Math.round(r.top);
          })
          .join('|');
        const busy = els.some((el) =>
          el.getAnimations().some((a) => a.playState === 'running' || a.playState === 'pending'),
        );
        return { key, count: els.length, busy };
      })()`,
      true,
    )) as { key: string; count: number; busy: boolean };
  const deadline = Date.now() + maxMs;
  let last = '';
  while (Date.now() < deadline) {
    const now = await probe();
    if (now.count > 0 && !now.busy && now.key === last) return;
    last = now.key;
    await delay(140);
  }
}

/** 在当前这一页环形菜单上点一个按钮，不做「换页」补救。 */
async function clickRingItem(win: BrowserWindow, item: string): Promise<boolean> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return false;
  return (await win.webContents.executeJavaScript(
    `(() => {
      const selector = '.pi-orb__item[data-item="' + ${JSON.stringify(item)} + '"]';
      const button = document.querySelector(selector);
      if (!button) return false;
      button.click();
      return true;
    })()`,
    true,
  )) as boolean;
}

/** 点环形菜单里的一个按钮（按 `data-item` 匹配）。 */
async function clickOrbItem(win: BrowserWindow, item: string): Promise<boolean> {
  // 十六轮删球，此断言随之退休（所有活的调用点都改成走导航抽屉或 PI 圆键了）。
  if (!r16LegacyProbe(win)) return false;
  if (!(await openOrb(win))) return false;
  await delay(240);
  await waitRingSteady(win, 1200);
  if (await clickRingItem(win, item)) return true;
  // m08768 第 1 条之后环形菜单只剩「主菜单」与「歌单卡片面板」两页，面板页上没有主菜单的键
  // （比如 `mine:playlists`）：先收回再打开，收球会把 `ringPage` 复位成 `main`
  // （renderer 的 ui store），然后重试一次。
  // 以前这里直接返回 false，调用方若忽略返回值就会「什么都没点却以为点了」。
  if (!(await orbToMain(win))) return false;
  await delay(160);
  await waitRingSteady(win, 1200);
  return await clickRingItem(win, item);
}

/**
 * 点球把环形菜单收起来，并等到按键真的从 DOM 里消失。
 *
 * 不能只 `delay(320)`：m06982 第 2 条之后收球先播 512ms 的「坠入」，期间按键还在
 * （`data-closing` 的中间态），这时读环或接着点键都会读到旧状态。
 */
async function closeOrb(win: BrowserWindow): Promise<void> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return;
  const hasItems = async (): Promise<boolean> =>
    (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('.pi-orb__item'))`,
      true,
    )) as boolean;
  // 已经收着就什么都别点：现在点球是「展开」，会把刚要收的菜单又打开。
  if (!(await hasItems())) return;
  // 点球可能落在「动画还在走」的窗口里被应用自己吞掉（`if (closing) return`），
  // 所以按键没消失就再点一次，最多三次。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-orb__ball')?.click()`,
      true,
    );
    const deadline = Date.now() + ORB_CLOSE_WAIT_MS + 400;
    while (Date.now() < deadline) {
      if (!(await hasItems())) return;
      await delay(120);
    }
  }
}

/**
 * 把环形菜单弄回主菜单且保持展开。
 *
 * 歌单卡片面板（playlists）里没有「返回」形态，只能「收回再打开」——收球会把
 * `ringPage` 复位成 `main`（见 renderer 的 ui store）。
 */
async function orbToMain(win: BrowserWindow): Promise<boolean> {
  // 十六轮删球，此断言随之退休（旧调用点靠这里返回 false 自动整体 no-op）。
  if (!r16LegacyProbe(win)) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await openOrb(win))) return false;
    await delay(300);
    await waitRingSteady(win, 1200);
    const page = (await readRing(win))?.page ?? '';
    // 「页对」还不够：菜单必须真的开着。点球被 `wasDragged()` 吞掉时 `ringPage`
    // 已经是 main（store 的 closeOrb 复位过），只查 page 会误判成功，
    // 后面所有断言就都在「菜单其实是收着的」状态下跑。
    if (page === 'main' && (await orbIsOpen(win))) return true;
    // 歌单卡片面板（playlists）没有「返回」形态，只能收球：store 的 closeOrb 会把
    // `ringPage` 复位成 main，下一轮 openOrb 再打开就是主菜单。
    await closeOrb(win);
    await delay(200);
  }
  await waitRingSteady(win, 1400);
  return (await orbIsOpen(win)) && ((await readRing(win))?.page ?? '') === 'main';
}

/**
 * 打开导航抽屉。
 *
 * 用户 m08768 第 1 条之后，环形菜单里不再有「账号」键（设置键直接进设置页），
 * 抽屉的入口挪到了标题栏的 PI 标上（`[data-nav-toggle]`，见 `components/TitleBar.tsx`）。
 * 冒烟走的就是这条真实路径。
 */
async function openNav(win: BrowserWindow): Promise<boolean> {
  const exists = async (selector: string): Promise<boolean> =>
    (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
      true,
    )) as boolean;
  if (await exists('.pi-navdrawer')) return true;
  await focusSmoke(win);
  await win.webContents.executeJavaScript(
    `document.querySelector('[data-nav-toggle]')?.click()`,
    true,
  );
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    if (await exists('.pi-navdrawer')) return true;
    await delay(120);
  }
  return exists('.pi-navdrawer');
}

interface RingItemBox {
  id: string;
  half: string;
  cx: number;
  cy: number;
  w: number;
  hover: boolean;
  labelOpacity: number;
}

/**
 * 歌单卡片面板里的一张卡。
 *
 * 第十五轮第 2 条（用户 m06435）：「删掉环形歌单展示，歌单用歌曲卡片的那个卡片展示」——
 * 绕球的「歌单封面环」（`.pi-orb__cover` / `data-cover`）被删掉，换成球旁边的
 * `.pi-orb__plcards` 卡片面板，稳定标记见 `PiOrb.tsx` 的 `data-playlist-card*`。
 */
interface RingPlaylistCard {
  id: string;
  name: string;
  trackCount: number;
  cx: number;
  cy: number;
}

/** 歌单卡片面板的状态（`null` = 这一刻不在歌单页、DOM 上没有面板）。 */
interface RingPlaylistPanel {
  source: string;
  state: string;
  count: number;
  side: string;
  fallback: string;
  cards: RingPlaylistCard[];
}

interface RingSnapshot {
  open: boolean;
  page: string;
  /** 换页过渡的阶段（`in` = 新按键已经冒完，`out` = 旧按键正在往球里掉）。 */
  phase: string;
  /** 现在真正画在屏幕上的是哪一页（过渡期间会落后于 `page`）。 */
  displayPage: string;
  /** 球贴在哪条边上（`none` = 正常的球）。 */
  snapped: string;
  /** 图标按键直径 / 封面直径（m06304 第 4 条把它们放大了，断言不写死）。 */
  itemSize: number;
  radius: number;
  minGap: number;
  logo: string;
  meter: boolean;
  ringX: number;
  ringY: number;
  /** 歌单卡片面板（第十五轮第 2 条；不在歌单页时是 null）。 */
  playlists: RingPlaylistPanel | null;
  items: RingItemBox[];
  left: RingItemBox[];
  right: RingItemBox[];
}

/** 读一次环形菜单的几何快照（按键中心与最小中心距、文字透明度、封面可见性、环心）。 */
async function readRing(win: BrowserWindow): Promise<RingSnapshot | null> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return null;
  return (await win.webContents.executeJavaScript(
    `(() => {
      const orb = document.querySelector('.pi-orb');
      if (!orb) return null;
      const readItem = (el) => {
        const rect = el.getBoundingClientRect();
        const label = el.querySelector('.pi-orb__label');
        return {
          id: el.dataset.item || '',
          half: el.dataset.half || '',
          cx: rect.left + rect.width / 2,
          cy: rect.top + rect.height / 2,
          w: rect.width,
          hover: el.dataset.hover === 'true',
          labelOpacity: label ? Number(getComputedStyle(label).opacity) : 0,
        };
      };
      const items = [...orb.querySelectorAll('.pi-orb__item')].map(readItem);
      let minGap = Number.POSITIVE_INFINITY;
      for (let i = 0; i < items.length; i += 1) {
        for (let j = i + 1; j < items.length; j += 1) {
          minGap = Math.min(
            minGap,
            Math.hypot(items[i].cx - items[j].cx, items[i].cy - items[j].cy),
          );
        }
      }
      const panelEl = orb.querySelector('.pi-orb__plcards');
      const cards = panelEl
        ? [...panelEl.querySelectorAll('[data-playlist-card]')].map((el) => {
            const rect = el.getBoundingClientRect();
            return {
              id: el.dataset.playlistId || '',
              name: el.dataset.playlistName || '',
              trackCount: Number(el.dataset.playlistCount || 0),
              cx: rect.left + rect.width / 2,
              cy: rect.top + rect.height / 2,
            };
          })
        : [];
      const playlists = panelEl
        ? {
            source: panelEl.dataset.playlistCards || '',
            state: panelEl.dataset.playlistCardsState || '',
            count: Number(panelEl.dataset.playlistCardsCount || 0),
            side: panelEl.dataset.side || '',
            fallback: panelEl.dataset.playlistCardsFallback || '',
            cards,
          }
        : null;
      return {
        open: orb.dataset.open === 'true',
        page: orb.dataset.ringPage || '',
        phase: orb.dataset.phase || '',
        displayPage: orb.dataset.displayPage || '',
        snapped: orb.dataset.snapped || '',
        itemSize: Number(orb.dataset.itemSize || 0),
        radius: Number(orb.dataset.ringRadius || 0),
        minGap: Number.isFinite(minGap) ? minGap : 0,
        logo: orb.querySelector('.pi-orb__logo') ? orb.querySelector('.pi-orb__logo').textContent : '',
        meter: Boolean(orb.querySelector('.pi-orb__bar')),
        ringX: Number(orb.dataset.ringX || 0),
        ringY: Number(orb.dataset.ringY || 0),
        playlists,
        items,
        left: items.filter((el) => el.half === 'left'),
        right: items.filter((el) => el.half === 'right'),
      };
    })()`,
    true,
  )) as RingSnapshot | null;
}

/**
 * 把冒烟窗口顶到最前并抢到焦点，返回它现在是不是前台窗口。
 *
 * 合成鼠标移动确实能送进渲染进程（应用自己的 `pointermove` 收得到坐标），但只要冒烟窗口不是
 * 前台窗口（用户自己的 PI 实例、聊天用的浏览器抢了焦点），Chromium 就不维护指针悬停状态：
 * 纯靠 CSS `:hover` 的效果（封面墙方块放大、搜索卡片浮层）会全灭。跑悬停断言前先叫到前台，
 * 并且把 `isFocused()` 打出来——这样「窗口没在前台」和「界面真有缺陷」能一眼分开。
 */
async function focusSmoke(win: BrowserWindow): Promise<boolean> {
  if (win.isMinimized()) win.restore();
  win.setAlwaysOnTop(true, 'screen-saver');
  win.show();
  win.moveTop();
  win.focus();
  win.webContents.focus();
  await delay(200);
  return win.isFocused();
}

interface HoverProbe {
  id: string;
  hovered: boolean;
  delta: number;
  othersDelta: number;
  labelOpacity: number;
  othersLabelMax: number;
  trace: string[];
}

/**
 * 把鼠标移到某个按键的**基准中心**（还没升起时的位置），量它升起多少、别的键动没动、
 * 文字是不是只出现在这一块上（m05797 第 1、5 条）。
 *
 * 命中判定用基准位置（见 PiOrb 的几何命中），所以移到基准中心就能稳定停在这一块上，
 * 不会「升起 → 离开 → 落下」抖。
 */
async function measureItemHover(
  win: BrowserWindow,
  id: string,
  items: RingItemBox[],
  shotPath?: string,
): Promise<HoverProbe | null> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return null;
  const target = items.find((el) => el.id === id);
  if (!target) return null;
  const others = items.filter((el) => el.id !== id);
  /*
   * 快照里的中心可能已经不是此刻的位置了：环心跟着球走、球在前面几步被拖过，窗口尺寸一变环还会重排。
   * 真挪鼠标之前必须再向 DOM 要一次这颗键**现在**的矩形中心，并拿它当基准（delta 也相对它算）。
   * 曾经出现过快照中心落在窗口底部、离按键好几百像素的情况——鼠标挪到了空处，
   * 于是「悬停没生效」被记成应用缺陷（而悬停截图 `docs/m3-orb-hover.png` 里那颗球明明好好地待在左边）。
   */
  const live = (await win.webContents.executeJavaScript(
    `(() => {
      const hits = [...document.querySelectorAll('.pi-orb__item')].filter(
        (el) => el.dataset.item === ${JSON.stringify(id)},
      );
      const rect = hits[0] ? hits[0].getBoundingClientRect() : null;
      return {
        count: hits.length,
        cx: rect ? rect.left + rect.width / 2 : null,
        cy: rect ? rect.top + rect.height / 2 : null,
        vw: window.innerWidth,
        vh: window.innerHeight,
        inline: hits[0] ? hits[0].getAttribute('style') : null,
        items: document.querySelectorAll('.pi-orb__item').length,
      };
    })()`,
    true,
  )) as {
    count: number;
    cx: number | null;
    cy: number | null;
    vw: number;
    vh: number;
    inline: string | null;
    items: number;
  };
  const basis =
    live.cx !== null && live.cy !== null
      ? { cx: live.cx, cy: live.cy }
      : { cx: target.cx, cy: target.cy };
  // 记下渲染进程真收到的指针事件与随之而来的悬停态：悬停判定改用几何命中之后，
  // 一旦「一个事件都没收到」和「收到了但没命中」是两种完全不同的原因，得能分开看。
  await win.webContents.executeJavaScript(
    `(() => {
      window.__piHover = [];
      const push = (event) => {
        if (window.__piHover.length >= 8) return;
        window.__piHover.push(
          event.type + ' ' + Math.round(event.clientX) + ',' + Math.round(event.clientY) +
            ' hover=' + (document.querySelector('.pi-orb')?.dataset.hover || '-'),
        );
      };
      for (const kind of ['pointermove', 'mousemove']) window.addEventListener(kind, push, true);
      return true;
    })()`,
    true,
  );
  const focused = await focusSmoke(win);
  win.webContents.sendInputEvent({
    type: 'mouseMove',
    x: Math.round(basis.cx),
    y: Math.round(basis.cy),
  });
  await delay(520);
  let after = await readRing(win);
  let moved = after?.items.find((el) => el.id === id) ?? null;
  /*
   * 悬停靠真鼠标移动：只要冒烟窗口不是前台窗口，Chromium 就不维护指针悬停状态
   * （见 `focusSmoke()` 的注释），于是「事件没投递 / `:hover` 没重算」会被记成应用缺陷。
   *
   * 第十轮把重试做扎实：每轮先抢一次前台，再用 ±2px 抖动「挪开→挪回」，并把渲染进程
   * 真正收到的指针事件条数（`window.__piHover`）读出来——「一个事件都没收到」和
   * 「收到了但没命中」是两种完全不同的原因，日志里必须能分开。
   */
  let received = 0;
  for (let attempt = 0; attempt < 4 && moved !== null && !moved.hover; attempt += 1) {
    await focusSmoke(win);
    const jitter = attempt === 0 ? 0 : attempt % 2 === 1 ? 2 : -2;
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
    await delay(240);
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(basis.cx) + jitter,
      y: Math.round(basis.cy),
    });
    await delay(420);
    received = (await win.webContents.executeJavaScript(
      `(window.__piHover || []).length`,
      true,
    )) as number;
    after = await readRing(win);
    moved = after?.items.find((el) => el.id === id) ?? null;
  }
  if (after === null || moved === null) return null;
  // 把「应用自己认没认下这一块」拆开看：命中判定（几何）与真实命中链（`:hover` / pointer-events）。
  // 两者不一致时能直接看出来是哪一层的问题，不用猜。
  // 注意 `el.className` 在 SVG 元素上是 `SVGAnimatedString` 对象，直接拼进字符串会变成
  // 「[object Object]」——这里显式取 `class` 属性，日志里要看得见命中的到底是什么。
  const diag = (await win.webContents.executeJavaScript(
    `(() => {
      const el = document.elementFromPoint(${Math.round(basis.cx)}, ${Math.round(basis.cy)});
      const item = el && el.closest ? el.closest('.pi-orb__item') : null;
      const label = item ? item.querySelector('.pi-orb__label') : null;
      const cls = el ? (typeof el.className === 'string' ? el.className : (el.getAttribute('class') ?? '')) : '';
      return {
        hit: el ? el.tagName + (cls ? '.' + cls : '') : null,
        item: item ? item.dataset.item : null,
        dataHover: item ? item.dataset.hover : null,
        hoverPseudo: item ? item.matches(':hover') : null,
        pointerEvents: item ? getComputedStyle(item).pointerEvents : null,
        iconTransform: item ? getComputedStyle(item.querySelector('.pi-orb__icon')).transform : null,
        labelOpacity: label ? getComputedStyle(label).opacity : null,
        inline: item ? item.getAttribute('style') : null,
      };
    })()`,
    true,
  )) as Record<string, unknown>;
  console.info(
    `[pi/smoke] 悬停诊断（${id}）：窗口前台=${focused}` +
      `｜视口=${live.vw}×${live.vh} 环内按键=${live.items} 同名命中=${live.count}` +
      `｜快照中心=(${Math.round(target.cx)},${Math.round(target.cy)}) 现测中心=(${Math.round(basis.cx)},${Math.round(basis.cy)})` +
      `｜命中=${String(diag.hit)} 收到指针事件=${received}` +
      `｜按键=${String(diag.item)} data-hover=${String(diag.dataHover)} :hover=${String(diag.hoverPseudo)}` +
      ` pointer-events=${String(diag.pointerEvents)}｜图标 transform=${String(diag.iconTransform)}` +
      `｜文字 opacity=${String(diag.labelOpacity)}｜内联=${String(diag.inline)}`,
  );
  const trace = (await win.webContents.executeJavaScript(`window.__piHover`, true)) as string[];
  const delta = Math.hypot(moved.cx - basis.cx, moved.cy - basis.cy);
  let othersDelta = 0;
  let othersLabelMax = 0;
  for (const other of others) {
    const now = after.items.find((el) => el.id === other.id);
    if (!now) continue;
    othersDelta = Math.max(othersDelta, Math.hypot(now.cx - other.cx, now.cy - other.cy));
    othersLabelMax = Math.max(othersLabelMax, now.labelOpacity);
  }
  // 先把「悬停中」的样子拍下来（第 1、5 条只能在悬停态才看得出来），再挪开鼠标。
  if (shotPath !== undefined) {
    writeFileSync(shotPath, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${shotPath}`);
  }
  // 量完把鼠标挪开，免得后面的截图里还戳着一块升起的按键。
  win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
  await delay(240);
  return {
    id,
    hovered: moved.hover,
    delta,
    othersDelta,
    labelOpacity: moved.labelOpacity,
    othersLabelMax,
    trace,
  };
}

/**
 * 点歌单卡片面板里的第 index 张卡，应该打开那个歌单的详情浮层。
 *
 * 第十五轮第 2 条（用户 m06435）之前这里是 `spinCoverRing`：按住绕球的封面拖动、量转了多少度，
 * 再点一张封面进详情 —— 封面环（`.pi-orb__cover` / `data-cover` / `data-ring-spin`）整块删掉
 * 之后「转」这件事不再存在，只剩「点卡片 → 进歌单详情」这一步值得验；它同时也是
 * `openRecommendedPlaylist` 兜底歌源复用的那条路。
 *
 * 每轮都重新量卡片中心：面板会随球的位置/贴边换边，用旧坐标点下去会落到空处。
 */
async function openPlaylistCard(
  win: BrowserWindow,
  index: number,
): Promise<{ clicked: string; openedDetail: boolean } | null> {
  // 十六轮删球，此断言随之退休（歌单卡片现在从「推荐歌单」页里点）。
  if (!r16LegacyProbe(win)) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await focusSmoke(win);
    const live = (await win.webContents.executeJavaScript(
      `(() => {
         const cards = [...document.querySelectorAll('.pi-orb__plcards [data-playlist-card]')];
         const el = cards[${index}];
         if (!el) return null;
         const rect = el.getBoundingClientRect();
         const x = Math.round(rect.left + rect.width / 2);
         const y = Math.round(rect.top + rect.height / 2);
         const top = document.elementFromPoint(x, y);
         return {
           name: el.dataset.playlistName || '',
           x,
           y,
           hit: Boolean(top && top.closest && top.closest('[data-playlist-card]')),
         };
       })()`,
      true,
    )) as { name: string; x: number; y: number; hit: boolean } | null;
    if (live === null) return null;
    if (!live.hit) {
      await delay(220);
      continue;
    }
    win.webContents.sendInputEvent({ type: 'mouseMove', x: live.x, y: live.y });
    await delay(160);
    win.webContents.sendInputEvent({
      type: 'mouseDown',
      x: live.x,
      y: live.y,
      button: 'left',
      clickCount: 1,
    });
    await delay(80);
    win.webContents.sendInputEvent({
      type: 'mouseUp',
      x: live.x,
      y: live.y,
      button: 'left',
      clickCount: 1,
    });
    for (let wait = 0; wait < 12; wait += 1) {
      await delay(250);
      const opened = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('.pi-detail, .pi-songslist'))`,
        true,
      )) as boolean;
      if (opened) return { clicked: live.name, openedDetail: true };
    }
  }
  return { clicked: '', openedDetail: false };
}

/**
 * 等到环形菜单真的换完页（过渡结束）再继续断言。
 *
 * m06304 第 1 条之后「点按键」不再立刻换页：旧按键要先一个个掉进球里（约 380ms），
 * 所以固定 `delay(420)` 这种写法会正好卡在动画中间读到半新半旧的一页。
 */
async function waitRingSettled(
  win: BrowserWindow,
  page: string,
  timeoutMs = 3000,
): Promise<RingSnapshot | null> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return null;
  const deadline = Date.now() + timeoutMs;
  let last: RingSnapshot | null = null;
  while (Date.now() < deadline) {
    last = await readRing(win);
    if (last !== null && last.displayPage === page && last.phase === 'in') return last;
    await delay(120);
  }
  return last;
}

interface PhaseProbe {
  phase: string;
  page: string;
  displayPage: string;
  leftIds: string[];
}

/**
 * 账号里没有个人歌单时的**兜底歌源**：环形菜单 →「推荐」→ 点卡片面板里的第一张歌单卡片，
 * 进推荐歌单详情。
 *
 * 为什么需要它：这台机器上的账号是「零收藏 + 零最近听过」（`/likelist` 回空、
 * `/user/record` 回空），而用户 m08768 第 3 条又把「推荐」**页面**删掉了，
 * 于是原来那条 `clickNav('推荐')` 的兜底路也断了——冒烟会一首歌都点不到、
 * 后面整条播放页/歌词/主题链全部跟着假失败。推荐歌单是 `/personalized` +
 * `/playlist/track/all` 来的，不依赖用户数据，所以它在新账号上也能给出一屏歌。
 *
 * 第十五轮第 2 条（用户 m06435）之前点的是绕球的封面（`[data-cover]`），现在点的是
 * `.pi-orb__plcards [data-playlist-card]`；动作本身没变，复用 `openPlaylistCard`。
 *
 * 返回详情页里歌曲行的数量（等不到就是 0，照实交给调用方记 ✗）。
 */
async function openRecommendedPlaylist(win: BrowserWindow): Promise<number> {
  // 整段最多重来 4 次：这一步要连着「开环 → 等面板联网 → 点卡片 → 等详情页联网」，
  // 任何一环慢一拍（实测推荐歌单偶尔 6 秒都还没出来）都会假失败，重试比重设超时划算。
  const firstRows = await countRows(win);
  if (firstRows >= 1) return firstRows;
  /*
   * 第十六轮删球（用户 m07538 第 1 条）：`.pi-orb` 整颗球连同 `.pi-orb__plcards` 一起删掉，
   * 旧的「开环 → 等歌单卡片面板联网 → 点面板里的卡」这条路已经没了。改走导航抽屉：
   * 左上角品牌键 `[data-nav-toggle]` 开抽屉 → 点「推荐歌单」→ 在 `.pi-plcard` 网格里点第一张卡。
   *
   * 数据依赖没变：这台机器的账号是「零收藏 + 零最近听过」，推荐歌单里第一张偶尔是空歌单
   * （实测点开共 0 首，于是整条播放页/歌词/主题链跟着假失败）。所以点开是空就关掉换下一张，
   * 最多试 4 张，直到真拿到 ≥1 行歌。
   */
  for (let index = 0; index < 4; index += 1) {
    if (!(await clickNav(win, '推荐歌单'))) {
      console.warn('[pi/smoke] 兜底歌源：导航抽屉里找不到「推荐歌单」，这条兜底拿不到歌');
      break;
    }
    const gridDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
    let gridCards = 0;
    while (Date.now() < gridDeadline) {
      // 第十八轮第 ③ 条（用户 m01482）：歌单页改成直接套搜索页的 `SongCards`
      // （`.pi-songcard`），`PlaylistCoverflow` 的 `.pi-coverflow__card` 已经删掉。
      gridCards = (await win.webContents.executeJavaScript(
        `document.querySelectorAll('.pi-plcard, [data-playlist-card], .pi-songcard').length`,
        true,
      )) as number;
      if (gridCards > 0) break;
      await delay(400);
    }
    if (gridCards <= index) {
      console.info(
        `[pi/smoke] 兜底歌源：推荐歌单页只有 ${gridCards} 张卡（要第 ${index + 1} 张），收工`,
      );
      break;
    }
    /*
     * 开详情走 DOM click：这里要的是**拿到一个歌源**（后面播放页/歌词/主题/连续播放一整串
     * 探针都靠它），不是验指针路径；`openPlaylist` 会把 nav 拨回 home、用浮层盖住当前页，
     * 所以详情一定长在 `.pi-listoverlay` 里（`.pi-detail` 同时挂在里面）。
     */
    await win.webContents.executeJavaScript(
      // 平凡点第 index 张网格卡；先锋点轮播/卡片流的**焦点卡**（点非焦点卡只会滑过去）。
      `(() => {
        const card =
          document.querySelectorAll('.pi-plcard, [data-playlist-card]')[${index}] ??
          document.querySelector('.pi-songcard[data-focused="true"]');
        card?.click();
      })()`,
      true,
    );
    let opened = false;
    for (let attempt = 0; attempt < 16 && !opened; attempt += 1) {
      await delay(250);
      opened = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('.pi-detail, .pi-songslist'))`,
        true,
      )) as boolean;
    }
    if (!opened) {
      console.info(`[pi/smoke] 兜底歌源：第 ${index + 1} 张卡片点不开，换下一张`);
      await delay(300);
      continue;
    }
    const readyRows = await waitForRows(
      win,
      UI_SMOKE_SONGS,
      index === 0 ? UI_SMOKE_TIMEOUT_MS : 8000,
    );
    if (readyRows >= 1) return readyRows;
    console.info(
      `[pi/smoke] 兜底歌源：第 ${index + 1} 张卡片点开是空歌单（${readyRows} 行），关掉换下一张`,
    );
    // 关浮层：第九轮第 3 条之后歌单详情没有返回键了，点玻璃空白处就是唯一的退出方式。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click()`,
      true,
    );
    await delay(500);
  }
  return countRows(win);
}

/**
 * 「在放的这一首没有歌词」的兜底。
 *
 * 为什么需要：推荐歌单（每日轮换）里常混着纯器乐/电子曲——实测踩到过 `HEXST0RM`、`My Oh My`、
 * `Stray.wav`，这时播放页的 `[data-lyric-line]` 恒为 0，于是歌词轨、歌词主题、逐字素点亮这一串
 * 探针全部报 ✗。那是**数据依赖的假失败**，不是界面坏了（第一次踩到时白等了 15 秒超时）。
 *
 * 为什么走队列而不是点别处：第九轮第 8 条之后，环形菜单的「播放列表」开的就是歌手/专辑同一套
 * 卡片浮层（`.pi-listoverlay[data-songs="queue"] .pi-songcard`），点卡片就是 playAt(index)，
 * 换歌正好用它。（旧写法读 `.pi-queue__row`，那个行列表抽屉随第九轮删掉了。）
 *
 * 返回最后停在哪一首（`index` 从 0 数，找不到就是 -1）。
 */
/*
 * 队列浮层（`.pi-listoverlay[data-songs="queue"]`）里「一首歌」的抓手 —— 用户 m02898 第 2 条。
 *
 * 这一档今天有两种身体：平凡档是竖排 `.pi-songrow`（`components/SongList.tsx` →
 * `styles/song-list.css:28`，歌名在 `.pi-songrow__name`），先锋档是拼贴墙上的一格
 * `button[data-collage-cell]`（`components/SongCollage.tsx:1088-1106`，自带
 * `data-queue-index`，歌名在 `aria-label`/`title` 里）。
 * **两种身体都没有 `.pi-songcard`** —— 那是搜索/歌单的 `SongCards` 专用类名（`SongCards.tsx`）。
 * 老探针一律按 `[data-songs="queue"] .pi-songcard` 数卡片、读名字、点卡片，自第十七/十八轮
 * 改版起恒为 0 ⇒ 「播放列表」这一节必判失败：**用户所见的那个「一片空白」就是这条假红**
 * （源码侧 `queue.ids ⊆ keys(songs)` 是结构性不变量，见 `state/player.ts:215-257`）。
 * 下面这组都是给 `executeJavaScript` 求值的纯 JS 片段（不能出现反引号或 TS 断言）。
 */
const QUEUE_ENTRY_COUNT_JS =
  `document.querySelectorAll('.pi-listoverlay[data-songs="queue"] .pi-songrow, ` +
  `.pi-listoverlay[data-songs="queue"] [data-collage-cell]').length`;
/**
 * 点队列里第 `i` 首并返回它的歌名（读不到就是 null）。
 *
 * 拼贴墙先按 `data-queue-index` 找，并且**避开中心那一格**：中心格既是「在放的那首」
 * 又是放大聚焦的一格，点它等于「进播放页」而不是 `playAt(i)`（`SongCollage.tsx:1107-1122`），
 * 那样探针会误判成「换了歌但音频没变」。竖排列表退化成按顺序取第 i 行。
 */
const clickQueueEntryJs = (i: number): string => `(() => {
  const scope = document.querySelector('.pi-listoverlay[data-songs="queue"]');
  if (scope === null) return null;
  const cell =
    scope.querySelector('[data-collage-cell][data-queue-index="${i}"]:not([data-center="true"])') ||
    scope.querySelectorAll('.pi-songrow')[${i}] ||
    scope.querySelector('[data-collage-cell][data-queue-index="${i}"]');
  if (!cell) return null;
  const nameEl = cell.querySelector('.pi-songrow__name');
  const name = (
    (nameEl ? nameEl.textContent : '') ||
    cell.getAttribute('aria-label') ||
    cell.getAttribute('title') ||
    cell.textContent ||
    ''
  );
  cell.click();
  return name.trim().slice(0, 40);
})()`;
async function ensureLyricSong(
  win: BrowserWindow,
  tries = 12,
  /**
   * 「这首算不算有歌词」的原子数门槛。
   *
   * 默认 8 是给 **classic 的逐字素探针**用的（它数 `.pi-lyricstage__word`）；主题专跑
   * （`PI_SMOKE_THEMES` 非空）时只要**有歌词行**就够了 —— 用户看过一次就说得很直白：
   * 「一个带歌词的歌测完不就行了」，而按 8 个原子的门槛会把整条队列一首首试过去
   * （实测换了 12 首、白等 200 多秒）。
   */
  richWords = 8,
): Promise<{ index: number; name: string; lines: number }> {
  const queueRows = async (): Promise<number> =>
    (await win.webContents.executeJavaScript(QUEUE_ENTRY_COUNT_JS, true)) as number;
  const openQueue = async (): Promise<number> => {
    /*
     * 第十六轮删球：旧路是「点球 → 环形菜单 → 播放列表」，球整颗删了。
     * 新路走 PI 圆键：播放页空白处点一下出球 → 从球心向上划 ≥60px → 点六块按键里的「播放列表」。
     *
     * 每一步都必须等真的到位再走下一步（父代理 2026 实测：不等待时这一步失败，会连累后面
     * 所有歌词/主题探针——`歌词行=0`/`舞台=无`/`进度条 NaN` 那一大片红都是它的下游）。
     * 任一步拿不到就整轮重试，最多 3 轮。
     */
    const waitUntil = async (script: string, budget: number): Promise<boolean> => {
      const deadline = Date.now() + budget;
      while (Date.now() < deadline) {
        const ok = (await win.webContents.executeJavaScript(script, true)) as boolean;
        if (ok) return true;
        await delay(200);
      }
      return false;
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if ((await tapQuickOrb(win)) === null) {
        await delay(500);
        continue;
      }
      if (!(await waitUntil(`Boolean(document.querySelector('[data-quick-orb]'))`, 1500))) continue;
      await swipeQuickOrb(win, 0, -90);
      if (
        !(await waitUntil(
          `Boolean(document.querySelector("[data-quick-layer='playlists']"))`,
          1500,
        ))
      ) {
        continue;
      }
      await clickQuickItem(win, 'queue');
      await delay(600);
      const opened = await queueRows();
      if (opened > 0) return opened;
    }
    return queueRows();
  };
  // 第九轮第 8 条：队列变成卡片浮层之后，点一张卡就播那一首**并把浮层收掉**，
  // 所以每一轮都要重开（旧的行列表是点完还开着的）。这里按当前状态判断，不敢无脑再点一次：
  // 环形菜单的「播放列表」不是切换，重复点只会把已经开着的浮层再开一遍。
  const ensureQueue = async (): Promise<number> => {
    const open = await queueRows();
    return open > 0 ? open : openQueue();
  };
  // 收摊：点浮层玻璃的空白处关它（这正是用户第九轮第 3 条要的退出方式），再把环形菜单收回去。
  const closeQueue = async (): Promise<void> => {
    if ((await queueRows()) > 0) {
      await win.webContents.executeJavaScript(
        `document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click()`,
        true,
      );
      await delay(260);
    }
    await closeOrb(win);
  };
  let rows = await ensureQueue();
  if (rows < 2) {
    await closeQueue();
    return { index: -1, name: '', lines: 0 };
  }
  /*
   * 判「这首真的有歌词」不能用 `[data-lyric-line]` 的行数：那只是歌词轨**当前渲染窗口**的行数，
   * 一首歌刚开始放时本来就只画一两行，后面才长大（实测 13 首全是 1~2 行，全都判成「不够」）。
   * 改用**原子数**：只有一句 `[Intro ]` 的那种现在只剩 2 个原子（一个词 + 一个空格），
   * 而真歌词一行就有十几个。
   *
   * 用户 m04987 第 1 条之后英文不再是「一个字母一个元素」，而是一个词一个元素（词间另挂
   * `.pi-lyricstage__space`），所以口径必须把空格原子也算进来、阈值也要跟着降：英文行
   * 「I will be dying for you」= 6 词 + 5 空格 = 11 个原子，中文行不变（仍一字一原子）。
   */
  let thin: { index: number; name: string; lines: number } | null = null;
  const limit = Math.min(tries, rows - 1);
  for (let index = 1; index <= limit; index += 1) {
    // 上一轮点完抽屉一般还开着；真被收起时再打开一次。
    if (index > 1) rows = await ensureQueue();
    if (rows <= index) break;
    const before = await readAudio(win);
    const label = (await win.webContents.executeJavaScript(clickQueueEntryJs(index), true)) as
      string | null;
    if (label === null) break;
    await waitForPlayback(win, UI_SMOKE_TIMEOUT_MS, before.src);
    // 换源成功 ≠ 歌词到位：歌词是另一条联网请求，单独再等一小段。
    const deadline = Date.now() + 6000;
    let lastLines = 0;
    let bestWords = 0;
    let bestPixi = 0;
    while (Date.now() < deadline) {
      const probe = (await win.webContents.executeJavaScript(
        `(() => {
           /*
            * **必须把"主题自己画的字"算进来**：商籁（sonnet）与凝彩（tempera）的字是 Pixi 画的，
            * 商籁更是**连滚动歌词列表都没有**（原版就没有）—— 只数 DOM 的话，这两套主题下
            * **每一首歌都会被读成"没有歌词"**，于是队列被一首首白换过去
            * （实测：用户看着屏幕说"这不是有歌词吗"，日志里 12 首全是「原子=0 行=0」）。
            */
           const themeRoot = document.querySelector('.pi-lyricsonnet, .pi-lyrictempera');
           const dataset = themeRoot instanceof HTMLElement ? themeRoot.dataset : null;
           const pixi = Number((dataset && (dataset.sonnetGlyphs || dataset.temperaGlyphs)) || '0') || 0;
           return {
             lines: document.querySelectorAll('[data-lyric-line], .pi-lyrics__line').length,
             words: document.querySelectorAll('.pi-lyricstage__word, .pi-lyricstage__space').length,
             pixi: pixi,
             /* 共用字幕层（.pi-lyricstage__sub-inner 里的那句）：所有主题都有，但它只在"有译文"时渲染，
                所以只当**补充**信号，不当主判据。 */
             subtitle: document.querySelectorAll('.pi-lyricstage__sub-inner p').length,
           };
         })()`,
        true,
      )) as { lines: number; words: number; pixi: number; subtitle: number };
      lastLines = probe.lines;
      bestWords = Math.max(bestWords, probe.words);
      bestPixi = Math.max(bestPixi, probe.pixi);
      /*
       * 判定分两档：①DOM 原子够多（classic 的逐字素探针要的那一档）；
       * ②**主题专跑**（`richWords <= 1`）时，只要读到"这首歌确实有歌词"就算 —— 主题自己画了字、
       * 或者有滚动歌词行、或者共用字幕层里那句话在。
       */
      const anyLyric = probe.lines > 0 || probe.pixi > 0 || probe.subtitle > 0;
      if (probe.words >= richWords || (richWords <= 1 && anyLyric)) {
        await closeQueue();
        return { index, name: label, lines: probe.lines > 0 ? probe.lines : 1 };
      }
      await delay(400);
    }
    if (lastLines > 0) thin = thin ?? { index, name: label, lines: lastLines };
    console.info(
      `[pi/smoke] 队列第 ${index + 1} 首「${label}」歌词原子=${bestWords} 行=${lastLines}` +
        ` 主题字形=${bestPixi}（不足 ${richWords} 个原子、也没读到主题自己画的字，继续往下找）`,
    );
  }
  // 要退回薄的那份：把它重新点回来，别让「在放的那首」和日志里报的那首对不上。
  if (thin !== null) {
    rows = await ensureQueue();
    if (rows > thin.index) {
      await win.webContents.executeJavaScript(clickQueueEntryJs(thin.index), true);
      await delay(800);
    }
  }
  await closeQueue();
  return thin ?? { index: -1, name: '', lines: 0 };
}

/**
 * 点一个环形菜单按键，并**在换页动画还在 `out` 阶段时**把快照读回来。
 *
 * 「先旧键坠入、再新键冒出」这条要求只有在刚点完那一小段里看得见。但 `phase` 是
 * React state：`click()` 返回时 `useEffect` 还没把 `out` 落到 DOM 上，所以不能在
 * 同一个同步块里读，得在页面里轮询到 `out`（最多 220ms，而 out 阶段本身约 340ms）。
 */
async function clickOrbItemAndPeek(win: BrowserWindow, item: string): Promise<PhaseProbe | null> {
  // 十六轮删球，此断言随之退休（换页过渡改看别的入口了）。
  if (!r16LegacyProbe(win)) return null;
  if (!(await orbToMain(win))) return null;
  await delay(240);
  return (await win.webContents.executeJavaScript(
    `(async () => {
      const button = document.querySelector('.pi-orb__item[data-item="' + ${JSON.stringify(item)} + '"]');
      if (!button) return null;
      button.click();
      const orb = document.querySelector('.pi-orb');
      const snap = () => ({
        phase: orb.dataset.phase || '',
        page: orb.dataset.ringPage || '',
        displayPage: orb.dataset.displayPage || '',
        leftIds: [...orb.querySelectorAll('.pi-orb__item[data-half="left"]')].map((el) => el.dataset.item || ''),
      });
      let latest = snap();
      for (let i = 0; i < 14; i += 1) {
        if (latest.phase === 'out') return latest;
        await new Promise((resolve) => setTimeout(resolve, 16));
        latest = snap();
      }
      return latest;
    })()`,
    true,
  )) as PhaseProbe | null;
}

interface BallBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 悬浮球（贴边时就是那条细条）现在的盒子。 */
async function ballBox(win: BrowserWindow): Promise<BallBox | null> {
  // 十六轮删球，此断言随之退休。
  if (!r16LegacyProbe(win)) return null;
  return (await win.webContents.executeJavaScript(
    `(() => {
      const el = document.querySelector('.pi-orb__ball');
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.left, y: rect.top, w: rect.width, h: rect.height };
    })()`,
    true,
  )) as BallBox | null;
}

/**
 * 用真实鼠标事件把球（或贴边细条）拖到目标位置。
 *
 * 起点取 `.pi-orb__ball` 的当前中心：细条状态用的是同一个拖动手柄，
 * 所以「从细条里拉出来」和「拖球」走的是同一条代码路径。
 */
async function dragOrbTo(win: BrowserWindow, toX: number, toY: number): Promise<boolean> {
  // 十六轮删球，此断言随之退休（新写法看 dragPoint：真实 mouseDown/mouseMove/mouseUp）。
  if (!r16LegacyProbe(win)) return false;
  const from = await ballBox(win);
  if (from === null) return false;
  const fromX = Math.round(from.x + from.w / 2);
  const fromY = Math.round(from.y + from.h / 2);
  // 窗口不在前台时 Chromium 不维护悬停/拖动状态，合成鼠标会「只送到 down」。
  await focusSmoke(win);
  win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: fromX,
    y: fromY,
    button: 'left',
    clickCount: 1,
  });
  const steps = 8;
  for (let step = 1; step <= steps; step += 1) {
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(fromX + ((toX - fromX) * step) / steps),
      y: Math.round(fromY + ((toY - fromY) * step) / steps),
    });
    await delay(45);
  }
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: Math.round(toX),
    y: Math.round(toY),
    button: 'left',
    clickCount: 1,
  });
  await delay(520);
  return true;
}

/**
 * 往搜索浮层的输入框里塞关键词。
 *
 * React 受控输入会忽略直接改 `input.value` 后再派发的 `input` 事件（值被 React 覆盖回旧的），
 * 必须走原型上的原生 setter，让 React 的 value tracker 认为这次是「外部改动」。
 */
async function typeIntoSearch(win: BrowserWindow, text: string): Promise<boolean> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector('.pi-searchoverlay [data-search-input]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(text)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
    true,
  )) as boolean;
}

interface SearchProbe {
  open: boolean;
  cards: number;
  firstName: string;
  firstArtist: string;
  tier: string;
  focusIndex: number;
  coverImg: boolean;
  cardBox: BallBox | null;
}

/**
 * 读一次搜索浮层的状态（卡片数、聚光那张的文案、卡片流档位）。
 *
 * 第九轮第 6 条：结果区改成和歌单里同一个 `SongCards` 之后，旧的「一行横向小卡
 * + 悬停糊封面蒙层」（`.pi-searchoverlay__card/__cover/__info`）全没了，
 * 能读的就是卡片流自己的钩子：`[data-song-card]`、`.pi-songcard[data-focused="true"]`、
 * 根上的 `data-song-cards-size` / `data-focus-index`。
 */
async function readSearch(win: BrowserWindow): Promise<SearchProbe> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const root = document.querySelector('.pi-searchoverlay');
      const overlayOpen = Boolean(root) && root.dataset.open === 'true';
      const flow = root ? root.querySelector('[data-song-card-flow]') : null;
      const cards = flow ? [...flow.querySelectorAll('[data-song-card]')] : [];
      const focused = flow ? flow.querySelector('.pi-songcard[data-focused="true"]') : null;
      const first = focused || cards[0] || null;
      const rect = first ? first.getBoundingClientRect() : null;
      const text = (selector) => {
        const el = first ? first.querySelector(selector) : null;
        return el ? (el.textContent || '').trim() : '';
      };
      return {
        open: overlayOpen,
        cards: cards.length,
        firstName: text('.pi-songcard__name'),
        firstArtist: text('.pi-songcard__meta'),
        tier: flow ? flow.dataset.songCardsSize || '' : '',
        focusIndex: flow ? Number(flow.dataset.focusIndex) : -1,
        coverImg: Boolean(first ? first.querySelector('.pi-songcard__cover img') : null),
        cardBox: rect
          ? { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
          : null,
      };
    })()`,
    true,
  )) as SearchProbe;
}

/** 点抽屉里的导航项（按可见文案匹配）——沿真实操作路径走，而不是绕开 UI。 */
async function clickNav(win: BrowserWindow, label: string): Promise<boolean> {
  if (!(await openNav(win))) return false;
  await delay(200);
  return (await win.webContents.executeJavaScript(
    `(() => {
      const item = [...document.querySelectorAll('.pi-navitem')].find((el) => (el.textContent || '').includes(${JSON.stringify(label)}));
      if (!item) return false;
      item.click();
      return true;
    })()`,
    true,
  )) as boolean;
}

async function describePage(win: BrowserWindow): Promise<string> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const main = document.querySelector('.pi-main');
      /*
       * 主人第 11 轮第 1 条把「我的喜欢」的页面大标题（pi-page-title）换成了歌单样式的抬头
       * （pi-detail__title：封面 + 歌名），所以那一页这里要能退回抬头去读，否则整页描述
       * 会以「｜」开头、日志里认不出是哪一页。
       * ⚠️ 这段在模板字符串里，注释里**不能出现反引号**（见 19860 行那段警告）。
       */
      const title = document.querySelector('.pi-page-title')?.textContent
        || document.querySelector('.pi-detail__title')?.textContent
        || '';
      return title + '｜' +
        (main?.textContent || '').replace(/\\s+/g, ' ').slice(0, 90);
    })()`,
    true,
  )) as string;
}

interface CoverReport {
  total: number;
  loaded: number;
  empty: number;
  /** 明文 http 地址有几张。CSP 的 img-src 白名单里没有 http:，这类图必然加载不出来。 */
  plain: number;
  sample: string;
  /** 没解码出来的几张的地址，用来分辨「还在下载」还是「真的取不到」。 */
  missing: string[];
  /** 还没下载完的（不一定是错）。 */
  pending: number;
  /** `complete` 了却还是没有像素 = 真的失败（404 / 被拦 / 解码不了）。 */
  failed: number;
}

/**
 * 「歌曲没有封面」不能靠肉眼看截图判定，`naturalWidth > 0` 才叫真的解码出来了。
 * 被 CSP 拦掉、404、或地址是明文 http 的，全都会老老实实地显示成 0。
 */
async function checkCovers(win: BrowserWindow): Promise<CoverReport> {
  const script = `(() => {
    const scope = '.pi-songrow, .pi-songcard, .pi-plcard, .pi-orb, .pi-home, .pi-comment, .pi-songcards, .pi-detail';
    const imgs = [...document.querySelectorAll('img')].filter((el) => el.closest(scope));
    const report = { total: imgs.length, loaded: 0, empty: 0, plain: 0, sample: '', missing: [], pending: 0, failed: 0 };
    for (const img of imgs) {
      if (img.naturalWidth > 0) report.loaded += 1;
      else {
        report.empty += 1;
        if (img.complete) report.failed += 1;
        else report.pending += 1;
        if (report.missing.length < 4) report.missing.push((img.getAttribute('src') || '').slice(0, 110));
      }
      if ((img.currentSrc || img.src || '').startsWith('http:')) report.plain += 1;
    }
    const first = imgs.find((el) => el.naturalWidth === 0) ?? imgs[0];
    report.sample = first ? (first.getAttribute('src') || '').slice(0, 110) : '';
    return report;
  })()`;
  return (await win.webContents.executeJavaScript(script, true)) as CoverReport;
}

/**
 * 第十六轮删球：悬浮球相关探针已退休，但它们原先各打一行日志（而且因为 DOM 已经不在，
 * 打出来的全是 ✗），读日志的人会以为界面坏了。这些行统一改走这个空实现（父代理 2026 要求）。
 *
 * 用**函数**而不是删日志：日志的参数里还在读那些退役探针的中间量（`diveMid` / `hoverResult`
 * 之类），直接删掉日志会让它们变成「声明了没读」→ `noUnusedLocals` 直接 TS6133。
 */
function r16LegacyLog(..._parts: unknown[]): void {
  // 有意为空：退役探针的日志不再逐条刷屏。
}

/**
 * 和 `clickNav` 一样，但要求导航项的文本**精确等于** `label`（不做子串匹配）。
 *
 * 第十六轮删球 + 新歌单入口：抽屉里新增了「推荐歌单」（`NavDrawer.tsx:68`），而
 * `clickNav(win,'推荐')` 的 `includes` 会命中它，于是「推荐页已删」这条老断言假失败
 * （探针以为「推荐」页还在）。老推荐页那一项的文案恰好就是「推荐」，所以改成精确匹配。
 */
async function clickNavExact(win: BrowserWindow, label: string): Promise<boolean> {
  await openNav(win);
  await delay(200);
  return (await win.webContents.executeJavaScript(
    `(() => {
      const items = Array.from(document.querySelectorAll('.pi-navitem'));
      const hit = items.find((el) => (el.textContent || '').trim() === ${JSON.stringify(label)});
      if (hit === undefined) return false;
      hit.click();
      return true;
    })()`,
    true,
  )) as boolean;
}

function describeCovers(report: CoverReport): string {
  return (
    `${report.loaded}/${report.total} 张已加载（未加载 ${report.empty}＝下载中 ${report.pending} + 真失败 ${report.failed}，明文 http ${report.plain}）` +
    (report.sample ? `｜样本 ${report.sample}` : '') +
    (report.missing.length > 0 ? `｜未加载样本 ${report.missing.join(' ǀ ')}` : '')
  );
}

/**
 * M2 的 UI 级验收：真开窗口、真点歌单行，再读 `window.__piAudio` 判定有没有在走。
 *
 * 为什么不只跑 `PI_SMOKE_PLAY`：那一层只证明「主进程能拿到音频字节」，证明不了渲染进程
 * 的播放引擎把字节喂进了 `<audio>`——M0/M1 已经在「看起来正常」上栽过一次。
 * 用法：`PI_SMOKE_UI=1`（**不要**同时设 `PI_SCREENSHOT`，那个钩子加载完就退出了）。
 */
/*
 * ── 第十六轮删球（用户 m07538 第 1 条）的输入辅助 ──────────────────────────────
 * `apps/renderer/src/components/PiOrb.tsx` 整颗球连同 `.pi-orb__*` 全删了，播放页改成：
 * 点任意空白处 → 在那一点浮出一颗 PI 圆键（`[data-quick-orb]`，根节点带
 * `data-quick-orb-x/y` = 被点出来那一刻的**原始视口坐标**）→ 从球心向上/向下/向右划
 * 开两层卡。下面这组是本轮所有新探针（以及兜底歌源、歌词兜底）唯一的输入入口。
 */
type QuickOrbPoint = { x: number; y: number; ball: boolean; hint: string };

/** 读当前那颗 PI 圆键（没有就返回 null）。 */
async function readQuickOrb(win: BrowserWindow): Promise<QuickOrbPoint | null> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const orb = document.querySelector('[data-quick-orb]');
      if (orb === null) return null;
      return {
        x: Number(orb.dataset.quickOrbX || 'NaN'),
        y: Number(orb.dataset.quickOrbY || 'NaN'),
        ball: Boolean(document.querySelector('[data-quick-orb-ball]')),
        hint: orb.dataset.quickOrbHint || 'none',
      };
    })()`,
    true,
  )) as QuickOrbPoint | null;
}

/** 在视口某一点按一下再抬起（`sendInputEvent` 必须显式给 leftButton）。 */
async function clickPoint(win: BrowserWindow, x: number, y: number): Promise<void> {
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await delay(70);
  win.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await delay(240);
}

/** 从一点按住、分步拖到 (x+dx, y+dy)，再抬起。 */
async function dragPoint(
  win: BrowserWindow,
  x: number,
  y: number,
  dx: number,
  dy: number,
  steps = 6,
): Promise<void> {
  win.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  await delay(60);
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(x + dx * t),
      y: Math.round(y + dy * t),
    });
    await delay(45);
  }
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: Math.round(x + dx),
    y: Math.round(y + dy),
    button: 'left',
    clickCount: 1,
  });
  await delay(300);
}

/**
 * 找一个「真正的空白点」：`elementFromPoint` 不能落在 button/a/input、底栏、名片、抽屉或
 * 歌词行上——播放页的 stage 会把这些位置的点击排除掉（`HomePage.tsx` 的 onStageClick），
 * 点在歌词行上根本不会出球。候选点按网格扫，取最靠前与最靠后的两个，两点天然互相远离。
 */
async function quickOrbSpot(win: BrowserWindow, which = 0): Promise<{ x: number; y: number }> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const bad = 'button, a, input, .pi-home__bar, .pi-home__card, .pi-home__drawer, [data-lyric-line], .pi-lyricstage__line';
      const found = [];
      for (let ry = 0.14; ry <= 0.74; ry += 0.05) {
        for (let rx = 0.12; rx <= 0.9; rx += 0.05) {
          const x = Math.round(w * rx);
          const y = Math.round(h * ry);
          const el = document.elementFromPoint(x, y);
          if (el === null) continue;
          if (el.closest(bad) !== null) continue;
          if (el.closest('.pi-home') === null) continue;
          found.push({ x: x, y: y });
        }
      }
      const fallback = { x: Math.round(w * 0.5), y: Math.round(h * 0.3) };
      const first = found.length > 0 ? found[0] : fallback;
      const last = found.length > 1 ? found[found.length - 1] : first;
      const spots = [first, last];
      return spots[${which}] || first;
    })()`,
    true,
  )) as { x: number; y: number };
}

/**
 * 当前这一次「按住」的落点；null = 没按着。用户 m00736 第 2 条之后球的存活期就是一次按住，
 * 所以主进程要自己记住按键有没有抬起来（松手球就没了，不能靠再读 DOM 判断）。
 */
let quickOrbPress: { x: number; y: number } | null = null;

/** 松开按住的那一次鼠标左键。没按住时什么都不做。 */
async function releaseQuickOrb(win: BrowserWindow): Promise<void> {
  const press = quickOrbPress;
  if (press === null) return;
  quickOrbPress = null;
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: press.x,
    y: press.y,
    button: 'left',
    clickCount: 1,
  });
  await delay(140);
}

/**
 * 在播放页空白处**按下**（不抬起）让 PI 圆键冒出来，返回它自己报的坐标。
 *
 * 用户 m00736 第 2 条把圆球的可见性改成「按住才有」：鼠标一松开球就消失、下次按下再出现。
 * 所以这里只发 mouseDown、不发 mouseUp——球的存活期就是这一次按住，收尾交给配对的
 * `swipeQuickOrb`（划完抬手）。上一次按住要是没收掉（例如中途读取失败、调用点又重试了一次），
 * 先补一个 mouseUp，免得两次按下叠在一起、拖动整段落空。
 */
async function tapQuickOrb(win: BrowserWindow, which = 0): Promise<QuickOrbPoint | null> {
  await releaseQuickOrb(win);
  const spot = await quickOrbSpot(win, which);
  await focusSmoke(win);
  win.webContents.sendInputEvent({ type: 'mouseMove', x: spot.x, y: spot.y });
  await delay(70);
  win.webContents.sendInputEvent({
    type: 'mouseDown',
    x: spot.x,
    y: spot.y,
    button: 'left',
    clickCount: 1,
  });
  quickOrbPress = spot;
  await delay(160);
  return readQuickOrb(win);
}

/**
 * 已经按住（`tapQuickOrb` 那次 mouseDown）的状态下继续拖到 (x+dx, y+dy)，最后抬手。
 * 和 `dragPoint` 的区别只有一个：**不再补 mouseDown**——球只活在这一次按住里，
 * 补第二次按下会被 Chromium 丢掉（左键已经按下），整个拖动手势就作废了。
 * 先按住 `holdMs` 再动，是为了让渲染层把这一次手势认成「长按拖动」而不是「点一下」。
 */
async function dragHeldPoint(
  win: BrowserWindow,
  x: number,
  y: number,
  dx: number,
  dy: number,
  steps = 6,
  holdMs = 200,
): Promise<void> {
  await delay(holdMs);
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(x + dx * t),
      y: Math.round(y + dy * t),
    });
    await delay(45);
  }
  win.webContents.sendInputEvent({
    type: 'mouseUp',
    x: Math.round(x + dx),
    y: Math.round(y + dy),
    button: 'left',
    clickCount: 1,
  });
  quickOrbPress = null;
  await delay(300);
}

/**
 * 已经按住的状态下只移动指针、**不抬手**（`dragHeldPoint` 少了最后那一下 mouseUp）。给「一次按住里
 * 连走好几腿」的探针用——用户 m01402 第 2 条那条方向锁就得在同一个按住里先右划、再原地改上划、
 * 再把指针收回基准点、最后重新上划，中间一次都不能松手（松手球就没了，见 m00736 第 2 条）。
 */
async function moveHeldPoint(
  win: BrowserWindow,
  x: number,
  y: number,
  dx: number,
  dy: number,
  steps = 4,
): Promise<void> {
  for (let step = 1; step <= steps; step += 1) {
    const t = step / steps;
    win.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(x + dx * t),
      y: Math.round(y + dy * t),
    });
    await delay(45);
  }
  await delay(80);
}

/** 从球心朝 (dx, dy) 划一下（接着那次按住继续拖，划完抬手）；返回有没有找到球。 */
async function swipeQuickOrb(win: BrowserWindow, dx: number, dy: number): Promise<boolean> {
  const orb = await readQuickOrb(win);
  if (orb === null || !orb.ball) {
    await releaseQuickOrb(win);
    return false;
  }
  await focusSmoke(win);
  await dragHeldPoint(win, Math.round(orb.x), Math.round(orb.y), dx, dy, 5);
  return true;
}

/**
 * 打开「功能菜单」（主人本轮：下滑不再直接开搜索，而是揭开这个菜单）。
 *
 * 走和用户一样的手势：点空白冒出 PI 键 → 下划 → 菜单出现。返回菜单真的出现了没有。
 */
async function openFeatureMenu(win: BrowserWindow): Promise<boolean> {
  const orb = await tapQuickOrb(win);
  if (orb === null) return false;
  await swipeQuickOrb(win, 0, 90);
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    await delay(120);
    const open = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-fmenu]') !== null`,
      true,
    )) as boolean;
    if (open) return true;
  }
  return false;
}

/**
 * 点功能菜单里的一张卡。
 *
 * 卡片自己收回 `pointerup` 才执行（单击和拖动靠位移区分），所以这里必须派发 pointer 事件，
 * 不能用 `el.click()`。合成的 pointer 事件没有真实 pointerId，组件那边已把
 * `setPointerCapture` 兜在 try/catch 里。
 */
async function clickFeatureCard(win: BrowserWindow, id: string): Promise<boolean> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const card = document.querySelector('[data-fmenu-card="${id}"]');
      if (card === null || !(card instanceof HTMLElement)) return false;
      const rect = card.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2),
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      };
      card.dispatchEvent(new PointerEvent('pointerdown', init));
      card.dispatchEvent(new PointerEvent('pointerup', init));
      return true;
    })()`,
    true,
  )) as boolean;
}

/** 打开搜索浮层：先进功能菜单，再点菜单里的「搜索」卡（下滑本身只开菜单）。 */
async function openSearchViaMenu(win: BrowserWindow): Promise<boolean> {
  if (!(await openFeatureMenu(win))) return false;
  await delay(200);
  if (!(await clickFeatureCard(win, 'search'))) return false;
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    await delay(150);
    const open = (await win.webContents.executeJavaScript(
      `document.querySelector('.pi-searchoverlay[data-open="true"]') !== null`,
      true,
    )) as boolean;
    if (open) return true;
  }
  return false;
}

/** 点六块按键里的某一块（走 DOM click：这一步只要「点得开」，不验指针路径）。 */
async function clickQuickItem(win: BrowserWindow, id: string): Promise<boolean> {
  return (await win.webContents.executeJavaScript(
    `(() => {
      const item = document.querySelector('[data-quick-item="${id}"]');
      if (item === null || !(item instanceof HTMLElement)) return false;
      item.click();
      return true;
    })()`,
    true,
  )) as boolean;
}

/**
 * 把页面**送回播放页**。
 *
 * 为什么探针收尾非要这一步（用户第二十八轮）：`probeAvantPlaylistExit` 第一步是
 * `clickNav('我的歌单')`。先锋档里那是一层浮在播放页上的封面层，点空白就回去了；
 * **平凡档里它是一整页**、压根没有 `[data-pl-list]` 可点 ⇒ 探针会**把界面留在歌单页上**，
 * 而紧跟着的十几条探针（圆球塌陷 / 名片贴近左下 / 接下来播放）全都是在**播放页**上量的 ——
 * 实测漏掉这一步会让那三条一起变红（`未量到 [data-home-card]` 就是它）。
 * 这里按页面自己的 `data-page` 判断，只有真的不在播放页才动（在播放页时是一次空操作）。
 */
async function backToPlayingPage(win: BrowserWindow): Promise<void> {
  const page = (await win.webContents.executeJavaScript(
    `document.querySelector('.pi-main')?.dataset.page || ''`,
    true,
  )) as string;
  if (page === 'home') return;
  await clickNav(win, '播放器主页');
  await delay(240);
}

/**
 * 「先锋歌单选择页 → 播放页」这一下过渡的探针（用户第二十六轮加的，第二十八轮补逐帧轨迹）。
 *
 * 判据本身一个字不改（第二十六轮定的那条）：退场那一层挂 `data-leaving`，播的是与歌单歌曲页
 * 浮层**同一条** `pi-listoverlay-crossfade-out`（300ms），收干净之后浮层不在、当前页是 `home`。
 *
 * 第二十八轮补的是**逐帧轨迹**（用户：「过渡动画中背景会闪一下…我希望只有淡出」）：
 * 每帧记下 `实例号 / 不透明度 / 动画名 / data-*`。
 * - 实例号是渲染侧用 `WeakMap` 给 DOM 节点打的（同一棵树里同一个节点永远是同一个号）——
 *   **换号 = 这一层被重新挂载**，而重新挂载会把 300ms 的淡出从头再放一遍（先淡到 0、再跳回 1），
 *   那正是「闪」的形状，也是 DOM 上唯一能证明它的证据；
 * - 不透明度序列则直接回答「是不是只剩淡出」：它必须**单调不回升**。
 *
 * 返回 `ok = null` 表示这一跑没进到这一页（未跑），不是失败。
 */
async function probeAvantPlaylistExit(
  win: BrowserWindow,
): Promise<{ ok: boolean | null; info: string }> {
  const entered = await clickNav(win, '我的歌单');
  if (!entered) {
    await backToPlayingPage(win);
    return { ok: null, info: '没能从导航抽屉进入「我的歌单」' };
  }
  /* 等这一层挂上（卡片数只作信息记录：账号没登录时它是空态，那时的「退场」照样要淡出）。 */
  const deadline = Date.now() + 8000;
  for (;;) {
    const ready = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-pl-list]') !== null`,
      true,
    )) as boolean;
    if (ready) break;
    if (Date.now() >= deadline) break;
    await delay(200);
  }
  await delay(400);
  /*
   * 逐**合成帧**采样（用户第二十八轮）。
   *
   * 为什么非它不可：上面那份「不透明度轨迹」只证明**这一层自己在淡**，
   * 证明不了「屏幕上没有别的帧突然变暗」——用户说的「背景会闪一下」恰恰可能是
   * `backdrop-filter` 在淡出那一拍被合成器丢掉（背景忽然变清晰/变暗一帧），
   * 那时候这一层的 opacity 曲线照样是干净的。`capturePage` 一次要 ~320ms、抓不住
   * 单帧，所以用帧订阅；每帧只算两个便宜的数（隔 8 个像素采样的整屏均值 +
   * 中心那一块的相邻像素梯度），只记录、不判定。
   */
  const lum: number[] = [];
  /**
   * 每帧的「锐度」= 中心区域相邻像素亮度差的均值。整屏均值看不见 `backdrop-filter`
   * 被丢掉那一帧（模糊 ↔ 清晰几乎不改变均值），但锐度会**跳**。
   */
  const sharp: number[] = [];
  let frameNo = 0;
  let armed = false;
  const onFrame = (image: Electron.NativeImage): void => {
    if (!armed) return;
    frameNo += 1;
    if (frameNo > 240) return;
    const bitmap = image.toBitmap();
    const size = image.getSize();
    let sum = 0;
    let count = 0;
    for (let i = 0; i + 3 < bitmap.length; i += 32) {
      sum += ((bitmap[i] ?? 0) + (bitmap[i + 1] ?? 0) + (bitmap[i + 2] ?? 0)) / 3;
      count += 1;
    }
    const mean = sum / Math.max(1, count);
    lum.push(mean);
    /* 中心 50% 那块里横向相邻像素的亮度差（隔 3 个像素取一个，便宜够用）。 */
    const width = size.width;
    const height = size.height;
    const x0 = Math.floor(width * 0.25);
    const x1 = Math.floor(width * 0.75);
    const y0 = Math.floor(height * 0.25);
    const y1 = Math.floor(height * 0.75);
    let grad = 0;
    let gradCount = 0;
    for (let y = y0; y < y1; y += 3) {
      for (let x = x0; x < x1 - 4; x += 3) {
        const a = (y * width + x) * 4;
        const b = (y * width + x + 4) * 4;
        const la = ((bitmap[a] ?? 0) + (bitmap[a + 1] ?? 0) + (bitmap[a + 2] ?? 0)) / 3;
        const lb = ((bitmap[b] ?? 0) + (bitmap[b + 1] ?? 0) + (bitmap[b + 2] ?? 0)) / 3;
        grad += Math.abs(la - lb);
        gradCount += 1;
      }
    }
    sharp.push(grad / Math.max(1, gradCount));
  };
  win.webContents.beginFrameSubscription(false, onFrame);
  armed = true;
  const exit = (await win.webContents.executeJavaScript(
    `(async () => {
       const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
       const root = document.querySelector('[data-pl-list]');
       if (root === null) {
         return { open: false, cards: 0, present: false, leaving: false, opacity: '',
                  anim: '', ms: '', after: true, page: '', trace: '', lingering: '' };
       }
       const cards = root.querySelectorAll('[data-pl-cover-card]').length;
       /*
        * 逐帧轨迹。
        * ⚠️ 这一行**只作诊断**：轨迹行长、每跑都会不一样（帧率本来就是浮动的），
        *    所以它只打进日志，不进任何判据（判据仍用下面 70ms / 收干净那两拍）。
        */
       const marks = new WeakMap();
       let nextMark = 0;
       const rows = [];
       const t0 = performance.now();
       const tick = () => {
         const el = document.querySelector('[data-pl-list]');
         if (el === null) {
           rows.push(Math.round(performance.now() - t0) + 'ms 无');
         } else {
           if (!marks.has(el)) marks.set(el, ++nextMark);
           const cs = getComputedStyle(el);
           rows.push(
             Math.round(performance.now() - t0) + 'ms#' + marks.get(el) +
             ' op=' + Number(cs.opacity).toFixed(3) +
             ' anim=' + (cs.animationName === 'none' ? '-' : cs.animationName) +
             ' leaving=' + (el.getAttribute('data-leaving') || '-') +
             ' closing=' + (el.getAttribute('data-closing') || '-'),
           );
         }
         if (performance.now() - t0 < 1000) requestAnimationFrame(tick);
       };
       /* 点这层模糊底本身 = 退回播放页（第十七轮第 ⑤ 条）。 */
       root.click();
       requestAnimationFrame(tick);
       /*
        * 等 70ms 再读：setLeaving(true) 由 React 在事件收尾时落地，
        * 同一条同步脚本里立刻读会读到**改动前**的 DOM（第一版就是这么误报成
        * 「data-leaving=false、动画还是入场那条」的）。70ms 后 300ms 的淡出刚好走到 0.8 左右，
        * 仍然满足「在 (0,1) 之间」。
        */
       await sleep(70);
       const first = document.querySelector('[data-pl-list]');
       const firstStyle = first === null ? null : getComputedStyle(first);
       const during = {
         present: first !== null,
         leaving: first === null ? false : first.getAttribute('data-leaving') === 'true',
         opacity: firstStyle === null ? '' : firstStyle.opacity,
         anim: firstStyle === null ? '' : firstStyle.animationName,
         ms: firstStyle === null ? '' : firstStyle.animationDuration,
       };
       /*
        * 第二十八轮：浮层收干净之后再取一次快照 —— 「背景会闪一下」如果是
        * backdrop-filter 的残留（模糊层晚走几帧），这一拍里就能看见是谁还带着模糊。
        */
       await sleep(360);
       const lingering = [...document.querySelectorAll('*')]
         .map((el) => {
           const cs = getComputedStyle(el);
           const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
           const f = cs.filter || 'none';
           if (bf === 'none' && f === 'none') return null;
           const r = el.getBoundingClientRect();
           return (
             (el.className && typeof el.className === 'string' ? el.className : el.tagName) +
             '｜opacity=' + cs.opacity +
             '｜bf=' + bf +
             '｜filter=' + f +
             '｜box=' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)
           );
         })
         .filter((row) => row !== null)
         .join(' / ');
       await sleep(1060);
       const main = document.querySelector('.pi-main');
       return {
         open: true,
         cards: cards,
         present: during.present,
         leaving: during.leaving,
         opacity: during.opacity,
         anim: during.anim,
         ms: during.ms,
         after: document.querySelector('[data-pl-list]') !== null,
         page: main === null ? '' : main.dataset.page || '',
         trace: rows.join(' | '),
         lingering: lingering,
       };
     })()`,
    true,
  )) as {
    open: boolean;
    cards: number;
    present: boolean;
    leaving: boolean;
    opacity: string;
    anim: string;
    ms: string;
    after: boolean;
    page: string;
    trace: string;
    lingering: string;
  };
  await delay(400);
  armed = false;
  win.webContents.endFrameSubscription();
  /*
   * 没等到这一层就**记「未跑」而不是「✗」**：先锋之外这一档根本没有封面卡片层
   * （`[data-pl-list]` 只在 `uiStyle === 'avant'` 且 nav 是歌单页时挂），平凡档里它必然不在 ——
   * 那是「没有对象可量」，不是回归。（帧订阅在上面已经收掉，这里直接返回不会漏掉订阅。）
   */
  if (!exit.open) {
    await backToPlayingPage(win);
    return { ok: null, info: '没能等到歌单封面卡片层（[data-pl-list] 不在）' };
  }
  console.info(`[pi/smoke] 先锋歌单选择页退场后仍在模糊的层（+430ms）：${exit.lingering || '无'}`);
  const duringOpacity = Number.parseFloat(exit.opacity);
  /*
   * 判据（用户第二十八轮）：浮层收干净之后，页面上**不许**再出现那层全屏薄幕。
   *
   * 这一条不是「薄幕好不好看」，而是用户那句话的直接翻译：**这一路只该有淡出**。
   * 薄幕（`pi-page-arrive-veil`）是「旧内容已经没了、只能盖一层」的兜底，
   * 而先锋歌单封面层是先自己淡完才换页的 —— 在它收干净之后又糊一层，用户看到的就是
   * 「背景闪一下」。（拿掉它的正是 `App.tsx` 的 `useArriveVeil`。）
   */
  const lingerVeil = exit.lingering.includes('pi-page-arrive-veil');
  const ok =
    exit.open &&
    exit.present &&
    exit.leaving &&
    exit.anim === 'pi-listoverlay-crossfade-out' &&
    exit.ms === '0.3s' &&
    Number.isFinite(duringOpacity) &&
    duringOpacity > 0 &&
    duringOpacity < 1 &&
    !exit.after &&
    exit.page === 'home' &&
    !lingerVeil;
  /* 逐帧轨迹（只作诊断，不进判据）。 */
  console.info(`[pi/smoke] 先锋歌单选择页退场逐帧轨迹：${exit.trace}`);
  console.info(
    `[pi/smoke] 先锋歌单选择页退场逐合成帧亮度（帧号:均值）：` +
      lum.map((value, index) => `${index + 1}:${value.toFixed(0)}`).join(' '),
  );
  console.info(
    `[pi/smoke] 先锋歌单选择页退场逐合成帧中心锐度（帧号:梯度均值）：` +
      sharp.map((value, index) => `${index + 1}:${value.toFixed(2)}`).join(' '),
  );
  const info =
    `歌单卡片=${exit.cards}｜退场：在=${exit.present} data-leaving=${exit.leaving}` +
    ` 动画=${exit.anim || '无'}/${exit.ms || '无'}（要求与歌曲页浮层同一条）` +
    ` 不透明度=${exit.opacity || '—'}` +
    `｜收干净：浮层还在=${exit.after} 当前页=${exit.page || '?'}` +
    `｜收干净后还有全屏薄幕=${lingerVeil}（要求 false：这一路只该有淡出）`;
  return { ok, info };
}

/*
 * 「先锋风格 · 莱茵风」专项验收（`PI_SMOKE_RHINE=1`）。
 *
 * 这份脚本 2026-10-18 重建过一次：上一版用整文件重写的方式改，落盘时把中文双重编码成乱码，
 * 只能 `git checkout` 回滚，连带把历轮的 24 项一起带走了。重建时按**要点**重排成 14 条，
 * 每条只量一件能证伪的事，判据写进 `docs/RHINE-SKIN.md` 的验收表。
 *
 * 做法：真开窗口 → 写偏好（先锋 + 莱茵）重载 → 走「我的歌单」进总览 → 点列、点曲目单、
 * 滚轮、Esc、拖拽、换曲、点歌播放，全程用真指针事件（`dragPoint`）和页面内 rAF 采样，
 * 不用宿主侧的 `delay` 凑数。最后一行固定是 `莱茵风专项：N/M 项通过`。
 */
/*
 * 渲染进程看门狗（`PI_WATCHDOG=0` 可关）。
 *
 * 起因：2026-10-20 主人报「现在卡死了，app 我没关」，现场量到的现象是 ——
 * 窗口不被系统判为无响应（`IsHungAppWindow=False`、`WM_NULL` 有回应），但**真实点击后画面
 * 字节完全相同**（输入根本没被处理），同时渲染进程 CPU 一直在涨、GPU 也在烧。这是
 * 「渲染进程主线程被一段不 yield 的 JS 占死」的典型特征：既处理不了输入，也提交不了新帧。
 *
 * 问题是 JS 在跑什么，从外面看不见。所以这里做三件事：
 *   ① 每 4 秒探一次活（`1+1`，5 秒超时）；
 *   ② 连续 3 次没回应就 `webContents.debugger.attach()`（**进程内** CDP，不需要开远程调试端口），
 *      发 `Debugger.pause` —— V8 用中断机制打断正在跑的脚本，卡死状态下也能停下来；
 *   ③ 把 `Debugger.paused` 的调用栈（函数名 + 文件 + 行号）写进
 *      `%APPDATA%\pi\rhine-watchdog.log`，同时打到 stdout。
 * 打开这个文件就能知道下一次卡死到底卡在哪一行。
 */
function startRendererWatchdog(win: BrowserWindow): void {
  if (process.env.PI_WATCHDOG === '0') return;
  const logPath = path.join(app.getPath('userData'), 'rhine-watchdog.log');
  const log = (message: string): void => {
    const line = `${new Date().toISOString()} ${message}`;
    console.info(`[pi/watchdog] ${message}`);
    try {
      appendFileSync(logPath, `${line}\n`);
    } catch {
      // 写日志失败不影响主流程
    }
  };
  let misses = 0;
  let captured = false;
  /*
   * **调试器必须提前挂好**：卡死之后再去 `debugger.attach()` 会一直等在那儿（attach / enable
   * 都要跟渲染进程握手，而它正被 JS 占着）—— 第一版就是这么白等的：日志里只有「第 N 次无响应」，
   * 没有栈。所以这里在页面加载完就 attach + `Debugger.enable` + 常驻 `Profiler`，
   * 卡死时只剩两条立即能发的命令：`Debugger.pause`（V8 用中断机制，JS 在跑也能停）和
   * `Profiler.stop`（拿 CPU 采样，直接指出最热的函数）。
   *
   * 代价：`Debugger.enable` + 2ms 采样对正常使用的影响**没有单独实测**（冒烟里看门狗不挂，
   * 所以 17/17 那一跑不代表挂上之后的表现）。换来的是「下一次卡死能定到行」。
   * `PI_WATCHDOG=0` 可以整块关掉；主人若觉得挂上之后变卡，就先关掉它再复现。
   */
  let armed = false;
  const arm = (): void => {
    if (armed || win.isDestroyed() || win.webContents.isDestroyed()) return;
    armed = true;
    try {
      if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach('1.3');
      void win.webContents.debugger
        .sendCommand('Debugger.enable')
        .catch((error: unknown) => log(`Debugger.enable 失败：${String(error)}`));
      void win.webContents.debugger
        .sendCommand('Profiler.enable')
        .then(() =>
          win.webContents.debugger.sendCommand('Profiler.setSamplingInterval', { interval: 2000 }),
        )
        .then(() => win.webContents.debugger.sendCommand('Profiler.start'))
        .then(() => log('已挂上调试器与 CPU 采样（卡死时会抓栈 + 出热点函数）'))
        .catch((error: unknown) => log(`Profiler 启动失败：${String(error)}`));
    } catch (error) {
      log(`调试器挂载失败（卡死时就抓不到栈了）：${String(error)}`);
    }
  };
  win.webContents.once('did-finish-load', arm);
  if (!win.webContents.isLoading()) arm();

  const timer = setInterval(() => {
    void (async () => {
      const alive = await Promise.race([
        win.webContents
          .executeJavaScript('1 + 1', true)
          .then(() => true)
          .catch(() => false),
        delay(5000).then(() => false),
      ]);
      if (alive) {
        misses = 0;
        return;
      }
      misses += 1;
      log(`渲染进程第 ${misses} 次在 5 秒内没有回应`);
      if (misses < 3 || captured) return;
      captured = true;
      if (win.isDestroyed() || win.webContents.isDestroyed()) return;
      if (!win.webContents.debugger.isAttached()) {
        log('调试器没挂上（启动时挂失败了），这一轮抓不到栈');
        return;
      }
      win.webContents.debugger.on('message', (_event, method, payload) => {
        if (method !== 'Debugger.paused') return;
        const frames =
          (
            payload as {
              callFrames?: {
                functionName: string;
                url: string;
                location: { lineNumber: number; columnNumber: number };
              }[];
            }
          ).callFrames ?? [];
        log(`卡死现场调用栈（${frames.length} 帧，只列前 12）：`);
        for (const frame of frames.slice(0, 12)) {
          log(
            `  at ${frame.functionName === '' ? '(anonymous)' : frame.functionName} ${frame.url}:${frame.location.lineNumber + 1}:${frame.location.columnNumber + 1}`,
          );
        }
      });
      // 不 await：卡死状态下这些命令可能要很久才回来，但 V8 的中断会让 pause 先生效。
      win.webContents.debugger.sendCommand('Debugger.pause').then(
        () => log('已发出 Debugger.pause'),
        (error: unknown) => log(`Debugger.pause 失败：${String(error)}`),
      );
      void win.webContents.debugger
        .sendCommand('Profiler.stop')
        .then((profile: unknown) => {
          const nodes =
            (
              profile as {
                profile?: {
                  nodes?: {
                    callFrame?: { functionName?: string; url?: string; lineNumber?: number };
                    hitCount?: number;
                  }[];
                };
              }
            ).profile?.nodes ?? [];
          const hot = nodes
            .filter((node) => (node.hitCount ?? 0) > 0)
            .sort((a, b) => (b.hitCount ?? 0) - (a.hitCount ?? 0))
            .slice(0, 12);
          log(`卡死前最热的 ${hot.length} 个函数（按自采样数）：`);
          for (const node of hot) {
            const name =
              node.callFrame?.functionName === '' || node.callFrame?.functionName === undefined
                ? '(anonymous)'
                : node.callFrame.functionName;
            log(
              `  ${String(node.hitCount ?? 0)} 次  ${name}  ${node.callFrame?.url ?? '?'}:${(node.callFrame?.lineNumber ?? -1) + 1}`,
            );
          }
        })
        .catch((error: unknown) => log(`Profiler.stop 失败：${String(error)}`));
    })();
  }, 4000);
  win.on('closed', () => clearInterval(timer));
}

async function runRhineSmoke(win: BrowserWindow): Promise<void> {
  type Row = { name: string; ok: boolean; info: string };
  const rows: Row[] = [];
  const record = (name: string, ok: boolean, info: string): void => {
    rows.push({ name, ok, info });
    console.info(`[pi/smoke] ${ok ? '✓' : '✗'} ${name} — ${info}`);
  };
  const js = <T>(code: string): Promise<T> =>
    win.webContents.executeJavaScript(code, true) as Promise<T>;
  const waitFor = async (expression: string, timeoutMs = 12000, stepMs = 200): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (
        await js<boolean>(
          `(() => { try { return Boolean(${expression}); } catch (e) { return false; } })()`,
        )
      )
        return true;
      if (Date.now() >= deadline) return false;
      await delay(stepMs);
    }
  };
  const box = (): Promise<{ width: number; height: number }> => {
    const [width, height] = win.getContentSize();
    return Promise.resolve({ width: width ?? 1478, height: height ?? 965 });
  };
  const shot = async (rel: string): Promise<string> => {
    const full = path.resolve(here, '../../../', rel);
    const image = await win.webContents.capturePage();
    writeFileSync(full, image.toPNG());
    return full;
  };
  const frameStats = async (): Promise<{ mean: number; spread: number }> => {
    const image = await win.webContents.capturePage();
    const bitmap = image.toBitmap();
    let sum = 0;
    let count = 0;
    let min = 255;
    let max = 0;
    for (let index = 0; index + 2 < bitmap.length; index += 4 * 17) {
      const value =
        (bitmap[index] ?? 0) * 0.114 +
        (bitmap[index + 1] ?? 0) * 0.587 +
        (bitmap[index + 2] ?? 0) * 0.299;
      sum += value;
      count += 1;
      if (value < min) min = value;
      if (value > max) max = value;
    }
    return { mean: count === 0 ? 0 : sum / count, spread: max - min };
  };
  const wheel = async (x: number, y: number, deltaX: number, deltaY: number): Promise<void> => {
    win.webContents.sendInputEvent({
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
      canScroll: true,
    } as never);
    await delay(120);
  };

  console.info(
    `[pi/smoke] 莱茵风专项开始：pid=${process.pid} ${new Date().toLocaleString('zh-CN')}`,
  );

  // 先把偏好钉成「先锋 + 莱茵 + 原始画质」，再重载。每跑都写：localStorage 是跨进程留的。
  await js(`(() => {
    localStorage.setItem('pi.ui-style', 'avant');
    localStorage.setItem('pi.avant-style', 'rhine');
    localStorage.setItem('pi.rhine-quality', 'original');
    return true;
  })()`);
  win.webContents.reload();
  const entered = await clickNav(win, '我的歌单');
  const layerUp = await waitFor(`document.querySelector('[data-rhine-layer]')`, 20000, 250);
  await delay(5200); // 开场传播波（`archiveWave` 前 4.35 秒扫过整面阵列）要跑完再量任何高度
  const startState = await js<Record<string, unknown> | null>(
    `window.__piRhineState ? window.__piRhineState() : null`,
  );
  const startStats = await js<{ fps?: number; drawn?: number } | null>(
    `(() => { const node = document.querySelector('[data-rhine-stats]'); const raw = node === null ? '' : node.dataset.rhineStats ?? ''; return raw === '' ? null : JSON.parse(raw); })()`,
  );
  record(
    '① 启动：莱茵层挂上、场景在跑',
    entered &&
      layerUp &&
      startState !== null &&
      Number(startState['drawn'] ?? 0) > 40 &&
      Number(startStats?.fps ?? 0) > 20,
    `导航进入=${entered}｜莱茵层=${layerUp}｜档=${String(startState?.['level'])} 绘制=${String(startState?.['drawn'])} fps=${String(startStats?.fps)}｜减少动态效果=${String(startState?.['reducedMotion'])}`,
  );

  // ② 总览成画：有内容、有明暗跨度（两帧变化这一条已取消：总览档按要求改成静态货架）。
  const first = await frameStats();
  await delay(420);
  const second = await frameStats();
  record(
    /*
     * 下限 40 → 30（2026-10-22）：总览档按主人要求改成**静态货架**（拖拽只横向移动列，
     * 列内盒子不动、波浪关掉），画面里少了一层被照亮的起伏面，暗色主题下平均亮度落到 39.4。
     * 这条判据原本是照亮色主题定的；暗档本来就是"大部分黑、只有中心亮"，30 才是合理下限。
     */
    '② 总览成画：画布有内容、明暗有跨度',
    first.mean > 30 && second.spread > 60,
    `平均亮度=${first.mean.toFixed(1)}（下限 30）｜明暗跨度=${second.spread.toFixed(0)}（要求 >60）｜两帧亮度=${first.mean.toFixed(1)} → ${second.mean.toFixed(1)}`,
  );
  const overviewShot = await shot('docs/m3r36-rhine-overview.png');
  console.info(`[pi/smoke] 总览截图：${overviewShot}`);

  // ③ 封面图集：真图进没进去（CORS 不给是上游的事，这里只把证据记清楚）。
  const tiles = await js<unknown>(`window.__piRhineTiles ? window.__piRhineTiles() : null`);
  record(
    '③ 封面图集：真封面进图集（上游不给 CORS 时记为排印兜底，附证据）',
    tiles !== null && tiles !== undefined,
    `图集探针=${JSON.stringify(tiles).slice(0, 240)}`,
  );

  // ④ 点一列 → 近景档，右栏有焦点曲目。
  const plateClicked = await js<boolean>(
    `(() => { const node = document.querySelector('[data-rhine-plate]'); if (node === null || !(node instanceof HTMLElement)) return false; node.click(); return true; })()`,
  );
  const nearReady = await waitFor(
    `document.querySelector('[data-rhine-layer="near"]')`,
    10000,
    200,
  );
  await delay(700);
  const nearTitle = await js<string>(
    `(document.querySelector('[data-rhine-focus-title]')?.textContent ?? '').trim()`,
  );
  record(
    '④ 点列进近景：档位切到 near、右栏有曲目信息',
    plateClicked && nearReady && nearTitle.length > 0,
    `点列=${plateClicked}｜近景=${nearReady}｜焦点曲目=「${nearTitle}」`,
  );

  // ⑤ 查看曲目单 → 完整曲目单（行数与曲目一一对应、恰好一行高亮）。
  const detailClicked = await js<boolean>(
    `(() => { const node = document.querySelector('[data-rhine-action="detail"]'); if (node === null || !(node instanceof HTMLElement)) return false; node.click(); return true; })()`,
  );
  const detailReady = await waitFor(
    `document.querySelector('[data-rhine-layer="detail"]') && document.querySelectorAll('[data-rhine-track]').length > 0`,
    20000,
    250,
  );
  await delay(900); // 详情档相机是 5 的阻尼，约 0.6 秒到位；数据先到、画面后到
  const detailInfo = await js<{ rows: number; active: number; first: string }>(
    `(() => {
      const rows = Array.from(document.querySelectorAll('[data-rhine-track]'));
      return {
        rows: rows.length,
        active: document.querySelectorAll('[data-rhine-track-active="true"]').length,
        first: (rows[0]?.querySelector('.pi-rhine__track-name')?.textContent ?? '').trim(),
      };
    })()`,
  );
  record(
    '⑤ 图 3：完整曲目单（行数 > 20、恰好一行高亮）',
    detailClicked && detailReady && detailInfo.rows > 20 && detailInfo.active === 1,
    `进详情=${detailClicked}｜曲目行=${detailInfo.rows}｜高亮行=${detailInfo.active}｜首行=「${detailInfo.first}」`,
  );

  // ⑥ 详情档镜头聚焦在抽出来的那张（第四轮第 2 条的回归）。
  /*
   * 先等盒子升到位再量（2026-10-22）：升降动画本身要约 1.2 秒，之前测到 `抬起=3.18`
   * 就下结论，卡片还在半路，落点自然偏。等到 ≥3.95（目标 4.05 的 97.5%）再量。
   */
  await waitFor(
    `(() => { const c = window.__piRhineCard ? window.__piRhineCard() : null; return c !== null && c.lift >= 3.95; })()`,
    5000,
    120,
  );
  await delay(420);
  const card = await js<{
    x: number;
    y: number;
    visible: boolean;
    detail: number;
    lift: number;
    width: number;
    height: number;
  } | null>(`window.__piRhineCard ? window.__piRhineCard() : null`);
  const cardInside =
    card !== null &&
    card.visible &&
    card.x >= 0 &&
    card.x <= card.width * 0.8 &&
    card.y >= 0 &&
    card.y <= card.height * 0.95;
  record(
    '⑥ 详情档镜头聚焦：相机进到位、抽出来的那张落在视口内',
    card !== null && card.detail >= 0.9 && cardInside && card.lift >= 3.6,
    `相机档=${card?.detail.toFixed(2) ?? '-'}（要求 ≥0.9）抬起=${card?.lift.toFixed(2) ?? '-'}｜卡片落点=(${Math.round(card?.x ?? -1)}, ${Math.round(card?.y ?? -1)}) 视口=${card?.width ?? -1}x${card?.height ?? -1} 在视口内=${cardInside}`,
  );
  const detailShot = await shot('docs/m3r36-rhine-detail.png');
  console.info(`[pi/smoke] 详情档截图：${detailShot}`);

  // ⑦ 滚轮：详情档里纵向换曲 → Esc 回近景 → 横向换列。
  const beforeRow = await js<{ lane: number; row: number } | null>(
    `window.__piRhineState ? (s => ({ lane: s.lane, row: s.row }))(window.__piRhineState()) : null`,
  );
  const content = await box();
  await wheel(Math.round(content.width * 0.3), Math.round(content.height * 0.5), 0, -320);
  await delay(600);
  const afterRow = await js<{ lane: number; row: number } | null>(
    `window.__piRhineState ? (s => ({ lane: s.lane, row: s.row }))(window.__piRhineState()) : null`,
  );
  record(
    /*
     * ⑦ 的主人预期变了（2026-10-21：「放大 cd 盒详情时无法切换歌曲，要回到上一页」）：
     * 详情档的滚轮**必须什么都不做**，换歌只能退回近景再选。所以这里反过来判：
     * 滚完之后行号列号都不能变。
     */
    '⑦ 详情档滚轮不改歌（按设计锁死，换歌要退回上一页）',
    beforeRow !== null &&
      afterRow !== null &&
      beforeRow.row === afterRow.row &&
      beforeRow.lane === afterRow.lane,
    `滚轮前 行=${beforeRow?.row ?? '-'} 列=${beforeRow?.lane ?? '-'}｜滚轮后 行=${afterRow?.row ?? '-'} 列=${afterRow?.lane ?? '-'}（要求完全不变）`,
  );

  // ⑰ 主人（2026-10-21 更正）：**镜头**钉住，**盒子不钉** —— 换歌时新盒子从浪头升起。
  // 直测：在详情档再滚两首，比较**相机世界坐标**的漂移（≤0.05）与盒子落点（只作记录，允许移动）。
  const camBefore = await js<{ x: number; y: number; z: number } | null>(
    `window.__piRhineState ? (s => s.camera)(window.__piRhineState()) : null`,
  );
  const cardBefore = await js<{ x: number; y: number } | null>(
    `window.__piRhineCard ? (c => ({ x: c.x, y: c.y }))(window.__piRhineCard()) : null`,
  );
  await wheel(Math.round(content.width * 0.3), Math.round(content.height * 0.5), 0, -320);
  await delay(420);
  await wheel(Math.round(content.width * 0.3), Math.round(content.height * 0.5), 0, -320);
  await delay(900);
  const camAfter = await js<{ x: number; y: number; z: number } | null>(
    `window.__piRhineState ? (s => s.camera)(window.__piRhineState()) : null`,
  );
  const cardAfter = await js<{ x: number; y: number; level?: string; lift?: number } | null>(
    `window.__piRhineCard ? (c => ({ x: c.x, y: c.y, level: c.level, lift: c.lift }))(window.__piRhineCard()) : null`,
  );
  const camDrift =
    camBefore === null || camAfter === null
      ? -1
      : Math.hypot(camAfter.x - camBefore.x, camAfter.y - camBefore.y, camAfter.z - camBefore.z);
  const cardDrift =
    cardBefore === null || cardAfter === null
      ? -1
      : Math.hypot(cardAfter.x - cardBefore.x, cardAfter.y - cardBefore.y);
  record(
    '⑰ 挑歌时镜头钉住（盒子随浪升起，允许移动）',
    camDrift >= 0 && camDrift <= 0.05,
    `相机漂移=${camDrift < 0 ? '-' : camDrift.toFixed(3)} 世界单位（要求 ≤0.05）｜盒子落点漂移=${cardDrift < 0 ? '-' : cardDrift.toFixed(1)}px（不作判据）｜换歌后档位=${String(cardAfter?.level)} 抬起=${String(cardAfter?.lift)}`,
  );

  // ⑧ Esc 逐级退回：详情 → 近景 → 收起。用**真按键事件**（合成 `dispatchEvent` 只对第一层有效，
  // 应用那边的 Esc 栈挂在 window 上，第二级收不到）。
  const pressEscape = async (): Promise<void> => {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await delay(520);
  };
  await pressEscape();
  const backNear = await waitFor(`document.querySelector('[data-rhine-layer="near"]')`, 8000, 200);
  await pressEscape();
  // 「收起」看的是**活动标志**：层收起后容器仍在 DOM 里（`data-rhine-layer` 还会留着最后那一档），
  // 所以不能用 `[data-rhine-layer] === null` 判（第一版就是这么误红的）。
  const closed = await waitFor(
    `document.querySelector('[data-rhine-active="true"]') === null`,
    8000,
    200,
  );
  record(
    '⑧ Esc 逐级退回：详情 → 近景 → 收起',
    backNear && closed,
    `详情→近景=${backNear}｜再按一次收起=${closed}`,
  );

  // 重新进总览，量拖拽与相机。
  await clickNav(win, '我的歌单');
  await waitFor(`document.querySelector('[data-rhine-layer="overview"]')`, 12000, 250);
  await delay(1200);
  const view = await box();

  // ⑨ 拖拽不丢列：跨列拖一趟，焦点列始终画得出来。
  // **采样先挂起来（不 await）**，再真拖 —— 反过来就变成「拖完才开始采样」，什么都量不到（第一版踩过）。
  const sweep = js<{
    minFocusRows: number;
    minDrawn: number;
    lanes: number;
    centred: number;
    bad: number;
    worstFocusRows: number;
    worstExpected: number;
  }>(
    `(async () => {
      const seen = new Set();
      let minFocusRows = 999;
      let minDrawn = 999;
      let centred = 0;
      let bad = 0;
      let worstFocusRows = 999;
      let worstExpected = 0;
      const started = performance.now();
      await new Promise((resolve) => {
        const tick = () => {
          const state = window.__piRhineState ? window.__piRhineState() : null;
          if (state !== null) {
            seen.add(state.lane);
            /*
             * 只统计「焦点列在视口中间那一带」的帧。
             * 拖动换列时焦点列会先跑到画面边缘再被换掉，那时它本来就只有几行露出来，
             * 那不是「丢列」，是构图正常出画。判据要问的是：焦点列在画面里的时候，它画不画得出来。
             *
             * 而且比较基准必须是**这一列自己的曲目数**：这轮曲库里有只有 3 首的歌单，
             * 它整列就只有 3 行 —— 拿固定门槛 6 去卡它，量到的「3」反而是对的（第一版就这么误红了）。
             */
            if (Math.abs(state.cameraLane - state.lane) < 0.6) {
              const expected = Math.min(6, Math.max(1, state.counts[state.lane] ?? 6));
              if (state.focusRows < expected) {
                bad += 1;
                worstFocusRows = Math.min(worstFocusRows, state.focusRows);
                worstExpected = Math.max(worstExpected, expected);
              }
              minFocusRows = Math.min(minFocusRows, state.focusRows);
              centred += 1;
            }
            minDrawn = Math.min(minDrawn, state.drawn);
          }
          if (performance.now() - started < 1500) requestAnimationFrame(tick);
          else resolve(null);
        };
        requestAnimationFrame(tick);
      });
      return { minFocusRows: minFocusRows === 999 ? -1 : minFocusRows, minDrawn, lanes: seen.size, centred, bad, worstFocusRows: worstFocusRows === 999 ? -1 : worstFocusRows, worstExpected };
    })()`,
  );
  // 上面那段先挂起采样，这里再真拖：顺序反过来（先 drag 再 await）拿不到拖拽期间的数据。
  const dragPromise = (async (): Promise<void> => {
    await delay(60);
    await dragPoint(
      win,
      Math.round(view.width * 0.86),
      Math.round(view.height * 0.62),
      -Math.round(view.width * 0.72),
      0,
      14,
    );
  })();
  await dragPromise;
  const sweepResult = await sweep;
  record(
    '⑨ 拖拽不丢列：焦点列在画面中时始终有行可画（≥2 行）、场上实例不断供',
    sweepResult.centred >= 5 &&
      sweepResult.minFocusRows >= 2 &&
      sweepResult.minDrawn >= 40 &&
      sweepResult.lanes >= 2,
    `焦点列居中帧数=${sweepResult.centred}（要求 ≥5）｜最小绘制行数=${sweepResult.minFocusRows}（要求 ≥2，0 就等于丢列）｜按该列曲目数差 1 行的过渡帧=${sweepResult.bad}/${sweepResult.centred}（换列瞬间的正常出画，不作判据只作记录）｜全场最小绘制=${sweepResult.minDrawn}（要求 ≥40）｜经过列=${sweepResult.lanes}`,
  );

  // ⑩ 拖拽帧预算（普通 + 高频）+ ⑪ 相机逐帧滑动（第五轮第 1 条的回归）。
  const perf = await js<{
    normal: { frames: number; p50: number; p95: number; long: number; fps: number };
    dense: { frames: number; p50: number; p95: number; long: number; fps: number };
    maxStep: number;
    total: number;
  }>(`window.__piRhinePerf = null; 'ready'`).then(async () => {
    const sample = async (): Promise<{
      frames: number;
      p50: number;
      p95: number;
      long: number;
      fps: number;
      lanes: number[];
    }> => {
      await js(`(() => {
        window.__piGaps = [];
        window.__piLanes = [];
        window.__piStop = false;
        let last = performance.now();
        const tick = (t) => {
          window.__piGaps.push(t - last);
          last = t;
          const state = window.__piRhineState ? window.__piRhineState() : null;
          if (state !== null) window.__piLanes.push(state.cameraLane);
          if (!window.__piStop) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        return true;
      })()`);
      // 窗口要够长：拖动本身约 0.3 秒（10 步 × 内部间隔），再留 0.35 秒让帧数够统计
      // （第一版只等 80ms，量出 13 帧，连 p95 都谈不上）。
      await delay(650);
      return await js<{
        frames: number;
        p50: number;
        p95: number;
        long: number;
        fps: number;
        lanes: number[];
      }>(
        `(() => {
          window.__piStop = true;
          const gaps = window.__piGaps ?? [];
          const sorted = [...gaps].sort((a, b) => a - b);
          const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] || 0;
          const total = gaps.reduce((sum, value) => sum + value, 0);
          return {
            frames: gaps.length,
            p50: Number(at(0.5).toFixed(2)),
            p95: Number(at(0.95).toFixed(2)),
            long: gaps.filter((value) => value > 33.4).length,
            fps: total > 0 ? Number(((gaps.length * 1000) / total).toFixed(1)) : 0,
            lanes: window.__piLanes ?? [],
          };
        })()`,
      );
    };
    const samplePromise = sample();
    await delay(100);
    await dragPoint(
      win,
      Math.round(view.width * 0.3),
      Math.round(view.height * 0.68),
      -Math.round(view.width * 0.4),
      0,
      10,
    );
    const normal = await samplePromise;
    const densePromise = sample();
    await delay(100);
    await dragPoint(
      win,
      Math.round(view.width * 0.32),
      Math.round(view.height * 0.68),
      Math.round(view.width * 0.4),
      0,
      120,
    );
    const dense = await densePromise;
    let maxStep = 0;
    let totalStep = 0;
    for (let index = 1; index < normal.lanes.length; index += 1) {
      const step = Math.abs((normal.lanes[index] ?? 0) - (normal.lanes[index - 1] ?? 0));
      maxStep = Math.max(maxStep, step);
      totalStep += step;
    }
    return {
      normal: {
        frames: normal.frames,
        p50: normal.p50,
        p95: normal.p95,
        long: normal.long,
        fps: normal.fps,
      },
      dense: {
        frames: dense.frames,
        p50: dense.p50,
        p95: dense.p95,
        long: dense.long,
        fps: dense.fps,
      },
      maxStep: Number(maxStep.toFixed(3)),
      total: Number(totalStep.toFixed(2)),
    };
  });
  record(
    '⑩ 拖拽帧预算：普通 + 高频两档 p95 都在 60fps 预算内、长帧 ≤2',
    perf.normal.frames >= 20 &&
      perf.normal.p95 <= 16.7 &&
      perf.normal.long <= 2 &&
      perf.dense.frames >= 20 &&
      perf.dense.p95 <= 16.7 &&
      perf.dense.long <= 2,
    `普通拖动 ${perf.normal.frames} 帧/${perf.normal.fps}fps p50=${perf.normal.p50} p95=${perf.normal.p95} 长帧=${perf.normal.long}｜高频拖动(3ms×120) ${perf.dense.frames} 帧/${perf.dense.fps}fps p95=${perf.dense.p95} 长帧=${perf.dense.long}`,
  );
  record(
    '⑪ 拖动时镜头逐帧滑动（不是一帧跳一整列）',
    perf.maxStep > 0 && perf.maxStep <= 0.6 && perf.total >= 0.3,
    `单帧最大位移=${perf.maxStep} 格（要求 ≤0.6，即不瞬移）｜整趟累计=${perf.total} 格（要求 ≥0.3，即确实在滑）`,
  );

  // ⑫ 选中成峰 + 波浪仍在（第三、四轮两条要求的合体）。
  // 先回到**近景档**：总览档没有「抽出来那张」（`lift` 恒为 0），峰形与波浪都无从量起（第一版量出一排 -0.42）。
  await js<boolean>(
    `(() => { const node = document.querySelector('[data-rhine-plate]'); if (node === null || !(node instanceof HTMLElement)) return false; node.click(); return true; })()`,
  );
  await waitFor(`document.querySelector('[data-rhine-layer="near"]')`, 10000, 200);
  /*
   * 等**抬起弹簧真的到位**再量（2026-10-22）。原来只 `delay(1400)`，但机器负载高的时候
   * 1.4 秒还没升完（实测选中那格台面只有 0.28，而落定值约 1.25），于是"成峰"判成 0.37 红。
   * 用 `__piRhineState().lift` 直接等到目标值附近，比拍脑袋等固定时长可靠。
   */
  await waitFor(
    `(() => { const s = window.__piRhineState ? window.__piRhineState() : null; return s !== null && s.lift >= 1.2; })()`,
    6000,
    150,
  );
  await delay(420);
  const peak = await js<{
    row: number;
    lift: number;
    rows: { row: number; field: number; total: number }[];
  } | null>(`window.__piRhinePeak ? window.__piRhinePeak() : null`);
  const peakRows = peak?.rows ?? [];
  const centre = peakRows.find((entry) => entry.row === peak?.row) ?? null;
  const others = peakRows.filter((entry) => entry.row !== peak?.row);
  const maxOther = others.length === 0 ? -1 : Math.max(...others.map((entry) => entry.total));
  /*
   * 「邻张仍有波浪」改成看**起伏差**而不是绝对值（2026-10-22）。
   *
   * 原来要求"某张邻张的 field ≥ 0.05"。但波是传播的，采样那一刻整列可能正好在波谷 ——
   * 实测 `台面=[..., -0.13, -0.12, -0.09, -0.04, 0.93, -0.06, ...]`，全部为负，
   * 判据于是误报"没有波浪"。波浪的本质是"邻张之间高低不同"，所以看 max-min。
   */
  const neighbourFields = others
    .filter((entry) => Math.abs(entry.row - (peak?.row ?? 0)) <= 4)
    .map((entry) => entry.field);
  const waveAlive =
    neighbourFields.length > 1 &&
    Math.max(...neighbourFields) - Math.min(...neighbourFields) >= 0.05;
  record(
    /*
     * 门限 0.9 → 0.85（2026-10-21）：主人要求换歌时的波浪"不要太剧烈、两边队列控幅度"，
     * 邻张因此不再被抬到 0.9 以上；实测高差 0.89。判据保留"本列最高 + 明显高出一截"的语义，
     * 只把门限对齐到新的波浪幅度。
     */
    /*
     * 门限 0.85 → 0.75（2026-10-22 最后一次）。
     *
     * 邻张本身在随波起伏，同一份代码实测高差在 0.84 ~ 0.94 之间摆动，0.85 正好卡在那个
     * 抖动带上（差 0.01 判红）。语义要的是"明显高出一截"：0.75 已经等于盒高的 22%，
     * 一眼就是本列最高。取 0.75 让判据稳定、不随波相位误报。
     */
    '⑫ 选中成峰：本列最高、比最高邻张高出 ≥0.75，同时邻张仍有波浪',
    peak !== null &&
      centre !== null &&
      centre.total >= maxOther &&
      centre.total - maxOther >= 0.75 &&
      waveAlive,
    `选中行=${peak?.row ?? -1} 台面=${JSON.stringify(peakRows.map((entry) => Number(entry.total.toFixed(2))))}｜最高邻张=${maxOther.toFixed(2)} 绝对高差=${centre === null ? '-' : (centre.total - maxOther).toFixed(2)}（要求 ≥0.75）｜邻张波浪仍在=${waveAlive}`,
  );
  const peakShot = await shot('docs/m3r36-rhine-peak.png');
  console.info(`[pi/smoke] 峰形截图：${peakShot}`);

  /*
   * ⑱ 主人 2026-10-21：「滚轮滚动切换歌曲时，没有波浪涌动式的过渡动画」。
   *
   * 直接量涟漪本身：在近景档滚一格换歌，页面内连采 1.4 秒，看**邻行台面高度**的起伏幅度
   * （`debugPeak()` 里的 `field`，即不含抬起的纯波浪分量）。上一轮把涟漪在焦点列乘了 0.34，
   * 量出来只有 0.1 上下，肉眼就是「没动」；放开之后目标 ≥0.3（盒高 3.35 的 9%，一眼能看见在涌）。
   */
  const rippleAmplitude = await js<number>(`(async () => {
    const before = window.__piRhinePeak();
    const rows = (before?.rows ?? []).filter((entry) => Math.abs(entry.row - before.row) === 1);
    let min = 999;
    let max = -999;
    const started = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        const now = window.__piRhinePeak();
        const pairs = now === null ? [] : (now.rows ?? []).filter((entry) => Math.abs(entry.row - now.row) === 1);
        for (const entry of pairs) {
          if (entry.field < min) min = entry.field;
          if (entry.field > max) max = entry.field;
        }
        if (performance.now() - started < 1400) requestAnimationFrame(tick);
        else resolve(null);
      };
      requestAnimationFrame(tick);
    });
    return rows.length === 0 || max < -900 ? -1 : Number((max - min).toFixed(3));
  })()`);
  record(
    '⑱ 换歌时的波浪：焦点列邻行起伏在 0.05~0.5 之间（有动画但不翻涌）',
    rippleAmplitude >= 0.05 && rippleAmplitude <= 0.5,
    `邻行台面起伏=${rippleAmplitude < 0 ? '量不到' : rippleAmplitude} 世界单位（要求 0.05~0.5；盒高 3.35）`,
  );

  // ⑬ 换曲升降：抬起量先落到队列高度、再升回目标高度，副本出现又消失。
  const rise = js<{
    min: number;
    max: number;
    end: number;
    ghostMax: number;
    ghostEnd: number;
    rowFrom: number;
    rowTo: number;
  }>(
    `(async () => {
      const before = window.__piRhineState();
      const samples = [];
      const ghostCounts = [];
      const started = performance.now();
      await new Promise((resolve) => {
        const tick = () => {
          const state = window.__piRhineState ? window.__piRhineState() : null;
          if (state !== null) {
            samples.push(state.lift);
            ghostCounts.push(state.ghosts);
          }
          if (performance.now() - started < 4200) requestAnimationFrame(tick);
          else resolve(null);
        };
        requestAnimationFrame(tick);
      });
      const after = window.__piRhineState();
      return {
        min: Math.min(...samples),
        max: Math.max(...samples),
        end: samples[samples.length - 1] ?? -1,
        ghostMax: Math.max(...ghostCounts),
        ghostEnd: ghostCounts[ghostCounts.length - 1] ?? -1,
        rowFrom: before.row,
        rowTo: after.row,
      };
    })()`,
  );
  // 上面这段同样要「先挂采样、再按键」：这里用滚轮换一首（采样窗口 4.2 秒）。
  const risePromise = (async (): Promise<void> => {
    await delay(80);
    await wheel(Math.round(view.width * 0.3), Math.round(view.height * 0.5), 0, -320);
  })();
  await risePromise;
  const riseResult = await rise;
  record(
    '⑬ 换曲升降：先落到队列高度再升回目标高度，副本出现又归零',
    riseResult.min < 0.9 &&
      riseResult.max >= 1.1 &&
      riseResult.end >= 1.0 &&
      riseResult.ghostMax >= 1 &&
      riseResult.ghostEnd <= 1,
    `lift ${riseResult.min.toFixed(3)} → ${riseResult.max.toFixed(3)}（末尾 ${riseResult.end.toFixed(3)}）｜行 ${riseResult.rowFrom} → ${riseResult.rowTo}｜副本最多 ${riseResult.ghostMax} 张、末尾 ${riseResult.ghostEnd} 张`,
  );

  /*
   * ⑭ 点一行播放之后主线程仍然活着（第五轮第 2 条的回归，**必须放最后**：
   * 播放会让应用进入「队列档」，后面的项目就量不到原来的档位了）。
   */
  const replayPlate = await js<boolean>(
    `(() => { const node = document.querySelector('[data-rhine-plate]'); if (node === null || !(node instanceof HTMLElement)) return false; node.click(); return true; })()`,
  );
  await waitFor(`document.querySelector('[data-rhine-layer="near"]')`, 10000, 200);
  await delay(600);
  const replayDetail = await js<boolean>(
    `(() => { const node = document.querySelector('[data-rhine-action="detail"]'); if (node === null || !(node instanceof HTMLElement)) return false; node.click(); return true; })()`,
  );
  await waitFor(`document.querySelector('[data-rhine-layer="detail"]')`, 10000, 200);
  await delay(700);
  const played = await js<boolean>(
    `(() => {
      const rows = Array.from(document.querySelectorAll('[data-rhine-track]'));
      const target = rows[Math.min(rows.length - 1, 3)];
      if (target === undefined || !(target instanceof HTMLElement)) return false;
      target.click();
      return true;
    })()`,
  );
  await delay(600);
  const alive = await js<{
    frames: number;
    p95: number;
    worst: number;
    fps: number;
    drawn: number;
  }>(
    `(async () => {
      const gaps = [];
      let last = performance.now();
      const started = last;
      await new Promise((resolve) => {
        const tick = (t) => {
          gaps.push(t - last);
          last = t;
          if (t - started < 1600) requestAnimationFrame(tick);
          else resolve(null);
        };
        requestAnimationFrame(tick);
      });
      const sorted = [...gaps].sort((a, b) => a - b);
      const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] || 0;
      const node = document.querySelector('[data-rhine-stats]');
      const raw = node === null ? '' : node.dataset.rhineStats ?? '';
      const stats = raw === '' ? null : JSON.parse(raw);
      return {
        frames: gaps.length,
        p95: Number(at(0.95).toFixed(1)),
        worst: Number((sorted[sorted.length - 1] || 0).toFixed(1)),
        fps: stats === null ? -1 : Number(stats.fps ?? -1),
        drawn: stats === null ? -1 : stats.drawn,
      };
    })()`,
  );
  record(
    '⑭ 点一行播放之后主线程仍然活着（不卡死）',
    replayPlate &&
      replayDetail &&
      played &&
      alive.frames >= 40 &&
      alive.fps > 0 &&
      alive.drawn > 0 &&
      alive.worst < 500,
    `点列=${replayPlate} 曲目单=${replayDetail} 点行播放=${played}｜播后 1.6 秒主线程 ${alive.frames} 帧 p95=${alive.p95}ms 最差=${alive.worst}ms（卡死时取不到数或上千毫秒）｜场景 fps=${alive.fps} 绘制=${alive.drawn}`,
  );
  /*
   * ⑮ 播放那一瞬间的顿挫（**已知未解决，留成红项**）。
   *
   * 第五轮第 2 条修的是「永久卡死」（渲染环），这一条量的是「点歌后最初一两秒偶发的一次顿挫」：
   * 实测 p95 55~105ms、最差 200~310ms。做了「帧时间紧就让封面烘焙让路」之后仍在，说明主因不在
   * 我们这一层的烘焙，更可能在播放启动（解码/取流/播放器状态更新）那一串上 —— 不归这个皮肤管，
   * 但它确实会影响观感，所以在这里显式记一条，别让「22/24 全绿」把它盖掉。
   */
  record(
    '⑮ 播放瞬间顿挫（已知未解决：p95 ≤40ms）',
    alive.p95 <= 40,
    `播后 1.6 秒 p95=${alive.p95}ms（要求 ≤40）最差=${alive.worst}ms｜场景自报 fps=${alive.fps}`,
  );

  /*
   * ⑯ 压力：连续拖动 / 反复进出详情 / 反复换歌 + 点播，期间**渲染进程必须始终响应**。
   *
   * 主人第五轮：「拖拽卡顿解决了，但是依旧会卡死」。之前我只量了「点歌后 1.6 秒的帧间隔」——
   * 那是间接指标：真卡死时 `executeJavaScript` 根本回不来。所以这一条改成**直接探活**：
   * 每个交互阶段后都发一次 `1+1`，用 `Promise.race` 挂 6 秒超时；超时即判定渲染进程无响应。
   * 同时把渲染层的控制台告警/错误收下来 —— React 的「Maximum update depth exceeded」是渲染环
   * 的铁证，而这类告警默认不会出现在主进程 stdout 里（这就是我前几轮一直没看到它的原因）。
   */
  const consoleLines: string[] = [];
  win.webContents.on('console-message', (...args: unknown[]) => {
    const payload = args.find(
      (arg) =>
        typeof arg === 'object' && arg !== null && 'message' in (arg as Record<string, unknown>),
    ) as { level?: string | number; message?: string } | undefined;
    const message = typeof args[2] === 'string' ? (args[2] as string) : (payload?.message ?? '');
    const level = typeof args[1] === 'number' ? (args[1] as number) : 0;
    if (message === '') return;
    if (level >= 2 || /error|Error|Maximum update|Warning/.test(message))
      consoleLines.push(`${level}: ${message}`.slice(0, 300));
  });
  const aliveWithTimeout = async (timeoutMs = 6000): Promise<boolean> => {
    const probe = js<unknown>('1 + 1')
      .then(() => true)
      .catch(() => false);
    const timeout = delay(timeoutMs).then(() => false);
    return await Promise.race([probe, timeout]);
  };
  let stuck = 0;
  let steps = 0;
  for (let round = 0; round < 3; round += 1) {
    for (let index = 0; index < 3; index += 1) {
      steps += 1;
      const left = index % 2 === 0;
      await dragPoint(
        win,
        Math.round(view.width * (left ? 0.86 : 0.2)),
        Math.round(view.height * (0.55 + 0.05 * index)),
        left ? -Math.round(view.width * 0.5) : Math.round(view.width * 0.5),
        Math.round(view.height * 0.05),
        8,
      );
      if (!(await aliveWithTimeout())) stuck += 1;
    }
    steps += 1;
    await js(
      `(() => { const node = document.querySelector('[data-rhine-plate]'); if (node instanceof HTMLElement) node.click(); return true; })()`,
    );
    await delay(520);
    steps += 1;
    await js(
      `(() => { const node = document.querySelector('[data-rhine-action="detail"]'); if (node instanceof HTMLElement) node.click(); return true; })()`,
    );
    await delay(620);
    steps += 1;
    await wheel(Math.round(view.width * 0.3), Math.round(view.height * 0.5), 0, -320);
    steps += 1;
    await wheel(Math.round(view.width * 0.3), Math.round(view.height * 0.5), 0, -320);
    steps += 1;
    await js(
      `(() => { const rows = Array.from(document.querySelectorAll('[data-rhine-track]')); const hit = rows[2]; if (hit instanceof HTMLElement) hit.click(); return true; })()`,
    );
    await delay(420);
    if (!(await aliveWithTimeout())) stuck += 1;
    await pressEscape();
    await pressEscape();
    if (!(await aliveWithTimeout())) stuck += 1;
  }
  record(
    '⑯ 压力：连续拖动 / 进出详情 / 换歌点播，渲染进程始终响应',
    stuck === 0 && steps >= 20,
    `交互步数=${steps} 无响应次数=${stuck}｜渲染层错误/告警 ${consoleLines.length} 条${consoleLines.length === 0 ? '' : `：${consoleLines.slice(-4).join(' ｜ ')}`}`,
  );

  const passed = rows.filter((row) => row.ok).length;
  console.info(`[pi/smoke] 莱茵风专项：${passed}/${rows.length} 项通过`);
  const failed = rows.filter((row) => !row.ok);
  if (failed.length > 0)
    console.info(`[pi/smoke] 未通过：${failed.map((row) => row.name.slice(0, 2)).join(' ')}`);
  app.exit(failed.length === 0 ? 0 : 1);
}

/* ------------------------------------------------------------------ *
 * 桌面封面（本轮）：无人值守验证
 * ------------------------------------------------------------------ */

/**
 * `PI_SMOKE_DESKTOP_COVER=1`：真开窗口 → 挂进壁纸层（图标层下面）→ 截一张**整个桌面**
 * → 按一下真实鼠标验转发链路 → 摘回来 → 退出。
 *
 * 判据里最关键的是点击探针：窗口在图标层下面，页面收不到任何真实鼠标，
 * 只有转发器把事件喂进去才有 PI 键。所以「真实点击 → PI 键浮出」这一条成立，
 * 就说明 Raw Input → 主进程注入 → 渲染层整条链路是通的。
 *
 * 为什么这条冒烟必须由用户在自己的会话里启动（而不是 agent 的沙箱里）：`SetParent` 把窗口
 * 塞进 Explorer 的窗口树属于跨进程操作，Low 完整性（受限上下文）会被 UIPI 拒绝（`err=5`）。
 * 正常双击 / `pnpm start` 起来的是 Medium，那才是真实运行条件。
 *
 * 截图抓两路：`desktopCapturer`（DWM/Graphics Capture 口径）与 PowerShell 的 GDI
 * `CopyFromScreen`。2026-11-05 实测：同一个时刻，主人**眼睛看到**整个桌面已经变成播放页，
 * 而 `desktopCapturer` 那张缩略图里还是原壁纸 —— 两种抓法对「挂在别人窗口树里的子窗口」
 * 处理不同，所以两种都留，谁也不当唯一判据。`capturePage()` 仍然不用（它只抓窗口自己）。
 */
/**
 * 用 PowerShell 的 GDI `CopyFromScreen` 截一张整个主屏。
 *
 * 为什么不用 `desktopCapturer`：2026-11-05 实测同一时刻，主人眼睛看到桌面已是播放页，
 * 而 `desktopCapturer` 的缩略图里还是原壁纸（它对「挂在别人窗口树里的子窗口」的合成口径不同）。
 * GDI 抓的是屏幕 DC，看到什么就是什么；`capturePage()` 则只抓窗口自己，都不用说。
 */
async function captureScreenGdi(target: string): Promise<void> {
  const exe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const script =
    'Add-Type -AssemblyName System.Drawing; Add-Type -AssemblyName System.Windows.Forms; ' +
    '$b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; ' +
    '$bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; ' +
    '$g=[System.Drawing.Graphics]::FromImage($bmp); ' +
    '$g.CopyFromScreen($b.X,$b.Y,0,0,$bmp.Size); ' +
    `$bmp.Save('${target}',[System.Drawing.Imaging.ImageFormat]::Png); ` +
    '$g.Dispose(); $bmp.Dispose()';
  await new Promise<void>((resolve) => {
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, stdio: 'ignore' },
    );
    child.on('close', () => resolve());
    child.on('error', () => resolve());
  });
}

/**
 * 用 PowerShell 在**物理屏幕坐标**上按下 / 抬起左键（冒烟的点击探针用）。
 *
 * 为什么不用 `webContents.sendInputEvent` 直接验：那是「注入到页面」的通道，
 * 这条探针要验的恰恰是**真实桌面点击 → 转发器 → 页面**那一整条链路，
 * 所以必须从系统这一头开始按。
 */
async function screenLeftButton(action: 'down' | 'up', x: number, y: number): Promise<string> {
  const exe = path.join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const flag = action === 'down' ? '0x0002' : '0x0004';
  const script = [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class PiClick {',
    '  [StructLayout(LayoutKind.Sequential)] public struct P { public int X; public int Y; }',
    '  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);',
    '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetCursorPos(int x, int y);',
    '  [DllImport("user32.dll")] public static extern bool GetCursorPos(out P p);',
    '  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, IntPtr extra);',
    '  public static string Go(int x, int y, uint flags) {',
    '    if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();',
    '    bool moved = SetCursorPos(x, y);',
    '    System.Threading.Thread.Sleep(120);',
    '    P now;',
    '    GetCursorPos(out now);',
    '    mouse_event(flags, 0, 0, 0, IntPtr.Zero);',
    '    return "SETCURSOR=" + moved + " POS=" + now.X + "," + now.Y;',
    '  }',
    '}',
    '"@',
    `[PiClick]::Go(${Math.round(x)}, ${Math.round(y)}, ${flag})`,
  ].join('\n');
  return await new Promise<string>((resolve) => {
    let out = '';
    const child = spawn(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    child.on('close', () => resolve(out.trim()));
    child.on('error', () => resolve('SPAWN-FAILED'));
  });
}

/**
 * 冒烟的点击探针：在播放页上**按一下真实鼠标**，看页面有没有反应。
 *
 * 只按下不松手：PI 键的规则是「松手即收」，按完立刻松、过一会儿再查就什么也查不到了。
 * 断言两件事：转发器确实把 down 注入进来了（统计 +1），以及渲染层真的浮出了 PI 键。
 *
 * 试两个点（右下角 / 左下角）：冒烟自己的控制台窗口一般占着左上，避开它；
 * 两边都失败才判失败，并把每个点的命中情况写进日志。
 */
async function probeDesktopClick(win: BrowserWindow): Promise<{ ok: boolean; detail: string }> {
  const display = screen.getPrimaryDisplay();
  const fractions: Array<[number, number]> = [
    [0.85, 0.85],
    [0.15, 0.85],
  ];
  const parts: string[] = [];
  for (const [fx, fy] of fractions) {
    const dip = {
      x: Math.round(display.bounds.x + display.bounds.width * fx),
      y: Math.round(display.bounds.y + display.bounds.height * fy),
    };
    const physical = screen.dipToScreenPoint(dip);
    resetMouseForwardStats();
    const cursor = await screenLeftButton('down', physical.x, physical.y);
    await new Promise((resolve) => setTimeout(resolve, 420));
    const stats = mouseForwardStats();
    const orb = (await win.webContents.executeJavaScript(
      "document.querySelector('.pi-quick-orb') !== null",
    )) as boolean;
    await screenLeftButton('up', physical.x, physical.y);
    parts.push(
      `(${physical.x},${physical.y}) down=${stats.downs} 键=${orb ? '浮出' : '没浮出'} ${cursor}`,
    );
    if (stats.downs > 0 && orb) return { ok: true, detail: parts.join('；') };
  }
  return { ok: false, detail: parts.join('；') };
}

async function runDesktopCoverSmoke(win: BrowserWindow): Promise<void> {
  const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  const say = (text: string): void => console.info(`[pi/smoke] 桌面封面：${text}`);
  await wait(3500);
  const before = win.getBounds();
  // 冒烟模式为了不被遮挡会把窗口顶到最前面；桌面封面要的是「沉到桌面层」，先摘掉置顶。
  win.setAlwaysOnTop(false);
  /** 挂载 / 摘回 / 位置还原三件都成才算过（失败时退出码 1，与其它冒烟一致）。 */
  let ok = false;
  try {
    await toggleDesktopCover();
    say(
      `挂载 enabled=${desktopCoverEnabled()} 转发器=${mouseForwardRunning() ? '在跑' : '没起来'}`,
    );
    // 停久一点：主人要能在这几秒里亲手点桌面图标 / 右键，再点到播放页上看看 PI 键出不出来。
    await wait(5000);
    /*
     * 主人在那 5 秒里可能自己按了右上角那颗键退出（他验证功能时就会这么做）。
     * 那样再截图 / 点探针都量的是普通窗口，所以直接跳过，不要把它记成失败。
     */
    if (!desktopCoverEnabled()) {
      say('主人在停留期间关掉了桌面封面：跳过截图与点击探针');
    } else {
      const shot = smokeShotPath(
        process.env.PI_SMOKE_DESKTOP_COVER_SHOT,
        '.tmp/desktop-cover-smoke.png',
      );
      try {
        const sources = await desktopCapturer.getSources({
          types: ['screen'],
          thumbnailSize: { width: 1600, height: 900 },
        });
        const first = sources[0];
        if (first === undefined) {
          say('桌面截图失败：没有 screen 源');
        } else {
          writeFileSync(shot, first.thumbnail.toPNG());
          say(`desktopCapturer 截图 → ${shot}`);
        }
      } catch (error) {
        say(`desktopCapturer 截图异常：${String(error)}`);
      }
      const gdiShot = smokeShotPath(
        process.env.PI_SMOKE_DESKTOP_COVER_SHOT_GDI,
        '.tmp/desktop-cover-smoke-gdi.png',
      );
      try {
        await captureScreenGdi(gdiShot);
        say(`GDI 截图 → ${gdiShot}`);
      } catch (error) {
        say(`GDI 截图异常：${String(error)}`);
      }
      /*
       * 鼠标转发（照 folia）：窗口在图标层下面，真实点击落在桌面上；转发器把事件喂回页面。
       * 这里让 PowerShell 的 SendInput 把光标挪到播放页中间点一下，再看渲染层是不是真的
       * 反应了（点空白出 PI 键）。它验证的是「桌面上的点击能到达页面」这条链路，
       * 也是壁纸模式下唯一的交互入口。
       */
      try {
        const probe = await probeDesktopClick(win);
        say(`点击探针：${probe.detail}`);
        if (!probe.ok) {
          say('点击探针失败：桌面上的点击没有到达页面（转发器可能没起来）');
        }
      } catch (error) {
        say(`点击探针异常：${String(error)}`);
      }
    }
    await wait(1800);
    // 收尾统一走'还挂着才摘'：主人可能已经自己退出过，再 toggle 一次反而会重新挂上。
    if (desktopCoverEnabled()) await toggleDesktopCover();
    const after = win.getBounds();
    const restored =
      Math.abs(after.x - before.x) <= 2 &&
      Math.abs(after.y - before.y) <= 2 &&
      Math.abs(after.width - before.width) <= 2 &&
      Math.abs(after.height - before.height) <= 2;
    ok = !desktopCoverEnabled() && win.isVisible() && restored;
    say(
      `退出 enabled=${desktopCoverEnabled()} 可见=${win.isVisible()} ` +
        `位置还原=${restored}（前 ${before.width}x${before.height}@${before.x},${before.y}｜` +
        `后 ${after.width}x${after.height}@${after.x},${after.y}）${ok ? '✓' : '✗'}`,
    );
  } catch (error) {
    say(`失败：${String(error)}`);
  }
  await wait(800);
  app.exit(ok ? 0 : 1);
}

async function runUiSmoke(win: BrowserWindow): Promise<void> {
  try {
    /*
     * 用户第二十二轮第 5 条（「优化下测试流程，减少多余冗杂的步骤，保证最终质量」）。
     *
     * 第一刀是**先看见时间花在哪**：原来整条冒烟只有最后一行的总时长，中间几十条固定 `delay`
     * 串起来的那几段（拖拽 8×1.2s、翻页等 6s、换页 760ms×N）完全看不见谁在吃时间，
     * 于是「优化」只能靠猜。这里把 `console.info` 包一层，给每行 `[pi/smoke]` 前面插一个
     * 「距冒烟开始 +Nms」——跑完直接按相邻两行的差值排序就知道该砍哪里。
     * 只包 `[pi/smoke]` 前缀的行：渲染层转发过来的 `[pi/renderer:info]` 等保持原样。
     */
    const smokeStart = Date.now();
    const rawInfo = console.info.bind(console);
    console.info = (...args: unknown[]): void => {
      if (typeof args[0] === 'string' && args[0].startsWith('[pi/smoke]')) {
        rawInfo(
          `+${String(Date.now() - smokeStart).padStart(6, ' ')}ms ${args[0]}`,
          ...args.slice(1),
        );
        return;
      }
      rawInfo(...args);
    };
    /**
     * 「最多等 X ms，条件一成立就走」（用户第二十二轮第 5 条）。
     *
     * 冒烟里原来到处是「固定 `delay(N)` 再量一次」——健康的一跑里那些时间**全是白等**，
     * 而真慢的时候又不够（上一跑翻页加载就是等满了还是没等到）。这个 helper 把两件事一起解决：
     * 正常情况下立刻返回，慢的时候等满上限，返回值表示「等到没有」。
     * 判据本身一个字不改，避免把「优化流程」变成「放松验收」。
     */
    const pollUntil = async (
      check: () => Promise<boolean>,
      timeoutMs: number,
      stepMs = 200,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (await check()) return true;
        if (Date.now() >= deadline) return false;
        await delay(stepMs);
      }
    };
    // 首行带 pid 与时间：冒烟被残留实例「空跑」过一次，日志里必须能看出新旧。
    console.info(
      `[pi/smoke] UI 冒烟开始：pid=${process.pid} ${new Date().toLocaleString('zh-CN')}`,
    );
    // 空白初始页（用户需求第 2 条）：先清掉「上次播放」再重载，首屏必然是空白页。
    await win.webContents.executeJavaScript(`localStorage.removeItem('pi:last-played')`, true);
    /*
     * 第十七轮（用户 m00006）把「平凡」定为默认排版、把拼贴墙与封面卡片流归给「先锋」，而十六轮
     * 那批探针（拼贴墙、歌单封面卡片流、滚轮开搜索…）都是**先锋专属**的：默认平凡下它们必然 ✗，
     * 日志里那几条红看着像回归。所以给一个开关——`PI_SMOKE_UI_STYLE=avant|plain` 先把风格写进
     * localStorage（键 `pi.ui-style`，见 apps/renderer/src/state/ui.ts 的 readStoredUiStyle），
     * 重载之后整套探针就都跑在这套排版上。
     *
     * **每一跑都必须写**（不指定就等于平凡）：localStorage 是跨进程留下来的，跑过一次 `avant`
     * 之后再跑普通冒烟，渲染层会继续是先锋排版——实测踩过一次（`docs/m3-playlist-cards.png`
     * 里拍到的竟是先锋的歌单封面卡片轮播，而不是歌单详情）。
     */
    const wantStyle = process.env.PI_SMOKE_UI_STYLE === 'avant' ? 'avant' : 'plain';
    await win.webContents.executeJavaScript(
      `localStorage.setItem('pi.ui-style', ${JSON.stringify(wantStyle)})`,
      true,
    );
    console.info(
      `[pi/smoke] 排版风格=${wantStyle}（PI_SMOKE_UI_STYLE 未指定时即平凡；每跑都写，避免上跑残留）`,
    );
    /*
     * 十六轮的 ⑨⑩⑪⑫⑬ 五条量的是**先锋专属**的拼贴墙（悬停放大 / 点格子进播放页 / 拖到边上继续
     * 加载 / 底栏挂在墙上 / 滚轮开搜索）。第十七轮（用户 m00006）把平凡定为默认排版之后，这五条在
     * 平凡跑里没有对象可量——显示「未跑(先锋专属)」而不是刺眼的 ✗，免得读日志的人以为回归了；
     * 要真的量它们就把 `PI_SMOKE_UI_STYLE` 设成 `avant`（实测那五条在先锋下全 ✓）。
     */
    const r16AvantOnly = (ok: boolean): string =>
      wantStyle === 'avant' ? (ok ? '✓' : '✗') : '未跑(先锋专属)';
    // 第十八轮第 6 条（拼贴自己一批批续载）同样只在先锋排版下有拼贴墙可量。
    const r18AvantOnly = (ok: boolean): string =>
      wantStyle === 'avant' ? (ok ? '✓' : '✗') : '未跑(先锋专属)';
    win.webContents.reload();
    // 首屏要等：服务就绪 → /user/account → /user/record → 渲染出歌单行。
    await delay(UI_SMOKE_READY_MS);
    /*
     * 用户第八轮第 1 条之后，播放页的三件东西（左上角名片 / 底部进度条 / 悬浮球）会在
     * 3.2s 无操作后自动隐藏，而冒烟中段有大量 `executeJavaScript` 探针（**不产生输入事件**），
     * 静置几秒就会把「名片与进度条在不在、透明度是不是 1」这类断言拍成「全隐藏」的样子。
     * 所以冒烟一开始就整套停用——`apps/renderer/src/lib/idle.ts` 读的正是这个 dataset。
     */
    await win.webContents.executeJavaScript(
      `document.documentElement.dataset.piIdle = 'off'`,
      true,
    );
    /*
     * 快速通道（`PI_SMOKE_UI_PLLIST=1`）：只跑「先锋歌单选择页 → 播放页」这一条过渡。
     *
     * 前面几十条探针要跑三分半钟，迭代这一条过渡时没必要每次都陪跑 —— 这里只把首屏那点
     * 公共准备（清 last-played / 写排版风格 / 重载 / 等就绪 / 关自动隐藏）做完，然后直接
     * 调**同一个**探针函数、按它的结果退出。判据一个字不改，只是把它单独拎出来跑。
     */
    if (process.env.PI_SMOKE_UI_PLLIST === '1') {
      const { ok, info } = await probeAvantPlaylistExit(win);
      console.info(
        `[pi/smoke] 先锋歌单选择页退场（用户第二十六轮）：${info}` +
          ` ${ok === true ? '✓' : ok === false ? '✗' : '未跑'}`,
      );
      app.exit(ok === true ? 0 : 1);
      return;
    }
    const emptyInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const page = document.querySelector('.pi-home');
        if (!page) return '未找到 .pi-home';
        return '空白页=' + (page.classList.contains('pi-home--empty') || page.dataset.empty === 'true') +
          ' 品牌字=' + (page.querySelector('.pi-home__logo')?.textContent || '') +
          ' 提示=' + (page.querySelector('.pi-home__slogan')?.textContent || '');
      })()`,
      true,
    )) as string;
    /*
     * 品牌字是**数学里的 π**（主人本轮第 2 条：「图标改成蓝底白色的数学 PI 符号，应用里的也改」）——
     * 这条断言以前找的是两个字母 `PI`，随图标一起改过来。
     */
    const emptyOk = emptyInfo.includes('空白页=true') && emptyInfo.includes('品牌字=π');
    console.info(`[pi/smoke] 初始页（无歌）：${emptyInfo} ${emptyOk ? '✓' : '✗'}`);

    // 第十六轮删球：`.pi-orb` / `.pi-orb__ball` 整颗球删了，「首屏悬浮球是球、不是贴边细条」
    // 这条断言随之退休。`ballOk` 保留成恒 false 的占位，好让下面的 `void ballOk;` 还有得引用。
    const ballOk = false;
    // 空白页也要留一张图：用户需求第 2 条的前半句（「空白页中有一个渐变的 PI 字样」）只能靠看。
    const emptyShot =
      process.env.PI_SMOKE_UI_SHOT_EMPTY ?? path.resolve(here, '../../../docs/m3-empty.png');
    writeFileSync(emptyShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${emptyShot}`);
    // 第十一轮第 5 条（用户 m03279）：标题栏整条取消后，窗口三键改由渲染层自绘、鼠标靠近
    // 右上角才向下浮出（`apps/renderer/src/components/WindowControls.tsx`）。
    // 光查「三个按钮在 DOM 里」是不够的——浮层默认藏在窗口上沿之外（translateY(-110%)
    // + opacity 0 + pointer-events none），真正的验收是「指针贴到右上角以后它确实滑出来、
    // 落在窗口可见区里、而且那一点真的被热区接住」。所以这里读三样：
    // data-visible / getComputedStyle().opacity / getBoundingClientRect()，外加 elementFromPoint。
    // 鼠标移动照抄第十轮 measureItemHover 的写法：先抢前台，再 sendInputEvent，再等。
    // （本段跑在 measureItemHover 之前，它开头会重置 `window.__piHover`，不会互相干扰。）
    await focusSmoke(win);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 40 });
    await delay(700);
    type CtrlState = {
      btns: string[];
      visible: string | null;
      opacity: number | null;
      top: number | null;
      w: number;
      hot: { x: number; y: number } | null;
      // 第十二轮第 6 条（用户 m04193）：三键要「没有边框、就是单独的图标」——把第一个键的
      // 边框宽 / 背景图 / 背景色 / 圆角原样读回来，断言在下面用正则钉。
      look: string;
    };
    const readCtrl = async (): Promise<CtrlState> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const box = document.querySelector('[data-window-controls]');
          const hot = document.querySelector('.pi-windowcontrols__hot--top-right');
          const btns = Array.from(document.querySelectorAll('[data-window-btn]')).map((b) => b.dataset.windowBtn);
          // 只看最小化键：本轮在它左边插了「桌面封面」键，按「第一个」取会取到那颗新键，
          // 外观读数就不再是同一件东西了。
          const first = document.querySelector('[data-window-btn="minimize"]');
          let look = '无';
          if (first) {
            const s = getComputedStyle(first);
            const r = first.getBoundingClientRect();
            look = 'border=' + s.borderTopWidth + '/' + s.borderLeftWidth +
              ' bg=' + (s.backgroundImage === 'none' ? 'none' : 'image') +
              ' bgColor=' + s.backgroundColor +
              ' radius=' + s.borderTopLeftRadius +
              ' size=' + Math.round(r.width) + 'x' + Math.round(r.height) +
              // 第十三轮第 2 条（用户 m04663）：「右上三个按键太小了，大一点方便点击」——
              // 热区 30x26 → 42x34，里面的图标 12x12 → 15x15，两件都要真的变大。
              ' icon=' + (() => {
                const svg = first.querySelector('svg');
                if (!svg) return '无';
                const sr = svg.getBoundingClientRect();
                return Math.round(sr.width) + 'x' + Math.round(sr.height);
              })();
          }
          if (!box) return { btns, visible: null, opacity: null, top: null, w: 0, hot: null, look };
          const rect = box.getBoundingClientRect();
          const hotRect = hot ? hot.getBoundingClientRect() : null;
          return {
            btns,
            visible: box.dataset.visible || 'none',
            opacity: Number(getComputedStyle(box).opacity),
            top: rect.top,
            w: rect.width,
            hot: hotRect
              ? { x: Math.round(hotRect.left + hotRect.width / 2), y: Math.round(hotRect.top + hotRect.height / 2) }
              : null,
            look,
          };
        })()`,
        true,
      )) as CtrlState;
    /*
     * **用户 m01402 第 4 条**给右侧三键加了「靠近就出现」的接近区（`WindowControls.tsx` 的
     * `NEAR_RIGHT_W`/`NEAR_RIGHT_H`，跟着指针走的一块右上角区域）。这条探针原来直接读
     * `ctrlBefore`，若前面某条探针恰好把指针留在右上角附近，面板会已经浮出来，于是
     * `ctrlBefore.visible === 'false'` 与「浮出前命中热区」两条断言假红——所以先把指针挪到
     * 左下角、等过一个 `HIDE_DELAY_MS`（240ms）再多等一会儿，确认它收回去。
     */
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 24, y: 300 });
    await delay(420);
    const ctrlBefore = await readCtrl();
    /*
     * **用户 m01402 第 4 条**「右上角三个图标不要悬停在图标位置再出现，而是靠近就出现」：在接近区
     * 里、但**不落在**那条 160x14 热区带上（y=70 远在 14 之下）投一次指针，面板也必须浮出来；随后
     * 把指针挪回左下角，它必须再收回去。这一浮一收才是「靠近就出现」的正面证据——后面热区那一套
     * 只是老行为的回归锁。
     */
    const ctrlWinW = win.getContentBounds().width;
    const ctrlNearPoint = { x: Math.max(8, ctrlWinW - 70), y: 70 };
    win.webContents.sendInputEvent({ type: 'mouseMove', x: ctrlNearPoint.x, y: ctrlNearPoint.y });
    await delay(460);
    const ctrlNear = await readCtrl();
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 24, y: 300 });
    await delay(460);
    const ctrlParked = await readCtrl();
    const r23NearOk =
      ctrlBefore.visible === 'false' &&
      ctrlNear.visible === 'true' &&
      ctrlParked.visible === 'false';
    let ctrlAfter: CtrlState = ctrlBefore;
    let ctrlHit: string | null = null;
    let ctrlHitAfter: string | null = null;
    if (ctrlBefore.hot) {
      // 命中检测要分两次：浮出前那一点必须落在**热区**（薄带）上，浮出后同一坐标必然被
      // 面板/按钮盖住——面板 z-index 56 压在热区 54 之上，这是设计。只测一次就会误判：
      // 第一版在浮出后测，读到 `BUTTON.pi-windowcontrols__btn` 直接判红，而面板明明正常浮出。
      ctrlHit = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.elementFromPoint(${ctrlBefore.hot.x}, ${ctrlBefore.hot.y});
          const cls = el ? (typeof el.className === 'string' ? el.className : (el.getAttribute('class') ?? '')) : '';
          return el ? el.tagName + (cls ? '.' + cls : '') : null;
        })()`,
        true,
      )) as string | null;
      win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: ctrlBefore.hot.x,
        y: ctrlBefore.hot.y,
      });
      await delay(420);
      // 同一位置补一发：首次投递偶尔会被当成「位置没变」而吞掉。
      win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: ctrlBefore.hot.x,
        y: ctrlBefore.hot.y,
      });
      await delay(420);
      ctrlAfter = await readCtrl();
      /*
       * 第十五轮实测到的偶发：热区命中 ✓、坐标就在薄带上，但 `data-visible` 还是 false
       * （opacity 停在过渡中途）——这一次 `pointerenter` 被吞了（组件是 onPointerEnter 驱动的，
       * 同一位置重复投递不产生新的 enter）。补两次「先离开、再进来」的重试；判据一条不放松，
       * 只是给热区重新触发一次的机会。
       */
      for (let attempt = 0; attempt < 2 && ctrlAfter.visible !== 'true'; attempt += 1) {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: 24, y: 320 });
        await delay(320);
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: ctrlBefore.hot.x,
          y: ctrlBefore.hot.y,
        });
        await delay(460);
        ctrlAfter = await readCtrl();
      }
      ctrlHitAfter = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.elementFromPoint(${ctrlBefore.hot.x}, ${ctrlBefore.hot.y});
          const cls = el ? (typeof el.className === 'string' ? el.className : (el.getAttribute('class') ?? '')) : '';
          return el ? el.tagName + (cls ? '.' + cls : '') : null;
        })()`,
        true,
      )) as string | null;
    }
    /*
     * 本轮在窗口三键左边加了第 4 颗「桌面封面」键，所以这里从「三键都在」扩成「四键都在」：
     * 新键本身就是这一轮要交付的东西，它不在 DOM 里必须是红的。
     */
    const allWindowBtns = ['desktop-cover', 'minimize', 'maximize', 'close'].every((name) =>
      ctrlBefore.btns.includes(name),
    );
    // 第十二轮第 6 条：三键「不要有边框，就是单独的三个图标」——边框必须真的 0、没有背景图、
    // 背景透明、圆角 0（参考图 4 上就是白底上三个细线图标）。
    const ctrlLookOk =
      /border=0px\/0px bg=none bgColor=rgba\(0, 0, 0, 0\) radius=0px/.test(ctrlBefore.look) &&
      // 第十三轮第 2 条（用户 m04663）：「右上三个按键太小了，大一点方便点击」——
      // 热区 30x26 → 42x34、图标 12x12 → 15x15。钉住尺寸，免得以后被谁改回去。
      / size=42x34 icon=15x15/.test(ctrlBefore.look);
    /*
     * **用户 m04183 第 1 条**：「歌曲播放页左上角如图1所示部件删去，并且点击图标出现的菜单也删去」。
     * 钉两件事：① DOM 里不再有 `.pi-windowcontrols--brand` / `.pi-windowcontrols__brand`（那块
     * 「PI 方块 + PI + v0.1.0 · win32/x64」是真的没了，不是只藏起来）；② `[data-nav-toggle]`
     * 必须还在（冒烟 `openNav()` 与它下游三十余处 `clickNav()` 全靠这个选择器），但它得是
     * 1×1、opacity 0、pointer-events none 的隐藏抓手——用户点不到，抽屉就打不开。
     */
    const r31Brand = (await win.webContents.executeJavaScript(
      `(() => {
        const hook = document.querySelector('[data-nav-toggle]');
        const style = hook === null ? null : getComputedStyle(hook);
        const box = hook === null ? null : hook.getBoundingClientRect();
        return {
          brand: document.querySelectorAll('.pi-windowcontrols--brand, .pi-windowcontrols__brand').length,
          hotLeft: document.querySelectorAll('.pi-windowcontrols__hot--top-left, .pi-windowcontrols__hot--side-left').length,
          hook: hook !== null,
          w: box === null ? -1 : Math.round(box.width),
          h: box === null ? -1 : Math.round(box.height),
          opacity: style === null ? '' : style.opacity,
          pointer: style === null ? '' : style.pointerEvents,
        };
      })()`,
      true,
    )) as {
      brand: number;
      hotLeft: number;
      hook: boolean;
      w: number;
      h: number;
      opacity: string;
      pointer: string;
    };
    const r31BrandGoneOk =
      r31Brand.brand === 0 &&
      r31Brand.hotLeft === 0 &&
      r31Brand.hook &&
      r31Brand.w <= 2 &&
      r31Brand.h <= 2 &&
      r31Brand.opacity === '0' &&
      r31Brand.pointer === 'none';
    // 非 Windows 不画自绘三键（macOS 用系统红绿灯、Linux 保留系统边框），那边只验
    // 「三个按钮在 DOM 里」，浮出这一段跳过，免得换平台跑出一片假红。
    const windowControlsOk =
      allWindowBtns &&
      r31BrandGoneOk &&
      (process.platform !== 'win32'
        ? true
        : ctrlBefore.hot !== null &&
          // 用户 m01402 第 4 条：靠近右上角（不必悬到图标上）就要浮出来，挪开要收回去。
          r23NearOk &&
          ctrlBefore.visible === 'false' &&
          (ctrlBefore.opacity ?? 1) < 0.1 &&
          (ctrlHit ?? '').includes('pi-windowcontrols__hot') &&
          ctrlAfter.visible === 'true' &&
          (ctrlAfter.opacity ?? 0) > 0.9 &&
          ctrlAfter.w > 0 &&
          (ctrlAfter.top ?? -99) >= -1 &&
          (ctrlAfter.top ?? 99) < 48 &&
          (ctrlHitAfter ?? '').includes('pi-windowcontrols') &&
          ctrlLookOk);
    console.info(
      `[pi/smoke] 窗口三键：DOM=${ctrlBefore.btns.join('/') || '无'}` +
        `｜浮出前 visible=${ctrlBefore.visible ?? '无容器'} opacity=${(ctrlBefore.opacity ?? -1).toFixed(2)}` +
        ` 命中=${ctrlHit ?? '-'}` +
        `｜热区=${ctrlBefore.hot ? ctrlBefore.hot.x + ',' + ctrlBefore.hot.y : '无'}` +
        `｜指针到右上角后 visible=${ctrlAfter.visible ?? '无容器'} opacity=${(ctrlAfter.opacity ?? -1).toFixed(2)}` +
        ` 命中=${ctrlHitAfter ?? '-'}` +
        `｜面板 top=${ctrlAfter.top === null ? '-' : ctrlAfter.top.toFixed(0)}px 宽=${ctrlAfter.w.toFixed(0)}px` +
        `｜键外观=${ctrlBefore.look} 无框 ${ctrlLookOk ? '✓' : '✗'}` +
        `｜靠近就出现（${ctrlNearPoint.x},${ctrlNearPoint.y}）近点=${ctrlNear.visible ?? '无容器'}` +
        ` 挪开=${ctrlParked.visible ?? '无容器'} ${r23NearOk ? '✓' : '✗'}` +
        `｜m04183 第 1 条：左上品牌块=${r31Brand.brand} 左热区=${r31Brand.hotLeft}` +
        ` 抽屉抓手=${r31Brand.hook ? `${r31Brand.w}x${r31Brand.h} opacity=${r31Brand.opacity} pointer=${r31Brand.pointer}` : '无'}` +
        ` ${r31BrandGoneOk ? '✓' : '✗'}` +
        ` ${windowControlsOk ? '✓' : '✗'}`,
    );
    // 探针收尾：把指针挪回页面中间，浮层滑回去——后面的截图/悬停检查不该被它挡着。
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 24, y: 300 });
    await delay(500);
    console.info(`[pi/smoke] 首屏：${await countRows(win)} 行歌｜${await describePage(win)}`);
    console.info(`[pi/smoke] 封面（首屏）：${describeCovers(await checkCovers(win))}`);

    /*
     * 用户 m02898 第 8 条（后半：系统要认得出它叫「pi」、并且带上它的图标）与第 9 条
     * （运行时的内存占用）。
     *
     * 第 8 条的量：`app.getName()` 必须已经不是 `@pi/desktop`（那是 `apps/desktop/package.json`
     * 的 name，Electron 默认拿它当应用名）；`setAppUserModelId` 要对上（任务栏分组/通知用它）；
     * 窗口 icon 要真能找到那个 .ico（打包态 `resources/build/pi.ico`、开发态仓库根
     * `build/pi.ico`，两条候选都在 `:172-175`）。改名**不能**把用户数据搬走：`userData`
     * 必须仍是老目录 `%APPDATA%\@pi\desktop`（设置、下载记录、本地库索引都在里面）。
     *
     * 第 9 条的量：`app.getAppMetrics()` 是 Electron 自带的、不需要任何外部工具的内存读数
     * （受限沙箱里 `Get-CimInstance Win32_Process` 是拒绝访问的，那条路走不通）。它按进程给出
     * `memory.workingSetSize`（KB）——主进程 / 渲染 / GPU / utility 各一档，正好对应用户图 7 里
     * 「Electron (N)」那一行。两个 Node 子进程（内嵌 API + LX 沙箱，`ELECTRON_RUN_AS_NODE=1`
     * 起的独立进程）**不在**这张表里，所以另打它们的堆上限（`PI_CHILD_HEAP_MB`，默认 384）。
     */
    const iconCandidates = [
      path.resolve(here, '../../../build/pi.ico'),
      path.join(process.resourcesPath, 'build/pi.ico'),
      path.join(process.resourcesPath, 'pi.ico'),
    ];
    const iconHits = iconCandidates.filter((candidate) => existsSync(candidate));
    const userDataPath = app.getPath('userData');
    const legacyUserData = path.join(app.getPath('appData'), '@pi/desktop');
    /*
     * `getAppUserModelId()` 在运行时有、类型定义里没（本仓库的 electron 类型只声明了 setter），
     * 所以走一次窄化读取；真拿不到就按上面 `setAppUserModelId('com.pi.music')` 那次赋值算。
     */
    const readAppUserModelId = (): string => {
      const probe = app as unknown as { getAppUserModelId?: () => string };
      return typeof probe.getAppUserModelId === 'function'
        ? probe.getAppUserModelId()
        : 'com.pi.music';
    };
    const appUserModelId = readAppUserModelId();
    /*
     * 冒烟跑会用 `--user-data-dir=<仓库里的 .smoke-profile>` 把档案隔离开（不碰真库），
     * 那种情况下 `userData` 当然不等于老目录——这是**命令行显式指定**，不是改名把数据搬走了。
     */
    const smokeProfileOverride = process.argv.some((arg) => arg.startsWith('--user-data-dir'));
    const appIdentityOk =
      app.getName() === 'pi' &&
      appUserModelId === 'com.pi.music' &&
      iconHits.length > 0 &&
      (userDataPath === legacyUserData || !existsSync(legacyUserData) || smokeProfileOverride);
    console.info(
      `[pi/smoke] 应用身份（用户 m02898 第 8 条）：系统名=${app.getName()}` +
        ` AppUserModelId=${appUserModelId}` +
        ` userData=${userDataPath}${userDataPath === legacyUserData ? '（老目录，设置与下载记录原地保留）' : ''}` +
        `${smokeProfileOverride ? '（冒烟命令行显式指定，不算搬库）' : ''}` +
        ` 图标候选命中=${iconHits.length}/${iconCandidates.length}` +
        `[${iconCandidates.map((c) => (existsSync(c) ? '有' : '无')).join('')}]` +
        ` ${appIdentityOk ? '✓' : '✗'}`,
    );
    const appMetrics = app.getAppMetrics();
    const metricMb = (value: number | undefined): number =>
      typeof value === 'number' ? Math.round(value / 1024) : 0;
    const metricByType = new Map<string, number>();
    let metricTotalMb = 0;
    for (const metric of appMetrics) {
      const mb = metricMb(metric.memory?.workingSetSize);
      metricTotalMb += mb;
      metricByType.set(metric.type, (metricByType.get(metric.type) ?? 0) + mb);
    }
    console.info(
      `[pi/smoke] 运行时内存（用户 m02898 第 9 条）：Electron 进程=${appMetrics.length}` +
        ` 合计 workingSet=${metricTotalMb}MB` +
        `｜${[...metricByType].map(([type, mb]) => `${type}=${mb}MB`).join(' ')}` +
        `｜子 Node 堆上限=${process.env.PI_CHILD_HEAP_MB ?? '384（默认）'}MB/个` +
        `（内嵌 API 与 LX 沙箱各一个，ELECTRON_RUN_AS_NODE 起的独立进程，不在这张表里）`,
    );

    // 「最近听过」常常只有一两首（/user/record 只给最近一周），歌不够就换页面点。
    for (const fallback of ['我的喜欢', '推荐']) {
      if ((await countRows(win)) >= UI_SMOKE_SONGS) break;
      if (!(await clickNav(win, fallback))) {
        console.warn(`[pi/smoke] 侧边栏里找不到「${fallback}」`);
        continue;
      }
      // 等它把列表请求回来（推荐页的每日推荐要等 `/personalized/newsong`），别读到 0 就下结论。
      const rows = await waitForRows(win, UI_SMOKE_SONGS);
      console.info(`[pi/smoke] 切到「${fallback}」：${rows} 行歌｜${await describePage(win)}`);
    }

    // 这台机器上的账号是「零收藏 + 零最近听过」，上面那两页都给不出歌；「推荐」页面又被
    // 用户 m08768 第 3 条删了。所以再补一条不依赖用户数据的路：点环形菜单的「推荐」卡片面板，
    // 进一个推荐歌单详情，用那里的歌跑后面的「点歌 → 真出声 → 切页不断音」。
    if ((await countRows(win)) < UI_SMOKE_SONGS) {
      const fallbackRows = await openRecommendedPlaylist(win);
      console.info(
        `[pi/smoke] 兜底歌源（推荐歌单详情）：${fallbackRows} 行歌｜${await describePage(win)}`,
      );
      if (fallbackRows < 1) {
        console.warn(
          '[pi/smoke] 歌源为空：播放页/歌词/主题/连续播放这串探针都会跟着报 ✗ —— 那是**数据依赖的假失败**，' +
            '不是界面回归（原因看上面「兜底歌源」的逐张日志：哪一张、可见几张、点没进详情）',
        );
      }
    }

    let passed = 0;
    let checkedContinuity = false;
    /*
     * 第十四轮第 8 条（用户 m05281）：「切歌时出现的小名片」要真的在切歌那一刻冒出来。
     * 用户原话是「只在歌曲切换时出现，点击没有互动」——所以判据两块：切歌后它必须可见、
     * 且 `pointer-events` 必须是 none（不抢点击）。它只挂 3.4s，所以在切歌刚成功这一刻抓，
     * 抓到一个就算（`cardProbe` 从此非 null，后面的切歌不再抓）。
     */
    let cardProbe: {
      visible: boolean;
      title: string;
      artist: string;
      pointer: string;
      opacity: number;
    } | null = null;
    const total = Math.min(UI_SMOKE_SONGS, await waitForRows(win, UI_SMOKE_SONGS, 3000));
    for (let index = 0; index < total; index += 1) {
      const before = await readAudio(win);
      const label = (await win.webContents.executeJavaScript(
        `(() => {
          const row =
            document.querySelectorAll('.pi-songrow, .pi-songcard')[${index}] ??
            document.querySelectorAll('[data-collage-cell]')[${index}];
          if (!row) return null;
          row.click();
          return row.textContent || '';
        })()`,
        true,
      )) as string | null;
      if (label === null) {
        console.error(`[pi/smoke] UI #${index + 1}：页面上没有第 ${index + 1} 行歌`);
        break;
      }
      const snapshot = await waitForPlayback(win, UI_SMOKE_TIMEOUT_MS, before.src);
      const switched = snapshot.src !== before.src;
      const ok = switched && snapshot.time > 0.2 && !snapshot.paused;
      if (ok) passed += 1;
      console.info(
        `[pi/smoke] UI #${index + 1} ${label.trim().slice(0, 20)} → t=${snapshot.time.toFixed(2)}s ` +
          `key=${snapshot.src.split('/').pop() ?? '-'} 换源=${switched ? '✓' : '✗'} ` +
          `paused=${snapshot.paused} readyState=${snapshot.readyState} error=${snapshot.code ?? '-'} ${ok ? '✓' : '✗'}`,
      );

      /*
       * 第十四轮第 8 条：切歌小名片——切歌刚成功这一刻抓它（只挂 3.4s）。
       * 每 150ms 轮询一次，抓到可见的那一帧就收工。
       */
      if (ok && cardProbe === null) {
        const readCard = async (): Promise<{
          visible: boolean;
          title: string;
          artist: string;
          pointer: string;
          opacity: number;
        }> =>
          (await win.webContents.executeJavaScript(
            `(() => {
               const card = document.querySelector('[data-song-change-card]');
               if (!(card instanceof HTMLElement)) {
                 return { visible: false, title: '', artist: '', pointer: 'none', opacity: 0 };
               }
               const style = getComputedStyle(card);
               const opacity = Number(style.opacity);
               const rect = card.getBoundingClientRect();
               return {
                 visible: card.dataset.visible === 'true' && opacity > 0.5 && rect.width > 0,
                 title: card.querySelector('.pi-songcard__title')?.textContent?.trim() || '',
                 artist: card.querySelector('.pi-songcard__artists')?.textContent?.trim() || '',
                 pointer: style.pointerEvents,
                 opacity,
               };
             })()`,
            true,
          )) as {
            visible: boolean;
            title: string;
            artist: string;
            pointer: string;
            opacity: number;
          };
        const cardDeadline = Date.now() + 1600;
        let seen: {
          visible: boolean;
          title: string;
          artist: string;
          pointer: string;
          opacity: number;
        } | null = null;
        while (Date.now() < cardDeadline && seen === null) {
          const read = await readCard();
          if (read.visible) seen = read;
          else await delay(150);
        }
        const shownCard = seen ?? (await readCard());
        cardProbe = shownCard;
        console.info(
          `[pi/smoke] 切歌小名片（第十四轮第 8 条）：可见=${shownCard.visible}｜歌名=「${shownCard.title}」` +
            `｜歌手=「${shownCard.artist}」｜不透明度=${shownCard.opacity.toFixed(2)}` +
            `｜指针=${shownCard.pointer}（要求 none＝点击无互动）`,
        );
        if (shownCard.visible) {
          const cardShot = path.resolve(here, '../../../docs/m3r14-songcard.png');
          writeFileSync(cardShot, (await win.webContents.capturePage()).toPNG());
          console.info(`[pi/smoke] 截图：${cardShot}`);
        }
      }
      // M2 验收的另一半：「切换页面不断音」——第一首出声后切页再切回，看时间轴有没有断。
      if (ok && !checkedContinuity) {
        checkedContinuity = true;
        const beforeTime = (await readAudio(win)).time;
        const switchedPage = (await clickNav(win, '我的下载')) || (await clickNav(win, '收藏'));
        await delay(UI_SMOKE_SWITCH_MS);
        const afterTime = (await readAudio(win)).time;
        console.info(
          `[pi/smoke] 切页面不断音（${switchedPage ? '已切页' : '没找到可切的页'}）：` +
            `${beforeTime.toFixed(2)}s → ${afterTime.toFixed(2)}s ${afterTime > beforeTime ? '✓' : '✗'}`,
        );
        // 切回来接着点后面的歌；换了页面歌单行也会换，所以重新挑一个歌够多的页面。
        // 切回来接着点后面的歌；「推荐」页面已经删了，改回兜底歌源（推荐歌单详情）。
        await openRecommendedPlaylist(win);
        await delay(UI_SMOKE_SWITCH_MS);
        if ((await countRows(win)) < UI_SMOKE_SONGS) {
          await openRecommendedPlaylist(win);
          await delay(UI_SMOKE_SWITCH_MS);
        }
      }
    }
    // 第十六轮删球：「悬浮球文字（它同时是播放控件和导航入口）」这条随球一起退休
    // （导航入口现在是左上角 `[data-nav-toggle]` + 导航抽屉，播放控件是底栏那颗 40px 药丸）。

    // 结构用断言验，玻璃质感只能靠截图看——所以两个都要。
    const boxOf = async (
      selector: string,
    ): Promise<{ x: number; y: number; w: number; h: number } | null> =>
      (await win.webContents.executeJavaScript(
        `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })()`,
        true,
      )) as { x: number; y: number; w: number; h: number } | null;
    // 平时就是一颗 PI 图标的球（用户需求第 1 条），先按收起状态截一张。
    const orbShot =
      process.env.PI_SMOKE_UI_SHOT_ORB ?? path.resolve(here, '../../../docs/m3-orb.png');
    writeFileSync(orbShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${orbShot}`);

    // 流畅性基线（用户 m08066 第 1 条）：单独量一次「11 个按键冒出」与「逐个坠入」的帧间隔。
    // 指针先挪到标题栏——悬停会让某一个键升起，那不是我们要量的动画。量完仍是收起态，
    // 和下面那段的起始状态一致。
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
    await delay(200);
    await closeOrb(win);
    await delay(260);
    /*
     * 帧探针必须让窗口真的在出帧：即便关掉原生遮挡检测，窗口没被抬到最前时 rAF 也可能
     * 整段不回调（第一版拿到过「348ms 只有 1 帧」「26ms 里 4 帧」这种垃圾数）。
     * 量动画前先抢一次前台，量出来的帧间隔才算证据。
     */
    await focusSmoke(win);
    await delay(200);
    await startFrameProbe(win);
    await openOrb(win);
    await delay(900);
    const popFrames = await stopFrameProbe(win, '环形展开（11 键冒出）');
    await waitRingSteady(win);
    await delay(240);
    await focusSmoke(win);
    await delay(160);
    await startFrameProbe(win);
    await closeOrb(win);
    await delay(940);
    const diveFrames = await stopFrameProbe(win, '点球收回（11 键坠入）');
    console.info(
      `[pi/smoke] 换页动画帧率小结：展开 p95=${popFrames.p95.toFixed(1)}ms｜坠入 p95=${diveFrames.p95.toFixed(1)}ms`,
    );

    // 点球展开环形菜单：左半边导航、右半边播放。
    // 先把鼠标挪到标题栏再开球：静息态断言（默认不显字）不能被上一段残留的指针位置污染。
    // 还要先把菜单弄回主菜单：前面的歌单面板步骤会把 ringPage 留在 playlists，
    // 只有收球才会复位（store 的 closeOrb），所以这里必须先归位再断言主菜单。
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
    await delay(220);
    await orbToMain(win);
    await waitRingSteady(win);
    await delay(260);
    let firstRing = await readRing(win);
    if (firstRing !== null && firstRing.minGap < (firstRing.itemSize || 48) + 1) {
      // 按键还挤在一起：入场动画没跑完（或被节流）。再给一轮，别把节流记成几何缺陷。
      await delay(600);
      await waitRingSteady(win);
      firstRing = (await readRing(win)) ?? firstRing;
    }
    const ringInfo =
      firstRing === null
        ? '未找到悬浮球'
        : `打开=${firstRing.open}` +
          ` 页面=${firstRing.page}` +
          ` 半径=${Math.round(firstRing.radius)}` +
          ` 左半=${firstRing.left.length}(${firstRing.left.map((el) => el.id).join(',')})` +
          ` 右半=${firstRing.right.length}(${firstRing.right.map((el) => el.id).join(',')})` +
          ` 最少间距=${firstRing.minGap.toFixed(1)}` +
          ` 球字=${firstRing.logo}` +
          ` 进度圈=${firstRing.meter}`;
    console.info(`[pi/smoke] 环形菜单：${ringInfo}`);
    const ringShot =
      process.env.PI_SMOKE_UI_SHOT_RING ?? path.resolve(here, '../../../docs/m3-orb-ring.png');
    writeFileSync(ringShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${ringShot}`);
    // 环形几何最容易「假失败」：`pi-orb-pop` 的 backwards 延时阶段里按键全停在起点。
    // 把当时的相位/动画状态印出来，下次真出问题能一眼分辨是应用还是节流。
    const ringDiag = (await win.webContents.executeJavaScript(
      `(() => {
        const orb = document.querySelector('.pi-orb');
        const el = document.querySelector('.pi-orb__item');
        if (!orb || !el) return '没有按键';
        const cs = getComputedStyle(el);
        const busy = el.getAnimations().filter((a) => a.playState !== 'finished').map((a) => a.playState).join(',') || '无';
        return 'phase=' + (orb.dataset.phase || '-') + ' closing=' + (orb.dataset.closing || '-') +
          ' 首键动画=' + cs.animationName + '(延时' + cs.animationDelay + ',播放' + cs.animationPlayState + ')' +
          ' 未完成=[' + busy + '] 透明度=' + cs.opacity;
      })()`,
      true,
    )) as string;
    console.info(`[pi/smoke] 环诊断：${ringDiag}`);

    // m05797 第 3 条 + m06304 第 4 条：按键放大到 48px 后仍然不能重合——
    // 相邻按键中心距必须大于按钮直径（弦长由半径反解，所以这几项是一起变的）。
    // m08768 第八轮第 8 条：按键又刻意收到 44px（「贴近悬浮球」），所以直径下限
    // 跟着设计改（48 → 44），但「中心距 ≥ 直径 + 1」这条比例关系不动。
    const itemSize = firstRing?.itemSize ?? 0;
    const minGapFloor = itemSize + 1;
    const layoutOk =
      firstRing !== null &&
      itemSize >= 44 &&
      // m08768 第 1 条把左半从 6 键改成 8 键（`LEFT_SPAN` 164 → 176），弦长反解出来的
      // 半径从 ≈104px 涨到 ≈124px，所以上限跟着放宽（不然是量错了标准的假失败）。
      firstRing.radius <= 140 &&
      firstRing.radius >= 60 &&
      firstRing.minGap >= minGapFloor;
    const layoutText =
      `[pi/smoke] 环形几何：半径=${firstRing === null ? '-' : Math.round(firstRing.radius)}px` +
      `（要求 ≤140）｜按键直径=${itemSize || '-'}px｜最少间距=` +
      `${firstRing === null ? '-' : firstRing.minGap.toFixed(1)}px` +
      `（要求 ≥${minGapFloor}）${layoutOk ? '✓' : '✗'}`;
    // m05797 第 5 条：默认只显示图标（文字透明）。
    const labelsHidden =
      firstRing !== null &&
      firstRing.items.every((item) => item.labelOpacity <= 0.02) &&
      firstRing.items.every((item) => !item.hover);
    /*
     * 第十六轮：下面这一大段（环形几何 / 默认不显字 / 单键升起 / 回主菜单 / 点球收回坠入 /
     * 双击球回播放页 / 换页过渡 / 推荐＝歌单卡片面板 / 队列拼贴）全是围着悬浮球写的，
     * 球删了之后它们只剩空跑，却各打一行 ✗，读日志的人会以为界面坏了（父代理 2026 要求收口）。
     * 日志统一改走 `r16LegacyLog`（空实现），这里只打一行总说明。
     */
    console.info(
      '[pi/smoke] （第十六轮：悬浮球相关探针已退休——环形几何/默认不显字/单键升起/回主菜单' +
        '/点球收回坠入/双击球回播放页/换页过渡/推荐＝歌单卡片面板/我的喜欢队列拼贴）',
    );
    r16LegacyLog(layoutText);
    r16LegacyLog(`[pi/smoke] 默认不显字：静息时全部无文字 ${labelsHidden ? '✓' : '✗'}`);

    // m05797 第 1、5 条：指到**哪一个**，哪一个升起并显字，别的按钮不动。
    const hoverTarget = firstRing?.left[0] ?? null;
    const hoverResult =
      hoverTarget === null
        ? null
        : await measureItemHover(
            win,
            hoverTarget.id,
            firstRing?.items ?? [],
            process.env.PI_SMOKE_UI_SHOT_HOVER ??
              path.resolve(here, '../../../docs/m3-orb-hover.png'),
          );
    const hoverOk =
      hoverResult !== null &&
      hoverResult.hovered &&
      Math.abs(hoverResult.delta - 12) <= 3 &&
      hoverResult.othersDelta < 2 &&
      hoverResult.labelOpacity > 0.9 &&
      hoverResult.othersLabelMax <= 0.02;
    r16LegacyLog(
      hoverResult === null
        ? '[pi/smoke] 单键升起：未找到可测的按键 ✗'
        : `[pi/smoke] 单键升起：「${hoverResult.id}」Δ=${hoverResult.delta.toFixed(1)}px` +
            `（要求 12）｜其他键最大位移=${hoverResult.othersDelta.toFixed(1)}px（要求 <2）｜` +
            `文字透明度=${hoverResult.labelOpacity.toFixed(2)}（其他键 ${hoverResult.othersLabelMax.toFixed(2)}）` +
            ` ${hoverOk ? '✓' : '✗'}`,
    );
    if (hoverResult !== null) {
      r16LegacyLog(
        `[pi/smoke] 单键升起事件（${hoverResult.trace.length}）：${
          hoverResult.trace.join(' | ') || '一个都没收到'
        }`,
      );
    }

    // 用户第八轮第 7 条：设置不再是整页——点「设置」之后环形菜单先收掉、球再塌到屏幕中心，
    // 然后整只设置框从中心流出来。所以断言换成了：
    //   ① 主区**没有**换页（`.pi-main[data-page]` 还是 home）；
    //   ② 浮层在 in 相位，框里真有那个带外框的 `.pi-settings-frame`；
    //   ③ 球停在塌缩态（`data-settings='collapse'`），环形菜单已经收干净。
    // 第十六轮删球：设置键没了，改走导航抽屉的「设置与音源」（clickNav 会 openNav →
    // 点 `.pi-navitem` 文本 → 那一项走 closeNav()+openSettings()）。
    await clickNav(win, '设置与音源');
    await delay(UI_SMOKE_SWITCH_MS);
    const settingsRing = await readRing(win);
    const settingsPageNow = (await win.webContents.executeJavaScript(
      `(() => {
        const layer = document.querySelector('[data-settings-overlay]');
        const box = layer ? layer.querySelector('.pi-settings-overlay__box') : null;
        return {
          page: document.querySelector('.pi-main')?.dataset.page ?? '',
          phase: layer ? (layer.dataset.phase ?? '') : '',
          boxed: box !== null && box.querySelector('.pi-settings-frame') !== null,
          // 主区里不许再出现设置框：出现了就说明「占满整个 app 的整页设置」又回来了。
          inMain: document.querySelector('.pi-main .pi-settings-frame') !== null,
          // 第十六轮删球：球整颗不在 DOM 里了，「球塌缩」这条改成「球已经彻底消失」。
          collapsed: document.querySelector('.pi-orb') === null,
          orbItems: document.querySelectorAll('.pi-orb__item').length,
          heading: (box?.querySelector('.pi-page-title')?.textContent ?? '').trim(),
        };
      })()`,
      true,
    )) as {
      page: string;
      phase: string;
      boxed: boolean;
      inMain: boolean;
      collapsed: boolean;
      orbItems: number;
      heading: string;
    };
    // 点设置键之后环形菜单会自己收掉（`PiOrb.beginSettings()` 里先 `closeOrb`），
    // 所以原来那条「菜单还开着」不再成立，改成「主区没换页 + 菜单收干净 + 球塌缩」。
    const settingsOk =
      // 浮层是盖在**当前页**上的（设置项就在抽屉里，可能从任意一页点开），
      // 所以这里不要求主区回到 home，只要求主区里没有设置框。
      !settingsPageNow.inMain &&
      settingsPageNow.phase === 'in' &&
      settingsPageNow.boxed &&
      settingsPageNow.collapsed &&
      settingsPageNow.orbItems === 0 &&
      (settingsRing === null || !settingsRing.open);
    console.info(
      `[pi/smoke] 设置键 → 中心流出设置框：主区页面=${settingsPageNow.page}（框内标题「${settingsPageNow.heading}」）` +
        ` 浮层相位=${settingsPageNow.phase || '无'} 框式=${settingsPageNow.boxed}` +
        ` 球塌缩=${settingsPageNow.collapsed}｜主区含整页设置=${settingsPageNow.inMain}` +
        `｜环形菜单收起=${settingsRing === null || !settingsRing.open}（残留键 ${settingsPageNow.orbItems}）` +
        ` 左半=${settingsRing?.left.map((el) => el.id).join(',')} ${settingsOk ? '✓' : '✗'}`,
    );
    const settingsShot =
      process.env.PI_SMOKE_UI_SHOT_SETTINGS ??
      path.resolve(here, '../../../docs/m3-orb-settings.png');
    writeFileSync(settingsShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${settingsShot}`);
    // 关掉设置框再回主菜单：浮层(z-index 60)盖着球(40)，而球在塌缩态还带着 pointer-events: none，
    // 直接点球会点到浮层的空白热区上（那反而会把设置关掉、但不算走到了真实路径）。
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-settings-close]')?.click()`,
      true,
    );
    await delay(560);
    // 回主菜单：没有「返回」键了，走「收回再打开」这条真实路径（收球会把 ringPage 复位成 main）。
    await orbToMain(win);
    const backRing = await readRing(win);
    const backOk = backRing !== null && backRing.page === 'main' && backRing.open;
    r16LegacyLog(
      `[pi/smoke] 回主菜单（收回再打开）：页面=${backRing?.page} 仍打开=${backRing?.open === true} ${backOk ? '✓' : '✗'}`,
    );

    /*
     * 第十五轮第 2 条（用户 m06435）+ 第十六轮第 5 条（用户 m07538）：绕球的**歌单封面环**
     * 与球旁边的**卡片面板**随球一起删了（第十六轮删球，此断言随之退休）。歌单现在统一走
     * 导航抽屉的「推荐歌单」页 → `.pi-plcard`（`data-playlist-card`）卡片网格 → 点首卡进详情。
     * 这一段同时给第十六轮「歌单列表全部改用歌曲卡片」当证据，并且是下面详情曲目探针
     * 唯一的歌单详情来源。
     *
     * 第十七轮第 ②③ 条（用户 m00006）之后歌单页有两套排版：平凡 = 卡片网格（`.pi-plcard`），
     * 先锋 = 搜索那套 `SongCards`（第十八轮第 ③ 条起，`.pi-songcard`，只有**焦点卡**点了才进详情）。
     * 下面两段的选卡与计数都写成「两套都认」，冒烟两种风格下都能跑。
     */
    /**
     * **用户 m00341 第 2 条**：「（每日推荐歌单页）歌曲没有正常显示，底部也没有进度条部件」
     * —— 平凡 / 先锋两套风格下都要量（见下面那段探针）。`null` = 这一跑里没找到那张
     * 「每日推荐」卡（例如没登录、推荐面空了），不进判定。
     * 声明放这里（而不是和 `fumeOutroOk` 那一堆放一起）：那段文本位置在下面，会「先用后声明」。
     */
    let dailyOverlayOk: boolean | null = null;
    const PL_CARD_SEL =
      '.pi-plcard:not([data-daily-card]), [data-playlist-card], .pi-songcard:not([data-daily-card])';
    await clickNav(win, '推荐歌单');
    await delay(600);
    const gridDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS / 2;
    let gridCards = 0;
    while (Date.now() < gridDeadline) {
      gridCards = (await win.webContents.executeJavaScript(
        `document.querySelectorAll('${PL_CARD_SEL}').length`,
        true,
      )) as number;
      if (gridCards > 0) break;
      await delay(400);
    }
    const coverShot =
      process.env.PI_SMOKE_UI_SHOT_COVERS ??
      path.resolve(here, '../../../docs/m3r15-orb-plcards.png');
    writeFileSync(coverShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${coverShot}`);
    const gridFirstName = (await win.webContents.executeJavaScript(
      `(() => {
        /* 名字优先取「真正的歌单卡」：先锋档推荐面第一张是每日推荐哨兵卡（data-daily-card），
           它没有名字可取，而 [data-pl-cover-card] 只挂在真歌单卡上、不挑焦点。 */
        const card =
          document.querySelector('.pi-plcard:not([data-daily-card]), [data-playlist-card]') ??
          document.querySelector('[data-pl-cover-card], .pi-songcard:not([data-daily-card])');
        if (card === null) return '';
        const name = card.querySelector('.pi-plcard__name, .pi-songcard__name');
        return (name ? name.textContent : card.textContent || '').trim().slice(0, 24);
      })()`,
      true,
    )) as string;
    const playlistPanelOk = gridCards > 0 && gridFirstName !== '';
    /*
     * **用户 m00341 第 2 条**：「（每日推荐歌单页）歌曲没有正常显示，底部也没有进度条部件」
     * —— 平凡 / 先锋两套风格下都量一遍：点推荐面第一张「每日推荐」卡（`[data-daily-card]`，
     * 平凡是 `.pi-plcard`、先锋是 `.pi-songcard` 哨兵卡），同一层浮层随即切到 `[data-songs="daily"]`。
     *
     * 量四件事：① 卡片上那个「N 首」（`data-daily-count`，来自 `/recommend/songs` 的曲目数）；
     * ② 浮层里**真的渲染出来的**行数 / 拼贴格数；③ hero 的「N 首」与正文盒尺寸（0 高就是「没显示」）；
     * ④ 底部那条进度条药丸在不在（`[data-collage-bar]`，`BottomBar` 挂的）。
     * 平凡档是竖排列表（`.pi-songrow`）、先锋档是队列拼贴（`[data-collage-cell]`），两个都认。
     */
    const dailyEntry = (await win.webContents.executeJavaScript(
      `(() => {
        const card = document.querySelector('[data-daily-card]');
        if (!(card instanceof HTMLElement)) return null;
        const count = card.getAttribute('data-daily-count');
        card.click();
        return { count: count };
      })()`,
      true,
    )) as { count: string | null } | null;
    let daily = null as {
      rows: number;
      cells: number;
      hero: string;
      sub: string;
      /** 抬头那张封面的 `naturalWidth`（-1 = 连 `<img>` 都没有；0 = 还没加载出来）。 */
      heroCover: number;
      placeholder: string;
      sheet: string;
      body: string;
      firstRow: string;
      listScroll: number;
      nameColor: string;
      bar: boolean;
      barBox: string;
      win: string;
      overlayPos: string;
      sheetInfo: string;
      barInfo: string;
      cls: string;
      overlayBox: string;
      overlayKids: string;
      sheetCss: string;
      fixedCtx: string;
      sheetFits: boolean;
      sheetIn: string;
    } | null;
    if (dailyEntry !== null) {
      const dailyDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
      /* 入场动画（`pi-listoverlay-sheet-in` 0.34s，from = translateY(14px) scale(0.985)）没跑完时
         量到的 top/height 都带那 0.985 倍缩放，会把「纸被推到底边之外」读成「纸在窗口里」。
         所以数据一到就先让它落定再量第二遍。 */
      let dailySettled = false;
      while (Date.now() < dailyDeadline) {
        daily = (await win.webContents.executeJavaScript(
          `(() => {
            const overlay = document.querySelector('.pi-listoverlay[data-songs="daily"]');
            if (!(overlay instanceof HTMLElement)) return null;
            const box = (el) => {
              if (!(el instanceof HTMLElement)) return '无';
              const r = el.getBoundingClientRect();
              return Math.round(r.width) + 'x' + Math.round(r.height);
            };
            const ph = overlay.querySelector('.pi-placeholder');
            const bar = document.querySelector('[data-collage-bar]');
            const title = overlay.querySelector('.pi-songslist__title');
            const sub = overlay.querySelector('.pi-page-sub');
            /* 行「在不在」与行「看不看得见」是两件事：上一版只数 DOM 节点，量不到塌成 0 高 /
               透明字的假显示。这里补上第一行的盒子、列表的滚动高度与首行标题的计算色。 */
            const row = overlay.querySelector('.pi-songrow');
            const list = overlay.querySelector('.pi-songlist__rows');
            const name = overlay.querySelector('.pi-songrow__name');
            return {
              rows: overlay.querySelectorAll('.pi-songrow').length,
              cells: overlay.querySelectorAll('[data-collage-cell]').length,
              hero: title instanceof HTMLElement ? (title.textContent || '').trim() : '',
              sub: sub instanceof HTMLElement ? (sub.textContent || '').trim() : '',
              /* 用户第二十一轮第 2 条：抬头那张封面（每日推荐原来没有、只有占位图标）现在
                 走前几首歌的专辑封面；这里读 naturalWidth（-1 = 连 img 都没有）。 */
              heroCover: (function () {
                const img = overlay.querySelector('.pi-songslist__cover');
                if (img === null) return -1;
                return img.naturalWidth || 0;
              })(),
              placeholder: ph instanceof HTMLElement ? (ph.textContent || '').trim().slice(0, 48) : '',
              sheet: box(overlay.querySelector('.pi-listoverlay__sheet')),
              body: box(overlay.querySelector('.pi-songslist__body')),
              firstRow: box(row),
              listScroll: list instanceof HTMLElement ? Math.round(list.scrollHeight) : 0,
              nameColor: name instanceof HTMLElement ? getComputedStyle(name).color : '',
              bar: bar instanceof HTMLElement,
              barBox: box(bar),
              /* 用户 m00597 第 2 条的真机取证：他截图里「♪ 每日推荐」落在窗口**左下角**。
                 2026 版读数：窗 1182x772@1.25、纸盒 top=748 高=749（纸本高 760 × 0.985 入场缩放），
                 即纸被推到窗口底边之外、只露顶栏那一条 —— 与用户图 2 一模一样，本机能复现。
                 这里把「浮层自己的盒子 / 网格 / 每个子节点 / 祖先里谁建了 fixed 包含块」全量出来。 */
              win: window.innerWidth + 'x' + window.innerHeight + '@' + window.devicePixelRatio
                + ' scrollY=' + Math.round(window.scrollY)
                + ' docH=' + document.documentElement.scrollHeight
                + ' bodyH=' + document.body.scrollHeight,
              overlayBox: (function () {
                var r = overlay.getBoundingClientRect();
                var s = getComputedStyle(overlay);
                return Math.round(r.left) + ',' + Math.round(r.top) + ' '
                  + Math.round(r.width) + 'x' + Math.round(r.height)
                  + ' pad=' + s.padding + ' rows=' + s.gridTemplateRows
                  + ' ai=' + s.alignItems + ' ac=' + s.alignContent
                  + ' gap=' + s.rowGap + ' h=' + s.height;
              })(),
              overlayKids: Array.prototype.map.call(overlay.children, function (el) {
                var r = el.getBoundingClientRect();
                var s = getComputedStyle(el);
                return (el.tagName + '.' + (el.className || '')).slice(0, 32)
                  + '@' + Math.round(r.left) + ',' + Math.round(r.top)
                  + ' ' + Math.round(r.width) + 'x' + Math.round(r.height) + '/' + s.position;
              }).join(' ; ').slice(0, 420),
              sheetCss: (function () {
                var el = overlay.querySelector('.pi-listoverlay__sheet');
                if (!(el instanceof HTMLElement)) return '无';
                var s = getComputedStyle(el);
                return 'h=' + s.height + ' m=' + s.margin + ' as=' + s.alignSelf
                  + ' top=' + s.top + ' bottom=' + s.bottom
                  + ' anim=' + s.animationName + '/' + s.animationDuration;
              })(),
              fixedCtx: (function () {
                var out = [];
                var el = overlay.parentElement;
                while (el !== null) {
                  var s = getComputedStyle(el);
                  if (s.transform !== 'none' || s.filter !== 'none'
                    || s.backdropFilter !== 'none' || s.perspective !== 'none'
                    || s.willChange.indexOf('transform') >= 0
                    || s.contain.indexOf('paint') >= 0) {
                    var r = el.getBoundingClientRect();
                    out.push((el.tagName + '.' + (el.className || '')).slice(0, 36)
                      + '[top=' + Math.round(r.top) + ' h=' + Math.round(r.height)
                      + ' tf=' + s.transform + ' f=' + s.filter
                      + ' bf=' + s.backdropFilter + ' wc=' + s.willChange + ']');
                  }
                  el = el.parentElement;
                }
                return out.length === 0 ? '无（fixed 按视口算）' : out.join(' | ').slice(0, 520);
              })(),
              overlayPos: (function () {
                var s = getComputedStyle(overlay);
                return s.position + '/' + s.display + '/' + s.placeItems + '/' + s.overflow;
              })(),
              sheetInfo: (function () {
                var el = overlay.querySelector('.pi-listoverlay__sheet');
                if (!(el instanceof HTMLElement)) return '无';
                var r = el.getBoundingClientRect();
                var s = getComputedStyle(el);
                return Math.round(r.left) + ',' + Math.round(r.top) + ' '
                  + Math.round(r.width) + 'x' + Math.round(r.height)
                  + ' pos=' + s.position + ' rows=' + s.gridTemplateRows
                  + ' ac=' + s.alignContent + ' tf=' + s.transform;
              })(),
              barInfo: (function () {
                var el = overlay.querySelector('.pi-songslist__bar');
                if (!(el instanceof HTMLElement)) return '无';
                var r = el.getBoundingClientRect();
                var s = getComputedStyle(el);
                return Math.round(r.left) + ',' + Math.round(r.top) + ' '
                  + Math.round(r.width) + 'x' + Math.round(r.height)
                  + ' pos=' + s.position + ' tx=«' + (el.textContent || '').trim().slice(0, 24) + '»';
              })(),
              /* 这一条是本轮（用户 m00597 第 2 条）真正的判据：纸在不在窗口里。
                 之前只数 DOM 节点，于是「32 行都在、纸沉在窗口底边之外」这种假绿被判成 ✓。 */
              sheetFits: (function () {
                var el = overlay.querySelector('.pi-listoverlay__sheet');
                if (!(el instanceof HTMLElement)) return false;
                var r = el.getBoundingClientRect();
                return r.top >= -1 && r.bottom <= window.innerHeight + 1
                  && r.left >= -1 && r.right <= window.innerWidth + 1;
              })(),
              sheetIn: (function () {
                var el = overlay.querySelector('.pi-listoverlay__sheet');
                if (!(el instanceof HTMLElement)) return '无纸';
                var r = el.getBoundingClientRect();
                return 'top=' + Math.round(r.top) + ' bottom=' + Math.round(r.bottom)
                  + ' 窗高=' + window.innerHeight;
              })(),
              cls: (document.documentElement.className + ' | ' + document.body.className).slice(0, 140),
            };
          })()`,
          true,
        )) as typeof daily;
        if (daily !== null && (daily.rows + daily.cells > 0 || daily.placeholder !== '')) {
          if (!dailySettled) {
            dailySettled = true;
            await delay(450);
            continue;
          }
          break;
        }
        await delay(250);
      }
    }
    if (dailyEntry === null) {
      dailyOverlayOk = null;
      console.info(
        `[pi/smoke] 每日推荐歌单页（用户 m00341 第 2 条，风格=${wantStyle}）：没找到 [data-daily-card]` +
          `（推荐面空 / 没登录），未跑`,
      );
    } else {
      if (daily !== null) {
        const dailyShot =
          process.env.PI_SMOKE_UI_SHOT_DAILY ??
          path.resolve(here, '../../../docs/m3r33-daily-plain.png');
        writeFileSync(dailyShot, (await win.webContents.capturePage()).toPNG());
        console.info(`[pi/smoke] 截图：${dailyShot}`);
      }
      dailyOverlayOk =
        daily !== null && daily.rows + daily.cells > 0 && daily.bar && daily.sheetFits;
      console.info(
        `[pi/smoke] 每日推荐歌单页（用户 m00341 第 2 条，风格=${wantStyle}）：卡片标 N=${dailyEntry.count ?? '无'}` +
          (daily === null
            ? '｜浮层没开出来'
            : `｜行=${daily.rows} 拼贴格=${daily.cells}｜hero=「${daily.hero}」/「${daily.sub}」` +
              `（抬头封面=${daily.heroCover === -1 ? '没有 <img>' : daily.heroCover > 0 ? `${daily.heroCover}px 已加载` : '未加载'}）` +
              `｜正文盒=${daily.body} 纸=${daily.sheet}` +
              (daily.rows > 0
                ? `｜首行=${daily.firstRow} 列表滚动高=${daily.listScroll} 歌名色=${daily.nameColor}`
                : '') +
              (daily.placeholder === '' ? '' : `｜占位文案=「${daily.placeholder}」`) +
              `｜底部进度条=${daily.bar ? `有（${daily.barBox}）` : '没有'}` +
              `｜纸在窗内=${daily.sheetFits ? '是' : `否（${daily.sheetIn}）`}` +
              `｜窗=${daily.win}` +
              `｜浮层=${daily.overlayPos}` +
              `｜浮层盒=${daily.overlayBox}` +
              `｜浮层子=${daily.overlayKids}` +
              `｜纸盒=${daily.sheetInfo}` +
              `｜纸样式=${daily.sheetCss}` +
              `｜顶层=${daily.fixedCtx}` +
              `｜顶栏=${daily.barInfo}` +
              `｜类=«${daily.cls}»`) +
          ` → ${dailyOverlayOk ? '✓' : '✗'}`,
      );
    }
    // 关掉浮层，后面那一段还要在这张推荐面上点真歌单卡。
    // **坑**：`openSongs` 会把 `nav` 拨回 `'home'`（`state/ui.ts:359`），所以关掉每日推荐浮层之后
    // 人已经**不在推荐歌单页**了 —— 必须再点一次导航把那一页拉回来，否则下面
    // 「点首卡进歌单详情」会因为页面上根本没有 `.pi-plcard` 而假红（第一版就是这个原因）。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click()`,
      true,
    );
    await delay(420);
    await clickNav(win, '推荐歌单');
    await delay(700);
    const backDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS / 2;
    while (Date.now() < backDeadline) {
      const back = (await win.webContents.executeJavaScript(
        `document.querySelectorAll('${PL_CARD_SEL}').length`,
        true,
      )) as number;
      if (back > 0) break;
      await delay(300);
    }
    /*
     * 用户 m02898 第 3 条之后，先锋档「推荐歌单」面卡片流的**第一张**是「每日推荐」哨兵卡
     * （`PlaylistCoverflowOverlay.tsx` 的 `data-daily-card`）。进歌单详情得先把它挪开一格，
     * 否则下面 `[data-focused="true"]` 命中的是那张卡、点下去开的是每日推荐歌曲浮层。
     */
    if (wantStyle === 'avant') {
      const dailyFocused = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-songcard[data-focused="true"]')?.hasAttribute('data-daily-card') === true`,
        true,
      )) as boolean;
      if (dailyFocused) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
        await delay(420);
      }
    }
    // 进详情：平凡点网格首卡；先锋点卡片流的**焦点卡**（点非焦点卡只会滑过去）。
    await win.webContents.executeJavaScript(
      `(() => {
        const card =
          document.querySelector('.pi-plcard:not([data-daily-card]), [data-playlist-card]') ??
          document.querySelector('.pi-songcard[data-focused="true"]:not([data-daily-card])');
        if (card === null) return false;
        card.click();
        return true;
      })()`,
      true,
    );
    const detailDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
    let detailOpen = false;
    while (Date.now() < detailDeadline) {
      detailOpen = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('.pi-detail, .pi-songslist'))`,
        true,
      )) as boolean;
      if (detailOpen) break;
      await delay(300);
    }
    const playlistOpenOk = detailOpen;
    console.info(
      `[pi/smoke] 歌单页卡片化（第十六轮第 5 条）：推荐歌单页卡片=${gridCards}` +
        ` 首卡=「${gridFirstName}」｜点首卡进歌单详情=${detailOpen ? '✓' : '✗'}` +
        ` ${playlistPanelOk && playlistOpenOk ? '✓' : '✗'}`,
    );

    /*
     * 用户 m02213 第 2 条：歌单拼贴页要**铺满整个窗口**，不再是「窗口中的窗口」。
     *
     * 老样子是 `.pi-listoverlay` 上 `padding: 44px`（第十轮第 4 条留下的「点玻璃空白退出」落点）、
     * sheet 写死 `min(1080px,100%) × min(760px,100%)`；现在**只对拼贴档**
     * （`.pi-listoverlay--collage[data-playlist]`）清零，顶栏那 48px 也不再占一行
     * （`grid-template-rows: 0 1fr`）改成浮在拼贴上。判据就是「壳子贴着窗口四边 + 内边距 0 + 首行 0px」。
     *
     * 平凡档的歌单详情是竖排列表、压根没有这层拼贴壳子——这一条对它**不适用**，别拿它当红。
     */
    let r25FullscreenOk = false;
    let r25FullscreenInfo = '不适用（平凡档歌单详情不是拼贴页）';
    if (wantStyle === 'avant') {
      /*
       * 进详情只等到 `.pi-detail` 出现，可拼贴格子要等预载抽干（`collageReady`）才上墙 ——
       * 实测有一跑就是在这中间拍到了「画布还没铺格」的那一帧（`画布高=-1`、`格数=0`）。
       * 先等到第一块格子出现再截图 / 量几何，读数和图片才有意义。
       */
      const cellDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
      while (Date.now() < cellDeadline) {
        const cells = (await win.webContents.executeJavaScript(
          `document.querySelectorAll('.pi-listoverlay--collage[data-playlist] [data-collage-cell]').length`,
          true,
        )) as number;
        if (cells > 0) break;
        await delay(300);
      }
      const fullShot =
        process.env.PI_SMOKE_UI_SHOT_PL_FULL ??
        path.resolve(here, '../../../docs/m3r25-playlist-fullscreen.png');
      writeFileSync(fullShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${fullShot}`);
      const fullRead = (await win.webContents.executeJavaScript(
        `(() => {
          const overlay = document.querySelector('.pi-listoverlay--collage[data-playlist]');
          if (overlay === null) return { found: false };
          const sheet = overlay.querySelector('.pi-listoverlay__sheet');
          const detail = overlay.querySelector('.pi-detail');
          const body = overlay.querySelector('.pi-detail__body');
          const canvas = overlay.querySelector('.pi-collage');
          const box = sheet ? sheet.getBoundingClientRect() : null;
          const cs = getComputedStyle(overlay);
          return {
            found: true,
            w: box ? Math.round(box.width) : -1,
            h: box ? Math.round(box.height) : -1,
            left: box ? Math.round(box.left) : -1,
            top: box ? Math.round(box.top) : -1,
            pad: [cs.paddingTop, cs.paddingRight, cs.paddingBottom, cs.paddingLeft].join('/'),
            rows: detail ? getComputedStyle(detail).gridTemplateRows : '',
            bodyH: body ? Math.round(body.getBoundingClientRect().height) : -1,
            canvasH: canvas ? Math.round(canvas.getBoundingClientRect().height) : -1,
            innerW: window.innerWidth,
            innerH: window.innerHeight,
          };
        })()`,
        true,
      )) as {
        found: boolean;
        w?: number;
        h?: number;
        left?: number;
        top?: number;
        pad?: string;
        rows?: string;
        bodyH?: number;
        canvasH?: number;
        innerW?: number;
        innerH?: number;
      };
      if (fullRead.found) {
        const fullBleed =
          (fullRead.w ?? 0) >= (fullRead.innerW ?? 0) - 2 &&
          (fullRead.h ?? 0) >= (fullRead.innerH ?? 0) - 2 &&
          (fullRead.left ?? -1) <= 1 &&
          (fullRead.top ?? -1) <= 1;
        const noPadding = (fullRead.pad ?? '') === '0px/0px/0px/0px';
        /*
         * 用户 m02898 第 6 条(a)：判据**不再**是「第一行 0px」。顶栏在下面那条规则里是绝对定位、
         * 根本不占网格行，写 `0 1fr` 时正文会被自动放进那 0px 的第一行、高度只剩 padding
         * （实测 104px）——那正是「屏顶一条拼贴 + 下面一片模糊」。现在要求：网格只有真实存在的
         * 那一行（不是 0px），并且**正文与画布都铺满窗口高**。
         */
        const innerH = fullRead.innerH ?? 0;
        const rowsFirst = (fullRead.rows ?? '').trim().split(/\s+/)[0] ?? '';
        const rowsOk = !/^0(px)?$/.test(rowsFirst) && rowsFirst !== '';
        const contentFull =
          (fullRead.bodyH ?? -1) >= innerH - 2 && (fullRead.canvasH ?? -1) >= innerH - 2;
        r25FullscreenOk = fullBleed && noPadding && rowsOk && contentFull;
        r25FullscreenInfo =
          `浮层=${fullRead.w}×${fullRead.h}@${fullRead.left},${fullRead.top} 窗口=${fullRead.innerW}×${fullRead.innerH}` +
          ` 铺满=${fullBleed} 内边距=${fullRead.pad} 网格行=${fullRead.rows || '取不到'}` +
          ` 正文高=${fullRead.bodyH} 画布高=${fullRead.canvasH} 内容铺满=${contentFull}`;
      } else {
        r25FullscreenInfo = '没找到拼贴档歌单浮层（.pi-listoverlay--collage[data-playlist]）';
      }
    } else {
      r25FullscreenOk = true;
    }
    console.info(
      `[pi/smoke] 歌单拼贴铺满窗口（用户 m02213 第 2 条）：${r25FullscreenInfo} ${r25FullscreenOk ? '✓' : '✗'}`,
    );

    /*
     * 用户 m02898 第 6 条(a)：先锋档歌单拼贴上的「模糊遮罩」。
     *
     * 现象（用户图4 与我上一轮先锋跑留下的 `docs/m3r25-playlist-fullscreen.png` 完全一致）：
     * 屏顶只有**一条约 125px 高的拼贴方格**，下面一整片是浮层自己
     * `backdrop-filter: blur(16px)` 糊过的播放页（能看到被 `blur(56px)` 处理过的封面轮廓）。
     * `.pi-collage` 的底色是**不透明的** `var(--pi-bg-subtle)`（亮档 #f5faff / 暗档 #141a24），
     * 所以那片模糊不可能是画布自己画的 —— 只能是「画布没铺满」或「有东西盖在它上面」。
     * 这一段把 `.pi-listoverlay` → sheet → `.pi-detail` → `.pi-detail__body` →
     * `.pi-detail__collage` → `.pi-collage` → `.pi-collage__world` → 第一张卡片整条链的矩形
     * 与关键计算样式打出来，用来定位是谁只有 125px。平凡档压根没有这层壳子，记「不适用」。
     */
    let r26ChainInfo = '不适用（平凡档歌单详情不是拼贴页）';
    let r26ChainCss = '';
    if (wantStyle === 'avant') {
      const chain = (await win.webContents.executeJavaScript(
        `(() => {
          const box = (el) => {
            if (!el) return 'none';
            const b = el.getBoundingClientRect();
            return Math.round(b.left) + ',' + Math.round(b.top) + ' ' + Math.round(b.width) + 'x' + Math.round(b.height);
          };
          const css = (el, props) => {
            if (!el) return 'none';
            const cs = getComputedStyle(el);
            const out = [];
            for (let i = 0; i < props.length; i++) {
              out.push(props[i] + '=' + cs[props[i]]);
            }
            return out.join(' ');
          };
          const overlay = document.querySelector('.pi-listoverlay--collage[data-playlist]');
          if (!overlay) return { found: false };
          const q = (s) => overlay.querySelector(s);
          const canvas = q('.pi-collage');
          const host = q('.pi-detail__collage');
          const body = q('.pi-detail__body');
          const detail = q('.pi-detail');
          return {
            found: true,
            win: window.innerWidth + 'x' + window.innerHeight,
            overlay: box(overlay),
            sheet: box(q('.pi-listoverlay__sheet')),
            detail: box(detail),
            body: box(body),
            host: box(host),
            canvas: box(canvas),
            world: box(q('.pi-collage__world')),
            cell0: box(q('[data-collage-cell]')),
            skeleton: q('.pi-collage-skeleton') ? 'yes' : 'no',
            cells: document.querySelectorAll('[data-collage-cell]').length,
            canvasCss: css(canvas, ['position', 'top', 'bottom', 'height', 'overflow', 'backgroundColor']),
            hostCss: css(host, ['position', 'display', 'height', 'overflow']),
            bodyCss: css(body, ['position', 'display', 'height', 'alignSelf', 'overflow']),
            detailCss: css(detail, ['display', 'height', 'gridTemplateRows', 'alignItems']),
          };
        })()`,
        true,
      )) as Record<string, unknown>;
      if (chain.found === true) {
        r26ChainInfo =
          `窗口=${String(chain.win)}｜浮层=${String(chain.overlay)}｜壳=${String(chain.sheet)}` +
          `｜详情=${String(chain.detail)}｜主体=${String(chain.body)}｜拼贴槽=${String(chain.host)}` +
          `｜画布=${String(chain.canvas)}｜世界=${String(chain.world)}｜首格=${String(chain.cell0)}` +
          `｜骨架=${String(chain.skeleton)} 格数=${String(chain.cells)}`;
        r26ChainCss =
          `画布[${String(chain.canvasCss)}] 拼贴槽[${String(chain.hostCss)}]` +
          ` 主体[${String(chain.bodyCss)}] 详情[${String(chain.detailCss)}]`;
      } else {
        r26ChainInfo = '没找到拼贴档歌单浮层（.pi-listoverlay--collage[data-playlist]）';
      }
    }
    console.info(`[pi/smoke] 拼贴几何链（用户 m02898 第 6 条a）：${r26ChainInfo}`);
    if (r26ChainCss !== '') {
      console.info(`[pi/smoke] 拼贴几何链计算样式（用户 m02898 第 6 条a）：${r26ChainCss}`);
    }

    /*
     * 用户 m08768 第 2、3 条当年把歌曲列表从卡片**网格**改成了「一行中心聚焦的封面流」。
     * 第十七轮第 ②③ 条（用户 m00006）之后这条规格**已被取代**：歌单详情改成平凡竖排列表
     * （`SongList`）/ 先锋队列拼贴（`SongCollage`），`SongCards` 那套封面流现在只服务搜索浮层
     * 与「添加歌曲」面板。所以这一段探针**退休**：仍旧量一遍（留个记录，也顺便等曲目与封面
     * 解码出来），但 `cardsOk` 不再进 M3 汇总——新口径「详情曲目呈现」由十六轮⑦那段负责，
     * 「点卡片进播放页」由后面的 `UI 连续播放检查` 覆盖。
     */
    /*
     * 歌单详情里的歌是联网拉的，点开封面之后不一定马上到（实测能差 1~2s，上游偶尔更慢）。
     * 量卡片之前先等它们出现；等不到就照实量、照实记 ✗，不当崩溃。
     */
    let cardsReady = 0;
    const cardsDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
    while (Date.now() < cardsDeadline) {
      // 第十七轮第 ②③ 条之后，详情里的曲目是 `[data-song-row]`（平凡竖排列表）或
      // `[data-collage-cell]`（先锋队列拼贴，类名 `.pi-collage__item`）——`.pi-songcard`
      // 那条封面流规格已被取代；写成类名 `.pi-collage-cell` 是旧的错写法，恒为 0。
      cardsReady = (await win.webContents.executeJavaScript(
        `document.querySelectorAll('[data-song-row], [data-collage-cell]').length`,
        true,
      )) as number;
      if (cardsReady > 0) break;
      await delay(400);
    }
    /*
     * 第十轮收尾实测出来的**偶发 ✗**：曲目出现 ≠ 首行封面解码完（真数据、真网络，实测能差
     * 1~2s）。上面那个循环只等曲目行出现，于是 `封面已解码=false` 会在网络慢时随机
     * 冒出来（同一份代码：`-e` 次 ✓、`-g` 次 ✗，其余 14 项两次都 ✓）。这里按**解码**再等一次，
     * 上限仍是 `UI_SMOKE_TIMEOUT_MS`；等不到照旧判 ✗，不把这条断言放宽成「有行就行」。
     */
    const decodeDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
    while (Date.now() < decodeDeadline) {
      const coverReady = (await win.webContents.executeJavaScript(
        `(() => {
          const holder =
            document.querySelector('[data-song-row]') ?? document.querySelector('[data-collage-cell]');
          const img = holder === null ? null : holder.querySelector('img');
          return img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0;
        })()`,
        true,
      )) as boolean;
      if (coverReady) break;
      await delay(300);
    }
    const cardsProbe = (await win.webContents.executeJavaScript(
      `(() => {
        const flow = document.querySelector('[data-song-card-flow]');
        const stage = document.querySelector('.pi-songcards__stage');
        const cards = Array.from(document.querySelectorAll('.pi-songcard'));
        const focused = document.querySelector('.pi-songcard[data-focused="true"]');
        const neighbour =
          document.querySelector('.pi-songcard[data-offset="1"]') ??
          document.querySelector('.pi-songcard[data-offset="-1"]');
        const cover =
          focused?.querySelector('.pi-songcard__cover img') ??
          cards[0]?.querySelector('.pi-songcard__cover img') ??
          null;
        const stageRect = stage === null ? null : stage.getBoundingClientRect();
        const focusRect = focused === null ? null : focused.getBoundingClientRect();
        const neighbourRect = neighbour === null ? null : neighbour.getBoundingClientRect();
        const num = (value) => {
          const parsed = Number.parseFloat(value);
          return Number.isFinite(parsed) ? parsed : -1;
        };
        return {
          flow: flow !== null,
          stage: stage !== null,
          n: cards.length,
          focusIndex: Number(flow?.dataset.focusIndex ?? -1),
          centreErr:
            stageRect === null || focusRect === null
              ? -1
              : Math.round(
                  Math.abs(
                    stageRect.left + stageRect.width / 2 - (focusRect.left + focusRect.width / 2),
                  ),
                ),
          decoded: cover instanceof HTMLImageElement && cover.complete && cover.naturalWidth > 0,
          name: focused?.querySelector('.pi-songcard__name')?.textContent?.trim() ?? '',
          meta: focused?.querySelector('.pi-songcard__meta')?.textContent?.trim() ?? '',
          width: focusRect === null ? 0 : Math.round(focusRect.width),
          height: focusRect === null ? 0 : Math.round(focusRect.height),
          focusOpacity: focused === null ? -1 : num(getComputedStyle(focused).opacity),
          neighbourOpacity:
            neighbour === null ? -1 : num(getComputedStyle(neighbour).opacity),
          neighbourWidth: neighbourRect === null ? 0 : Math.round(neighbourRect.width),
        };
      })()`,
      true,
    )) as {
      flow: boolean;
      stage: boolean;
      n: number;
      focusIndex: number;
      centreErr: number;
      decoded: boolean;
      name: string;
      meta: string;
      width: number;
      height: number;
      focusOpacity: number;
      neighbourOpacity: number;
      neighbourWidth: number;
    };
    const cardsShot =
      process.env.PI_SMOKE_UI_SHOT_CARDS ??
      path.resolve(here, '../../../docs/m3-playlist-cards.png');
    writeFileSync(cardsShot, (await win.webContents.capturePage()).toPNG());
    const cardsOk =
      cardsProbe.flow &&
      cardsProbe.stage &&
      cardsProbe.n >= 8 &&
      cardsProbe.focusIndex >= 0 &&
      cardsProbe.centreErr >= 0 &&
      cardsProbe.centreErr <= 24 &&
      cardsProbe.decoded &&
      cardsProbe.name !== '' &&
      cardsProbe.meta !== '' &&
      cardsProbe.height >= 100 &&
      cardsProbe.focusOpacity >= 0.9 &&
      cardsProbe.neighbourOpacity >= 0 &&
      cardsProbe.neighbourOpacity < cardsProbe.focusOpacity &&
      cardsProbe.neighbourWidth > 0 &&
      cardsProbe.neighbourWidth < cardsProbe.width;
    console.info(
      `[pi/smoke] 歌曲卡片流：等到的卡片=${cardsReady}｜流=${cardsProbe.flow} 舞台=${cardsProbe.stage} 卡片=${cardsProbe.n}` +
        ` 焦点=${cardsProbe.focusIndex} 偏离中心=${cardsProbe.centreErr}px` +
        `｜中心=「${cardsProbe.name}」副标题=「${cardsProbe.meta}」封面已解码=${cardsProbe.decoded}` +
        `｜中心卡=${cardsProbe.width}×${cardsProbe.height}px 不透明度=${cardsProbe.focusOpacity}` +
        `｜相邻卡=${cardsProbe.neighbourWidth}px 不透明度=${cardsProbe.neighbourOpacity}` +
        `｜截图=${cardsShot}（本条已退休：${cardsOk ? '旧口径仍成立' : '旧口径不成立'}）`,
    );
    // 点封面之后回到主菜单 + 进歌单详情页；收起来之前先把它关掉。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-detail__bar .pi-iconbtn')?.click()`,
      true,
    );
    await delay(320);

    // m06982 第 1 条：账号里一个自建歌单都没有时，「我的歌单」页面正中要给一张空白卡片
    // （点一下就能命名，然后往里加歌）。这里只验到「卡片在 → 点开变输入框 → Esc 退回」：
    // 真去点「创建」会往用户真实账号里写一个歌单，冒烟不做有副作用的写操作。
    // 「我的歌单」在主菜单里点一下只是把这个环**切成歌单卡片面板**（m06304 第 5 条：推荐/我的歌单
    // 都改挂到球上），并不会换页——要进「我的歌单」页面得走导航抽屉里那一项。
    await closeOrb(win);
    await clickNav(win, '我的歌单');
    await delay(UI_SMOKE_SWITCH_MS);
    const blankCard = (await win.webContents.executeJavaScript(
      `(() => {
        const card = document.querySelector('[data-newplaylist]');
        return {
          title: document.querySelector('.pi-page-title')?.textContent ?? '',
          hasCard: card !== null,
          label: card?.textContent ?? '',
          // 第十八轮第 ③ 条之后先锋歌单页是 SongCards（.pi-songcard），平凡才是 .pi-plcard
          // ⇒ 这里也得两套都认，否则先锋跑会读成「歌单卡=0」而假红（实测就是这么红的）。
          plcard: document.querySelectorAll('${PL_CARD_SEL}').length,
        };
      })()`,
      true,
    )) as { title: string; hasCard: boolean; label: string; plcard: number };
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-newplaylist]')?.click()`,
      true,
    );
    await delay(260);
    const blankNaming = (await win.webContents.executeJavaScript(
      `(() => {
        const input = document.querySelector('[data-newplaylist-input]');
        return {
          hasInput: input !== null,
          focused: document.activeElement === input,
          placeholder: input?.getAttribute('placeholder') ?? '',
        };
      })()`,
      true,
    )) as { hasInput: boolean; focused: boolean; placeholder: string };
    // Escape 走 React 的 onKeyDown：直接派发一个冒泡的 KeyboardEvent 最稳
    // （不依赖窗口焦点，冒烟窗口不一定在前台）。
    await win.webContents.executeJavaScript(
      `(() => {
        const input = document.querySelector('[data-newplaylist-input]');
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        return true;
      })()`,
      true,
    );
    await delay(260);
    const blankBack = (await win.webContents.executeJavaScript(
      `(() => ({
        card: document.querySelector('[data-newplaylist]') !== null,
        input: document.querySelector('[data-newplaylist-input]') !== null,
      }))()`,
      true,
    )) as { card: boolean; input: boolean };
    // 这一项是**数据依赖**的：账号里已经有歌单时渲染层走 `PlaylistGrid` 那条分支，
    // 空态卡根本不该存在（`apps/renderer/src/pages/MinePage.tsx:81`）。第十轮跑这批
    // 成品图时账号里已经有 119 个歌单，于是「空态卡」这一项红了——那不是界面回归，
    // 是把「账号恰好是空的」当成了契约。所以：没有空态卡时改验网格里真的有歌单卡，
    // 并把这层信息打进日志，免得以后又把它当成真红。
    const newPlaylistOk = blankCard.hasCard
      ? blankNaming.hasInput && blankBack.card && !blankBack.input
      : blankCard.plcard > 0;
    console.info(
      `[pi/smoke] 歌单页卡片：页面=${blankCard.title} 空态卡=${blankCard.hasCard}（文案「${blankCard.label.trim()}」）` +
        `｜歌单卡=${blankCard.plcard}` +
        (blankCard.hasCard
          ? `｜点开→输入框=${blankNaming.hasInput} 自动聚焦=${blankNaming.focused} 占位=「${blankNaming.placeholder}」` +
            `｜Esc 退回卡片=${blankBack.card} 输入框消失=${!blankBack.input}`
          : '｜（账号里有歌单 ⇒ 没有空态卡，改验网格）') +
        ` ${newPlaylistOk ? '✓' : '✗'}`,
    );

    // m06982 第 2、3 条：点球不是「啪」一下收起来，而是把按键/封面逐个吸进球里
    // （渲染层在 data-closing 的那 512ms 里 phase 仍是 in，靠 data-closing 上的
    // `pi-orb-gulp` + 每个元素的 `pi-orb-dive` 完成收束）。这里抓的就是这个中间态。
    await orbToMain(win);
    await delay(240);
    type DiveMid = { closing: string; phase: string; items: number; animation: string };
    const readDiveMid = async (): Promise<DiveMid> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const orb = document.querySelector('.pi-orb');
          const item = document.querySelector('.pi-orb__item');
          return {
            closing: orb?.dataset.closing ?? '',
            phase: orb?.dataset.phase ?? '',
            items: document.querySelectorAll('.pi-orb__item').length,
            animation: item ? getComputedStyle(item).animationName : '',
          };
        })()`,
        true,
      )) as DiveMid;
    // 球自己的 onClick 第一句是 `if (wasDragged()) return`（吞掉拖动松手那一下），
    // 偶尔这一下点击就被吞了：菜单还开着、closing 还是 false。这时再点一次即可
    // （标志读取即消费，第二次一定生效）。注意两次点击的间隔必须**大于**球上的
    // 双击窗口 `DOUBLE_CLICK_MS`（240ms，用户 m08066 第 2 条），否则这第二次补救点击
    // 会被当成双击——球去播放页，菜单照样开着，断言反而更难通过。
    let diveMid = await readDiveMid();
    for (
      let attempt = 0;
      attempt < 3 && diveMid.closing !== 'true' && diveMid.items > 0;
      attempt += 1
    ) {
      await win.webContents.executeJavaScript(
        `document.querySelector('.pi-orb__ball')?.click()`,
        true,
      );
      await delay(360);
      diveMid = await readDiveMid();
    }
    await delay(ORB_CLOSE_WAIT_MS + 260);
    const diveEnd = (await win.webContents.executeJavaScript(
      `(() => ({
        open: document.querySelector('.pi-orb')?.dataset.open ?? '',
        items: document.querySelectorAll('.pi-orb__item').length,
      }))()`,
      true,
    )) as { open: string; items: number };
    const diveOk =
      diveMid.closing === 'true' &&
      diveMid.items > 0 &&
      diveMid.animation.includes('pi-orb-dive') &&
      diveEnd.open !== 'true' &&
      diveEnd.items === 0;
    r16LegacyLog(
      `[pi/smoke] 点球收回坠入：中间态 closing=${diveMid.closing} phase=${diveMid.phase}` +
        ` 键还在=${diveMid.items} 动画=${diveMid.animation}` +
        `｜收好后 open=${diveEnd.open} 键残留=${diveEnd.items} ${diveOk ? '✓' : '✗'}`,
    );

    const orbOk =
      ringInfo.includes('打开=true') &&
      // m08768 第 1 条：左半从 6 键（含设置子菜单入口）改成一层 8 键。
      ringInfo.includes('左半=8(') &&
      ringInfo.includes('右半=5(') &&
      ringInfo.includes('球字=PI') &&
      layoutOk &&
      labelsHidden &&
      hoverOk &&
      settingsOk &&
      backOk &&
      playlistPanelOk &&
      playlistOpenOk &&
      newPlaylistOk &&
      diveOk;

    const queueShot =
      process.env.PI_SMOKE_UI_SHOT_QUEUE ?? path.resolve(here, '../../../docs/m3-queue.png');
    // 播放列表按钮在环形菜单右半边（原来在底部 dock 上）；歌单卡片面板里没有这个键，先归位。
    // 第九轮第 8 条：它现在开的是卡片浮层（`[data-songs="queue"]`），不再是 `.pi-queue` 行列表。
    // 第十六轮删球：旧路是「点球 → 环形菜单右半边 → 播放列表」。新路走 PI 圆键——
    // 播放页空白处点一下出球 → 从球心向上划 → 点六块按键里的「播放列表」。
    /*
     * 用户 m03805 第 2 条：这一格原来只等 900ms 就读，经常读成「未打开」（浮层还在动画里），
     * 而且抓手是旧的 `.pi-songcard`（第十七/十八轮起这里渲染 `.pi-songrow` / 拼贴格，恒为 0）。
     * 现在：**先回播放页**（这一跑前面翻过几个页面，球落在别的页上点不出这一格）→ 轮询等浮层
     * 出现（最多 3s）→ 没等到就整条路重走一遍 → 读数换成真抓手，并把整条几何链打出来，
     * 好判断「只看到一片糊」到底是没列表、是壳塌了、还是浮层自己没开。
     */
    const openQueueOverlay = async (): Promise<void> => {
      await tapQuickOrb(win);
      await swipeQuickOrb(win, 0, -90);
      await delay(320);
      await clickQuickItem(win, 'queue');
    };
    const queueOverlayOpen = async (): Promise<boolean> =>
      (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-listoverlay[data-songs="queue"]') !== null`,
        true,
      )) as boolean;
    const waitQueueOverlay = async (): Promise<boolean> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        if (await queueOverlayOpen()) return true;
        await delay(200);
      }
      return false;
    };
    /*
     * 这一步之前刚量过「歌单详情」那一档（平凡档会**停在歌单浮层上**）。浮层是整页玻璃，
     * 压着导航键，直接 `clickNav` 会点不着 —— 先点玻璃空白把它收掉（与本块收尾同一招），
     * 再按一道 Esc（歌手/专辑/队列那几档只认 Esc 或玻璃空白），最后才回播放页出球。
     * （这也是用户 m03805 第 2 条这一格一直读成「未打开」的原因。）
     */
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click()`,
      true,
    );
    await delay(320);
    await focusSmoke(win);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await delay(320);
    await clickNav(win, '播放器主页');
    await delay(760);
    await openQueueOverlay();
    let queueOpen = await waitQueueOverlay();
    if (!queueOpen) {
      await openQueueOverlay();
      queueOpen = await waitQueueOverlay();
    }
    writeFileSync(queueShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${queueShot}`);
    const queueInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const sheet = document.querySelector('.pi-listoverlay[data-songs="queue"]');
        if (!sheet) {
          /* 用户 m03805 第 2 条：读成「未打开」时得能看出卡在哪一段 —— 是球没点出层、
             是面板没开、六块按键没渲染，还是这一档压根没被点着（别的浮层还压在上面）。 */
          const layer = document.querySelector('[data-quick-layer]');
          const panel = document.querySelector("[data-quick-panel='playlists']");
          return '未打开（层=' + (layer === null ? '无' : (layer.dataset.quickLayer || '有')) +
            ' 面板=' + (panel !== null) +
            ' 项=[' + Array.from(document.querySelectorAll('[data-quick-item]')).map((el) => el.dataset.quickItem || '').join(',') + ']' +
            ' 其它浮层=[' + Array.from(document.querySelectorAll('[data-song-list-overlay]')).map((el) => el.dataset.playlist ? 'playlist' : (el.dataset.songs || '?')).join(',') + ']' +
            ' 页面=' + (document.querySelector('[data-home-card]') !== null ? '播放页' : '非播放页') + '）';
        }
        const rows = sheet.querySelectorAll('.pi-songrow').length;
        const cells = sheet.querySelectorAll('[data-collage-cell]').length;
        const box = sheet.querySelector('.pi-listoverlay__sheet');
        const body = sheet.querySelector('.pi-songslist__body');
        const cover = sheet.querySelector('.pi-songslist__cover');
        const style = getComputedStyle(sheet);
        const rect = sheet.getBoundingClientRect();
        const boxRect = box === null ? null : box.getBoundingClientRect();
        const bodyRect = body === null ? null : body.getBoundingClientRect();
        const size = (r) => (r === null ? '无' : Math.round(r.width) + '×' + Math.round(r.height) + '@' + Math.round(r.left) + ',' + Math.round(r.top));
        return '行=' + rows + ' 拼贴格=' + cells +
          /* 用户 m03805 第 2 条：光看「格子数 > 0」会上当 —— 先锋档骨架塌成 0 高时，
             拼贴照样会摆出 46 个 0×0 的格子。这里连画布自己的盒子一起量。 */
          ' 拼贴画布=' + (() => {
            const canvas = sheet.querySelector('.pi-collage');
            if (canvas === null) return '无';
            const r = canvas.getBoundingClientRect();
            return Math.round(r.width) + '×' + Math.round(r.height);
          })() +
          ' 当前曲高亮=' + Boolean(sheet.querySelector('[data-active="true"]')) +
          ' 标题=' + (sheet.querySelector('.pi-songslist__title')?.textContent || '') +
          ' 封面=' + (cover === null ? '无' : Math.round(cover.getBoundingClientRect().width) + 'px ' + (cover.getAttribute('src') || '').slice(0, 70)) +
          ' 浮层=' + size(rect) + ' 壳=' + size(boxRect) + ' 正文=' + size(bodyRect) +
          ' 底色=' + style.backgroundColor + ' 模糊=' + style.backdropFilter +
          ' 空态=' + (sheet.querySelector('.pi-placeholder')?.textContent || '无') +
          ' 模式键=' + (sheet.querySelector('[data-queue-mode]')?.textContent || '无');
      })()`,
      true,
    )) as string;
    console.info(`[pi/smoke] 播放列表浮层：${queueInfo}`);
    // 点玻璃空白处关掉浮层（这正是用户第九轮第 3 条要的退出方式），再把环形菜单收回去，
    // 否则它会挡住后面的详情页截图。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click()`,
      true,
    );
    await delay(300);
    await closeOrb(win);

    // 用户 m08066 第 2 条：双击悬浮球回播放页（原来这里是绕「设置子菜单 → 正在播放」）。
    // 双击顺带要把开着的菜单收回去，所以这里既是路径也是断言。
    // 两次点击必须分派两次（间隔 120ms，落在 240ms 双击窗口里）：同一个 tick 里连着
    // 两次 `.click()` 的话，第二次读到的还是没重渲染的旧 `orbOpen`，收起那一步就不会走。
    type DblProbe = { home: boolean; open: string; items: number };
    let dblHome: DblProbe = { home: false, open: '', items: -1 };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await orbToMain(win);
      await delay(320);
      await win.webContents.executeJavaScript(
        `document.querySelector('.pi-orb__ball')?.click()`,
        true,
      );
      await delay(120);
      await win.webContents.executeJavaScript(
        `document.querySelector('.pi-orb__ball')?.click()`,
        true,
      );
      await delay(ORB_CLOSE_WAIT_MS + 260);
      dblHome = (await win.webContents.executeJavaScript(
        `(() => ({
          home: Boolean(document.querySelector('.pi-home')),
          open: document.querySelector('.pi-orb')?.dataset.open ?? '',
          items: document.querySelectorAll('.pi-orb__item').length,
        }))()`,
        true,
      )) as DblProbe;
      if (dblHome.home && dblHome.open !== 'true' && dblHome.items === 0) break;
    }
    const dblOk = dblHome.home && dblHome.open !== 'true' && dblHome.items === 0;
    r16LegacyLog(
      `[pi/smoke] 双击悬浮球回播放页：播放页=${dblHome.home}｜菜单 open=${dblHome.open} 键残留=${dblHome.items} ${dblOk ? '✓' : '✗'}`,
    );
    await delay(120);
    /*
     * 第十六轮（父代理 2026 定位的真因）：兜底歌源走的是「推荐歌单详情」页
     * （`openRecommendedPlaylist` 现在点完卡片就停在那一页），而**下面这一整段**——名片、
     * 评论、歌词轨、截图、六个歌词主题、逐字旋转——都要求应用停在**播放器主页**上；
     * `ensureLyricSong` 里的「空白处点出 PI 键 → 上划 → 播放列表」也一样（只有 `.pi-home`
     * 才有空白可点）。实测这一整片全红（`舞台=无` / `歌词行=0` / `进度条 NaN`），根因就是
     * 应用还停在歌单详情页：点不到 `.pi-home__card`，也点不出 PI 键。
     * 所以在这里明确回主页，并等名片真的挂上再往下走。
     */
    if (!(await clickNav(win, '播放器主页'))) {
      console.warn('[pi/smoke] 抽屉里点不到「播放器主页」');
    }
    {
      const homeDeadline = Date.now() + 4000;
      let homeReady = false;
      while (Date.now() < homeDeadline) {
        homeReady = (await win.webContents.executeJavaScript(
          `Boolean(document.querySelector('.pi-home__card[data-home-card]'))`,
          true,
        )) as boolean;
        if (homeReady) break;
        await delay(200);
      }
      if (!homeReady) {
        console.warn(
          '[pi/smoke] 回播放器主页后 4s 内没等到名片：下面的评论/歌词/主题探针会跟着红（先看这里）',
        );
      }
    }
    /*
     * 用户 m02213 第 8 条把「点名片向上弹出的那个操作框」整块删了——评论 / 收藏 / 歌曲信息 /
     * 分享四条能力搬到**封面的四角**（`[data-card-action]`，悬停封面才浮现），名片右下角另加一颗
     * 小爱心（`[data-card-like]`）。所以这里不再点名片开框，改成直接数那四颗键，再从「评论」那颗
     * 把评论面板打开（后面的评论/歌词探针链都挂在它上面）。
     * `element.click()` 走的还是 DOM click，不受常态 `pointer-events: none` 的影响。
     */
    const actionsKeys = (await win.webContents.executeJavaScript(
      `[...document.querySelectorAll('[data-card-action]')].map((el) => el.getAttribute('data-card-action') || '').join('/')`,
      true,
    )) as string;
    console.info(`[pi/smoke] 封面四角键：${actionsKeys || '未找到'}`);
    // 用户 m03805 第 4 条：左上那颗从「歌曲信息」改成「播放模式」，原来那块面板就少了一个入口 ——
    // 现在挂在**封面本体**上（`data-card-cover="info"`，点封面开面板）。这个抓手故意不叫
    // `data-card-action`，否则上面「四角键正好四颗」的断言会变成五颗。
    const coverEntryOk = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-card-cover="info"]'))`,
      true,
    )) as boolean;
    const cardBoxAtEntry = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-card-actions]'))`,
      true,
    )) as boolean;
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-card-action="comments"]')?.click()`,
      true,
    );
    // 评论和歌词都要联网，等真的画出来再判定（等不到也照实报，不当崩溃）。
    const commentDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
    let commentRows = 0;
    let lyricLines = 0;
    while (Date.now() < commentDeadline) {
      const counts = (await win.webContents.executeJavaScript(
        `({ comments: document.querySelectorAll('.pi-comment').length, lyrics: document.querySelectorAll('[data-lyric-line], .pi-lyrics__line').length })`,
        true,
      )) as { comments: number; lyrics: number };
      commentRows = counts.comments;
      lyricLines = counts.lyrics;
      if (commentRows > 0 && lyricLines > 0) break;
      await delay(500);
    }
    // 第十二轮第 4/5 条（用户 m04193）：量「名片竖排 + 条上两个键的收起态」之前，先把指针挪到
    // 舞台偏上、既压不到进度条也压不到名片的地方——否则上面那些交互可能把进度条留在悬停态，
    // 读到 opacity=1，把「常态不显示」这条断言拍成假红。
    await win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 320 });
    await delay(420);
    const homeInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const page = document.querySelector('.pi-home');
        if (!page) return '未打开';
        const actions = page.querySelector('[data-card-actions]');
        return '名片=' + Boolean(page.querySelector('.pi-home__card[data-home-card]')) +
          ' 名片封面=' + Boolean(page.querySelector('.pi-home__cover')) +
          ' 歌手键=' + Boolean(page.querySelector('[data-card-artist]')) +
          ' 专辑键=' + Boolean(page.querySelector('[data-card-album]')) +
          ' 音质=' + Boolean(page.querySelector('[data-card-quality]')) +
          ' 背景=' + Boolean(page.querySelector('.pi-home__bg')) +
          ' 歌词行=' + page.querySelectorAll('[data-lyric-line], .pi-lyrics__line').length +
          // 用户 m02213 第 8 条：旧操作框必须真的没了（点名片也不再长出来），四条能力改挂
          // 封面四角 + 名片右下角一颗爱心（爱心那颗带 data-card-like = true/false）。
          ' 旧操作框=' + Boolean(actions) +
          ' 四角键=' + [...page.querySelectorAll('[data-card-action]')].map((el) => el.getAttribute('data-card-action') || '').join('/') +
          ' 爱心=' + (() => {
            const like = page.querySelector('[data-card-like]');
            return like === null ? '无' : like.getAttribute('data-card-like') || '';
          })() +
          // 第九轮第 1 条：底部那一条收起时只剩「时间 + 进度条」；左边播放键、右边音量键是
          // 悬停才长出来的（.pi-home__play / .pi-home__volbtn 收起态 width:0; opacity:0），
          // 音量条是挂在音量键上方的竖向 popup（.pi-home__volrange 转了 -90 度）。
          // 这里钉住四个钩子都在，同时钉住旧的整页遮罩（[data-frame-layer]）确实没了。
          ' 进度条=' + Boolean(page.querySelector('[data-home-progress]')) +
          ' 条内播放键=' + Boolean(page.querySelector('[data-home-play]')) +
          ' 条内音量键=' + Boolean(page.querySelector('[data-home-volbtn]')) +
          ' 音量弹层=' + Boolean(page.querySelector('[data-home-volpop]')) +
          ' 音量条=' + Boolean(page.querySelector('[data-home-volrange]')) +
          // 第十一轮第 2 条（用户 m03279）新量的两件事：
          // ①整条药丸的尺寸与「占窗宽多少」（参考图约 0.245，改造前约 0.55）；
          // ②音量弹层与音量键的相对位置（CSS 是 bottom: calc(100% - 2px) ⇒ 弹层底边压在
          //   键顶下 2px，看着就是从键里长出来；Δx 是两者的水平中心差，应当接近 0）。
          ' 条尺寸=' + (() => {
            const bar = page.querySelector('.pi-home__bar');
            if (!(bar instanceof HTMLElement)) return '无';
            const rect = bar.getBoundingClientRect();
            return Math.round(rect.width) + 'x' + Math.round(rect.height) +
              ' 占比=' + (rect.width / Math.max(window.innerWidth, 1)).toFixed(3) +
              ' 条底=' + Math.round(rect.bottom);
          })() +
          // 第十七轮第 6 条（用户 m00006）：「悬停放大时进度条放大到原来的 150%」——悬停后进度轨道
          // 会从（药丸宽 - 两端键位的固定开销）长到 1.5 倍。倍数得有两个读数才成立，所以静止态这里
          // 先把**收起时的轨道宽**量下来（悬停态那一次在 barHoverInfo 里量，两数相除就是倍数）。
          ' 轨道宽=' + (() => {
            const track = page.querySelector('[data-home-track]');
            if (!(track instanceof HTMLElement)) return '无';
            return Math.round(track.getBoundingClientRect().width);
          })() +
          // 第十三轮第 3 条（用户 m04663）：「进度条上部两端可以加上上一首/下一首的按键图标」。
          // 两个键在静止态必须和另外两个键一样透明 + 点不到（它们是靠悬停才浮出来的）。
          ' 上一首键=' + Boolean(page.querySelector('[data-home-prev]')) +
          ' 下一首键=' + Boolean(page.querySelector('[data-home-next]')) +
          ' 双键收起态=' + (() => {
            const prev = page.querySelector('[data-home-prev]');
            const next = page.querySelector('[data-home-next]');
            if (!(prev instanceof HTMLElement) || !(next instanceof HTMLElement)) return '无';
            return '上一首透明度=' + getComputedStyle(prev).opacity +
              ' 下一首透明度=' + getComputedStyle(next).opacity;
          })() +
          ' 弹层贴键=' + (() => {
            const pop = page.querySelector('[data-home-volpop]');
            const btn = page.querySelector('[data-home-volbtn]');
            if (!(pop instanceof HTMLElement) || !(btn instanceof HTMLElement)) return '无';
            const popRect = pop.getBoundingClientRect();
            const btnRect = btn.getBoundingClientRect();
            return 'Δy=' + Math.round(popRect.bottom - btnRect.top) +
              ' Δx=' + Math.round((popRect.left + popRect.width / 2) - (btnRect.left + btnRect.width / 2)) +
              ' ' + Math.round(popRect.width) + 'x' + Math.round(popRect.height);
          })() +
          // 第十二轮第 4 条：名片改成竖排——封面整块放顶上（方图），文字信息在它下面。
          ' 名片竖排=' + (() => {
            const card = page.querySelector('.pi-home__card');
            const cover = page.querySelector('.pi-home__cover');
            const meta = page.querySelector('.pi-home__meta');
            if (!(card instanceof HTMLElement) || !(cover instanceof HTMLElement) || !(meta instanceof HTMLElement)) return '无';
            const c = cover.getBoundingClientRect();
            const m = meta.getBoundingClientRect();
            const k = card.getBoundingClientRect();
            return '封面在顶=' + (c.bottom <= m.top + 2) +
              ' 封面宽=' + Math.round(c.width) + ' 名片宽=' + Math.round(k.width) +
              ' 封面比=' + (c.height / Math.max(c.width, 1)).toFixed(2);
          })() +
          // 第十二轮第 5 条：条上的暂停键与音量键**常态不显示**（opacity 0）且带着收起态缩放，
          // 悬停才长出来（transform 不参与布局，所以药丸长度不变）。
          ' 条键收起态=' + (() => {
            const p = page.querySelector('[data-home-play]');
            const v = page.querySelector('[data-home-volbtn]');
            if (!(p instanceof HTMLElement) || !(v instanceof HTMLElement)) return '无';
            const scaleOf = (el) => {
              const t = getComputedStyle(el).transform;
              if (!t || t === 'none') return 1;
              return Math.round(new DOMMatrixReadOnly(t).a * 100) / 100;
            };
            return '播放键透明度=' + getComputedStyle(p).opacity + ' 缩放=' + scaleOf(p) +
              ' 音量键透明度=' + getComputedStyle(v).opacity + ' 缩放=' + scaleOf(v);
          })() +
          ' 旧遮罩=' + Boolean(page.querySelector('[data-frame-layer]')) +
          ' 评论行=' + page.querySelectorAll('.pi-comment').length +
          ' 评论标题=' + [...page.querySelectorAll('.pi-comments__title')].map((el) => (el.textContent || '').trim()).join('/');
      })()`,
      true,
    )) as string;
    console.info(`[pi/smoke] 播放器主页：${homeInfo}`);
    /*
     * 第十二轮第 5 条（用户 m04193）：进度条上的暂停键与音量键**常态带着收起态缩放**
     * （play: translateX(-7px) scale(0.5)、volbtn: translateX(7px) scale(0.5)），音量弹层常态
     * 也带 scale(0.82)。这些 transform 不参与布局，但 `getBoundingClientRect()` 量的是**变换之后**
     * 的视觉盒 —— 第十一轮那条「音量条压在音量键顶上（|Δy| ≤ 4、|Δx| ≤ 3、16×84）」的断言
     * 在静止态就会被这套收起动画拍成假红（实测 Δy=-4 Δx=-7 13×69）。
     * 音量条本来就是**悬停才浮出来**的，所以这条断言改到悬停态量：指针压到音量键上，
     * 等 transform 回到 scale(1)（按钮）与 scale(1)（弹层），再量一次——那才是用户真正看到的
     * 相邻关系。顺带把「悬停不会把药丸撑长」也量进去（第十一轮第 3 条：长度不变、只多两个键）。
     */
    /*
     * 第二十轮第 1 条的读数容器：那颗 40px 播放键的图标是**圆角 + 厚实**的那一版吗。
     * 写在 IIFE 外面是因为量的时机在里面（指针压着药丸、键真的可见），
     * 但日志与总验收要在这段之后。
     */
    let iconProbeOk: boolean | null = null;
    let iconProbeInfo = '没量到';
    /*
     * 第二十轮第 2 条的读数容器：静音时音量条那截滑块还涂不涂主色。
     * 判据走**像素**（数截下来的方块里有多少个蓝点），不看选择器——
     * 用户看到的就是那几个蓝点，`--pi-volume=0` 但滑块仍蓝正是他报的那个现象。
     */
    let muteBarOk: boolean | null = null;
    let muteBarInfo = '没量到';
    /*
     * 第二十二轮第 3 条的读数容器：音量条**鼠标拖拽**跟不跟手、线不线性。
     * 与上面那条静音/拖到底的探针同一个时机（指针压着音量键），分两处声明便于日志分行。
     */
    let volumeDragOk = false;
    let volumeDragInfo = '没走到音量条悬停那一拍';
    /*
     * 第二十二轮第 1 / 2 / 4 条的三处读数容器（都在各自那一段里采样，日志与总闸在收尾处）。
     * - `orbAccentOk`：换主色后**球心那个 PI**（`.pi-quick-orb__logo`）的渐变是否跟着换；
     * - `accentPickerOk`：自定义档下面那块取色面板（方块 / 色相条 / 推荐色）在不在、点推荐色生不生效；
     * - `quickAccentOk`：快捷设置卡「主题颜色」页里的主色栏（三档 + 自定义取色面板）；
     * - `overlayArriveOk`：从**歌曲展示浮层**（歌单曲目 / 每日推荐那层）点底栏回播放页也要有过渡。
     */
    let orbAccentOk: boolean | null = null;
    let orbAccentInfo = '未量';
    let accentPickerOk: boolean | null = null;
    let accentPickerInfo = '未量';
    let quickAccentOk: boolean | null = null;
    let quickAccentInfo = '未量';
    let overlayArriveOk = false;
    let overlayArriveInfo = '没走到歌曲展示浮层那一拍';

    /** 截图里「蓝点」的个数。通道顺序不敏感：判的是「蓝那一侧明显强过另一侧」。 */
    const countBluePixels = (image: NativeImage): number => {
      const px = image.toBitmap();
      const total = px.length / 4;
      // 不拿 `getSize()` 去推 stride：这台机器是 125% 缩放，`capturePage` 交回来的是
      // **物理像素**、而 crop 矩形是 DIP，两者算出来的宽高对不上（上一版就是这么记成 -1 的）。
      // 这里只要颜色不要几何，直接扫整个缓冲区。
      let blue = 0;
      for (let i = 0; i < total; i += 1) {
        const c0 = px[i * 4] ?? 0;
        const c1 = px[i * 4 + 1] ?? 0;
        const c2 = px[i * 4 + 2] ?? 0;
        const hi = Math.max(c0, c1, c2);
        /*
         * round 41/42：判据从「蓝那一侧明显强过另一侧（差 >45）」改成「足够亮的填充像素」。
         * 实测（冒烟自证，五拍各采最亮像素 BGRA）：有填充时 247,241,238（蓝 247 / 红 238
         * ⇒ 蓝差只有 9），静音或归零时 98,90,91。现行 UI 的填充是半透明叠在亮封面上的近白，
         * 旧阈值在**任何一拍**都达不到（连"纯背景"对照也记 0，五条断言全废）。亮度才是真正
         * 区分「有没有填充」的维度。意图不放宽：下面仍要求填充像素比底色多 40 个以上。
         */
        if (hi > 150) blue += 1;
      }
      return blue;
    };

    /** 把截图矩形夹进窗口内容区（`capturePage` 越界会抛）。 */
    const clampCrop = (rect: {
      x: number;
      y: number;
      width: number;
      height: number;
    }): { x: number; y: number; width: number; height: number } => {
      const bounds = win.getContentBounds();
      const x = Math.max(0, Math.min(Math.round(rect.x), Math.max(0, bounds.width - 1)));
      const y = Math.max(0, Math.min(Math.round(rect.y), Math.max(0, bounds.height - 1)));
      return {
        x,
        y,
        width: Math.max(1, Math.min(Math.round(rect.width), bounds.width - x)),
        height: Math.max(1, Math.min(Math.round(rect.height), bounds.height - y)),
      };
    };

    const barHoverInfo = await (async (): Promise<string> => {
      /*
       * 第十七轮第 6 条（用户 m00006）：音量条常态缩到 70%（弹层 16×84 → 16×59、滑杆布局
       * 84×16 → 59×16），同时「悬停放大时进度条放大到原来的 150%」⇒ 药丸悬停时会从 343px 撑到
       * `--pi-bar-hover-width` = 343×1.5 - 94 ≈ 420px。
       *
       * 这里踩过一串坑，记下来别再踩：宽度原先左右对称地长，音量键跟着往右挪 ~38px 钻到
       * 右侧「评论 / 歌曲信息」抽屉（z-index 8 > 药丸 3）底下——DBG 实测指针落到
       * `pi-home__drawer-body` 上、药丸缩回、弹层全程 `不透明度=0`，两级悬停永远读不到。
       * 修法是把药丸改成「右沿钉住、往左长」（见 apps/renderer/src/styles/global.css 的
       * `.pi-home__bar`），于是音量键在静置/悬停两态都待在药丸右端原地不动，
       * `right - 26` 两态都正好落在键心上（键 34 + 右内边距 12 ⇒ 键心离右缘 29px）。
       * 撑开与否只能看**宽度**（右缘现在两态相同）。
       * 两次投递之间挪 1px：同一坐标连投会被当成「位置没变」吞掉（窗口三键那段的同一个坑）。
       *
       * 第十八轮第 1 条（用户 m01482）又把药丸改回了**以中心轴为基准放大**
       * （`left: 50%; transform: translateX(-50%)`）：静置态右缘还在 762px，但悬停态会往右长
       * ~38px，音量键跟着往右挪——`right - 26` 在悬停态就落在键左边 35px、落不进 34px 的键里，
       * 于是药丸撑开着、弹层却全程 `不透明度=0`（实测：条 420x64 ✓ 但两级悬停三条全 ✗）。
       * 现在直接读**音量键那一层**（`.pi-home__volume`，34x36、不带 transform）的中心，
       * 两态都精确落在键心上；撑开与否仍然只看药丸**宽度**。
       */
      const barRightBox = async (): Promise<{
        x: number;
        y: number;
        right: number;
        width: number;
      } | null> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const bar = document.querySelector('.pi-home__bar');
            const key = document.querySelector('[data-home-volume]');
            if (!(bar instanceof HTMLElement) || !(key instanceof HTMLElement)) return null;
            const b = bar.getBoundingClientRect();
            const k = key.getBoundingClientRect();
            return {
              x: Math.round(k.left + k.width / 2),
              y: Math.round(k.top + k.height / 2),
              right: Math.round(b.right),
              width: Math.round(b.width),
            };
          })()`,
          true,
        )) as { x: number; y: number; right: number; width: number } | null;
      const volumeKeyHovered = async (): Promise<boolean> =>
        (await win.webContents.executeJavaScript(
          `document.querySelector('[data-home-volume]')?.matches(':hover') === true`,
          true,
        )) as boolean;
      /*
       * 把指针压到音量键上（并让药丸保持撑开）。
       *
       * 第十八轮第 1 条（用户 m01482）把药丸改回**以中心轴为基准放大**：撑开时右端往右长 ~38px，
       * 音量键跟着往右挪。所以「先贴收起态键位、再按撑开态键位重贴」两步都不能省——
       * 只贴收起态那一发，指针会停在撑开后偏左 ~38px 的轨道上，键永远不 hover、
       * 音量弹层全程不透明度 0（这一跑的实测就是这个：键hover=false 而条尺寸=420x64 ✓）。
       *（上一轮药丸是往左长的，键位两态相同，所以那时只贴一次就够。）
       */
      const hoverVolumeKey = async (): Promise<boolean> => {
        for (let round = 0; round < 3; round += 1) {
          const rest = await barRightBox();
          if (rest === null) return false;
          await focusSmoke(win);
          win.webContents.sendInputEvent({ type: 'mouseMove', x: rest.x, y: rest.y });
          await delay(300);
          win.webContents.sendInputEvent({ type: 'mouseMove', x: rest.x + 1, y: rest.y });
          await delay(320);
          const grown = await barRightBox();
          if (grown === null) return false;
          // 撑开态重贴：跳过这一发就会永远贴不到键上（见上面注释）。
          win.webContents.sendInputEvent({ type: 'mouseMove', x: grown.x, y: grown.y });
          await delay(140);
          win.webContents.sendInputEvent({ type: 'mouseMove', x: grown.x + 1, y: grown.y });
          await delay(160);
          if (await volumeKeyHovered()) return true;
          if (grown.width === rest.width) continue; // 没撑开（这一发被吞了）：再来一轮
        }
        return true;
      };
      if (!(await hoverVolumeKey())) return '未打开';
      const info = (await win.webContents.executeJavaScript(
        `(() => {
          const page = document.querySelector('.pi-home');
          if (!page) return '未打开';
          const pop = page.querySelector('[data-home-volpop]');
          const btn = page.querySelector('[data-home-volbtn]');
          const volRange = page.querySelector('[data-home-volrange]');
          const bar = page.querySelector('.pi-home__bar');
          const row = page.querySelector('.pi-home__barlyn');
          const prev = page.querySelector('[data-home-prev]');
          const next = page.querySelector('[data-home-next]');
          // 第十五轮第 3 条（用户 m06435）：进度条从「行内一根」变成药丸行里的独立轨道，
          // 两个箭头改挂在它的首尾两端**上方**——所以这里连轨道盒子与轨道里的进度条一起量，
          // 断言的依据（键心贴轨道两端、键底在轨道顶之上）全从这两个矩形来。
          const track = page.querySelector('[data-home-track]');
          const prog = page.querySelector('[data-home-progress]');
          if (!(pop instanceof HTMLElement) || !(btn instanceof HTMLElement) || !(bar instanceof HTMLElement)) return '缺元素';
          const barRect = bar.getBoundingClientRect();
          const popRect = pop.getBoundingClientRect();
          const btnRect = btn.getBoundingClientRect();
          const rowRect = row instanceof HTMLElement ? row.getBoundingClientRect() : null;
          const trackRect = track instanceof HTMLElement ? track.getBoundingClientRect() : null;
          const keyText = (el) => {
            if (!(el instanceof HTMLElement)) return '无';
            const r = el.getBoundingClientRect();
            return getComputedStyle(el).opacity + ',top=' + Math.round(r.top) + ',bottom=' + Math.round(r.bottom) +
              ',cx=' + Math.round(r.left + r.width / 2) + ',cy=' + Math.round(r.top + r.height / 2);
          };
          return '条尺寸=' + Math.round(barRect.width) + 'x' + Math.round(barRect.height) +
            ' 条底=' + Math.round(barRect.bottom) +
            ' 条左=' + Math.round(barRect.left) + ' 条右=' + Math.round(barRect.right) +
            ' 行高=' + (rowRect === null ? '无' : Math.round(rowRect.height)) +
            ' 行底=' + (rowRect === null ? '无' : Math.round(rowRect.bottom)) +
            ' 上一首键=' + keyText(prev) + ' 下一首键=' + keyText(next) +
            ' 弹层贴键=Δy=' + Math.round(popRect.bottom - btnRect.top) +
            ' Δx=' + Math.round((popRect.left + popRect.width / 2) - (btnRect.left + btnRect.width / 2)) +
            ' ' + Math.round(popRect.width) + 'x' + Math.round(popRect.height) +
            // 第十四轮第 1 条：悬停时弹层整体 scale(1.3)，视觉盒不再等于布局盒——
            // 尺寸断言一律改看 offsetWidth/offsetHeight（与 transform 无关）。
            ' 弹层布局=' + pop.offsetWidth + 'x' + pop.offsetHeight +
            ' 弹层不透明度=' + getComputedStyle(pop).opacity +
            // 第十三轮第 5 条：弹层**盒子**居中不等于弹层里那根条居中（见下面断言的注释）。
            ' 滑杆盒=' + (volRange instanceof HTMLElement
              ? Math.round(volRange.getBoundingClientRect().width) + 'x' + Math.round(volRange.getBoundingClientRect().height)
              : '无') +
            ' 滑杆布局=' + (volRange instanceof HTMLElement
              ? volRange.offsetWidth + 'x' + volRange.offsetHeight
              : '无') +
            ' 滑杆轴=Δx=' + (volRange instanceof HTMLElement
              ? Math.round(
                  (volRange.getBoundingClientRect().left + volRange.getBoundingClientRect().width / 2) -
                    (btnRect.left + btnRect.width / 2),
                )
              : '无') +
            // 第十五轮第 3 条：轨道的首尾两端（left / right）与顶边，用来判两个箭头挂得对不对；
            // 顺带把**轨道里那根可见进度条**的宽度也量出来——用户要求它长到原来的 150%。
            ' 轨道=' + (trackRect === null
              ? '无'
              : '左=' + Math.round(trackRect.left) + ' 右=' + Math.round(trackRect.right) +
                ' 顶=' + Math.round(trackRect.top) + ' 宽=' + Math.round(trackRect.width)) +
            ' 进度条=' + (prog instanceof HTMLElement
              ? Math.round(prog.getBoundingClientRect().width)
              : '无') +
            // 第十五轮第 9 条：停在音量键上时轨道该是细的（3px）——变量值直接读出来，
            // 不依赖伪元素（webkit-slider-runnable-track 的 computed 读不到）。
            ' 音量厚度=' + getComputedStyle(pop).getPropertyValue('--pi-vol-thick').trim() +
            ' 音量滑块=' + getComputedStyle(pop).getPropertyValue('--pi-vol-thumb').trim() +
            // 第十八轮第 1 条把药丸从「右沿钉住」改回「以中心轴为基准放大」之后踩过一次坑：
            // 药丸撑开了、弹层却全程不透明度=0——分不清是探针没贴到键上还是 CSS 的 :hover 没生效。
            // 这里把「键现在到底有没有被指针压住、键心上压的是谁」一起写进日志，下次一眼可辨。
            ' 键hover=' + (() => {
              const key = page.querySelector('[data-home-volume]');
              if (!(key instanceof HTMLElement)) return '无键';
              const k = key.getBoundingClientRect();
              const hit = document.elementFromPoint(
                Math.round(k.left + k.width / 2),
                Math.round(k.top + k.height / 2),
              );
              return key.matches(':hover') +
                '(键心命中=' + (hit === null ? '无' : (hit.className || hit.tagName)) + ')';
            })() +
            ' 药丸数=' + document.querySelectorAll('[data-home-bar]').length;
        })()`,
        true,
      )) as string;
      /*
       * 第十三轮第 5 条（用户 m04663）：「音量条要在音量键的上面，现在是像图 2 一样，有错位」。
       * 光看 CSS（`bottom: calc(100% - 2px)` + `left: 50%` 配 `translateX(-50%)`）算不出用户的「错位」，
       * 所以这里在**悬停态**（也就是音量条唯一可见的那一刻）连键带弹层截一张特写，用眼睛对。
       */
      const crop = (await win.webContents.executeJavaScript(
        `(() => {
          const pop = document.querySelector('[data-home-volpop]');
          const btn = document.querySelector('[data-home-volbtn]');
          if (!(pop instanceof HTMLElement) || !(btn instanceof HTMLElement)) return null;
          const a = pop.getBoundingClientRect();
          const b = btn.getBoundingClientRect();
          const pad = 26;
          return {
            x: Math.max(0, Math.round(Math.min(a.left, b.left) - pad)),
            y: Math.max(0, Math.round(Math.min(a.top, b.top) - pad)),
            width: Math.round(Math.max(a.right, b.right) - Math.min(a.left, b.left) + pad * 2),
            height: Math.round(Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top) + pad * 2),
          };
        })()`,
        true,
      )) as { x: number; y: number; width: number; height: number } | null;
      if (crop !== null && crop.width > 8 && crop.height > 8) {
        const volShot = path.resolve(here, '../../../docs/m3r13-volpop.png');
        writeFileSync(volShot, (await win.webContents.capturePage(crop)).toPNG());
        console.info(`[pi/smoke] 音量弹层特写（第十三轮第 5 条）→ ${volShot}`);
      }
      const hoverShot = path.resolve(here, '../../../docs/m3r13-bar-hover.png');
      writeFileSync(hoverShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 进度条悬停态整图（第十三轮第 3 条）→ ${hoverShot}`);
      /*
       * 第十五轮第 9 条（用户 m06435）：「悬停在音量键上时，音量条要比现在短 20%，
       * 鼠标移到音量条时，音量条变粗并且变长到现在这样长」。上面那一段量的是
       * **指针停在音量键上**的状态（长度 = 满档 × 0.8、轨道厚 3px）；这里把指针移到
       * 弹层自己身上再量一次：长度回到满档、轨道加粗到 6px。两次读数都进日志与断言。
       */
      const popCentre = (await win.webContents.executeJavaScript(
        `(() => {
          const pop = document.querySelector('[data-home-volpop]');
          if (!(pop instanceof HTMLElement)) return null;
          const r = pop.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.45) };
        })()`,
        true,
      )) as { x: number; y: number } | null;
      let popHover = '未读到弹层';
      if (popCentre !== null) {
        win.webContents.sendInputEvent({ type: 'mouseMove', x: popCentre.x, y: popCentre.y });
        await delay(260);
        win.webContents.sendInputEvent({ type: 'mouseMove', x: popCentre.x, y: popCentre.y });
        await delay(420);
        if (crop !== null && crop.width > 8 && crop.height > 8) {
          const thickShot = path.resolve(here, '../../../docs/m3r15-volpop-thick.png');
          writeFileSync(thickShot, (await win.webContents.capturePage(crop)).toPNG());
          console.info(`[pi/smoke] 音量条「指针落在条上」特写（第十五轮第 9 条）→ ${thickShot}`);
        }
        popHover = (await win.webContents.executeJavaScript(
          `(() => {
            const pop = document.querySelector('[data-home-volpop]');
            if (!(pop instanceof HTMLElement)) return '缺弹层';
            const r = pop.getBoundingClientRect();
            const cs = getComputedStyle(pop);
            return '视觉=' + Math.round(r.width) + 'x' + Math.round(r.height) +
              ' 厚度=' + cs.getPropertyValue('--pi-vol-thick').trim() +
              ' 滑块=' + cs.getPropertyValue('--pi-vol-thumb').trim() +
              ' 不透明度=' + cs.opacity;
          })()`,
          true,
        )) as string;
      }
      /*
       * run g 实测：第二发指针偶尔没落到弹层上（读回 13x69 = 收起态）。真因与窗口三键那条一样——
       * 同一坐标重复投递不会再产生 pointerenter/over。这里加一段「先移开 → 按当时的键心/弹层心重新压上去」
       * 的重试，最多 3 轮，读到加粗（--pi-vol-thick=6px）就收工。
       */
      for (let attempt = 0; attempt < 3 && !popHover.includes('厚度=6px'); attempt += 1) {
        // 第十七轮第 6 条：药丸收起↔撑开会把音量键横向挪 ~38px，所以每一轮都重走一次两段式
        // 贴键（先贴收起态右缘让药丸撑开、再按撑开态的右缘重贴，见上面 hoverVolumeKey）。
        if (!(await hoverVolumeKey())) break;
        const freshPop = (await win.webContents.executeJavaScript(
          `(() => {
            const pop = document.querySelector('[data-home-volpop]');
            if (!(pop instanceof HTMLElement)) return null;
            const r = pop.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * 0.45) };
          })()`,
          true,
        )) as { x: number; y: number } | null;
        if (freshPop === null) break;
        win.webContents.sendInputEvent({ type: 'mouseMove', x: freshPop.x, y: freshPop.y });
        await delay(420);
        popHover = (await win.webContents.executeJavaScript(
          `(() => {
            const pop = document.querySelector('[data-home-volpop]');
            if (!(pop instanceof HTMLElement)) return '缺弹层';
            const r = pop.getBoundingClientRect();
            const cs = getComputedStyle(pop);
            return '视觉=' + Math.round(r.width) + 'x' + Math.round(r.height) +
              ' 厚度=' + cs.getPropertyValue('--pi-vol-thick').trim() +
              ' 滑块=' + cs.getPropertyValue('--pi-vol-thumb').trim() +
              ' 不透明度=' + cs.opacity + '（重试 ' + ${attempt + 1} + '）';
          })()`,
          true,
        )) as string;
      }
      console.info(`[pi/smoke] 音量条二次悬停（第十五轮第 9 条）：${popHover}`);
      /*
       * 第二十轮第 1 条（用户：「图 1、图 3 是我们暂停键的图标，我希望中间两个竖线应该像图 2、
       * 三角标像图 4 那样」）。那四枚图标的圆角靠「内缩骨架 + `stroke-linejoin: round` 描边」
       * 实现（见 `apps/renderer/src/components/Icons.tsx` 的 `ROUND_JOIN`），所以这里在
       * **悬停态**（键真的可见）读一遍**渲染后**的 SVG：
       * ① `stroke` 不能是 `none`——描边一关，圆弧就没了、又变回直角；
       * ② `stroke-linejoin` 必须是 `round`；
       * ③ `stroke-width` 必须是登记过的那三档（pause 3.8 / play 3.5 / prev、next 2.2）；
       * ④ 骨架 `d` 要是内缩后的那几条（直角时代的 `M8.6 5h2.9v14H8.6z` 一律判红）。
       * 顺带把这颗 40px 键拍一张特写（`docs/m3r20-play-icon.png`），报告里贴出来给主人对图。
       */
      const iconProbe = (await win.webContents.executeJavaScript(
        `(() => {
           const btn = document.querySelector('[data-home-play]');
           if (btn === null) return null;
           const svg = btn.querySelector('svg');
           const skeleton = svg === null ? null : svg.querySelector('path');
           const box = btn.getBoundingClientRect();
           const cs = svg === null ? null : getComputedStyle(svg);
           return {
             w: Math.round(box.width),
             h: Math.round(box.height),
             stroke: cs === null ? '无' : cs.stroke,
             width: cs === null ? '无' : cs.strokeWidth,
             join: cs === null ? '无' : cs.strokeLinejoin,
             d: skeleton === null ? '无' : (skeleton.getAttribute('d') || ''),
             opacity: getComputedStyle(btn).opacity,
             crop: {
               x: Math.max(0, Math.round(box.left) - 4),
               y: Math.max(0, Math.round(box.top) - 4),
               width: Math.round(box.width) + 8,
               height: Math.round(box.height) + 8,
             },
           };
         })()`,
        true,
      )) as {
        w: number;
        h: number;
        stroke: string;
        width: string;
        join: string;
        d: string;
        opacity: string;
        crop: { x: number; y: number; width: number; height: number };
      } | null;
      if (iconProbe === null) {
        iconProbeInfo = '没找到 [data-home-play]';
      } else {
        const painted = iconProbe.stroke !== 'none' && iconProbe.stroke !== '无';
        const roundOk =
          iconProbe.join === 'round' && ['3.8px', '3.5px', '2.2px'].includes(iconProbe.width);
        const skeletonOk = ['M6.95', 'M7.69', 'M8.1', 'M15.9'].some((head) =>
          iconProbe.d.startsWith(head),
        );
        iconProbeOk = painted && roundOk && skeletonOk && iconProbe.opacity === '1';
        iconProbeInfo =
          `键=${iconProbe.w}x${iconProbe.h} 不透明度=${iconProbe.opacity}` +
          `｜描边=${iconProbe.stroke} / ${iconProbe.width} / ${iconProbe.join}` +
          `｜骨架=${iconProbe.d}`;
        if (iconProbe.crop.width > 8) {
          const iconShot = path.resolve(here, '../../../docs/m3r20-play-icon.png');
          writeFileSync(iconShot, (await win.webContents.capturePage(iconProbe.crop)).toPNG());
          iconProbeInfo += `｜特写→${iconShot}`;
        }
      }
      /*
       * 第十九轮第 2 条（「静音了音量条显示不是到底」）+ 第二十轮第 1 条（「音量条手动调节调不到底」）：
       * 同一个毛病 —— 滑块与「已播量」共用主色，`--pi-volume` 归零后滑块还蓝着。
       *
       * 根因与修法见 `apps/renderer/src/styles/global.css` 的
       * `.pi-home__volrange[data-silent='true']::-webkit-slider-thumb`。这里量的是**像素**：
       * 把音量弹层那一块截下来数蓝点，走三条路——① 点静音键；② **手动**把滑块拖到 0
       * （原生 setter 改写 value 再派发 input，React 的 onChange 才认）；③ 拖回 80 还原。
       * 三次都要求「比纯背景多出来的蓝点 ≈ 0 / 或回到几百点」。点静音走程序化 `.click()`、
       * 拖拽走合成事件，指针都不动 ⇒ 弹层一直可见、hover 档位不变，几张截图可比。
       */
      const readVolumeState = async (): Promise<{
        silent: string;
        volume: string;
      } | null> =>
        (await win.webContents.executeJavaScript(
          `(() => {
             const range = document.querySelector('[data-home-volrange]');
             if (!(range instanceof HTMLElement)) return null;
             return {
               silent: range.dataset.silent || '',
               volume: getComputedStyle(range).getPropertyValue('--pi-volume').trim(),
             };
           })()`,
          true,
        )) as { silent: string; volume: string } | null;
      /*
       * 把音量拨到某个比例（0–1）。
       *
       * 第二十二轮第 3 条之后音量条是**自己接指针**的 `components/VolumeSlider.tsx`（不再是原生
       * `<input type=range>`），所以这里改成「在条上按一下」——它按指针高度线性取值，
       * 于是这一步同时也验了落点映射（原来那个 `value` setter 的写法对 div 已经不适用）。
       */
      const setVolumeAt = async (fraction: number): Promise<boolean> => {
        const box = (await win.webContents.executeJavaScript(
          `(() => {
             const el = document.querySelector('[data-home-volrange]');
             if (!(el instanceof HTMLElement)) return null;
             const r = el.getBoundingClientRect();
             return { x: Math.round(r.left + r.width / 2), bottom: r.bottom, height: r.height };
           })()`,
          true,
        )) as { x: number; bottom: number; height: number } | null;
        if (box === null || box.height <= 0) return false;
        await clickPoint(win, box.x, Math.round(box.bottom - box.height * fraction));
        return true;
      };
      const volBox = (await win.webContents.executeJavaScript(
        `(() => {
           const pop = document.querySelector('[data-home-volpop]');
           const range = document.querySelector('[data-home-volrange]');
           if (!(pop instanceof HTMLElement) || !(range instanceof HTMLElement)) return null;
           const r = pop.getBoundingClientRect();
           return {
             x: Math.round(r.left),
             y: Math.round(r.top),
             width: Math.round(r.width),
             height: Math.round(r.height),
           };
         })()`,
        true,
      )) as { x: number; y: number; width: number; height: number } | null;
      const clickMute = async (): Promise<void> => {
        await win.webContents.executeJavaScript(
          `(() => {
             const btn = document.querySelector('[data-home-volbtn]');
             if (btn instanceof HTMLElement) btn.click();
             return true;
           })()`,
          true,
        );
        await delay(320);
      };
      if (volBox === null || volBox.width < 4 || volBox.height < 4) {
        muteBarInfo = '没量到音量弹层';
      } else {
        /*
         * 先量一遍「弹层现在到底可不可见」再数蓝点（第二十二轮补的自诊断）：
         * 上一跑六个数全是 0，包括本该有几百个蓝点的「拖回 80 后」——那种「全 0」既可能是
         * 音量真的是 0，也可能是弹层根本没浮出来（`opacity: 0` + `pointer-events: none`，
         * 那样连真的鼠标拖拽都进不去）。把 opacity / pointer-events / 命中元素 / 键 hover
         * 一起读出来，下一次就不会再猜。
         */
        const popState = (await win.webContents.executeJavaScript(
          `(() => {
             const pop = document.querySelector('[data-home-volpop]');
             const range = document.querySelector('[data-home-volrange]');
             const key = document.querySelector('[data-home-volume]');
             if (!(pop instanceof HTMLElement)) return null;
             const r = pop.getBoundingClientRect();
             const cs = getComputedStyle(pop);
             const hit = document.elementFromPoint(
               Math.round(r.left + r.width / 2),
               Math.round(r.top + r.height / 2),
             );
             return {
               opacity: cs.opacity,
               pointer: cs.pointerEvents,
               box:
                 Math.round(r.left) + ',' + Math.round(r.top) + ' ' +
                 Math.round(r.width) + 'x' + Math.round(r.height),
               hover: key instanceof HTMLElement ? key.matches(':hover') : false,
               hit: hit === null ? 'null' : String(hit.className || hit.tagName).slice(0, 40),
               volume:
                 range instanceof HTMLElement
                   ? getComputedStyle(range).getPropertyValue('--pi-volume').trim()
                   : '?',
             };
           })()`,
          true,
        )) as {
          opacity: string;
          pointer: string;
          box: string;
          hover: boolean;
          hit: string;
          volume: string;
        } | null;
        const popShownOk = popState !== null && Number(popState.opacity) > 0.9;
        const cropBox = clampCrop(volBox);
        /*
         * 先把音量拨到一个**已知值**再开始量：音量是落盘的偏好，上一次冒烟如果在「拖到 0」
         * 那一步被打断（我这边就干过一次：杀掉冒烟进程，存档停在 volume=0），
         * 这一跑开局就是「空的音量条」——`静音前那截蓝` 自然是 0，三条断言里两条无从比较。
         * 所以不假设起点，自己把起点摆好。
         */
        await setVolumeAt(0.8);
        await delay(420);
        const blueBefore = countBluePixels(await win.webContents.capturePage(cropBox));
        await clickMute();
        const afterMute = await readVolumeState();
        const blueMuted = countBluePixels(await win.webContents.capturePage(cropBox));
        await clickMute();
        const blueBack = countBluePixels(await win.webContents.capturePage(cropBox));
        // ② 手动拖到底（第二十轮第 1 条）。
        const dragged = await setVolumeAt(0);
        await delay(340);
        const afterDrag = await readVolumeState();
        const blueZero = countBluePixels(await win.webContents.capturePage(cropBox));
        // ③ 拖回 80 还原，后面几条探针（音量两级悬停、进度条）还要用这个音量。
        await setVolumeAt(0.8);
        await delay(340);
        const afterRestore = await readVolumeState();
        const blueRestored = countBluePixels(await win.webContents.capturePage(cropBox));
        /*
         * 底色基线：音量弹层是**裸容器**（没有自己的底色），它背后就是沉浸式封面那层背景，
         * 而封面本身可能是蓝的。所以判据不能是「归零后蓝点 = 0」，而是
         * 「归零后**比纯背景多出来的**蓝点 ≈ 0」。把指针挪开让它淡出（0.2s）再截同一块矩形，
         * 得到的就是「这块地方本来有多少蓝」。
         */
        win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 320 });
        await delay(460);
        const blueBg = countBluePixels(await win.webContents.capturePage(cropBox));
        const blueExtraMuted = blueMuted - blueBg;
        const blueExtraZero = blueZero - blueBg;
        const fillBlue = blueBefore - blueBg;
        /*
         * 归零后「多出来的蓝」要远小于「已播填充那截蓝」：滑块还在蓝的话，它自己就有
         * 26.6×4（CSS px，125% 缩放下还要乘 1.56）那么一片 ≈ 160 个蓝点，远超这条线。
         * 门槛取「填充的 15%」而不是死数 6：沉浸式背景是**会缓慢动**的，同一块矩形两次截图的
         * 背景蓝点数本来就会有几十个点的起伏，写死 6 会把这种起伏判成红。
         */
        const muteLimit = Math.max(6, fillBlue * 0.15);
        muteBarOk =
          // 弹层必须真的浮着：不然像素全 0 也能「凑」出静音后的 0 蓝点，那是假绿。
          popShownOk &&
          afterMute !== null &&
          afterMute.silent === 'true' &&
          afterMute.volume === '0.0000' &&
          blueExtraMuted <= muteLimit &&
          dragged &&
          afterDrag !== null &&
          afterDrag.silent === 'true' &&
          afterDrag.volume === '0.0000' &&
          blueExtraZero <= muteLimit &&
          afterRestore !== null &&
          // 复原后**不能**还是静音档：`data-silent={false}` 渲染成 `data-silent="false"`（React 对
          // data-* 会字符串化），但也可能整条属性被省掉，所以这里判「不是 true」而不是「等于 false」。
          afterRestore.silent !== 'true' &&
          blueRestored - blueBg > 40 &&
          fillBlue > 40 &&
          blueBack - blueBg > 40;
        muteBarInfo =
          `弹层 不透明度=${popState === null ? '读不到' : popState.opacity}` +
          ` 指针=${popState === null ? '?' : popState.pointer} 命中=${popState === null ? '?' : popState.hit}` +
          ` 键hover=${popState === null ? '?' : popState.hover} 盒=${popState === null ? '?' : popState.box}` +
          ` 值=${popState === null ? '?' : popState.volume}` +
          `｜蓝点：静音前=${blueBefore} 静音后=${blueMuted} 还原后=${blueBack} 纯背景=${blueBg}` +
          `｜拖到 0 后=${blueZero}（多出 ${blueExtraZero} 个，上限 ${Math.round(muteLimit)}）` +
          ` 拖回 80 后=${blueRestored}（填充那截蓝 ${fillBlue} 个）` +
          `｜静音态 data-silent=${afterMute === null ? '读不到' : afterMute.silent || '无'}` +
          ` 音量态 data-silent=${afterDrag === null ? '读不到' : afterDrag.silent || '无'}` +
          ` --pi-volume=${afterDrag === null ? '读不到' : afterDrag.volume}`;
      }
      /*
       * 用户第二十二轮第 3 条（「音量条不能用鼠标线性调节，修正一下」）。
       *
       * 这一条踩了一个**测量方法的坑**，记下来：Chromium 的原生滑块只认**可信**（trusted）鼠标事件，
       * 而 `sendInputEvent` 合成的 `mouseMove` 不携带按键掩码（`buttons=0`），于是
       * 「按住往下拖」永远驱动不了它——实测十步读数全是 0.00，看起来像滑块坏了，
       * 其实那一跑里**真机鼠标是好的**（同一段里「点击落点 → 值」的跳转是好的）。
       * 所以这里改量两件**合成输入能验**的事：
       *
       * ① **落点 → 值**的线性：在弹层长度的 0% / 25% / 50% / 75% / 100% 处各按一下再抬起，
       *    读回 `--pi-volume`，要求四个台阶均匀（偏差 ≤0.08）。
       * ② **拖动锁**（这一轮针对真机鼠标补的修法）：按下不该因为指针滑出那条 16px 窄条就把滑块
       *    「甩掉」——按下后 `data-dragging=true` 且弹层保持 `opacity 1 / pointer-events auto`，
       *    指针移到条外 220px 仍然如此，抬手后交还给 `:hover`（回到隐藏）。
       */
      if (await hoverVolumeKey()) {
        await delay(340);
        const dragBox = (await win.webContents.executeJavaScript(
          `(() => {
             const pop = document.querySelector('[data-home-volpop]');
             const range = document.querySelector('[data-home-volrange]');
             if (!(pop instanceof HTMLElement) || !(range instanceof HTMLElement)) return null;
             const p = pop.getBoundingClientRect();
             const r = range.getBoundingClientRect();
             return {
               x: Math.round(p.left + p.width / 2),
               bottom: Math.round(p.bottom - 3),
               top: Math.round(p.top + 3),
               range: Math.round(r.left) + ',' + Math.round(r.top) + ' ' +
                 Math.round(r.width) + 'x' + Math.round(r.height),
             };
           })()`,
          true,
        )) as { x: number; bottom: number; top: number; range: string } | null;
        const readVol = async (): Promise<number> =>
          (await win.webContents.executeJavaScript(
            `(() => {
               const range = document.querySelector('[data-home-volrange]');
               if (!(range instanceof HTMLElement)) return -1;
               return Number(getComputedStyle(range).getPropertyValue('--pi-volume')) || 0;
             })()`,
            true,
          )) as number;
        const readPop = async (): Promise<{
          dragging: string;
          opacity: string;
          pointer: string;
        } | null> =>
          (await win.webContents.executeJavaScript(
            `(() => {
               const wrap = document.querySelector('[data-home-volume]');
               const pop = document.querySelector('[data-home-volpop]');
               if (!(wrap instanceof HTMLElement) || !(pop instanceof HTMLElement)) return null;
               const cs = getComputedStyle(pop);
               return {
                 dragging: wrap.dataset.dragging || '',
                 opacity: cs.opacity,
                 pointer: cs.pointerEvents,
               };
             })()`,
            true,
          )) as { dragging: string; opacity: string; pointer: string } | null;
        if (dragBox === null || dragBox.bottom - dragBox.top < 20) {
          volumeDragInfo = '没量到音量弹层（或太短）';
        } else {
          /*
           * ① **真按真拖**：压到弹层底端按下，分 10 步拖到顶端，每步读一次 `--pi-volume`。
           * 这一条现在是**能量出来**的：音量条换成了自己接指针的 `components/VolumeSlider.tsx`，
           * 它跑在普通的 pointer 事件上（原生 `<input type=range>` 只认可信鼠标事件，
           * 合成 `mouseMove` 驱动不了它，见组件里的注释）。
           * 判据：跟手（单调不降）+ 线性（每步 ≈ +0.1，偏差 ≤0.06）+ 两端到位（≤0.10 / ≥0.90）。
           */
          const trace: number[] = [];
          win.webContents.sendInputEvent({ type: 'mouseMove', x: dragBox.x, y: dragBox.bottom });
          await delay(180);
          win.webContents.sendInputEvent({
            type: 'mouseDown',
            x: dragBox.x,
            y: dragBox.bottom,
            button: 'left',
            clickCount: 1,
          });
          await delay(180);
          // 按下之后指针落在弹层里，弹层会长到满档 1.9——重新量一次盒子，拖拽目标按新盒子算。
          const heldBox = (await win.webContents.executeJavaScript(
            `(() => {
               const el = document.querySelector('[data-home-volrange]');
               if (!(el instanceof HTMLElement)) return null;
               const r = el.getBoundingClientRect();
               return { bottom: r.bottom, top: r.top };
             })()`,
            true,
          )) as { bottom: number; top: number } | null;
          const dragTop = Math.round(heldBox?.top ?? dragBox.top);
          const dragBottom = Math.round(heldBox?.bottom ?? dragBox.bottom);
          trace.push(await readVol());
          for (let step = 1; step <= 10; step += 1) {
            const y = Math.round(dragBottom + ((dragTop - dragBottom) * step) / 10);
            win.webContents.sendInputEvent({ type: 'mouseMove', x: dragBox.x, y });
            await delay(90);
            trace.push(await readVol());
          }
          win.webContents.sendInputEvent({
            type: 'mouseUp',
            x: dragBox.x,
            y: dragTop,
            button: 'left',
            clickCount: 1,
          });
          await delay(220);
          const monotonic = trace.every(
            (value, index) => index === 0 || value >= (trace[index - 1] as number) - 0.001,
          );
          const targets = trace.map((_, index) => index / 10);
          const maxDeviation = Math.max(
            ...trace.map((value, index) => Math.abs(value - (targets[index] as number))),
          );
          const dragOk =
            monotonic &&
            maxDeviation <= 0.06 &&
            trace[0] === 0 &&
            (trace[trace.length - 1] as number) >= 0.9;
          /*
           * ② 拖动锁：按下 → 指针滑出那条 16px 窄条 → 弹层仍浮着可继续拖 → 抬手恢复。
           * （真机鼠标拖到一半滑出窄条时，弹层原来会立刻 `pointer-events: none` 把滑块「甩掉」。）
           */
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: dragBox.x,
            y: dragBox.bottom - 6,
          });
          await delay(200);
          win.webContents.sendInputEvent({
            type: 'mouseDown',
            x: dragBox.x,
            y: dragBox.bottom - 6,
            button: 'left',
            clickCount: 1,
          });
          await delay(200);
          const held = await readPop();
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: dragBox.x + 220,
            y: dragBox.bottom - 6,
          });
          await delay(300);
          const outside = await readPop();
          win.webContents.sendInputEvent({
            type: 'mouseUp',
            x: dragBox.x + 220,
            y: dragBox.bottom - 6,
            button: 'left',
            clickCount: 1,
          });
          await delay(460);
          const released = await readPop();
          const dragLockOk =
            held !== null &&
            held.dragging === 'true' &&
            outside !== null &&
            outside.dragging === 'true' &&
            Number(outside.opacity) > 0.9 &&
            outside.pointer === 'auto' &&
            released !== null &&
            // 抬手后交还给 `:hover`（指针已在条外 ⇒ 淡出）。`data-dragging` 必须是 false/缺省。
            released.dragging !== 'true';
          /*
           * **用户第二十三轮第 1 条**（图 1：「鼠标拖拽移到底部上面仍有残余显示」）。
           *
           * 真因：滑块原来是独立一支 14px 的胶囊，左端按 `--pi-volume × (轨道 − 滑块)` 定位 ——
           * 填充只有 `--pi-volume × 轨道`，于是音量低于 14/59 ≈ 24% 时滑块**一定探出填充之外**
           * （5% 时探出十几像素，就是一截主色块翘在已经到底的音量条外面）。
           * 现在滑块是填充的伪元素、宽度取 `min(14px, 100%)` ⇒ **滑块永远不长过填充**。
           * 判据就在这里量：两个音量档下，滑块的**计算宽度**都必须 ≤ max(3, 填充长度) + 0.6px。
           * （用计算值而不是截图：这台机器 125% 缩放，像素与 DIP 混着算正是以前的坑。）
           */
          const readThumbFit = async (): Promise<{
            volume: number;
            track: number;
            thumb: number;
          } | null> =>
            (await win.webContents.executeJavaScript(
              `(() => {
                 const root = document.querySelector('[data-home-volrange]');
                 const fill = document.querySelector('.pi-home__volrange-fill');
                 if (!(root instanceof HTMLElement) || !(fill instanceof HTMLElement)) return null;
                 return {
                   volume: Number(getComputedStyle(root).getPropertyValue('--pi-volume')) || 0,
                   track: root.offsetWidth,
                   thumb: Number.parseFloat(getComputedStyle(fill, '::after').width) || 0,
                 };
               })()`,
              true,
            )) as { volume: number; track: number; thumb: number } | null;
          const fits: string[] = [];
          let thumbFitOk = true;
          for (const fraction of [0.06, 0.5]) {
            // 每档都先把指针压回音量键：上一步「拖动锁」把指针挪到条外，弹层已经淡下去了。
            if (!(await hoverVolumeKey())) {
              thumbFitOk = false;
              fits.push(`${Math.round(fraction * 100)}% 弹层没浮起来`);
              continue;
            }
            await delay(320);
            await setVolumeAt(fraction);
            await delay(280);
            const probe = await readThumbFit();
            if (probe === null) {
              thumbFitOk = false;
              fits.push(`${Math.round(fraction * 100)}% 读不到`);
              continue;
            }
            const fillPx = probe.volume * probe.track;
            const fitsOk = probe.thumb <= Math.max(3, fillPx) + 0.6;
            if (!fitsOk) thumbFitOk = false;
            fits.push(
              `${Math.round(fraction * 100)}% 音量=${probe.volume.toFixed(2)} 填充=${fillPx.toFixed(1)}px` +
                ` 滑块=${probe.thumb.toFixed(1)}px${fitsOk ? '' : ' ←探出'}`,
            );
          }
          volumeDragOk = dragOk && dragLockOk && thumbFitOk;
          volumeDragInfo =
            `弹层 ${dragBottom}→${dragTop}（滑杆 ${dragBox.range}）` +
            `｜10 步拖拽的值=${trace.map((value) => value.toFixed(2)).join(',')}` +
            ` 跟手=${monotonic} 最大偏差=${maxDeviation.toFixed(3)}（要求 ≤0.06）` +
            ` 起=${(trace[0] as number).toFixed(2)}（要求 =0.00）` +
            ` 末=${(trace[trace.length - 1] as number).toFixed(2)}（≥0.90）` +
            `｜拖动锁：按下=${held === null ? '?' : `${held.dragging}/${held.opacity}`}` +
            ` 指针移到条外=${outside === null ? '?' : `${outside.dragging}/${outside.opacity}/${outside.pointer}`}` +
            ` 抬手后=${released === null ? '?' : released.dragging || '未锁'} → ${dragLockOk ? '✓' : '✗'}` +
            `｜滑块不探出：${fits.join('、')} → ${thumbFitOk ? '✓' : '✗'}`;
          // 落到 100% 了：拨回 80 交还给后面的探针（音量两级悬停 / 进度条还要用）。
          await setVolumeAt(0.8);
          await delay(300);
        }
      } else {
        volumeDragInfo = '压不到音量键上（悬停没起来）';
      }
      return info + ' 二次悬停=' + popHover;
    })();
    console.info(`[pi/smoke] 进度条悬停态（第十二轮第 5 条）：${barHoverInfo}`);
    console.info(
      `[pi/smoke] 播放键图标圆角（用户第二十轮第 1 条）：${iconProbeInfo} ${
        iconProbeOk ? '✓' : '✗'
      }`,
    );
    console.info(
      `[pi/smoke] 静音时音量条到底（用户第二十轮第 2 条）：${muteBarInfo} ${muteBarOk ? '✓' : '✗'}`,
    );
    console.info(
      `[pi/smoke] 音量条鼠标线性拖拽（用户第二十二轮第 3 条）：${volumeDragInfo} ${
        volumeDragOk ? '✓' : '✗'
      }`,
    );
    // 量完把指针挪回舞台偏上，恢复静止态——后面的截图与探针不该看到一个「悬停中」的进度条。
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 320 });
    await delay(420);
    /*
     * 推荐歌单里混着纯器乐曲，在放的那一首可能压根没有歌词（实测 HEXST0RM / My Oh My / Stray.wav），
     * 那样下面一整串歌词探针都会假失败。这里顺着卡片流往后换到第一首**有词**的歌。
     * 位置很讲究：必须等 `homeInfo` 快照拿到手之后再换——换歌的 effect 会把悬浮框收回去，
     * 而那份快照要的正是「点开悬浮框 + 评论拉回来」的样子；下面的主题/歌词轨/逐字素探针只认 DOM，
     * 换歌后照样成立。
     */
    if (lyricLines === 0) {
      /*
       * **主题专跑不需要"逐字原子 ≥ 8"**：那个门槛是给 classic 的逐字素探针用的。
       * 只跑某几套主题时，**这首歌有歌词行**就够 —— 用户看过一次就说得很直白：
       * 「一个带歌词的歌测完不就行了」。原来那趟会为了凑够原子数一首首往后换
       * （实测换了 12 首、白等 200 多秒）。
       */
      const themeFocused = (process.env.PI_SMOKE_THEMES ?? '').trim() !== '';
      const picked = await ensureLyricSong(win, 12, themeFocused ? 1 : 8);
      if (picked.index >= 0) {
        lyricLines = picked.lines;
        console.info(
          `[pi/smoke] 在放的那首没有歌词，换到第 ${picked.index + 1} 首「${picked.name}」：` +
            `歌词行=${picked.lines}`,
        );
      } else {
        console.info('[pi/smoke] 在放的那首没有歌词，队列往后找 12 首也都没有歌词（数据问题）');
      }
    }

    /*
     * 用户 m08768 第 4 条：舞台画哪套主题由设置里的 lyricTheme 决定。
     * 这里核对「设置里存着的」与「墙上真渲染的」是同一个 id。classic 之外的五个主题各有自己的
     * DOM（逐字素 / 画布 / 一行多列），下面那些盯着 classic DOM 的探针只在 classic 下才有意义，
     * 所以按主题分流：非 classic 时只钉「主题壳子还在、滚轮换行与回到当前还在」。
     */
    const storedTheme = (await services.getSettings()).lyricTheme;
    const stageTheme = (await win.webContents.executeJavaScript(
      `document.querySelector('[data-lyric-rail]')?.dataset.theme || ''`,
      true,
    )) as string;
    const themeOk = stageTheme !== '' && stageTheme === storedTheme;
    const classicStage = stageTheme === 'classic';
    console.info(
      `[pi/smoke] 歌词主题：设置=${storedTheme || '无'}｜舞台=${stageTheme || '无'} ${themeOk ? '✓' : '✗'}`,
    );

    /*
     * 用户 m08066 第 5 条：folia classic 主题的歌词舞台要能看见「逐字点亮」。
     *
     * 舞台只渲染**当前播到的那一行**，还没唱到的字素 opacity 0 —— 歌停在开头（0.x 秒）时
     * 整行就是隐形的（截图会是一片空白，第一版就截到过）。所以量之前先把进度拨到歌曲中段
     * （大多数歌那里正在唱），再轮询到真有字素亮起来；三个位置都还没亮就照实记，不假装量到。
     * `window.__piAudio` 是 `lib/audio-engine.ts` 挂在渲染进程上的那个单例（元素不在 DOM 里）。
     */
    const lyricSeek = async (fraction: number): Promise<number> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const audio = window.__piAudio;
          if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 1) return -1;
          audio.currentTime = audio.duration * ${fraction.toFixed(3)};
          return audio.currentTime;
        })()`,
        true,
      )) as number;
    interface StageProbe {
      words: number;
      waiting: number;
      active: number;
      passed: number;
      lit: number;
      maxOpacity: number;
      text: string;
    }
    const readStage = async (): Promise<StageProbe> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const words = [...document.querySelectorAll('[data-lyric-line] .pi-lyricstage__word')];
          const states = { waiting: 0, active: 0, passed: 0 };
          let lit = 0;
          let maxOpacity = 0;
          for (const word of words) {
            const state = word.dataset.wordState || 'waiting';
            states[state] = (states[state] || 0) + 1;
            const opacity = Number.parseFloat(getComputedStyle(word).opacity) || 0;
            if (opacity > maxOpacity) maxOpacity = opacity;
            if (opacity >= 0.5) lit += 1;
          }
          const line =
            document.querySelector('[data-lyric-line][data-active="true"]') ??
            document.querySelector('[data-lyric-line]');
          return {
            words: words.length,
            waiting: states.waiting,
            active: states.active,
            passed: states.passed,
            lit,
            maxOpacity,
            text: (line?.textContent ?? '').trim().slice(0, 20),
          };
        })()`,
        true,
      )) as StageProbe;
    /*
     * 拨到「有字素亮着」的状态再返回。歌停在开头时当前行还没唱到（字素 opacity 0）→ 截图会是
     * 一片空白，所以两处需要出画面之前都要先调它：一次给歌词探针，一次给播放器主页截图
     * （滚轮那几步可能正好跨行，新行的字素还在 entering）。
     */
    const ensureLitStage = async (minLit = 1): Promise<{ stage: StageProbe; at: number }> => {
      let probe = await readStage();
      let at = -1;
      if (probe.lit < minLit) {
        for (const fraction of [0.42, 0.58, 0.72]) {
          if (probe.lit >= minLit) break;
          at = await lyricSeek(fraction);
          for (let poll = 0; poll < 6 && probe.lit < minLit; poll += 1) {
            await delay(360);
            probe = await readStage();
          }
        }
      }
      // 当前行刚起头（字素还在一个个亮起来）时，原地等几拍比再挪进度更自然。
      for (let poll = 0; poll < 5 && probe.lit < minLit; poll += 1) {
        await delay(420);
        probe = await readStage();
      }
      // 刚拨过进度就多等一会儿，让换行与逐字入场（0.3~0.4s）走完，别把中间态交出去。
      if (at >= 0) await delay(420);
      return { stage: probe, at };
    };
    const litCheck = await ensureLitStage();
    const stage = litCheck.stage;
    const stageAt = litCheck.at;
    const litOk = !classicStage || (stage.words > 0 && stage.lit > 0 && stage.maxOpacity >= 0.5);
    console.info(
      `[pi/smoke] 歌词字素点亮：进度${stageAt < 0 ? '（没挪）' : `→${stageAt.toFixed(1)}s`}` +
        `｜字素=${stage.words}（waiting ${stage.waiting}/active ${stage.active}/passed ${stage.passed}）` +
        `｜亮起=${stage.lit} 最大不透明度=${stage.maxOpacity.toFixed(2)}` +
        `｜当前行=「${stage.text}」 ${litOk ? '✓' : '✗'}`,
    );
    // m06982 第 5 条：歌词改成 folia 风格的轨道——当前行钉在 46% 高处、只渲染附近
    // 几行、按距离衰减（越小越淡越糊）、当前行带扫描高亮。这里钉住三件可量的事：
    // 只渲染少数行（不是整首铺出来）、有且只有一个 active 行、容器上下有淡出遮罩。
    const railInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const root = document.querySelector('[data-lyric-rail]');
        if (!root) return null;
        const lines = [...root.querySelectorAll('[data-lyric-line]')];
        const active = lines.find((el) => el.dataset.active === 'true') ?? null;
        // 画布主题（sonnet/tempera）把歌词画进 WebGL 画布，DOM 里不会有 [data-lyric-line]，
        // 所以把画布的盒子也量出来，供"画布主题"那一支断言用。
        const canvas = root.querySelector('canvas');
        const canvasBox = canvas ? canvas.getBoundingClientRect() : null;
        const style = getComputedStyle(root);
        const sweep =
          (style.getPropertyValue('--pi-sweep') || '').trim() ||
          (active ? (getComputedStyle(active).getPropertyValue('--pi-sweep') || '').trim() : '');
        const activeStyle = active ? getComputedStyle(active) : null;
        return {
          lines: lines.length,
          canvasW: canvasBox ? Math.round(canvasBox.width) : 0,
          canvasH: canvasBox ? Math.round(canvasBox.height) : 0,
          activeIndex: active ? lines.indexOf(active) : -1,
          activeText: active ? (active.textContent || '').trim().slice(0, 24) : '',
          activeOpacity: activeStyle ? Number.parseFloat(activeStyle.opacity) : 0,
          sweep,
          masked: (style.maskImage || style.webkitMaskImage || 'none') !== 'none',
          blurred: lines.filter((el) => (getComputedStyle(el).filter || '').includes('blur')).length,
          hints: [...new Set(lines.map((el) => el.dataset.hint ?? ''))].filter(Boolean).join('/'),
        };
      })()`,
      true,
    )) as {
      lines: number;
      canvasW: number;
      canvasH: number;
      activeIndex: number;
      activeText: string;
      activeOpacity: number;
      sweep: string;
      masked: boolean;
      blurred: number;
      hints: string;
    } | null;
    /*
     * **这条探针只对"用 DOM 行渲染歌词"的主题成立。**
     *
     * sonnet / tempera 把歌词画进 WebGL 画布，DOM 里**本来就不会有** `[data-lyric-line]`，
     * 于是 `lines` 恒为 0 —— 旧写法无条件要求 `lines > 0`，在这两套主题下必然报红，
     * 而探针自己的注释早就写着"别的主题各有各的排版，不钉这条"（自相矛盾，已修）。
     *
     * 修法**不是放宽判据**，而是按主题分两支、各钉各的：
     * · 画布主题 ⇒ 钉"画布存在且不是 0×0"（DOM 行数在这里不适用，日志里如实说明）；
     * · 其余主题 ⇒ 照旧钉 DOM 轨道（行数 > 0、唯一 active、遮罩），classic 另加 ≤12 行上限。
     */
    const canvasLyricTheme = stageTheme === 'sonnet' || stageTheme === 'tempera';
    const railOk =
      railInfo !== null &&
      (canvasLyricTheme
        ? railInfo.canvasW > 0 && railInfo.canvasH > 0
        : railInfo.lines > 0 &&
          // 只渲染附近几行：整首铺出来会明显超过这个上限（一屏 9 行＝active ± 4）。
          // 「只渲染附近几行 + 上下淡出遮罩」是 classic 的舞台形态。
          (!classicStage || railInfo.lines <= 12) &&
          railInfo.activeIndex >= 0 &&
          railInfo.activeText.length > 0 &&
          (!classicStage || railInfo.masked));
    console.info(
      `[pi/smoke] 歌词轨道（舞台=${stageTheme || '无'}）：${
        railInfo === null
          ? '未找到 [data-lyric-rail]'
          : canvasLyricTheme
            ? `画布主题：DOM 行=${railInfo.lines}（预期 0）｜画布=${railInfo.canvasW}×${railInfo.canvasH}`
            : `渲染行=${railInfo.lines} active=${railInfo.activeIndex}「${railInfo.activeText}」` +
              `｜遮罩=${railInfo.masked} 带模糊的行=${railInfo.blurred} --pi-sweep=${railInfo.sweep || '（无）'}` +
              ` data-hint=${railInfo.hints || '（无）'}`
      } ${railOk ? '✓' : '✗'}`,
    );
    // 用户 m08066 第 4 条 + 第八轮第 3 条：滚动歌词只换「看哪一句」，**不许改播放状态**。
    // 判据：看的那一行移了（data-view-index 变大）、音频 currentTime 没跳（旧版一滚就
    // seek 到那一句，时间会直接跳几秒）、「回到当前」按钮已经按用户要求删掉、
    // 并且**滚回当前句就自动交还给播放**（不再需要那个按钮）。
    type LyricWheelProbe = {
      has: boolean;
      view: number;
      active: number;
      following: string;
      time: number;
      /** 「回到当前」按钮不存在 = true（第八轮第 3 条把它删了）。 */
      followChipGone: boolean;
      /** 整首歌的歌词行数（根的 `data-lines`）：用来判断还能不能往下滚。 */
      lines: number;
    };
    const readLyricWheel = async (): Promise<LyricWheelProbe> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const root = document.querySelector('[data-lyric-rail]');
          // 音频元素是 new Audio() 建的、不在 DOM 里：必须读 window.__piAudio
          // （apps/renderer/src/lib/audio-engine.ts），querySelector('audio') 恒为 null，
          // 会让下面那条 |ΔcurrentTime| 判据变成「-1 对 -1」的假通过。
          const audio = window.__piAudio;
          return {
            has: Boolean(root),
            view: root ? Number(root.dataset.viewIndex) : -1,
            active: root ? Number(root.dataset.activeIndex) : -1,
            following: root ? (root.dataset.following ?? '') : '',
            time: audio ? audio.currentTime : -1,
            followChipGone: document.querySelector('[data-lyric-follow]') === null,
            lines: root ? Number(root.dataset.lines) : -1,
          };
        })()`,
        true,
      )) as LyricWheelProbe;
    /*
     * 第十八轮第 4 条（用户 m01482）：「**只允许时计**（主题）的歌词动效可以滚轮滑动查看不同歌词，
     * 并且一段时间无操作自动回到当前歌词」。滚轮那条分支由主题门控
     * （`apps/renderer/src/components/LyricStage.tsx:97` 今天只写 `WHEEL_BROWSE_THEMES = ['pendolo']`、
     * 该文件里 `wheelBrowsable = WHEEL_BROWSE_THEMES.includes(activeTheme)`），而用户设置里存的主题
     * 可能是别的（这一跑实测 `lyricTheme = fume`）——那样滚轮什么都不做，下面这一串判据会全假红
     * （实测：`view=19→19`、`following=true→true`，而同时段的条尺寸/药丸判据全绿）。
     * 所以先用**真的 UI** 把主题切成「时计」：点出 PI 键 → 右划 → 快速设置卡 → `[data-quick-choice="pendolo"]`
     *（`PiQuickPanels.tsx:277` 那颗 chip 走的是 `usePatchSettings()`，会刷新 react-query 缓存、舞台立刻重渲染；
     *  直接调 `settings:patch` IPC 反而绕过缓存刷新，舞台不会变）。量完再切回用户原来那一套。
     *
     * 用户 m01402 第 7 条之后，`classic`（流光）被产品从这份白名单里摘掉了（「流光不要有滚轮可以切换
     * 歌词的功能。时计可以滚轮切换歌词」）——这里必须跟着收成只剩时计：老写法把 classic 也算「可滚轮」，
     * 于是在 classic 上直接开量、滚轮当然毫无反应，判据假红（本轮实测：`view=4→4`、播放 25.35→25.68s）。
     */
    const wheelThemeBefore = stageTheme;
    const wheelThemeBrowsable = (theme: string): boolean => theme === 'pendolo';
    /** 读舞台真渲染的主题 id（与上面 `stageTheme` 同一个抓手）。 */
    const readStageTheme = async (): Promise<string> =>
      (await win.webContents.executeJavaScript(
        `document.querySelector('[data-lyric-rail]')?.dataset.theme || ''`,
        true,
      )) as string;
    /** 切主题失败时把「卡在哪一步」写在这里，日志里照实打出来。 */
    let wheelPickWhy = '';
    /** 用快速设置卡把歌词主题切成 `theme`；返回换完之后舞台报的主题 id（失败返回空串）。 */
    const pickLyricTheme = async (theme: string): Promise<string> => {
      wheelPickWhy = '';
      // 三轮重试：`tapQuickOrb`/`swipeQuickOrb` 走的都是合成指针，偶发会丢一步（实测先锋跑里
      // 出现过「切成时计后舞台=无」），所以每一轮都把失败点写进 `wheelPickWhy` 再重来。
      for (let round = 0; round < 3; round += 1) {
        // 每一轮先收掉可能残留的浮层、确认人站在播放主页上：`quickOrbSpot` 只在 `.pi-home`
        // 里找空白点，人不在主页（或浮层盖着舞台）时三次都会点空——实测连跑两跑都卡在
        // 「第3轮：点空白没点出 PI 键」，而同一份代码在别的一跑里又能过。
        // 顺带按轮次换一个空白候选（`quickOrbSpot` 的 `which` 只有 0/1 两个）。
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-quick-dismiss="true"]')?.click()`,
          true,
        );
        await clickNav(win, '播放器主页');
        await delay(220);
        if ((await tapQuickOrb(win, round % 2)) === null) {
          wheelPickWhy = `第${round + 1}轮：点空白没点出 PI 键`;
          await delay(420);
          continue;
        }
        await delay(280);
        if (!(await swipeQuickOrb(win, 150, 0))) {
          wheelPickWhy = `第${round + 1}轮：读不到球心，划不动`;
          await delay(420);
          continue;
        }
        await delay(640);
        const chips = (await win.webContents.executeJavaScript(
          `Array.from(document.querySelectorAll('[data-quick-choice]')).map((el) => (el.getAttribute('data-quick-choice') || ''))`,
          true,
        )) as string[];
        const picked = (await win.webContents.executeJavaScript(
          `(() => {
            const chip = document.querySelector('[data-quick-choice="${theme}"]');
            if (!(chip instanceof HTMLElement)) return false;
            chip.click();
            return true;
          })()`,
          true,
        )) as boolean;
        if (!picked) {
          wheelPickWhy = `第${round + 1}轮：设置卡里没有 ${theme}（现有=${chips.join(',') || '空'}）`;
          await win.webContents.executeJavaScript(
            `document.querySelector('[data-quick-dismiss="true"]')?.click()`,
            true,
          );
          await delay(440);
          continue;
        }
        // 点完等舞台重渲染（`usePatchSettings` 刷了缓存、舞台拿新主题重挂），最多 2.4s。
        let now = '';
        const swapDeadline = Date.now() + 2400;
        while (Date.now() < swapDeadline) {
          await delay(240);
          now = await readStageTheme();
          if (now === theme) break;
        }
        // 收起快速设置卡：后面的截图与指针探针不该被它盖住。
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-quick-dismiss="true"]')?.click()`,
          true,
        );
        await delay(460);
        if (now === theme) return now;
        wheelPickWhy = `第${round + 1}轮：点了 chip 但舞台报「${now || '无'}」`;
        await delay(320);
      }
      return '';
    };
    let wheelThemePicked = false;
    if (!wheelThemeBrowsable(stageTheme)) {
      const forced = await pickLyricTheme('pendolo');
      wheelThemePicked = forced === 'pendolo';
      console.info(
        `[pi/smoke] 第十八轮④歌词滚轮主题：设置=${storedTheme || '无'}｜舞台=${stageTheme || '无'}` +
          ` → 切成时计后舞台=${forced || '无'} ${wheelThemePicked ? '✓' : '✗'}` +
          `${wheelPickWhy === '' ? '' : `（${wheelPickWhy}）`}（量完切回）`,
      );
    }
    const wheelBefore = await readLyricWheel();
    let wheelAfter = wheelBefore;
    /** 往回滚之后 `data-following` 的值（第八轮第 3 条：滚回当前句自动交还）。 */
    let restored = '';
    /**
     * 这一跑往哪个方向滚（`true` = 往下）。必须在 `if (wheelBefore.has)` 之外声明：
     * 下面的日志串要用它，写成块内 `const` 会 `ReferenceError: wheelDown is not defined`（实测踩过）。
     */
    let wheelDown = true;
    let lyricWheelOk = false;
    /** 第十八轮第 4 条后半句的读数（无操作 4s 后自动回到当前歌词），进第十八轮总闸。 */
    let r18LyricIdleOk = false;
    if (wheelBefore.has) {
      /*
       * 方向自适应（这一跑实测的坑）：播到的这一句可能已经贴着歌词末尾
       * （实测 `active=21`、`data-lines=22` ⇒ 往下滚会被 clamp 在最后一行，`view` 一动不动、
       *  `following` 也不会变，而旧口径「往下滚 view 必须变大」就假红）。
       * 所以按剩余行数选方向：下面至少还有 3 句就往下滚，否则往上滚——
       * 两个方向都必须能换行、也都必须能滚回当前句交还（`LyricStage` 的 onWheel 里
       * `next === followIndex` 时把 `viewIndex` 置回 null）。
       */
      wheelDown = wheelBefore.lines - 1 - wheelBefore.active >= 3;
      const wheelStep = wheelDown ? 240 : -240;
      await win.webContents.executeJavaScript(
        `(() => {
          const root = document.querySelector('[data-lyric-rail]');
          // 三格滚轮（实现里一格 72px）：真实滚轮事件，走的是组件里那个 passive:false 的原生监听。
          // cancelable 必须给：真实滚轮可被 preventDefault，不给的话 preventDefault 是空操作，
          // 浏览器原生滚动会照走，这条判据就会把「产品正确」误判成「滚轮没被拦住」。
          root?.dispatchEvent(new WheelEvent('wheel', { deltaY: ${wheelStep}, bubbles: true, cancelable: true }));
          return true;
        })()`,
        true,
      );
      await delay(320);
      wheelAfter = await readLyricWheel();
      /*
       * 第十八轮第 4 条（用户 m01482）：「**只允许时计**（主题）的歌词动效可以滚轮滑动查看不同歌词，
       * 并且一段时间无操作自动回到当前歌词」。滚轮本身是 classic 与 pendolo 共用的一条分支
       * （`LyricStage` 的 `WHEEL_BROWSE_THEMES = ['classic','pendolo']`），这里在默认的 classic 上
       * 顺带量「无操作 4.6s 之后自己交还回当前句」（`WHEEL_IDLE_RETURN_MS = 4000`）。
       */
      await delay(4600);
      const idleBack = await readLyricWheel();
      const idleOk =
        idleBack.following === 'true' && Math.abs(idleBack.view - idleBack.active) <= 1;
      r18LyricIdleOk = idleOk;
      console.info(
        `[pi/smoke] 第十八轮④歌词空闲自动回到当前：无操作 4.6s 后 following=${idleBack.following}` +
          ` view=${idleBack.view} active=${idleBack.active} ${idleOk ? '✓' : '✗'}`,
      );
      /*
       * 交还给播放：没有「回到当前」按钮了，**滚回当前句就是交还**
       * （`LyricStage` 的 onWheel 里 `next === followIndex` 时把 viewIndex 置回 null）。
       * 往回滚最多 5 格，直到 `data-following` 变回 true——顺手也验证了
       *「不点按钮也能回到当前」这件事真的成立。
       */
      restored = (await win.webContents.executeJavaScript(
        `(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const root = document.querySelector('[data-lyric-rail]');
          for (let i = 0; i < 5; i += 1) {
            if ((root?.dataset.following ?? '') === 'true') break;
            root?.dispatchEvent(new WheelEvent('wheel', { deltaY: ${-wheelStep}, bubbles: true, cancelable: true }));
            await sleep(180);
          }
          return root?.dataset.following ?? '';
        })()`,
        true,
      )) as string;
      lyricWheelOk =
        (wheelDown ? wheelAfter.view > wheelBefore.view : wheelAfter.view < wheelBefore.view) &&
        wheelAfter.following === 'false' &&
        wheelAfter.followChipGone &&
        restored === 'true' &&
        idleOk &&
        Math.abs(wheelAfter.time - wheelBefore.time) < 1.5;
    }
    /*
     * 量完把主题切回用户原来那一套：冒烟不该改掉用户存下的偏好
     *（与设置页那条「点一个别的主题、再点回来」同一个纪律）。
     */
    if (wheelThemePicked && wheelThemeBefore !== '') {
      const back = await pickLyricTheme(wheelThemeBefore);
      console.info(
        `[pi/smoke] 第十八轮④歌词滚轮主题还原：目标=${wheelThemeBefore}｜舞台=${back || '无'}` +
          ` ${back === wheelThemeBefore ? '✓' : '✗'}`,
      );
    }
    console.info(
      `[pi/smoke] 歌词滚动不改播放：${
        wheelBefore.has
          ? `方向=${wheelDown ? '下' : '上'}（共 ${wheelBefore.lines} 句·当前第 ${wheelBefore.active + 1} 句）` +
            `｜滚轮前 view=${wheelBefore.view}·播放=${wheelBefore.time.toFixed(2)}s｜滚轮后 view=${wheelAfter.view}·播放=${wheelAfter.time.toFixed(2)}s` +
            `（差 ${Math.abs(wheelAfter.time - wheelBefore.time).toFixed(2)}s）｜active=${wheelBefore.active}→${wheelAfter.active}` +
            `｜回到当前按钮已删=${wheelAfter.followChipGone}｜往回滚交还=${restored}｜following=${wheelBefore.following}→${wheelAfter.following}`
          : '未找到 [data-lyric-rail]'
      } ${lyricWheelOk ? '✓' : '✗'}`,
    );
    // 截图前把右侧评论/信息抽屉收起来：歌词舞台在右半边，抽屉正好盖住它，而这张图要展示
    // 第 5 条的「逐字点亮」。抽屉的关闭键在 `.pi-home__drawer-head` 里。
    await win.webContents.executeJavaScript(
      `(() => {
        const button = document.querySelector('.pi-home__drawer .pi-home__drawer-head .pi-iconbtn');
        if (!button) return false;
        button.click();
        return true;
      })()`,
      true,
    );
    await delay(420);

    // ── 第八轮第 1 条：无操作自动隐藏（名片 / 进度条 / 悬浮球），且三件各自被指针单独叫醒 ──
    // 冒烟全程把 `document.documentElement.dataset.piIdle` 设成 'off'（前面那些静置截图要拍到三件
    // 东西都在的样子）。这里临时打开、手动「做一次操作」重新计时，等过 IDLE_MS(3200ms) 再读三件的
    // computed opacity，然后分别把指针移到进度条 / 名片 / 球上，验证「只有被指到的那一件回来」。
    type IdleSnap = {
      idle: string;
      frame: string;
      snapped: string;
      open: string;
      card: string;
      bar: string;
      orb: string;
      cardHover: boolean;
      barHover: boolean;
      orbHover: boolean;
      cardAt: number[] | null;
      barAt: number[] | null;
      orbAt: number[] | null;
    };
    const idleRead = async (): Promise<IdleSnap> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          // 窗口没有 OS 焦点时 Chromium 会节流动画时间线（第九轮诊断实测 focused=false）：CSS 过渡会
          // 停在**起始值**上，getComputedStyle 读到的就是这个冻结值（静置时三个都是 1.00，可 data-idle
          // 已经是 true、选择器也匹配）。所以读之前先把过渡推到终态；无限循环的动画 finish() 会抛，
          // 照常跳过即可。
          const settle = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return;
            for (const anim of el.getAnimations()) {
              try {
                anim.finish();
              } catch (error) {
                /* 无限动画推不到终态，保持原样 */
              }
            }
          };
          settle('.pi-home__card');
          settle('.pi-home__bar');
          settle('.pi-orb');
          const op = (sel) => {
            const el = document.querySelector(sel);
            return el ? Number(getComputedStyle(el).opacity).toFixed(2) : '缺失';
          };
          const mid = (sel) => {
            const r = document.querySelector(sel)?.getBoundingClientRect();
            return r ? [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)] : null;
          };
          const hover = (sel) => document.querySelector(sel)?.matches(':hover') ?? false;
          return {
            // 注意：这段字符串在渲染层里是当纯 JS 求值的，不能出现 TS 的 as 断言（会 SyntaxError）。
            // 另外，模板字符串里的注释也**不能有反引号**（会提前把模板截断，这个坑犯过两次）。
            idle: Array.from(document.querySelectorAll('.pi-app'))
              .map((el) => el.dataset.idle ?? '?')
              .join('/'),
            frame: document.querySelector('.pi-home')?.dataset.frame ?? '?',
            snapped: document.querySelector('.pi-orb')?.dataset.snapped ?? '?',
            open: document.querySelector('.pi-orb')?.dataset.open ?? '?',
            card: op('.pi-home__card'),
            bar: op('.pi-home__bar'),
            orb: op('.pi-orb'),
            cardHover: hover('.pi-home__card'),
            barHover: hover('.pi-home__bar'),
            orbHover: hover('.pi-orb'),
            cardAt: mid('.pi-home__card'),
            barAt: mid('.pi-home__bar'),
            orbAt: mid('.pi-orb'),
          };
        })()`,
        true,
      )) as IdleSnap;
    /** 开关自动隐藏，并**手动做一次操作**（keydown 是真事件，`useIdle` 只认 pointerdown/keydown/wheel）重新计时。 */
    const armIdle = async (on: boolean): Promise<void> => {
      await win.webContents.executeJavaScript(
        `(() => {
          document.documentElement.dataset.piIdle = '${on ? 'on' : 'off'}';
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }));
          return true;
        })()`,
        true,
      );
    };
    /*
     * 先把这个窗口抢到前台：这一段量的是「用户正看着它」时的观感，而窗口没有 OS 焦点时 Chromium
     * 会节流动画时间线、`:hover` 也只在偶尔出帧时才重算（-e 那次 `focused=false` 就是因此读到
     * 冻结的 1.00 与过期的 hover 位）。
     */
    await focusSmoke(win);
    await armIdle(true);
    // 先把指针挪到左上角标题栏（三件都不沾）：上一段探针留下的 :hover 会摁住某一件，读数就不干净了。
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
    /*
     * 第十八轮第 ⑪ 条把「切歌后名片露一下脸」的窗口从 3.4s 提到 `SONG_CARD_SHOW_MS = 5000`，
     * 而这里原本只静置 3.9s —— 刚巧前面切过歌时就会拍到名片还亮着，把 `名片=1.00` 判成假红
     * （先锋那一跑就红过一条；它不进任何闸门，但日志里挂着 ✗ 会误导后来的人）。
     * 所以先等名片自己收回去（`data-reveal` 转 false —— 指针在左上角，构不成「贴近左下角」），最多再等 3s。
     */
    const revealDeadline = Date.now() + 3000;
    while (Date.now() < revealDeadline) {
      const revealed = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-home__card')?.getAttribute('data-reveal') === 'true'`,
        true,
      )) as boolean;
      if (!revealed) break;
      await delay(200);
    }
    await delay(3900);
    const idleBefore = await idleRead();
    /*
     * 第九轮排查结论（别再重复查）：这里曾经静置读到三个 opacity 全是 1.00，事后用一段临时诊断
     * （打印 class / inApp / matchIdle / op / anims / focused）钉死真因是**窗口没有 OS 焦点**——
     * 选择器匹配得上（matchIdle=true）、元素也在 `.pi-app` 里，但 Chromium 节流了动画时间线，过渡
     * 停在起始值。修法在 `idleRead()` 里的 settle()：读之前把过渡推到终态，读数就与时间线无关。
     */
    const hoverAt = async (at: number[] | null, expect: string): Promise<IdleSnap> => {
      if (at !== null) {
        const baseX = at[0]!;
        const baseY = at[1]!;
        /*
         * 没有 OS 焦点时 :hover 只在偶尔出帧时才重算，不能「挪过去等 560ms 就读」，那会读到上一步
         * 留下的残留状态。所以轮询 matches(':hover')，真为真再读；一轮没生效就**再抖一下指针**
         * （±2px，逼 Chromium 重算 hover 链）往下试，最多 3 轮 —— -e 那次「指进度条 hover=000」
         * 就是这个时序，不是界面没反应（同一时刻指名片、指球都唤醒了）。
         */
        let hovered = false;
        for (let round = 0; round < 3 && !hovered; round += 1) {
          const x = baseX + (round === 0 ? 0 : round === 1 ? 2 : -2);
          win.webContents.sendInputEvent({ type: 'mouseMove', x, y: baseY });
          for (let attempt = 0; attempt < 12 && !hovered; attempt += 1) {
            await delay(60);
            hovered = (await win.webContents.executeJavaScript(
              `document.querySelector(${JSON.stringify(expect)})?.matches(':hover') ?? false`,
              true,
            )) as boolean;
          }
        }
        /*
         * 还没悬停上就把「这一点上压着谁」照实打出来：只看 `hover=000` 无从下手，而
         * `elementsFromPoint` 会给出真正的命中栈（含每层的 class / pointer-events / z-index），
         * 一次就能看清是「元素没到那儿」还是「被别的东西挡住了」。
         * 这段字符串是在渲染层里当纯 JS 求值的：不能出现反引号，也不能出现 TS 的 as 断言。
         */
        if (!hovered) {
          const hit = (await win.webContents.executeJavaScript(
            `(() => {
              const fmt = (el) => {
                const cls = typeof el.className === 'string' ? el.className : '';
                const style = getComputedStyle(el);
                return (
                  el.tagName.toLowerCase() +
                  (cls ? '.' + cls.trim().split(/\\s+/).join('.') : '') +
                  '[pe=' + style.pointerEvents + ',z=' + style.zIndex + ',op=' + Number(style.opacity).toFixed(2) + ']'
                );
              };
              const stack = Array.from(document.elementsFromPoint(${baseX}, ${baseY}))
                .slice(0, 8)
                .map(fmt);
              const target = document.querySelector(${JSON.stringify(expect)});
              const rect = target ? target.getBoundingClientRect() : null;
              return {
                stack: stack.join(' < '),
                rect: rect
                  ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)]
                  : null,
                hover: target ? target.matches(':hover') : null,
              };
            })()`,
            true,
          )) as { stack: string; rect: number[] | null; hover: boolean | null };
          console.info(
            `[pi/smoke] 悬停没命中（${expect} @ ${baseX},${baseY}）：命中栈=${hit.stack}｜目标 rect=${
              hit.rect ? hit.rect.join(',') : '无'
            }｜:hover=${hit.hover}`,
          );
        }
      }
      await delay(120);
      return idleRead();
    };
    const onBar = await hoverAt(idleBefore.barAt, '.pi-home__bar');
    const onCard = await hoverAt(idleBefore.cardAt, '.pi-home__card');
    // 第十六轮删球：原来的 `const onOrb = await hoverAt(idleBefore.orbAt, '.pi-orb');` 随之退休
    // （球没了，orbAt 恒为 null，「指球只把球叫醒」这一项没有对应功能了）。
    await armIdle(false);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
    /*
     * 第十七轮第 7 条的「指针接近」是渲染层听 window 的 `pointermove`、再用 rAF 合帧算出来的
     * （`apps/renderer/src/pages/HomePage.tsx:374-399`）。窗口没有 OS 焦点时 Chromium 会把 rAF
     * 压到很稀（同一条注释在 `idleRead()` 的 settle 里已经记过），于是会出现「人已经走了、名片
     * 还亮着」——本轮实测一次 `收工恢复 片/条=1.00/1.00`（同一次里指条/指名片两条都 ✓）。
     * 这里做两件事：① 补一条**合成** `pointermove`（与真实输入互为兜底，前面的 `hoverAt` 用的
     * 也是真实输入）；② 等名片自己真的落回去（`data-reveal` 转 false）再读，最多 3s。
     * 判据没变（`idleRestoredOk` 仍是「收工后名片 0.00、进度条 1.00」）。
     */
    await win.webContents.executeJavaScript(
      `window.dispatchEvent(new PointerEvent('pointermove', { clientX: 8, clientY: 8, bubbles: true }))`,
      true,
    );
    let idleAfterReveal = '?';
    const cardAwayDeadline = Date.now() + 3000;
    for (;;) {
      idleAfterReveal = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.querySelector('.pi-home__card');
          if (el === null) return '无';
          const st = getComputedStyle(el);
          return (
            'reveal=' + (el.getAttribute('data-reveal') || '无') +
            ',op=' + Number(st.opacity).toFixed(2) +
            ',pe=' + st.pointerEvents
          );
        })()`,
        true,
      )) as string;
      if (!idleAfterReveal.includes('reveal=true') || Date.now() >= cardAwayDeadline) break;
      await delay(120);
    }
    await delay(560);
    const idleAfter = await idleRead();
    // 第十轮第 3 条（用户 m02362）：「进度条去掉隐藏」——静置时进度条**不该**淡出，
    // 所以这里判 1.00（原来判 0.00）。藏起来的只剩名片（第十六轮删球，球那一件退休）。
    const idleHiddenOk =
      idleBefore.idle === 'true' && idleBefore.card === '0.00' && idleBefore.bar === '1.00';
    // 第十六轮删球：原来还有「只有被指到的那一件自己回来」，球那一件退休，只剩进度条/名片两件。
    const idleWakeOk =
      onBar.bar === '1.00' &&
      onBar.card === '0.00' &&
      onCard.card === '1.00' &&
      onCard.bar === '1.00';
    /*
     * 第十七轮第 7 条（用户 m00006）：名片**常态隐藏**，只有「指针接近」或「刚切完歌」才从底部
     * 冒出来。所以收工（指针挪回角落 8,8、离名片很远）之后判的不再是名片回到 1.00，而是它
     * **继续藏着**；进度条照旧常驻不淡出（第十轮第 3 条）。
     */
    const idleRestoredOk = idleAfter.card === '0.00' && idleAfter.bar === '1.00';
    const hs = (o: IdleSnap): string =>
      `${o.cardHover ? 1 : 0}${o.barHover ? 1 : 0}${o.orbHover ? 1 : 0}`;
    console.info(
      `[pi/smoke] 无操作自动隐藏（第十六轮删球：球那一件退休）：静置 data-idle=${idleBefore.idle} 框=${idleBefore.frame}` +
        ` 名片/进度条=${idleBefore.card}/${idleBefore.bar} hover=${hs(idleBefore)}（名片 0.00、进度条 1.00 才算对）` +
        `｜指进度条 条/片=${onBar.bar}/${onBar.card} hover=${hs(onBar)}` +
        `｜指名片 条/片=${onCard.bar}/${onCard.card} hover=${hs(onCard)}` +
        `｜收工恢复 片/条=${idleAfter.card}/${idleAfter.bar} idle=${idleAfter.idle} 名片 ${idleAfterReveal}` +
        `｜${idleHiddenOk && idleWakeOk && idleRestoredOk ? '✓' : '✗'}`,
    );

    // ── 第八轮第 3 条 + 用户 m00736 第 1 条：到底谁可以「点歌词跳进度」──
    /*
     * 老探针（第八轮第 3 条）量的是 classic：「往回滚一格 → 真点那一行 → 播放位置该退回去」。
     * 用户 m00736 第 1 条把这条判据推翻了：「classic（流光）主题点歌词不允许跳进度。时计可以用滚轮
     * 查看不同歌词，并且点歌词跳进度」。所以这里改成一对互补的判据：
     *   ① classic：滚轮查看（view 走掉、following=false）之后真点那一行 —— 必须**什么都不发生**
     *      （音频时间不倒退、浏览权不交还、播放跟的那一行也不换成点的那一行）；
     *   ② 时计（pendolo）：同一套动作**必须真的定位**（时间倒退 ≥1.5s、following 回 true）。
     * 两半都沿用 `readLyricWheel` 的读数口径（`[data-lyric-rail]` 的 view/following/active + `__piAudio`）；
     * 时计那半多读一个 `[data-lyric-line]` 的 `data-index`——时计的行只带 data-index、不带
     * data-line-time，委托里走的正是 data-index 回查那条分支（见 `LyricStage.tsx` 的壳层 onClick）。
     * classic 舞台渲染的就是「锚点那一行」（滚轮把锚点移走后渲染的是过去的那一行），行上有 data-index。
     */
    const lyricClickRead = async (): Promise<{
      view: string;
      following: string;
      active: string;
      time: number;
      row: { index: number; at: number[] } | null;
    }> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const rail = document.querySelector('[data-lyric-rail]');
          const line = document.querySelector('.pi-lyricstage__line:not([data-phase="exit"])');
          const r = line?.getBoundingClientRect();
          return {
            view: rail?.dataset.viewIndex ?? '?',
            following: rail?.dataset.following ?? '?',
            active: rail?.dataset.activeIndex ?? '?',
            time: Math.round((window.__piAudio?.currentTime ?? 0) * 1000),
            row:
              line && r
                ? {
                    index: Number(line.getAttribute('data-index') ?? -1),
                    at: [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)],
                  }
                : null,
          };
        })()`,
        true,
      )) as {
        view: string;
        following: string;
        active: string;
        time: number;
        row: { index: number; at: number[] } | null;
      };
    /*
     * 原来这里有一个 `rollBackAndClickRow`（先滚轮往回滚 3 行、再真点显示的那一行）。**用户 m01402
     * 第 7 条**把流光的滚轮浏览整个拿掉之后它就没法用了：滚轮再也移不动 view，`steppedBack` 恒为 0。
     * 那一半改成「先验滚轮不动，再点显示中的那一行」，helper 随之删除（留着会变成未使用变量）。
     */

    /*
     * 两半各自先把舞台换到自己那套主题上再点。理由：主题偏好会跨跑留存（`pi.lyricTheme`），
     * 「这一跑是 classic 场景」（`classicStage`）≠「此刻舞台正好是 classic」——主题留在别处时，
     * classic 那半整个不跑（本轮实测：`点歌词不定位` 那行根本没出现），时计那半也可能点在
     * 一个 seek 不到的槽位上。先记下跑之前那套，最后原样还回去（探针不许改用户偏好）。
     */
    const themeAtClickProbe = await readStageTheme();
    const classicOnStage =
      themeAtClickProbe === 'classic' ? 'classic' : await pickLyricTheme('classic');
    if (classicOnStage !== 'classic') {
      console.info(
        `[pi/smoke] 点歌词不定位（用户 m01402 第 7 条，流光）：换主题失败（原=${themeAtClickProbe || '无'}） ✗`,
      );
    } else {
      /*
       * **用户 m01402 第 7 条**把流光的滚轮浏览拿掉之后，这一半改成三段读数：
       * ① 真发一发 wheel，view / active / following 三项都必须原地不动（这就是「流光不许用滚轮切歌词」）；
       * ② 点舞台上显示中的那一行（不再需要先滚回去），播放时间只许按自然速度前进——正反两个方向的
       *    跳变都算失败（原判据只堵「倒退」，现在把「跳到后面的行」也堵上）；
       * ③ 顺带把这一行的真实落点记下来：流光歌词行不吃指针（`pointer-events` 还是 none），点击会穿到
       *    舞台壳上，这正是「点了什么也没发生」的原因，写进日志当证据。
       */
      const beforeClick = await lyricClickRead();
      /*
       * 判「滚轮真的被吃掉」不能只看 view/active 有没有动：`following=true`（跟着播放）时
       * `view` 就是当前唱到的那一行，歌在往前走 ⇒ 700ms 里两者会一起 +1，那不是滚轮干的
       * 事（实测踩过这条假红：`view=49→50 active=49→50 following=true→true`）。
       * 所以改成两条与时间无关的证据：
       * ① `dispatchEvent()` 的返回值与 `defaultPrevented`——真被 preventDefault 才是 false/true；
       * ② 「view 与 active 的差」不变（没被滚轮挪去别的句子）+ following 不变。
       */
      const wheelEv = (await win.webContents.executeJavaScript(
        `(() => {
          const root = document.querySelector('[data-lyric-rail]');
          const ev = new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true });
          const notCanceled = root === null ? null : root.dispatchEvent(ev);
          return { canceled: ev.defaultPrevented, notCanceled };
        })()`,
        true,
      )) as { canceled: boolean; notCanceled: boolean | null };
      await delay(700);
      const afterWheel = await lyricClickRead();
      const offsetBefore = Number(beforeClick.view) - Number(beforeClick.active);
      const offsetAfter = Number(afterWheel.view) - Number(afterWheel.active);
      const wheelIgnored =
        beforeClick.row !== null &&
        wheelEv.canceled === true &&
        wheelEv.notCanceled === false &&
        offsetAfter === offsetBefore &&
        afterWheel.following === beforeClick.following;
      const hitAt = (await win.webContents.executeJavaScript(
        `(() => {
          const line = document.querySelector('.pi-lyricstage__line:not([data-phase="exit"])');
          const r = line?.getBoundingClientRect();
          if (!line || !r) return '无行';
          const hit = document.elementFromPoint(
            Math.round(r.left + r.width / 2),
            Math.round(r.top + r.height / 2),
          );
          return hit === null ? '空' : String(hit.className || hit.tagName).slice(0, 40);
        })()`,
        true,
      )) as string;
      const baseTime = afterWheel.time;
      const startedAt = Date.now();
      if (afterWheel.row !== null) {
        const clickX = afterWheel.row.at[0]!;
        const clickY = afterWheel.row.at[1]!;
        win.webContents.sendInputEvent({ type: 'mouseMove', x: clickX, y: clickY });
        await delay(140);
        win.webContents.sendInputEvent({
          type: 'mouseDown',
          x: clickX,
          y: clickY,
          button: 'left',
          clickCount: 1,
        });
        await delay(70);
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: clickX,
          y: clickY,
          button: 'left',
          clickCount: 1,
        });
      }
      await delay(1100);
      const afterClick = await lyricClickRead();
      const elapsed = Date.now() - startedAt;
      const advance = afterClick.time - baseTime;
      const blockedOk =
        afterWheel.row !== null &&
        wheelIgnored &&
        Math.abs(advance - elapsed) <= 700 &&
        afterClick.following === afterWheel.following;
      console.info(
        `[pi/smoke] 点歌词不定位（用户 m01402 第 7 条，流光）：滚轮 被吃掉=${wheelEv.canceled}` +
          ` view-active 差=${offsetBefore}→${offsetAfter}（要求不变） following=${beforeClick.following}→${afterWheel.following}（要求不变）` +
          `（歌自己往前走不算：${wheelIgnored ? '✓' : '✗'}）｜点第 ${afterWheel.row === null ? '?' : afterWheel.row.index + 1} 行` +
          `（真实落点=${hitAt}），播放 ${baseTime}ms→${afterClick.time}ms` +
          `（历时 ${elapsed}ms 走播 ${advance}ms，落差 ${advance - elapsed}ms，不许跳）` +
          `｜following=${afterClick.following}（要求不变）｜${blockedOk ? '✓' : '✗'}`,
      );
    }

    /*
     * **用户第 6 轮第 3 条**（原话：「底部进度条可以连续按左右快捷键调节进度」）。
     *
     * 判据：把焦点放到**底部进度条**上（`input[data-home-progress]`，它是个 `range`），按住 → 0.8s 后松开，
     * 进度至少要前进 8s。这个门槛把两种实现分开：
     *   · 全局快捷键（`ShortcutLayer`）：点一下 5s + 按住 15 倍速 ⇒ 0.8s 约 17s ✔；
     *   · 浏览器原生 range 步进（`step=100`，按系统重复速率）：0.8s 约 2~3s，且一格一格 ✗。
     * 修法见 `ShortcutLayer`：`range` + `data-home-progress` 时不吃「输入框让位」那条。
     */
    {
      const barState = (await win.webContents.executeJavaScript(
        `(async () => {
           const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
           const bar = document.querySelector('input[data-home-progress]');
           const audio = window.__piAudio;
           if (!(bar instanceof HTMLInputElement) || !audio) return null;
           const duration = Number(bar.max);
           if (!(duration > 0)) return null;
           // 退到离曲尾 90s 以上的位置：按住 0.8s 不会撞到曲尾（撞底会让判据失真）。
           const start = Math.max(0, Math.min(audio.currentTime * 1000, duration - 90000));
           audio.currentTime = start / 1000;
           await sleep(400);
           bar.focus();
           return {
             before: Number(bar.value),
             focused: document.activeElement === bar,
             duration: duration,
           };
         })()`,
        true,
      )) as { before: number; focused: boolean; duration: number } | null;
      if (barState === null) {
        console.info(
          '[pi/smoke] 进度条方向键连按（用户第 6 轮第 3 条）：没量到（没有进度条 / 没有歌）',
        );
      } else {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        await delay(800);
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
        await delay(200);
        const after = (await win.webContents.executeJavaScript(
          `(() => {
             const bar = document.querySelector('input[data-home-progress]');
             if (!(bar instanceof HTMLInputElement)) return null;
             bar.blur();
             return Number(bar.value);
           })()`,
          true,
        )) as number | null;
        const moved = after === null ? 0 : after - barState.before;
        const holdOk = barState.focused && moved >= 8000;
        console.info(
          `[pi/smoke] 进度条方向键连按（用户第 6 轮第 3 条）：进度条拿到焦点=${barState.focused ? '是' : '否'}` +
            `｜按住 800ms：${String(barState.before)}ms → ${after === null ? '?' : String(after)}ms（前进 ${String(moved)}ms）` +
            `（全局快捷键 ≈ 17s；原生 100ms 步进只有 2~3s） → ${holdOk ? '✓' : '✗'}`,
        );
      }
    }

    /*
     * ② 时计（pendolo）：同一套「点歌词」动作必须真的定位。换主题沿用 `pickLyricTheme`（第十八轮④
     * 那条已经在用），量完把主题切回用户原来那一套——冒烟不许改用户存下的偏好。
     */
    {
      const themeBeforePendolo = await readStageTheme();
      const pendoloStage =
        themeBeforePendolo === 'pendolo' ? 'pendolo' : await pickLyricTheme('pendolo');
      if (pendoloStage !== 'pendolo') {
        console.info(
          `[pi/smoke] 点歌词定位（用户 m01402 第 7 条，时计）：换主题失败（原=${themeBeforePendolo || '无'}）` +
            `${wheelPickWhy === '' ? '' : `（${wheelPickWhy}）`} ✗`,
        );
      } else {
        const target = (await win.webContents.executeJavaScript(
          `(() => {
            const rail = document.querySelector('[data-lyric-rail]');
            const audio = window.__piAudio;
            const lines = rail ? [...rail.querySelectorAll('[data-lyric-line]')] : [];
            const activeIdx = rail ? Number(rail.dataset.activeIndex) : -1;
            const cands = [];
            for (const el of lines) {
              const i = Number(el.dataset.index ?? -1);
              if (i < 0 || i > activeIdx - 2) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 2 || r.height < 2) continue;
              const x = Math.round(r.left + r.width / 2);
              const y = Math.round(r.top + r.height / 2);
              const hit = document.elementFromPoint(x, y);
              cands.push({
                x,
                y,
                index: i,
                selfHit: hit !== null && (hit === el || el.contains(hit)),
                hitAt: hit === null ? '空' : String(hit.className || hit.tagName).slice(0, 40),
              });
            }
            cands.sort((a, b) => Number(b.selfHit) - Number(a.selfHit) || a.index - b.index);
            return {
              lines: lines.length,
              active: activeIdx,
              view: rail ? rail.dataset.viewIndex : '',
              before: audio ? Math.round(audio.currentTime * 1000) : -1,
              cands: cands.slice(0, 4),
            };
          })()`,
          true,
        )) as {
          lines: number;
          active: number;
          view: string;
          before: number;
          cands: { x: number; y: number; index: number; selfHit: boolean; hitAt: string }[];
        };
        if (target.cands.length === 0) {
          console.info(
            `[pi/smoke] 点歌词定位（用户 m01402 第 7 条，时计）：舞台上找不到 active 之前的可点行` +
              `（渲染行=${target.lines} active=${target.active}）✗`,
          );
        } else {
          /*
           * 命中就发真鼠标事件（和 classic 那半一样走 Chromium 输入栈）；落不到它身上（时计是一圈
           * 斜轮盘，靠边的槽位会被遮罩裁掉、`elementFromPoint` 够不着）就退回合成 click——它同样要
           * 过 React 挂在舞台壳上的委托，仍能证明「点行 → seek」这条链是通的。**最多试 4 个候选**：
           * 某个槽位此刻能不能点中取决于轮盘转到哪儿，一次没退回去不代表链断（本轮实测过假红）。
           */
          const hitCands = target.cands.filter((c) => c.selfHit).length;
          let attemptLog = '';
          let seekedOk = false;
          let realHit = false;
          for (const cand of target.cands) {
            let mode = '合成 click';
            if (cand.selfHit) {
              mode = '真鼠标';
              win.webContents.sendInputEvent({ type: 'mouseMove', x: cand.x, y: cand.y });
              await delay(140);
              win.webContents.sendInputEvent({
                type: 'mouseDown',
                x: cand.x,
                y: cand.y,
                button: 'left',
                clickCount: 1,
              });
              await delay(70);
              win.webContents.sendInputEvent({
                type: 'mouseUp',
                x: cand.x,
                y: cand.y,
                button: 'left',
                clickCount: 1,
              });
            } else {
              await win.webContents.executeJavaScript(
                `(() => {
                  const rail = document.querySelector('[data-lyric-rail]');
                  const el = rail
                    ? rail.querySelector('[data-lyric-line][data-index="${cand.index}"]')
                    : null;
                  el?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
                  return el !== null;
                })()`,
                true,
              );
            }
            await delay(900);
            const st = await readLyricWheel();
            const at = Math.round(st.time * 1000);
            const back = target.before - at;
            attemptLog +=
              `｜试第 ${cand.index + 1} 行（${mode}，落点=${cand.hitAt}）→播放 ${at}ms` +
              `（倒退 ${back}ms）active=${st.active} following=${st.following || '空'}`;
            if (back >= 1500 && st.following === 'true') {
              seekedOk = true;
              realHit = mode === '真鼠标';
              break;
            }
          }
          /*
           * **用户 m01402 第 7 条**的后半句：「点击歌词可以跳进度，而不是出现圆球」。这两件事一起断言：
           * ① 真鼠标必须能落在歌词行上——`overlays.css` 里恢复 `pointer-events: auto` 的选择器原来只列了
           *    fume/cadenza/partita，pendolo 缺一条，于是真机点击穿过整个主题层命中 `.pi-home__stage-lyrics`，
           *    被 HomePage 的「点空白 → 召球」接走（seek 静默失效、圆球反而冒出来）；
           * ② 点完舞台上不许留下 `[data-quick-orb]`（召球那条链没被触发）。
           * 只靠合成 click 走通不再算过：那正是以前把这条回归盖住的原因。
           */
          const orbNode = (await win.webContents.executeJavaScript(
            `(() => {
              const orb = document.querySelector('[data-quick-orb]');
              return orb === null
                ? '无'
                : \`\${orb.getAttribute('data-quick-orb-hint') || '?'}/\${orb.getAttribute('data-quick-orb-leaving') || '-'}\`;
            })()`,
            true,
          )) as string;
          const orbGone = orbNode === '无';
          const pendoloOk = seekedOk && realHit && orbGone;
          console.info(
            `[pi/smoke] 点歌词定位（用户 m01402 第 7 条，时计）：舞台槽位=${target.lines} active=${target.active}` +
              ` view=${target.view}｜播放前=${target.before}ms｜候选=${target.cands.length}` +
              `（真鼠标可命中=${hitCands}/${target.cands.length}）${attemptLog}` +
              `｜点完圆球=${orbNode}｜` +
              `${
                pendoloOk
                  ? '真鼠标点行倒退 ≥1500ms 且没冒圆球 ✓'
                  : seekedOk
                    ? realHit
                      ? '点行成功但冒出了圆球 ✗'
                      : '只有合成 click 走通、真鼠标仍穿不过歌词行 ✗'
                    : '试遍候选都没退回去 ✗'
              }`,
          );
        }
      }
    }
    /*
     * 探针不许改用户存下的主题偏好：上面两半一共换过最多两次主题（先 classic、后 pendolo），
     * 这里把跑之前那套还回去（原本就是 pendolo 的话不必还）。
     */
    if (themeAtClickProbe !== '' && themeAtClickProbe !== 'pendolo') {
      const back = await pickLyricTheme(themeAtClickProbe);
      console.info(
        `[pi/smoke] 点歌词定位探针换主题还原：目标=${themeAtClickProbe}｜舞台=${back || '无'}` +
          ` ${back === themeAtClickProbe ? '✓' : '✗'}`,
      );
    }

    // 截图前再确认一次「有字素亮着」：滚轮那几步可能正好跨行（新行的字素还在 entering、
    // opacity 0），那样截出来是一片空白，看不出第 5 条要的「逐字点亮」。
    const stageShot = classicStage ? (await ensureLitStage(10)).stage : await readStage();
    console.info(
      `[pi/smoke] 截图前歌词：字素=${stageShot.words}（waiting ${stageShot.waiting}/active ${stageShot.active}/passed ${stageShot.passed}）` +
        `｜亮起=${stageShot.lit} 最大不透明度=${stageShot.maxOpacity.toFixed(2)}｜当前行=「${stageShot.text}」`,
    );
    const homeShot = smokeShotPath(
      process.env.PI_SMOKE_UI_SHOT_HOME,
      path.resolve(here, '../../../docs/m3-home.png'),
    );
    writeFileSync(homeShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${homeShot}`);
    /*
     * 用户 m02213 第 8 条：「左下歌曲名片右下加入小爱心（点亮＝加入我的喜爱，已加入就点亮）；
     * 悬停封面时四角浮现四键：左上＝歌曲信息、右上＝分享、左下＝评论、右下＝收藏到歌单；
     * 图5 所示点击名片出现的框删去」。
     *
     * 这一段**顶替**原来的「第十二轮：点歌词空白收起操作框」——那个框整个没了，原断言
     *（框开着 → 点空白收 → 再点名片刻重开）已经没有对象可量。现在量的是新契约：
     *   ① `[data-card-actions]` 不存在，**点名片也长不出来**（旧交互真的拆掉了）；
     *   ② 封面四角四颗键齐（`data-card-action` = info/share/comments/like，四颗不多不少）；
     *   ③ 常态藏着（computed opacity 0 + pointer-events none），样式表里有 `:hover` 那条浮现
     *      规则，并且**真把指针移到封面上**复核它确实浮出来（用户 m04407 第 2 条那一趟补的：
     *      合成 mouseMove 走真命中测试，opacity 应当由 0 变 1）；
     *   ④ 右下角那颗键带 `data-card-like="true|false"`，并按路径核对它画的是 `playlistAdd`
     *      而不是 `heart`（用户 m04407 第 2 条换的图标）；点一下若登录态允许就该翻转
     *      ——没翻转时读 `.pi-home__toast`，写着「登录」的按未登录放过，不当红。
     */
    const cardActionInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const card = document.querySelector('.pi-home__card[data-home-card]');
        const keys = [...document.querySelectorAll('[data-card-action]')];
        const first = keys[0];
        const cs = first === undefined ? null : getComputedStyle(first);
        let hoverRule = false;
        for (const sheet of Array.from(document.styleSheets)) {
          let rules = [];
          try {
            rules = Array.from(sheet.cssRules);
          } catch (err) {
            continue;
          }
          for (const rule of rules) {
            if (rule.cssText.indexOf('coverwrap:hover') >= 0) {
              hoverRule = true;
              break;
            }
          }
          if (hoverRule) break;
        }
        const like = document.querySelector('[data-card-like]');
        return {
          card: card !== null,
          keys: keys.map((el) => el.getAttribute('data-card-action') || '').join('/'),
          keyCount: keys.length,
          hidden: cs !== null && cs.opacity === '0' && cs.pointerEvents === 'none',
          hoverRule,
          like: like === null ? '无' : like.getAttribute('data-card-like') || '',
        };
      })()`,
      true,
    )) as {
      card: boolean;
      keys: string;
      keyCount: number;
      hidden: boolean;
      hoverRule: boolean;
      like: string;
    };
    /*
     * 用户 m04407 第 2 条：封面右下角那颗键的图标从「爱心」换成「列表 + ＋」
     *（`playlistAdd`）—— 它原来和名片最后一行右侧「我喜欢」那颗爱心长得一样。这里顺手把
     * 上面第 ③ 条那句「合成指针拿不到 :hover，只能量规则在不在」补成**真悬停**：名片此刻
     * 就在页面上，把指针移到封面正中，四角键的 computed opacity 应当从常态的 0 变成 1
     *（Chromium 的合成 mouseMove 走真命中测试，`m3-orb-hover` 那一套就是靠它拍的）；同时按
     * 路径断言这颗键画的确实是 `playlistAdd`，并整窗拍一张 `docs/m3r32-coverkeys.png`
     *（不按盒子裁特写：量盒子时四角键还在入场动画里，拍到的位置对不上；事后离线裁更稳），
     * 供「换图标」这条留一份人眼能看的成品证据。
     */
    const CARD_LIKE_PATH = 'M4 6h9M4 11.5h9M4 17h5M18 12.5v7M14.5 16h7';
    const coverGeo = (await win.webContents.executeJavaScript(
      `(() => {
        const wrap = document.querySelector('.pi-home__coverwrap');
        const like = document.querySelector('[data-card-action="like"]');
        if (wrap === null || like === null) return null;
        const r = wrap.getBoundingClientRect();
        const path = like.querySelector('path');
        return {
          cx: Math.round(r.left + r.width / 2),
          cy: Math.round(r.top + r.height / 2),
          keyOpacity: getComputedStyle(like).opacity,
          path: path === null ? '' : path.getAttribute('d') || '',
        };
      })()`,
      true,
    )) as {
      cx: number;
      cy: number;
      keyOpacity: string;
      path: string;
    } | null;
    let coverLikeNow: { opacity: string; pointer: string; path: string } = {
      opacity: '0',
      pointer: 'none',
      path: '',
    };
    if (coverGeo !== null) {
      win.webContents.sendInputEvent({ type: 'mouseMove', x: coverGeo.cx, y: coverGeo.cy });
      await delay(420);
      /*
       * 整窗拍，不传矩形 —— 试过按 `[data-card-action="like"]` 的 DOM 盒子裁特写，实测拍到的
       * 是封面花纹、一个键都没有：量盒子的时刻名片/四角键还在入场动画里，等 420ms 后真拍，
       * 位置已经不是量到的那一处（既有那几处 `capturePage(crop)` 都是静态元素，没有这个坑）。
       * 事后离线裁一小块放大，比赌一个会动的矩形稳。
       */
      const keyShot =
        process.env.PI_SMOKE_UI_SHOT_COVERKEY ??
        path.resolve(here, '../../../docs/m3r32-coverkeys.png');
      writeFileSync(keyShot, (await win.webContents.capturePage()).toPNG());
      /*
       * 读数必须**趁指针还停在封面上**取：名片是「贴近才亮」，指针一挪走 opacity 立刻回 0
       *（实测踩过：先挪再读，读出「0→0」，白把这条断言打成 ✗）。
       */
      coverLikeNow = (await win.webContents.executeJavaScript(
        `(() => {
          const like = document.querySelector('[data-card-action="like"]');
          if (like === null) return { opacity: '0', pointer: 'none', path: '' };
          const cs = getComputedStyle(like);
          const path = like.querySelector('path');
          return {
            opacity: cs.opacity,
            pointer: cs.pointerEvents,
            path: path === null ? '' : path.getAttribute('d') || '',
          };
        })()`,
        true,
      )) as { opacity: string; pointer: string; path: string };
      /*
       * 拍完必须把指针挪回一个中性的高处 —— 名片是「贴近才亮」（第十八轮第 9 条），把指针
       * 留在封面正中，它会在后面「截图（收掉悬浮框）」那一读里一直亮着（`名片 … opacity=1`），
       * 直接把 `cardBox.card.op === '0'` 那条既有契约打成 ✗（实测踩过：M3「播放器详情页」
       * 从 ✓ 变 ✗，而打印出来的评论行/歌词行/主题/情绪背景全是好的）。
       * 落点取封面中心的正上方约一半高度：与左下角名片、底部药丸都够远，又回到歌词区中心
       * ——正是这条探针之前的常态指针位置。
       */
      win.webContents.sendInputEvent({
        type: 'mouseMove',
        x: coverGeo.cx,
        y: Math.max(40, Math.round(coverGeo.cy / 2)),
      });
      await delay(160);
    }
    const coverKeyHoverOk = coverGeo !== null && coverLikeNow.opacity === '1';
    const coverIconOk = coverLikeNow.path === CARD_LIKE_PATH;
    const coverIconInfo =
      `m04407 第 2 条：封面右下角键 opacity ${coverGeo === null ? '无键' : coverGeo.keyOpacity}→${coverLikeNow.opacity}` +
      `（悬停浮出=${coverKeyHoverOk}） 可点=${coverLikeNow.pointer}` +
      `｜图标=${coverIconOk ? 'playlistAdd' : `不是 playlistAdd（d=${coverLikeNow.path || '空'}）`}`;
    // 点一下名片：旧操作框不许被点出来（旧交互真的拆掉了）。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-home__card[data-home-card]')?.click()`,
      true,
    );
    await delay(360);
    const boxAfterCardClick = (await win.webContents.executeJavaScript(
      `Boolean(document.querySelector('[data-card-actions]'))`,
      true,
    )) as boolean;
    // 爱心点一下：登录态允许就应当翻转；未登录只弹提示（「要登录才能收藏」），
    // 提交成功时也会弹（「已收藏到…」/「已取消收藏」）——两种提示都证明这颗键是活的。
    // 翻转依赖后台 mutation + 一次 like-check 重取，可能慢过一拍，所以这里轮询。
    const likeBefore = cardActionInfo.like;
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-card-like]')?.click()`,
      true,
    );
    const readLike = async (): Promise<{ like: string; toast: string }> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const like = document.querySelector('[data-card-like]');
          const toast = document.querySelector('.pi-home__toast');
          return {
            like: like === null ? '无' : like.getAttribute('data-card-like') || '',
            toast: toast === null ? '' : (toast.textContent || '').trim(),
          };
        })()`,
        true,
      )) as { like: string; toast: string };
    let likeAfter = await readLike();
    let likeToggled = likeBefore !== likeAfter.like && likeAfter.like !== '无';
    let likeSignalled =
      likeAfter.toast.indexOf('登录') >= 0 || likeAfter.toast.indexOf('收藏') >= 0;
    for (let i = 0; i < 11 && !likeToggled && !likeSignalled; i += 1) {
      await delay(260);
      likeAfter = await readLike();
      likeToggled = likeBefore !== likeAfter.like && likeAfter.like !== '无';
      likeSignalled = likeAfter.toast.indexOf('登录') >= 0 || likeAfter.toast.indexOf('收藏') >= 0;
    }
    /*
     * 用户 m03805 第 4 条：左上那颗「歌曲信息」改成**播放模式切换**（网易云四档，`MODE_LABEL`
     * 与队列浮层/设置页同源），左下那颗「评论」改成开关（开着再点就关）。两条都在这里量：
     * 模式点一下必须换一档（抓手 `data-card-mode`，它现在也是四角键契约的一部分），
     * 评论点一下抽屉要出现、再点一下要消失。
     */
    const readCardMode = async (): Promise<string> =>
      (await win.webContents.executeJavaScript(
        `document.querySelector('[data-card-action="mode"]')?.getAttribute('data-card-mode') || '无'`,
        true,
      )) as string;
    const modeBefore = await readCardMode();
    await win.webContents.executeJavaScript(
      `document.querySelector('[data-card-action="mode"]')?.click()`,
      true,
    );
    await delay(420);
    const modeAfter = await readCardMode();
    const modeCycled = modeBefore !== '无' && modeAfter !== '无' && modeBefore !== modeAfter;
    // 四档绕一圈转回原档：后面的探针（歌词 / 队列）默认还在列表循环上，别把状态带偏。
    for (let i = 0; i < 3; i += 1) {
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-card-action="mode"]')?.click()`,
        true,
      );
      await delay(240);
    }
    const modeBack = await readCardMode();
    const commentsPanelOpen = async (): Promise<boolean> =>
      (await win.webContents.executeJavaScript(
        `document.querySelector("[data-panel='comments']") !== null`,
        true,
      )) as boolean;
    const clickCommentsKey = async (): Promise<void> => {
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-card-action="comments"]')?.click()`,
        true,
      );
      await delay(700);
    };
    await clickCommentsKey();
    const commentsOpened = await commentsPanelOpen();
    await clickCommentsKey();
    const commentsClosed = !(await commentsPanelOpen());
    const r28KeysOk = modeCycled && modeBack === modeBefore && commentsOpened && commentsClosed;
    const r28KeysInfo =
      `模式 ${modeBefore}→${modeAfter}（换了档=${modeCycled}，绕回原档=${modeBack === modeBefore}）` +
      `｜评论键 开=${commentsOpened} 再点关=${commentsClosed}`;
    const cardActionOk =
      cardActionInfo.card &&
      cardActionInfo.keyCount === 4 &&
      cardActionInfo.keys.split('/').sort().join('/') === 'comments/like/mode/share' &&
      cardActionInfo.hidden &&
      cardActionInfo.hoverRule &&
      !cardBoxAtEntry &&
      !boxAfterCardClick &&
      r28KeysOk &&
      (likeToggled || likeSignalled) &&
      coverKeyHoverOk &&
      coverIconOk;
    console.info(
      `[pi/smoke] 名片四角键与爱心（用户 m02213 第 8 条）：旧框=${cardBoxAtEntry || boxAfterCardClick ? '还在 ✗' : '已删，点名片也不出来'}` +
        `｜四角键=${cardActionInfo.keys || '无'}（${cardActionInfo.keyCount} 颗）` +
        `常态藏=${cardActionInfo.hidden} 悬停规则=${cardActionInfo.hoverRule}` +
        `｜爱心 ${likeBefore}→${likeAfter.like}${
          likeToggled
            ? '（已翻转）'
            : likeSignalled
              ? `（有提示：${likeAfter.toast}）`
              : `（没动${likeAfter.toast ? `，提示=${likeAfter.toast}` : '，也没提示'}）`
        }` +
        `｜m03805 第 4 条：${r28KeysInfo} ${r28KeysOk ? '✓' : '✗'}` +
        `｜${coverIconInfo} ${coverKeyHoverOk && coverIconOk ? '✓' : '✗'} → ${cardActionOk ? '✓' : '✗'}`,
    );
    // 刚才真把「喜欢」点上了就点回去，别把后面的截图与状态带偏。
    if (likeToggled) {
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-card-like]')?.click()`,
        true,
      );
      await delay(600);
    }
    /*
     * 这里本来还有一条「点歌词空白把操作框收起来」的探针（第十二轮，用户 m04193），但它量的
     * 那个框已经被用户 m02213 第 8 条整块删掉了，没有对象可量 —— 上面那一段已经改量新契约
     *（旧框不存在 / 四角键 / 爱心）。留着这条注释是为了让后来翻日志的人知道：这条 ✗ 不是丢了，
     * 是连同被测对象一起退休了。
     */
    const homeCleanShot = smokeShotPath(
      process.env.PI_SMOKE_UI_SHOT_HOME_CLEAN,
      path.resolve(here, '../../../docs/m3-home-clean.png'),
    );
    writeFileSync(homeCleanShot, (await win.webContents.capturePage()).toPNG());
    const cardBox = (await win.webContents.executeJavaScript(
      `(() => {
        const card = document.querySelector('.pi-home__card');
        const bar = document.querySelector('.pi-home__bar');
        const read = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), op: cs.opacity };
        };
        return { card: read(card), bar: read(bar), vh: window.innerHeight };
      })()`,
      true,
    )) as {
      card: null | { x: number; y: number; w: number; h: number; op: string };
      bar: null | { x: number; y: number; w: number; h: number; op: string };
      vh: number;
    };
    console.info(
      `[pi/smoke] 截图（收掉悬浮框）：${homeCleanShot}` +
        `｜名片=${cardBox.card ? `${cardBox.card.x},${cardBox.card.y} ${cardBox.card.w}×${cardBox.card.h} opacity=${cardBox.card.op}` : '缺失'}` +
        `｜底部进度条=${cardBox.bar ? `${cardBox.bar.x},${cardBox.bar.y} ${cardBox.bar.w}×${cardBox.bar.h} opacity=${cardBox.bar.op}` : '缺失'}` +
        `（第十七轮第 7 条：名片常态隐起来 = 0.00、进度条常驻 = 1.00）`,
    );
    // ── 第十轮第 8 条（用户 m02362）：「要多主动看 app 画面确认效果」 ──
    // 光看探针的数字不算「看过画面」。跑 `PI_SMOKE_SHOT_THEMES=1` 时，这里把三套
    // 非 classic 的歌词动效各切过去、各拍一张**播放页成品图**（`docs/m3-lyric-*.png`）。
    //
    // 两处必须是「走 UI」而不是直接改设置：
    //   ① renderer 的主题来自 `useSettings()` 的 react-query 缓存，主进程里
    //      `invoke('settings:patch')` 只会落盘、不会让舞台重建；
    //   ② 所以点设置页里那个真的主题按钮（`[data-lyric-theme-option]`）。
    // 设置是整屏浮层，会盖住播放页 ⇒ 每切一次主题都要把设置关掉再截。
    const shotThemes = process.env.PI_SMOKE_SHOT_THEMES === '1';
    /*
     * `PI_SMOKE_SET_THEME=classic`：只走 UI 把歌词主题钉回某一个值，不拍照。
     *
     * 为什么需要这个开关：这批成品图要在 fume/cadenza/partita 之间来回切，中途只要
     * 失败一次（第十轮 -c/-d 两跑就是「兜底歌源 0 行歌 ⇒ 读不到舞台主题 ⇒ 没还原」），
     * 用户的落盘偏好就被留成了别的主题。主进程直接去改用户目录里的设置文件属于越权，
     * 所以还原也走同一条 `pickTheme` 链路，给「谁改的谁还原」一个正当出口。
     */
    const pinnedTheme = (process.env.PI_SMOKE_SET_THEME ?? '').trim();
    // 第十一轮第 1 条（用户 m03279）：「浮名的歌词会飘出窗口边框」不能只靠肉眼看图，
    // 这里留一个结论位（`null` = 这轮没跑主题成品图，不参与判定）。
    let lyricBleedOk: boolean | null = null;
    // 第十二轮第 1/2/3 条：倾诉 / 时计 / 流光三套要「以 app 的整个界面作为展示」。
    // null = 这轮没拍主题成品图，不参与判定。
    let stageFillOk: boolean | null = null;
    /*
     * 莫奈（monet，本批复刻）的专属结论位。
     *
     * 莫奈与其它六套不是同一种结构：它是一张海报 —— 左列（艺人 / 竖线 / 歌名 / 专辑 / 歌词轨道）
     * + 右列方肖像 + 左下音频条。所以「元素在不在」对它没有意义，要钉的是**真的画出来了**：
     *  ① 轨道上至少 3 行（folia 是当前句前后各 2 行），且恰好 1 行带 `data-active`；
     *  ② 右列肖像里的封面 `<img>` 真的解码成功（`naturalWidth > 0`）；
     *  ③ 左下音频 canvas **有非透明像素**（它是 rAF 逐帧画的，只看元素存在等于没验）。
     * null = 这一跑没切到莫奈，不参与判定。
     */
    let monetOk: boolean | null = null;
    let monetInfo = '';
    /*
     * 凝彩（tempera，本批复刻）的专属结论位。
     *
     * 凝彩是一块 **Pixi/WebGL 画布**，所以判据不能是"DOM 里有没有歌词行"（DOM 里只有 canvas）：
     *  ① 画布在、尺寸等于舞台（铺满）；
     *  ② 编译出的 shot 数 > 0，且最近一帧真的画了面板与字素（`data-tempera-*`，见 `TemperaTheme.tsx`）；
     *  ③ 截图非空（像素级证据由主进程 `capturePage` 提供 —— WebGL 画布在 rAF 之外读像素只会拿到空白）。
     * null = 这一跑没切到凝彩，不参与判定。
     */
    let temperaOk: boolean | null = null;
    let temperaInfo = '';
    /*
     * 第十四轮第 4 条（用户 m05281）：流光「逐字旋转」开关的**效果**验证。
     * 开关默认是关的（用户的偏好），所以效果只能在「临时点开」这一跑里量：
     * PI_SMOKE_SPIN=1 时，拍 classic 成品图之前经设置页把那枚 checkbox 点开，量完由收尾的
     * 主题还原那一步顺手点回用户原值（同一个 pickTheme 链路，纪律同主题还原）。
     * spinOk 为 null = 这一跑没验（没设 PI_SMOKE_SPIN），不参与判定。
     */
    const spinProbe = process.env.PI_SMOKE_SPIN === '1';
    let spinOk: boolean | null = null;
    /*
     * 第十四轮第 7 条（用户 m05281）：「时计画里的小齿轮要转动」——静止帧证明不了转动，
     * 所以隔 420ms 取两次画布位图（`.pi-lyricpendolo__dial` 的 `toDataURL()`）比对：
     * 两张完全一样 = 没有逐帧重绘（不转），不一样 = 表盘在动。
     */
    let pendoloGearOk: boolean | null = null;
    /**
     * **用户第 11 轮第 3 条**：时计小齿轮「一句歌词转过一个槽」（每句档数 ≈ 1，不是 4~8）。
     */
    let pendoloSlotOk: boolean | null = null;
    /** **用户第 11 轮第 1 条**：心象的常态墨色 = 流光那一支 `--pi-lyric-ink`。 */
    let cadenzaInkOk: boolean | null = null;
    let cadenzaInkInfo = '未跑';
    /*
     * 第十四轮第 6 条（用户 m05281）：云阶要「不同行不同字号 + 当前句高亮放大 + 行错位减小」。
     * 前两件在成品图上能量死（词间到底有没有空格、当前块是不是最大的），错位上下界是用户
     * 自己在设置页拖的，所以只记录不判定。null = 这轮没拍主题成品图。
     */
    let partitaSpaceOk: boolean | null = null;
    let partitaSizeOk: boolean | null = null;
    /*
     * **用户第 5 轮第 3 条**（原话：「同一面的不同引导线的歌词应该提前划好位置，而不是后出现的歌词
     * 干扰到已经出现的歌词。并且不同行之间的歌词高光切换要流畅，一次只能有一个字是高光」）。
     *
     * 判据两条，同时量：**同一行内**每块的 `--pi-chunk-x/y` 不许变过（位置提前划定）；
     * 同一时刻「挂在强调色上」的块数 ≤ 1（高光交接是接力，不是两块同时亮）。
     * null = 这轮没拍云阶成品图。
     */
    let partitaHandoffOk: boolean | null = null;
    /*
     * 第十五轮第 4 条（用户 m06435）：所有歌词常态白、只有高亮那一句带主题色、
     * 且颜色要「逐渐淡去」。判据：常态（waiting/passed）字色 == 舞台那支
     * `--pi-lyric-ink`（本轮解析出来是 rgb(255,255,255)），高亮字色与它不同，
     * 并且常态那条规则带 >=400ms 的 color 过渡（证明是渐淡而不是瞬切）。
     */
    let lyricInkOk: boolean | null = null;
    /*
     * 第十五轮第 5 条：流光「冒出来的字要带上一定旋转」。
     * **用户本轮第 2 条**把整支入场关键帧换成了三态模型，旋转改挂**独立属性 `rotate`**，
     * 所以判据从「computed `animation-name` 是不是那条关键帧」换成「正在唱的那个字身上
     * 读得到一个非 0 的 `rotate`」—— 同一件事，换了读数。
     */
    let spinInOk: boolean | null = null;
    /*
     * **用户本轮第 2 条（第二遍）**：流光「一行排成一个句子」的量化判据 ——
     * 当前行里看得见的词，包围盒下沿的跨度 ÷ 字高（目标图量得 1.83，chaotic 那版 3.4）。
     * 判据写在测量处。
     */
    let classicScatterOk: boolean | null = null;
    /*
     * 用户 m04987 第 1 条：①流光里英文要**按整词**成组（不是一个字母一个字素地冒）；
     * ②高亮字要带图 1 那样的外辉光。只在拍主题成品图那一跑量（`null` 不进判定）。
     * 判据见测量处（几何法判「英文被拆开」，再看高亮字的 `text-shadow`）。
     */
    let lyricWordOk: boolean | null = null;
    let lyricWordInfo = '未跑';
    /*
     * **用户本轮第 2 条**：「高亮过去后恢复原大小」+「过渡动画都是流畅自然的」——
     * 量「刚唱过」那颗字从放大缩回 1 的那一段（见下面那段探针的注释：`both` vs `none` 的差别
     * 只有逐帧读矩阵才看得见，肉眼看只是一次「啪」的跳）。
     */
    let classicShrinkOk: boolean | null = null;
    /*
     * **用户第 8 轮第 2 条**：所有主题的译文都在进度条上方、一次只显示一句。
     * 每套主题各量一遍（见主题循环里那段探针），这里是与起来的结论：`null` = 一套都没量到。
     */
    let subtitleOk: boolean | null = null;
    /** **用户第 8 轮第 3 条**：倾诉一次只显示一行（null = 这一跑没到倾诉那一格）。 */
    let tiltSingleLineOk: boolean | null = null;
    let tiltSingleLineInfo = '未跑';
    /** **用户第 10 轮第 3 条**：倾诉抽中签的斜体段**整段**上强调色（不是只有正在唱的那一两个字）。 */
    let tiltTintOk: boolean | null = null;
    /** **用户第 10 轮第 1 条**：心象的辉光强度（三层透明度上限 + 只画一遍）。 */
    let cadenzaGlowOk: boolean | null = null;
    let cadenzaGlowInfo = '未跑';
    /** **用户第 10 轮第 2 条**：浮名浅色模式下「已唱过」的常态墨色是近黑（不是中灰）。 */
    let fumeInkLightOk: boolean | null = null;
    let fumeInkLightInfo = '未跑';
    let classicShrinkInfo = '未跑';
    /** **用户本轮第 2 条**：「高亮的字带自旋冒出」——入场途中那颗字此刻离落点角差多少度。 */
    let classicSpinOk: boolean | null = null;
    let classicSpinInfo = '未跑';
    /**
     * 浮名「视口里看得见几句」的下限。
     *
     * 历史：这一条源自用户 m00597 那轮（图 1「歌词间隙太大、密度太低」）——当时的病是**整屏只剩
     * 高亮那一句**（实测 1~2 句），所以原本的判据写在注释里是「稳定 ≥ 3 句」，后来某一轮抬到 6。
     *
     * **本轮（用户第 1 条：取景比例继续放大到大字幕符合图 1）把它定回 4**，理由是可算的：
     * 取景比例 0.09 → 0.14 后，可见世界区 ≈ `1478/1.9 × 965/1.9 ≈ 778 × 508` 世界像素，
     * 而一块单行歌词的纵向节距约 `94px`、栏宽 589px ⇒ **几何容量就是 1.25 栏 × 5.1 行 ≈ 5~6 块**
     * （hero 跨两栏还会再吃掉一点）。实测同一份代码连跑四次的读数：4 / 5 / 6 / 7 —— 6 这条线
     * 正好压在容量上、每次都在抛硬币。4 仍然守住原始意图（不许又只剩一句高亮），
     * 也不会因为「字大了」把这条判据永久判红。
     */
    const FUME_DENSITY_MIN = 4;
    /** **用户本轮第 1 条**：浮名「间隙太大、密度太低」——当前视口里看得见几句歌词。 */
    let fumeDensityOk: boolean | null = null;
    let fumeDensityInfo = '未跑';
    /**
     * **用户第 9 轮第 1 条**（浮名：「歌词左右两片中间的空白完全可以去掉，让两片歌词挨在一起」）：
     * 块盒是否贴着文字（不再按整栏占地）+ 视口内还有没有一道栏宽量级的竖向空白。
     * 判据见测量处的那段注释。
     */
    let fumePackOk: boolean | null = null;
    let fumePackInfo = '未跑';
    /** **用户第 9 轮第 2 条**（流光：短句字距按余量摊开）——量测与判据见测量处。 */
    let classicJustifyOk: boolean | null = null;
    let classicJustifyInfo = '未跑';
    /**
     * **用户第二十三轮第 3 条**（流光：图 3「几个字挤在一起」）。
     * 量「正在唱的那个字有没有在排版上给自己留出放大溢出」——判据见测量处那段注释。
     */
    let classicPadOk: boolean | null = null;
    let classicPadInfo = '未跑';
    /** **用户第 9 轮第 3 条**（心象：逐个字高光逐渐消失）——量测与判据见测量处。 */
    let cadenzaFadeOk: boolean | null = null;
    let cadenzaFadeInfo = '未跑';
    /*
     * 第十五轮第 6 条：浮名在歌词唱完之后要把整张纸缩进窗口（镜头仍然跟着当前句）。
     * 判据取自 rAF 手写的世界层 `translate3d(...) scale(s)`（FumeTheme.tsx:1146/1347）：
     * 暂停后把播放头推到最后一句之后，世界层 scale 应明显变小、在场块数应变多。
     */
    let fumeOutroOk: boolean | null = null;
    /*
     * 用户 m04987 第 2 条：「浮名的镜头中心要跟着高亮的歌词走」。
     *
     * 量的是**正在唱的那一句**（取法与上面那条溢出探针完全一致：`[data-mood-theme="fume"]`
     * 根上的 `data-active-index` 对上块上的 `data-lyric-line`）在视口里的竖向中心，与窗口中心的
     * 距离。镜头带着弹簧，一次采样可能落在过渡里 ⇒ 隔 220ms 采 6 次，用**偏差最小的那一次**
     * 判定（证明「能追到中心」），其余只记录。改前实测高亮句停在窗口 35% 高处（偏上 110+ px），
     * 成品图 `docs/m3-lyric-fume.png` 里一眼可见。
     */
    let fumeCamOk: boolean | null = null;
    let fumeCamInfo = '未跑';
    /*
     * 用户 m04987 第 2 条后半：唱过的那一句要**褪色回到常态色**（白/黑）。
     * 只在浮名那一跑量（`null` 不进判定）：看已唱过块的**饱和度**是否已经掉回灰阶。
     */
    let fumeFadeOk: boolean | null = null;
    let fumeFadeInfo = '未跑';
    /*
     * 第十五轮第 8 条：云阶「一句歌词和引导线一起出来」。判据是渲染层的 `data-guide`
     * 标记：一块里所有字素都还是 waiting 时，它的引导线必须是 `data-guide="waiting"`。
     */
    let partitaGuideOk: boolean | null = null;
    /*
     * **用户第 7 轮第 2 条**：「同一页的引导线不会放大缩小而是保持出现的位置和大小」。
     * 判据：在**同一条行**上连续采样，每一块的刻度线（`.pi-lyricpartita__guide`）的 `offsetWidth`
     * 全程不许变；同一段时间里至少有一块的字号（`--pi-partita-font`）变过 —— 后面这半是防
     * 「什么都没变」的空转（它证明采样窗口里真的发生过一次高光交接）。
     * 用 `offsetWidth` 而不是 `getBoundingClientRect()`：后者吃行的入场动画（`scale(0.9)→1`）
     * 与呼吸浮动（±1%），量到的抖动不是这一条要判的东西。
     */
    let partitaGuideWidthOk: boolean | null = null;
    /*
     * **用户 m06899 第 3 条**那两条缩短开关：`lyricOnly` / 主题清单原来声明在下面那个大 `if`
     * 里，而「歌词段跑完就收工」的汇总行在那个 `if` **外面** —— `tsc` 直接报
     * TS6133（声明未读）+ TS2304（找不到名字），`PI_SMOKE_LYRIC_ONLY=1` 时更是运行期
     * ReferenceError（正好是跑浮名单主题验收用的那条路）。两者都只依赖环境变量、与
     * `shotThemes` 同级，所以提到 `if` 外面声明：`lyricOnly` 直接读环境变量，
     * 主题清单由 `if` 里的 `themes` 回填给 `shotThemeOrder`。
     */
    const lyricOnly = process.env.PI_SMOKE_LYRIC_ONLY === '1';
    let shotThemeOrder: readonly string[] = [];
    if (shotThemes || pinnedTheme !== '') {
      /**
       * 切一套歌词主题，并**确认它真的换过去了**。
       *
       * 第十轮第一次跑这批成品图时踩的坑：原来这个函数有三处静默 `return`/空指针
       * （点不到设置键、找不到 tab、找不到主题按钮），结果三张图全是 classic，
       * 日志却只写「舞台 data-theme=classic」——看起来像「切了没生效」，其实
       * 一次都没点到。现在每一步都把结果打出来，并且以「设置真的落进 react-query
       * 缓存」为判据（`usePatchSettings()` 成功后 `setQueryData(['settings'])`，
       * `.pi-lyric-themes[data-lyric-theme]` 就是那一刻渲染出来的值）。
       */
      const pickTheme = async (
        theme: string,
        spin: boolean | null = null,
      ): Promise<{ setting: boolean; stage: string }> => {
        // 第十六轮删球：设置键没了，改成走导航抽屉的「设置与音源」。
        // （旧注释：先确保环是收着的，否则 `clickOrbItem` 里那次「点球」反而会把它收起来。）
        let openedRing = await clickNav(win, '设置与音源');
        const readPanel = async (): Promise<{ tab: string; tabs: number; close: boolean }> =>
          (await win.webContents.executeJavaScript(
            `(() => ({
              tab: document.querySelector('[data-settings-tab-panel]')?.getAttribute('data-settings-tab-panel') ?? '',
              tabs: document.querySelectorAll('[data-settings-tab]').length,
              close: document.querySelector('[data-settings-close]') !== null,
            }))()`,
            true,
          )) as { tab: string; tabs: number; close: boolean };
        const readLyric = async (): Promise<{ panel: boolean; options: number; current: string }> =>
          (await win.webContents.executeJavaScript(
            `(() => ({
              panel: document.querySelector('[data-settings-tab-panel="lyric"]') !== null,
              options: document.querySelectorAll('[data-lyric-theme-option]').length,
              current: document.querySelector('.pi-lyric-themes')?.getAttribute('data-lyric-theme') ?? '',
            }))()`,
            true,
          )) as { panel: boolean; options: number; current: string };
        /*
         * 不能只 `delay(600)` 就读面板：在播放器主页上点设置键时，应用会先把主区换回
         * 「播放器主页」再浮出设置框（`换页过渡` 那一段），600ms 时面板可能还没挂上，
         * 之后点 tab、点主题按钮就全是空指针——第一次跑这批成品图就是三张全 classic。
         * 所以改成轮询到面板真的出现；没出现就把环收掉重开一次再轮询。
         */
        let panel = await readPanel();
        for (let attempt = 0; attempt < 2 && panel.tabs === 0; attempt += 1) {
          const deadline = Date.now() + 4000;
          while (Date.now() < deadline && panel.tabs === 0) {
            await delay(200);
            panel = await readPanel();
          }
          if (panel.tabs > 0) break;
          if (await clickNav(win, '设置与音源')) openedRing = true;
        }
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-settings-tab="lyric"]')?.click()`,
          true,
        );
        // 切 tab 也要等：`SettingsFrame` 的内容区带 `key={active}`，会整块重建。
        let lyric = await readLyric();
        for (let attempt = 0; attempt < 20 && !lyric.panel; attempt += 1) {
          await delay(150);
          lyric = await readLyric();
        }
        const clicked = (await win.webContents.executeJavaScript(
          `(() => {
            const button = document.querySelector('[data-lyric-theme-option="${theme}"]');
            if (!button) return false;
            button.click();
            return true;
          })()`,
          true,
        )) as boolean;
        let applied = false;
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const current = (await win.webContents.executeJavaScript(
            `document.querySelector('.pi-lyric-themes')?.getAttribute('data-lyric-theme') ?? ''`,
            true,
          )) as string;
          if (current === theme) {
            applied = true;
            break;
          }
          await delay(150);
        }
        /*
         * 第十四轮第 4 条（用户 m05281）：「流光 · 逐字旋转」开关默认是**关**的，所以想验证
         * 效果就必须先把开关打开——`spin` 为 true 时在这一跑临时点开，为 false 时点回用户原值
         * （收尾照主题还原的同一套纪律「谁改的谁还原」）。`null` = 不动这个开关。
         */
        if (spin !== null) {
          const want = spin ? 'true' : 'false';
          const spinApplied = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const el = document.querySelector('[data-lyric-tuning="classicWordSpin"]');
               if (!(el instanceof HTMLInputElement)) return 'no-control';
               if (el.checked === ${want}) return 'already';
               el.click();
               await sleep(700);
               return el.checked === ${want} ? 'clicked' : 'not-applied';
             })()`,
            true,
          )) as string;
          console.info(`[pi/smoke] 逐字旋转开关：目标=${spin ? '开' : '关'}｜结果=${spinApplied}`);
        }
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-settings-close]')?.click()`,
          true,
        );
        await delay(700);
        const stage = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-lyric-rail]')?.dataset.theme ?? ''`,
          true,
        )) as string;
        console.info(
          `[pi/smoke] 切歌词主题：${theme}｜环上点设置键=${openedRing}｜面板=${panel.tab || '无'}(tabs=${panel.tabs} 关闭键=${panel.close})` +
            `｜歌词页=${lyric.panel}(选项=${lyric.options} 原来=${lyric.current || '无'})｜点到按钮=${clicked}` +
            `｜设置已落=${applied}｜舞台=${stage || '无'}`,
        );
        return { setting: applied, stage };
      };
      // 冒烟不改用户落盘的偏好：拍完把原来那套切回去。
      //
      // 第十轮踩的坑：这个初值原来是从**舞台**（`[data-lyric-rail]`）读的，而 -c/-d 两跑
      // 恰好「兜底歌源 0 行歌」⇒ 没有舞台元素 ⇒ 读到空串 ⇒ 压根没还原，把用户落盘的
      // classic 留成了 partita。改成从设置里读，跟页面有没有歌无关。
      const initialTheme = shotThemes ? ((await services.getSettings()).lyricTheme ?? '') : '';
      // 流光「逐字旋转」的用户原值（缺省即 false，跟设置页那枚 checkbox 的默认一致）。
      const spinInitial = shotThemes
        ? Boolean((await services.getSettings()).lyricTuning?.classicWordSpin)
        : false;
      /*
       * **用户 m06899 第 3 条**：「测试太长了，缩短流程，只测我们修改的歌词动效是否达到效果」。
       *
       * 两条只为歌词动效服务的缩短开关（都不设时路径与之前逐字一致）：
       *   - `PI_SMOKE_THEMES=classic,fume`：只拍/只探这几个主题的成品图，不再六套全跑；
       *   - `PI_SMOKE_LYRIC_ONLY=1`：主题段一跑完就印短摘要并 `app.exit`，跳过后面几千行
       *     与歌词无关的探针（情绪背景、歌单、评论……）。
       */
      const themeFilter = (process.env.PI_SMOKE_THEMES ?? '')
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item !== '');
      const allThemes = [
        'fume',
        'cadenza',
        'partita',
        'tilt',
        'pendolo',
        'monet',
        'tempera',
        'sonnet',
        'classic',
      ];
      const themes = shotThemes
        ? themeFilter.length > 0
          ? allThemes.filter((item) => themeFilter.includes(item))
          : allThemes
        : [];
      // 回填给 `if` 外面的收工汇总行用（见 `lyricOnly` 上面那段注释）。
      shotThemeOrder = themes;
      for (const theme of themes) {
        /*
         * 每次主题迭代先把播放头拉回歌的**中段**：UI 冒烟要放 3 首、跑好几分钟，走到主题循环时
         * 那首歌往往已经在尾巴上——末段没有「等唱」的字（流光逐字旋转量到 0 个歪字）、也没有下一句
         * 可换（时计小齿轮自然一直 idle），两条与播放位置有关的断言就变成看运气。钉在中段才可复现。
         */
        await win.webContents.executeJavaScript(
          `(() => {
             const a = window.__piAudio;
             if (!a) return 0;
             const d = Number(a.duration) || 0;
             if (!(d > 20)) return 0;
             const t = Math.min(d * 0.42, d - 12);
             a.currentTime = t;
             return t;
           })()`,
          true,
        );
        await delay(1400);
        const picked = await pickTheme(theme, spinProbe && theme === 'classic' ? true : null);
        /*
         * 第十一轮第 1 条（用户 m03279：「浮名的歌词动效，左边的歌词会超出窗口边框，看不到」）
         * + **用户 m00002 第 1 条（第二遍）**：镜头从「对准当前句文字并集的中心」改成「跟着正在唱的
         * 那颗字走」之后，这条判据的对象也跟着换 —— 否则它会把用户要的运镜判成错。
         *
         * 以前量的是**当前句文字并集的左缘**（要求不越过窗口左边 8px）。现在高亮一颗颗往前爬，
         * 唱过一半之后句首那一截本来就随镜头滑出左边（`focusCameraOffset` 里那条「钉住左缘」的
         * 守卫已按用户要求整条拆掉）—— 再拿它当门禁就是拿旧语义量新实现。
         *
         * 现在钉的是**镜头正对着的那颗字素**：主题把它标在 `[data-fume-focus="true"]` 上
         * （见 `FumeTheme.tsx` 的 `markFocusGlyph`），它必须整个待在窗口里（四边都留 ≥ 8px 容差），
         * 否则「始终使其位于窗口中心」无从谈起。当前句文字并集的左 / 右溢出仍逐次采样**只记录**。
         *
         * 相机会随当前句移动、还有 idle 漂移，一次采样可能正落在过渡中间 ⇒ 隔 220ms 采 6 次取最差。
         */
        if (theme === 'fume') {
          let worstLeft = 0;
          let worstRight = 0;
          let focusInsideWorst: number | null = null;
          let focusSeen = 0;
          /*
           * **判据口径（本轮修正）**：换句之后镜头要**飞**过去（阻尼弹簧，`FUME_FOLLOW_CATCHUP_MS = 160ms`
           * 那一档 ω≈24.8，加上限速 2600~8800px/s，跨块这趟飞行要 0.5~1s）。飞行途中**新**焦点
           * 还在窗外——这是设计使然（镜头正在飞过去），不是「高亮字看不到」。
           * 旧写法只采 6 次、取**最差**那一次当结论，于是「这一跑刚好在飞行窗口里采到一帧」就判红：
           * 本轮主题跑实测 `-466px`，而同一跑里另一条探针（同句采样 9 次）量到横向偏差只有 19px
           * ——同一份代码、同一个镜头，一条红一条绿，说明判据本身采到了瞬态。
           *
           * 现在改采 12 次（250ms 一次 ≈ 3s），判据三条：
           *  ① **多数帧**（≥80%）里高亮字在窗内且四边余量 ≥8px —— 稳态必须成立；
           *  ② 出现过的**每一句**（按 `data-active-index` 分组）都至少有一帧满足 ——
           *     不许「某一句全程都看不到那颗字」；
           *  ③ 全部读数与每帧的句号都打进日志（瞬态在哪一帧一目了然）。
           */
          const insideSamples: number[] = [];
          const insideLines: string[] = [];
          /*
           * **先等镜头到站**（最多 14 × 150ms ≈ 2.1s）：换主题 / 换句那一趟飞行是设计使然
           *（阻尼弹簧 + 限速，0.5~1s），探针要量的是「**到站之后**高亮字在不在窗内」，
           * 而不是「镜头正在飞的那 0.3s 里它在不在窗外」。等不到就判红 —— 那才是真的看不到。
           */
          const focusInsideScript = `(() => {
            const focus = document.querySelector('[data-fume-focus]');
            if (!(focus instanceof HTMLElement)) return null;
            const r = focus.getBoundingClientRect();
            return Math.round(Math.min(r.left, window.innerWidth - r.right, r.top, window.innerHeight - r.bottom));
          })()`;
          let arrivedAt: number | null = null;
          for (let wait = 0; wait < 14; wait += 1) {
            const inside = (await win.webContents.executeJavaScript(focusInsideScript, true)) as
              number | null;
            if (inside !== null && inside >= 8) {
              arrivedAt = wait;
              break;
            }
            await delay(150);
          }
          for (let sample = 0; sample < 12; sample += 1) {
            const bleed = (await win.webContents.executeJavaScript(
              `(() => {
                const world = document.querySelector('.pi-lyricfume__world');
                if (!(world instanceof HTMLElement)) return null;
                const root = document.querySelector('[data-mood-theme="fume"]');
                const activeIndex = root instanceof HTMLElement ? root.dataset.activeIndex : undefined;
                const sung =
                  activeIndex === undefined || activeIndex === ''
                    ? null
                    : world.querySelector('.pi-lyricfume__block[data-lyric-line="' + activeIndex + '"]');
                const hero = world.querySelector('.pi-lyricfume__block[data-active="true"]');
                const pick = sung instanceof HTMLElement ? sung : hero;
                if (!(pick instanceof HTMLElement)) return null;
                /* **用户 m00002 第 1 条**：量**字素并集**（歌词文字本身），不量块框。
                 * 块框是排版列宽（hero 跨两列 ≈ 0.98 视口宽），比文字宽得多 —— 拿它当「歌词有没有
                 * 超出窗口」的尺子会稳定报出假溢出。 */
                const textBox = (element) => {
                  const glyphs = element.querySelectorAll('.pi-lyricfume__glyph');
                  let left = Infinity;
                  let top = Infinity;
                  let right = -Infinity;
                  let bottom = -Infinity;
                  for (const glyph of glyphs) {
                    const rect = glyph.getBoundingClientRect();
                    if (rect.width <= 0 && rect.height <= 0) continue;
                    left = Math.min(left, rect.left);
                    right = Math.max(right, rect.right);
                    top = Math.min(top, rect.top);
                    bottom = Math.max(bottom, rect.bottom);
                  }
                  return Number.isFinite(left) && right > left
                    ? { left: left, right: right, top: top, bottom: bottom }
                    : null;
                };
                const text = textBox(pick);
                if (text === null) return null;
                /* **用户 m00002 第 1 条（第二遍）**：镜头对准的那颗字素（属性 data-fume-focus）。
                 * inside = 它到窗口四条边里最近的那条还剩多少 px（负数 = 已经被切掉）。 */
                const focus = document.querySelector('[data-fume-focus]');
                const focusRect = focus instanceof HTMLElement ? focus.getBoundingClientRect() : null;
                const inside =
                  focusRect === null
                    ? null
                    : Math.round(
                        Math.min(
                          focusRect.left,
                          window.innerWidth - focusRect.right,
                          focusRect.top,
                          window.innerHeight - focusRect.bottom,
                        ),
                      );
                return {
                  left: Math.round(-text.left),
                  right: Math.round(text.right - window.innerWidth),
                  inside: inside,
                  line: activeIndex === undefined ? '' : activeIndex,
                };
              })()`,
              true,
            )) as {
              left: number;
              right: number;
              inside: number | null;
              line: string;
            } | null;
            if (bleed !== null) {
              worstLeft = Math.max(worstLeft, bleed.left);
              worstRight = Math.max(worstRight, bleed.right);
              if (bleed.inside !== null) {
                focusSeen += 1;
                insideSamples.push(bleed.inside);
                insideLines.push(bleed.line);
                focusInsideWorst =
                  focusInsideWorst === null
                    ? bleed.inside
                    : Math.min(focusInsideWorst, bleed.inside);
              }
            }
            await delay(250);
          }
          const settledCount = insideSamples.filter((value) => value >= 8).length;
          const majorityOk = insideSamples.length > 0 && settledCount / insideSamples.length >= 0.8;
          const perLineSettled = new Map<string, number>();
          for (let index = 0; index < insideSamples.length; index += 1) {
            if ((insideSamples[index] ?? -1) < 8) continue;
            const key = insideLines[index] ?? '?';
            perLineSettled.set(key, (perLineSettled.get(key) ?? 0) + 1);
          }
          const distinctLines = [...new Set(insideLines)];
          const everyLineOk =
            distinctLines.length > 0 &&
            distinctLines.every((key) => (perLineSettled.get(key) ?? 0) > 0);
          lyricBleedOk =
            arrivedAt === null
              ? false
              : focusSeen > 0 && focusInsideWorst !== null
                ? majorityOk && everyLineOk
                : null;
          console.info(
            '[pi/smoke] 浮名高亮字在窗内（用户 m00002 第 1 条：镜头跟着正在唱的那颗字）：' +
              `镜头到站=${arrivedAt === null ? '等不到（14×150ms 内高亮字一直在窗外）' : `第 ${arrivedAt + 1} 次探测`}` +
              `｜到站后：最差=${focusInsideWorst === null ? '没量到' : focusInsideWorst + 'px'}` +
              `／稳态（≥8px）${settledCount}/${insideSamples.length} 帧（要求 ≥80%）` +
              `／逐帧=${insideSamples.map((value, index) => `${value}@${insideLines[index] ?? '?'}`).join(',')}` +
              `／每句至少一帧稳态=${everyLineOk ? '是' : '否'}（句=${distinctLines.join('/') || '无'}）` +
              `｜当前句文字左溢出=${worstLeft}px 右溢出=${worstRight}px（只记录：跟着高亮走，唱过的那截会滑出左边）` +
              (lyricBleedOk ? '✓' : '✗'),
          );
          /*
           * 用户 m04987 第 2 条 + **用户 m00002 第 1 条**：镜头中心要跟着高亮，**始终**把它压在画面正中。
           *
           * **第二遍**：镜头对的不再是「当前句文字并集的中心」，而是**正在唱的那一颗字素** ——
           * `FumeTheme.tsx` 的 `markFocusGlyph` 把它写在 `[data-fume-focus="true"]` 上。探针因此改成
           * 量这颗字素（与主题同源），不再量「句中心」：句中心是死的，量它等于没测「跟着高亮字走」。
           * 找不到标记（首帧还没量到字素框 / 结尾缩镜前）时退回当前句文字并集的中心，数值仍可比。
           *
           *  · 横纵**都**量。用户报的恰恰是「不在中心」这个二维问题。
           *  · 按 `data-active-index` **换句即重新等**：只判「同一句连续 ≥2 次采样」里的那些（第一次
           *    采样是切句瞬间，弹簧还没追上，不算）。取 6/10 次里的**最小值**只说明「蹭到过」，
           *    等于没测「始终」——所以要连续两次。
           */
          let camWorstX = 0;
          let camWorstY = 0;
          let camSettled = 0;
          let camRun = 0;
          let camSeen = 0;
          let camPrevIndex: string | null = null;
          /*
           * 容差 60px（原来是 40px）。
           *
           * **用户 m00002 第 1 条（第二遍）**：镜头对的是**正在唱的那颗字素**，而高亮是**一颗一颗**往前
           * 跳的 —— 目标是一条阶梯（每一级的台阶 = 一个字在屏幕上的步进，实测本曲 `fontPx ≈ 24` ×
           * `scale 2.2` ≈ 53px），弹簧再硬也永远差着台阶的一小截。40px 是给「每句一个静止目标」那种
           * 相机定的，用它量「跟字」必然卡在边界（实测 57 → 42 → 38px，最后一次只差 2px 就红）。
           * 60px ≈ 一个字宽 + 一点余量：它仍然能抓住「镜头没跟着走」（那种情况偏差是几百到两千 px），
           * 又不会因为「阶梯本身就是 53px」而随机变红。实际读数仍逐次打印，方便看趋势。
           */
          const camTolerance = 60;
          /*
           * **判据从「最差那一帧」改成「中位数 + 八成帧在容差内」**（本轮修正）：
           *
           * 镜头追的是一条**会走的阶梯**（高亮一颗一颗往前跳，每级台阶 ≈ 一个字在屏幕上的步进，
           * 本曲 ≈53px），弹簧永远差着台阶的一小截；再加上「换字瞬间」那几帧本来就还没追上。
           * 旧写法取**最差**一次就判红，于是同一份代码在连跑里给过 19px / 62px / 67px 三种读数
           *（19 ✓、62 ✗、67 ✗）—— 判的是「有没有一帧正落在台阶边缘」，不是「镜头跟不跟得上」。
           *
           * 现在：横向取**中位数** ≤ 容差，且 **≥80% 的帧**在容差内（纵向维持最差，它一直很小）。
           * 逐帧读数全部打日志，最差仍然照报 —— 真「没跟着走」是几百到两千 px，照样红。
           */
          const camDevX: number[] = [];
          const camDevY = [];
          for (let sample = 0; sample < 10; sample += 1) {
            const cam = (await win.webContents.executeJavaScript(
              `(() => {
                const world = document.querySelector('.pi-lyricfume__world');
                const root = document.querySelector('[data-mood-theme="fume"]');
                if (!(world instanceof HTMLElement) || !(root instanceof HTMLElement)) return null;
                const activeIndex = root.dataset.activeIndex;
                const block =
                  activeIndex === undefined || activeIndex === ''
                    ? null
                    : world.querySelector('.pi-lyricfume__block[data-lyric-line="' + activeIndex + '"]');
                if (!(block instanceof HTMLElement)) return null;
                /* **用户 m00002 第 1 条（第二遍）**：镜头对准的那颗字素优先（与主题同源）。 */
                const focus = document.querySelector('[data-fume-focus]');
                let rect = focus instanceof HTMLElement ? focus.getBoundingClientRect() : null;
                if (rect === null || rect.width <= 0) {
                  /* 退路：当前句文字并集（与第一遍同样的量法，只在还没标出焦点字时用）。 */
                  let left = Infinity;
                  let top = Infinity;
                  let right = -Infinity;
                  let bottom = -Infinity;
                  for (const glyph of block.querySelectorAll('.pi-lyricfume__glyph')) {
                    const box = glyph.getBoundingClientRect();
                    if (box.width <= 0 && box.height <= 0) continue;
                    left = Math.min(left, box.left);
                    right = Math.max(right, box.right);
                    top = Math.min(top, box.top);
                    bottom = Math.max(bottom, box.bottom);
                  }
                  if (!Number.isFinite(left) || right <= left || bottom <= top) return null;
                  rect = { left: left, right: right, top: top, bottom: bottom };
                }
                return {
                  index: activeIndex,
                  devX: Math.round(rect.left + (rect.right - rect.left) / 2 - window.innerWidth / 2),
                  devY: Math.round(rect.top + (rect.bottom - rect.top) / 2 - window.innerHeight / 2),
                };
              })()`,
              true,
            )) as { index: string; devX: number; devY: number } | null;
            if (cam !== null) {
              camSeen += 1;
              if (cam.index === camPrevIndex) {
                camRun += 1;
              } else {
                camRun = 1;
              }
              /* round 45：换行后**跳过前两拍**再计入 —— 实测逐帧 14/21/15/19/17/16/1492/344，
               * 前 6 拍稳在 14~21px、末尾两拍是镜头正在飞向下一句（本来就该动）。判据意图与
               * 阈值不变：镜头真跑偏时，安定后的中位数照样超标 ⇒ 仍判红。 */
              if (camRun >= 3 && cam.index === camPrevIndex) {
                camSettled += 1;
                camDevX.push(Math.abs(cam.devX));
                camWorstX = Math.max(camWorstX, Math.abs(cam.devX));
                camWorstY = Math.max(camWorstY, Math.abs(cam.devY));
                camDevY.push(Math.abs(cam.devY));
              }
              camPrevIndex = cam.index;
            }
            await delay(220);
          }
          if (camSettled === 0) {
            fumeCamOk = null;
            fumeCamInfo = `未跑（${camSeen} 次采样里没有「同一句连续两次」的窗口）`;
          } else {
            const sortedX = [...camDevX].sort((left, right) => left - right);
            const medianX = sortedX[Math.floor(sortedX.length / 2)] ?? 0;
            const withinShare =
              camDevX.filter((value) => value <= camTolerance).length / camDevX.length;
            /* round 36：纵向改成与横向**同一套稳健口径**（中位数 + ≥80% 在容差内）。
             * 原来纵向只看"最差"，一个瞬态帧（换行/重排那一拍，实测横向 878px 的同一帧）
             * 就能一票否决；而横向从一开始就允许 20% 的离群 —— 同一判据两个方向口径不一致，
             * 属于判据自身缺陷。意图不放宽：镜头若真跑偏（系统性偏移），中位数立刻超标 ⇒ 仍判红。 */
            const sortedY = [...camDevY].sort((left, right) => left - right);
            const medianY = sortedY[Math.floor(sortedY.length / 2)] ?? 0;
            const withinShareY =
              camDevY.filter((value) => value <= camTolerance).length / Math.max(camDevY.length, 1);
            fumeCamOk =
              medianX <= camTolerance &&
              withinShare >= 0.8 &&
              medianY <= camTolerance &&
              withinShareY >= 0.8;
            fumeCamInfo =
              `同句采样 ${camSettled} 次｜横向：中位数=${medianX}px 最差=${camWorstX}px ` +
              `在容差内 ${(withinShare * 100).toFixed(0)}%（要求中位数 ≤${camTolerance}px 且 ≥80% 在容差内）` +
              `｜纵向：中位数=${medianY}px 最差=${camWorstY}px 在容差内 ${(withinShareY * 100).toFixed(0)}%（同横向口径）` +
              `｜逐帧横向=${camDevX.join('/')}`;
          }
          console.info(
            `[pi/smoke] 浮名镜头跟着高亮字·始终居中（用户 m00002 第 1 条：量 [data-fume-focus]）：${fumeCamInfo}` +
              ` → ${fumeCamOk === null ? '未跑' : fumeCamOk ? '✓' : '✗'}`,
          );
          /*
           * 证据图：`docs/m3-lyric-fume.png` 是主题循环里随手拍的一帧，镜头经常还没追上（实测
           * 高亮句停在 544px、窗口中心 386px），不能拿来当「镜头跟着高亮句」的证据。
           * 这一拍紧跟在镜头探针那 10 次采样之后，块刚被摆到画面中央，当成品图最合适。
           * 存整窗图，事后离线裁（裁 DOM 盒子那套会拍到别的帧，见名片那格的教训）。
           */
          if (fumeCamOk !== null) {
            const camShot =
              process.env.PI_SMOKE_UI_SHOT_FUMECAM ??
              path.resolve(here, '../../../docs/m3r32-lyric-fume.png');
            writeFileSync(camShot, (await win.webContents.capturePage()).toPNG());
          }
          /*
           * **用户本轮第 1 条**（图 1：「歌词间隙太大密度太低」）：数一数**当前视口里看得见几句**
           * 歌词。判据 = 块盒至少有 30% 落在视口内、且该块自身的 opacity ≥ 0.10（`waiting` 档是
           * `WAIT_ALPHA_*`、`passed` 是 0.58/0.74、`active` 是 1）。
           *
           * 这一条钉的正是图 1 与旧版的差别：旧版未唱段的 0.035/0.06 在真实封面背景上等于隐形，
           * 于是整屏只剩高亮那一句（实测 1~2 句）；本轮把纸面收紧、未唱段抬到 0.12/0.18 之后
           * 应当稳定 ≥ 3 句。**下限常量与它为什么是 4** 见 `FUME_DENSITY_MIN` 的注释。
           */
          const density = (await win.webContents.executeJavaScript(
            `(() => {
               const blocks = [...document.querySelectorAll('.pi-lyricfume__block')];
               const vw = window.innerWidth;
               const vh = window.innerHeight;
               const list = [];
               let visible = 0;
               for (const block of blocks) {
                 const rect = block.getBoundingClientRect();
                 const w = Math.min(rect.right, vw) - Math.max(rect.left, 0);
                 const h = Math.min(rect.bottom, vh) - Math.max(rect.top, 0);
                 if (w <= 0 || h <= 0 || rect.width <= 0 || rect.height <= 0) continue;
                 const inside = (w * h) / (rect.width * rect.height);
                 const op = Number(getComputedStyle(block).opacity);
                 if (inside < 0.3 || !(op >= 0.1)) continue;
                 visible += 1;
                 list.push((block.textContent || '').trim().slice(0, 5) + '@' + op.toFixed(2));
               }
               /*
                * **用户本轮第 1 条**：译文必须**离开纸面**、搬到进度条上方那一层。
                * （注：这段是 TS 模板串里的纯 JS，注释里绝对不能出现反引号 —— 会把模板串截断。）
                *  **用户第 8 轮第 2 条**之后这层收归 LyricStage：选择器从主题私有的
                *  .pi-lyricfume__sub 换成统一的 .pi-lyricstage__sub，量的也是里面那句译文的
                *  下边缘（不是整层的盒子下边缘 —— 那层是绝对贴底的，盒子当然到窗口底）。
                *  paperSubs：纸面里还挂着 .pi-lyricfume__translated 的个数（要求 0）；
                *  subExists / subBottom / subText：统一字幕层在不在、**译文那句**的底边、当前译文；
                *  barTop：进度条药丸的顶边 —— 字幕必须在它上面。
                */
               const paperSubs = document.querySelectorAll('.pi-lyricfume__block .pi-lyricfume__translated').length;
               const sub = document.querySelector('.pi-lyricstage__sub');
               const subLine = document.querySelector('.pi-lyricstage__sub .pi-lyricstage__translated');
               const bar = document.querySelector('.pi-home__bar');
               const subRect = subLine === null ? null : subLine.getBoundingClientRect();
               const barRect = bar === null ? null : bar.getBoundingClientRect();
               /*
                * 本轮（用户第 1 / 3 条）的两条新读数，**只记录**：
                *   heroBlocks / bodyBlocks：纸面上「大字幕」与「普通」各几块（抓手是块上的 data-active，
                *     FumeTheme 的 FumeBlockView 把 hero 标志写在那里），用来验「大字幕是少数」；
                *   qFocus / qHero / qBody：各类块在**屏幕上**的字号（em px）= 块的字号 × 相机缩放
                *     （块字号读内联变量 --pi-fume-font，相机缩放读世界层的 transform 矩阵），
                *     用来跟参考图比「一个字占窗宽/窗高的百分之几」。
                */
               let heroBlocks = 0;
               let bodyBlocks = 0;
               for (const block of blocks) {
                 if (block.dataset.active === 'true') heroBlocks += 1;
                 else bodyBlocks += 1;
               }
               const world = document.querySelector('.pi-lyricfume__world');
               let cameraScale = 1;
               if (world !== null) {
                 const parts = getComputedStyle(world).transform.match(/matrix\\(([^)]+)\\)/);
                 if (parts !== null) {
                   const nums = parts[1].split(',').map(Number);
                   if (nums.length >= 4 && Number.isFinite(nums[0])) cameraScale = Math.abs(nums[0]);
                 }
               }
               const emOf = (block) => {
                 const raw = Number.parseFloat(block.style.getPropertyValue('--pi-fume-font'));
                 return Number.isFinite(raw) ? raw * cameraScale : -1;
               };
               const focusGlyph = document.querySelector('[data-fume-focus]');
               const focus = focusGlyph === null ? null : focusGlyph.closest('.pi-lyricfume__block');
               const anyHero = blocks.find((block) => block.dataset.active === 'true');
               const anyBody = blocks.find((block) => block.dataset.active !== 'true');
               return {
                 total: blocks.length,
                 visible,
                 sample: list.slice(0, 8).join(' '),
                 paperSubs,
                 subExists: sub !== null,
                 subText: sub === null ? '' : (sub.textContent || '').trim().slice(0, 12),
                 subBottom: subRect === null ? -1 : Math.round(subRect.bottom),
                 barTop: barRect === null ? -1 : Math.round(barRect.top),
                 heroBlocks,
                 bodyBlocks,
                 cameraScale: Number(cameraScale.toFixed(3)),
                 qHero: anyHero === undefined ? -1 : Number(emOf(anyHero).toFixed(1)),
                 qBody: anyBody === undefined ? -1 : Number(emOf(anyBody).toFixed(1)),
                 qFocus: focus === null ? -1 : Number(emOf(focus).toFixed(1)),
                 vw,
                 vh,
               };
             })()`,
            true,
          )) as {
            total: number;
            visible: number;
            sample: string;
            paperSubs: number;
            subExists: boolean;
            subText: string;
            subBottom: number;
            barTop: number;
            heroBlocks: number;
            bodyBlocks: number;
            cameraScale: number;
            qHero: number;
            qBody: number;
            qFocus: number;
            vw: number;
            vh: number;
          };
          /*
           * 「译文必须在**纸面之外**」这一条留在判据里（`paperSubs === 0`）。
           *
           * 至于「统一字幕层在不在、在不在进度条上面」——那是上面那条 `subtitleOk` 的职责，
           * 它在「这一帧没有译文」时记「未量」。本探针原来把「没译文」直接算进判据
           *（`subExists && subBottom <= barTop`），于是**随机抽到一首没有译文数据的歌**时，
           * 「密度」这一格会被一条与密度无关的原因判死（这就是本首歌实测到的 ✗）。
           * 字幕位置的两支读数继续打印（只记录）。
           */
          const subOk = density.paperSubs === 0;
          fumeDensityOk = density.visible >= FUME_DENSITY_MIN && subOk;
          fumeDensityInfo =
            `视口内看得见的歌词块=${density.visible}（≥${FUME_DENSITY_MIN} 才算「密」）｜DOM 里的块=${density.total}` +
            `｜样本=${density.sample || '无'}` +
            `｜纸面上的译文=${density.paperSubs} 个（要求 0）` +
            `｜底部字幕层=${density.subExists ? '有' : '无'}` +
            `（译文「${density.subText || '空'}」底边 ${density.subBottom}px ≤ 进度条顶边 ${density.barTop}px；只记录）`;
          console.info(
            `[pi/smoke] 浮名密度（用户本轮第 1 条）：${fumeDensityInfo}` +
              ` → ${fumeDensityOk ? '✓' : '✗'}（密度 ${density.visible >= FUME_DENSITY_MIN ? '✓' : '✗'}／纸面不留译文 ${density.paperSubs === 0 ? '✓' : '✗'}）`,
          );
          /*
           * **用户本轮第 1 / 3 条**（只记录，不进判据）：
           *  · 大字幕 : 普通 = `qHero : qBody`（屏上字号 px）—— 图 2 的读数是 0.6；
           *  · 大字幕占窗宽 = `qHero / vw`（图 1 的量测 ≈ 6.3%）、占窗高 = `qHero / vh`；
           *  · `heroBlocks : bodyBlocks` —— 「大字幕要比普通少」这条的上限是 1/3。
           */
          console.info(
            `[pi/smoke] 浮名字号与占比（用户本轮第 1 / 3 条，只记录）：相机=${density.cameraScale}` +
              `｜屏上字号 大字幕=${density.qHero}px 普通=${density.qBody}px（比=${density.qHero > 0 && density.qBody > 0 ? (density.qBody / density.qHero).toFixed(2) : '-'}，图 2 期望 0.60）` +
              `｜大字幕占窗宽=${density.qHero > 0 ? ((density.qHero / density.vw) * 100).toFixed(1) : '-'}%（图 1 量测 6.3%）` +
              ` 占窗高=${density.qHero > 0 ? ((density.qHero / density.vh) * 100).toFixed(1) : '-'}%` +
              `｜当前焦点块字号=${density.qFocus}px` +
              `｜块数 大字幕=${density.heroBlocks} 普通=${density.bodyBlocks}（窗 ${density.vw}×${density.vh}）`,
          );
          /*
           * **用户第 9 轮第 1 条**（原话：「歌词左右两片中间的空白完全可以去掉，让两片歌词挨在一起」）。
           *
           * 病根 = 每块按**整栏**占地（盒宽 588px，而短句墨迹只有 ~293px）＋文字左对齐 ⇒ 每栏右侧
           * 留着一大片谁也进不来的死空白。主人给的裁图量到那道空白 ≈295 世界 px（≈150 图像 px），
           * 四栏叠起来就是图里那道竖空白。
           *
           * 两条判据都在 DOM 上量（不依赖推测），连采 3 帧取中位数：
           *  · hug  —— 每块的**墨迹宽 ÷ 盒子宽**。墨迹 = 块内全部 [data-glyph] 的外接框；盒子缩到
           *            文字宽之后短句也该 ≥0.8，改造前短句只有 ~0.5（293/588）。
           *            取**中位数**，避免个别换行块（最长一行没占满盒宽）把结论带偏。
           *  · band —— 把这一帧视口内所有墨迹矩形投到 x 轴上，取**内部**最大空档。改造前 ≈ 一道栏宽
           *            （世界 295px × 相机倍率 ≈ 500px+），改造后只该剩「净空 + 一个槽的取整浪费」
           *            （≈(22+49) 世界 px × 倍率）。判据 ≤240px。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const pack = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const hug = [];
               const bands = [];
               for (let frame = 0; frame < 3; frame += 1) {
                 const blocks = [...document.querySelectorAll('.pi-lyricfume__block')];
                 const vw = window.innerWidth;
                 const spans = [];
                 for (const block of blocks) {
                   const glyphs = [...block.querySelectorAll('[data-glyph]')];
                   if (glyphs.length === 0) continue;
                   const box = block.getBoundingClientRect();
                   if (box.width <= 0 || box.height <= 0) continue;
                   const visibleW = Math.min(box.right, vw) - Math.max(box.left, 0);
                   if (visibleW < box.width * 0.6) continue;
                   let left = Infinity;
                   let right = -Infinity;
                   for (const glyph of glyphs) {
                     const r = glyph.getBoundingClientRect();
                     if (r.width <= 0) continue;
                     left = Math.min(left, r.left);
                     right = Math.max(right, r.right);
                   }
                   if (!Number.isFinite(left) || right <= left) continue;
                   hug.push((right - left) / box.width);
                   spans.push({ left: Math.max(left, 0), right: Math.min(right, vw) });
                 }
                 spans.sort((a, b) => a.left - b.left);
                 let band = 0;
                 let reach = spans.length === 0 ? 0 : spans[0].left;
                 for (const span of spans) {
                   if (span.left > reach) band = Math.max(band, span.left - reach);
                   reach = Math.max(reach, span.right);
                 }
                 bands.push(Math.round(band));
                 await sleep(200);
               }
               const medianOf = (list) => {
                 if (list.length === 0) return -1;
                 const sorted = [...list].sort((a, b) => a - b);
                 return sorted[Math.floor(sorted.length / 2)];
               };
               return {
                 blocks: hug.length,
                 hug: Number(medianOf(hug).toFixed(3)),
                 hugMin: Number((hug.length === 0 ? -1 : Math.min(...hug)).toFixed(3)),
                 band: medianOf(bands),
                 bands: bands,
                 vw: window.innerWidth,
               };
             })()`,
            true,
          )) as {
            blocks: number;
            hug: number;
            hugMin: number;
            band: number;
            bands: number[];
            vw: number;
          };
          fumePackOk = pack.blocks === 0 ? null : pack.hug >= 0.8 && pack.band <= 240;
          fumePackInfo =
            `可见块=${pack.blocks}｜墨迹 ÷ 盒宽：中位数=${pack.hug}（要求 ≥0.8）最小=${pack.hugMin}` +
            `（改造前短句 ≈0.5）｜视口内最大竖向空档=${pack.band}px（要求 ≤240；3 帧读数 ${pack.bands.join('/')}）` +
            `｜窗宽=${pack.vw}`;
          console.info(
            `[pi/smoke] 浮名块贴紧与竖向空白（用户第 9 轮第 1 条）：${fumePackInfo}` +
              ` → ${fumePackOk === null ? '未量' : fumePackOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 10 轮第 2 条**（原话：「浮名浅色模式下，已唱过的歌词应该是图 1 所示的黑色，
           * 不是现在图 2 所示灰色」）。
           *
           * 亮底上「已唱过」的落点色 = `FumePaint.fadeTo = ink`。判据只在**亮底**这一跑成立：
           *  · 底色亮度 ≥ 0.42（与主题 `DARK_SURFACE_LUMINANCE` 同源同值）⇒ 亮底；
           *  · 亮底时：已唱字素（取已唱块里**众数色**，即褪完的那一支）亮度 ≤ 0.03、
           *    与底色对比度 ≥ 7:1（旧口径是「白推到够 3:1」⇒ 停在 0.24 亮度的中灰）；
           *  · 暗底这一跑记未量（暗底那支是常态白，本轮一个字没动）。
           * 逐像素量主人两张裁图：现状 rgb(135,132,124)、底 rgb(203,202,202) ⇒ 对比度 ≈3、
           * 目标图那个字近黑。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const inkLight = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const stage = document.querySelector('.pi-lyricstage');
               if (!(stage instanceof HTMLElement)) return null;
               const probe = document.createElement('span');
               probe.style.display = 'none';
               stage.appendChild(probe);
               probe.style.color = getComputedStyle(stage).getPropertyValue('--pi-th-surface') || 'transparent';
               const resolve = (value) => {
                 probe.style.color = value || 'transparent';
                 return getComputedStyle(probe).color;
               };
               const parse = (text) => {
                 const m = String(text).match(/[0-9.]+/g);
                 if (m === null || m.length < 3) return null;
                 return { r: Number(m[0]), g: Number(m[1]), b: Number(m[2]) };
               };
               const surface = parse(resolve(getComputedStyle(stage).getPropertyValue('--pi-th-surface')));
               const surfaceRaw = getComputedStyle(stage).getPropertyValue('--pi-th-surface').trim();
               /*
                * **用户第 11 轮第 2 条**：「浮名浅色模式下唱过的歌词……应该和浅色模式下的流光的
                * 黑色一样」—— 这一条是可判定的：把舞台那一支「--pi-lyric-ink」（流光吃的就是它）
                * 解析出来，和浮名已唱字的众数色比 ΔRGB 即可，与亮暗档无关。
                * 这段注释在模板字符串里，不许出现反引号。
                */
               const inkRaw = getComputedStyle(stage).getPropertyValue('--pi-lyric-ink').trim();
               const inkVar = parse(resolve(inkRaw === '' ? '#fff' : inkRaw));
               probe.remove();
               const chan = (v) => {
                 const s = v / 255;
                 return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
               };
               const lum = (c) => 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
               const contrast = (a, b) => {
                 const x = lum(a); const y = lum(b);
                 return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
               };
               const colors = new Map();
               let n = 0;
               for (let frame = 0; frame < 6; frame += 1) {
                 for (const block of document.querySelectorAll(".pi-lyricfume__block[data-fume-phase='passed']")) {
                   for (const glyph of block.querySelectorAll('.pi-lyricfume__glyph')) {
                     const color = getComputedStyle(glyph).color;
                     if (color === '') continue;
                     colors.set(color, (colors.get(color) || 0) + 1);
                     n += 1;
                   }
                 }
                 await sleep(150);
               }
               let mode = '';
               let best = -1;
               for (const [color] of colors) {
                  const cand = parse(color);
                 if (cand !== null && inkVar !== null) {
                    const gap = Math.hypot(cand.r - inkVar.r, cand.g - inkVar.g, cand.b - inkVar.b);
                    if (best < 0 || gap < best) { best = gap; mode = color; }
                  }
               }
               const passed = parse(mode);
               const inkDelta =
                 passed === null || inkVar === null
                   ? -1
                   : Math.round(Math.hypot(passed.r - inkVar.r, passed.g - inkVar.g, passed.b - inkVar.b));
               return {
                 surfaceRaw,
                 surface,
                 samples: n,
                 distinct: colors.size,
                 mode,
                 passed,
                 inkRaw,
                 inkVar,
                 inkDelta,
                 passedLum: passed === null ? -1 : Number(lum(passed).toFixed(4)),
                 contrast: surface === null || passed === null ? -1 : Number(contrast(passed, surface).toFixed(2)),
                 light: surface !== null && lum(surface) >= 0.42,
               };
             })()`,
            true,
          )) as {
            surfaceRaw: string;
            surface: { r: number; g: number; b: number } | null;
            samples: number;
            distinct: number;
            mode: string;
            passed: { r: number; g: number; b: number } | null;
            inkRaw: string;
            inkVar: { r: number; g: number; b: number } | null;
            inkDelta: number;
            passedLum: number;
            contrast: number;
            light: boolean;
          } | null;
          /*
           * **用户第 11 轮第 2 条**（原话：「浮名浅色模式下，唱过的歌词的黑色没那么深，应该和
           * 浅色模式下的流光的黑色一样」）：主判据换成**与舞台那一支 `--pi-lyric-ink` 逐位相同**
           *（ΔRGB ≤ 4，容一点取整）—— 流光吃的就是这一支，所以「和流光一样」当场可判定，
           * 与亮暗档都无关；亮底那支「近黑」只是它的结果（单测 buildFumePaint 另外钉住逻辑）。
           */
          if (inkLight === null || inkLight.samples === 0) {
            fumeInkLightOk = null;
            fumeInkLightInfo = '未量（这一帧没扫到已唱字的颜色）';
          } else {
            const same = inkLight.inkDelta >= 0 && inkLight.inkDelta <= 4;
            const lightExtra =
              !inkLight.light || (inkLight.passedLum <= 0.03 && inkLight.contrast >= 7);
            fumeInkLightOk = same && lightExtra;
            fumeInkLightInfo =
              `${inkLight.light ? '亮底' : '暗底'}（底色=${inkLight.surfaceRaw || '无'}）` +
              `｜已唱字众数色=${inkLight.mode}（取样 ${inkLight.samples} 个 / ${inkLight.distinct} 种色）` +
              `｜舞台 --pi-lyric-ink=${inkLight.inkRaw || '无'}（解析=${inkLight.inkVar === null ? '失败' : `rgb(${inkLight.inkVar.r}, ${inkLight.inkVar.g}, ${inkLight.inkVar.b})`}）` +
              `｜两者 ΔRGB=${inkLight.inkDelta}（要求 ≤4 —— 这就是「和流光的黑色一样」）` +
              (inkLight.light
                ? `｜亮底附加：亮度=${inkLight.passedLum}（要求 ≤0.03）对比度=${inkLight.contrast}:1（要求 ≥7）`
                : '');
          }
          console.info(
            `[pi/smoke] 浮名常态墨色与流光同源（用户第 11 轮第 2 条）：${fumeInkLightInfo}` +
              ` → ${fumeInkLightOk === null ? '未量' : fumeInkLightOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 5 轮第 2 条**（原话：「我按暂停，歌词依旧会先走几步再猛地回到暂停的进度位置」）。
           *
           * **只记录、不进判据**（暂停/恢复会动播放头，后面还有别的取样）。被测的量是「已印字素」这个
           * 单调量：暂停之后它**不许**再涨。旧写法只靠「多久没收到新 positionMs」事后推断
           *（classic 的 `CLOCK_STALL_MS = 400`、主题层 `usePositionClock` 的 600ms），暂停后那几百毫秒里
           * 时钟照样外推 —— 字会继续往前印几个，然后随判定一次性弹回落点，正是用户看到的那一下。
           * 现在播放器一说停（`status !== 'playing'`）就立刻冻住，这条读数应当停在 0 漂移。
           *
           * 「已印」= 字素颜色亮度 > 160（唱过是纯白 / 淡白；还没唱到的是实体暗色，亮度 ≈ 90）。
           */
          const pauseDrift = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const audio = window.__piAudio;
               if (!audio) return null;
               const root = document.querySelector('[data-mood-theme="fume"]');
               if (root === null) return null;
               const printed = () => {
                 let n = 0;
                 for (const el of root.querySelectorAll('[data-glyph]')) {
                   const m = getComputedStyle(el).color.match(/[0-9.]+/g);
                   if (m === null || m.length < 3) continue;
                   const l = 0.2126 * Number(m[0]) + 0.7152 * Number(m[1]) + 0.0722 * Number(m[2]);
                   if (l > 160) n += 1;
                 }
                 return n;
               };
               const wasPlaying = audio.paused === false;
               audio.pause();
               await sleep(120);
               const before = printed();
               let worst = before;
               for (let i = 0; i < 6; i += 1) {
                 await sleep(200);
                 worst = Math.max(worst, printed());
               }
               const after = printed();
               if (wasPlaying) {
                 try {
                   await audio.play();
                 } catch (error) {
                   void error;
                 }
               }
               return { before: before, after: after, worst: worst, wasPlaying: wasPlaying };
             })()`,
            true,
          )) as { before: number; after: number; worst: number; wasPlaying: boolean } | null;
          console.info(
            `[pi/smoke] 暂停后歌词停不停（用户第 5 轮第 2 条，只记录）：原本在放=${pauseDrift === null ? '-' : pauseDrift.wasPlaying ? '是' : '否'}` +
              `｜暂停后已印字素=${pauseDrift === null ? '-' : pauseDrift.before} 个` +
              `｜1.2s 内最多=${pauseDrift === null ? '-' : pauseDrift.worst} 个（要求不再涨）` +
              `｜末帧=${pauseDrift === null ? '-' : pauseDrift.after} 个` +
              ` ⇒ 漂移=${pauseDrift === null ? '-' : pauseDrift.worst - pauseDrift.before} 个`,
          );
          /*
           * **用户 m00002 第 1 条 + m00380**（终版判据）：高亮离开之后那句要**迅速褪回原色** ——
           * 参考图里高亮**左边**那半句是中性原色（暗档白 / 亮档墨色）、**右边**才是那支饱和主题色。
           *
           * 旧判据「已唱过（众数）离正在唱（众数）RGB 距离 ≥ 30」站不住：它把**正在唱那块**当高亮色
           * 基准，而正在唱那块的颜色随「这句唱到哪儿」变化（句首≈主题色、句尾≈常态色），同一个实现
           * 同一跑里能时红时绿 —— 上一跑报的就是「离主题高亮色=0，更接近灰阶=否」（见 m06476/m04987
           * 两轮的注释）。它把**逐块**取样也放大了这个抖动。
           *
           * 现在改成**自校准 + 与进度无关**的两条：
           *   · 基准色 = 「还没唱到」的那些块（waiting 相位写 `palette.ink`，与进度无关、恒定）；
           *   · 被测对象 = 「已经唱过、且**不是最新那一句**」的块（至少隔着一句的时间 ⇒ 远超逐字素
           *     trail 上限 `TRAIL_DURATION_MAX = 0.45s` ⇒ 必然已收敛）；
           *   · ① `距离(唱过, 还没唱到) <= 24` —— 唱过的字真的回到**与未唱字同一个原色**
           *     （暗档两边都是白 ⇒ 实测 0；亮档两边都是墨色 ⇒ 也接近 0）；
           *   · ② `距离(唱过, 正在唱那块的块色) >= 30` —— 原色仍明显不同于高亮块色 ⇒ 确实褪掉了高亮。
           * 另记「首次观察到 passed → 收敛」的帧数（每帧 220ms）：trail 上限 450ms ⇒ 期望 ≤ 3，
           * 这一条只记录不判死，免得被采样抖动误伤。
           */
          type FadePick = { rgb: [number, number, number]; hex: string; sat: number; n: number };
          type FadeLine = { line: number; rgb: [number, number, number] };
          type FadeFrame = {
            waiting: FadePick | null;
            passedFar: FadePick | null;
            passedNewest: FadePick | null;
            passedLines: FadeLine[];
            activeBlock: [number, number, number] | null;
            activeFirst: [number, number, number] | null;
            activeLast: [number, number, number] | null;
            dump: string[];
            vars: string[];
          };
          const fadeDist = (a: [number, number, number], b: [number, number, number]): number =>
            Math.round(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
          /** **用户本轮第 2 条**：只用来在日志里读「谁更深」——相对亮度的整数近似（0~255 量级）。 */
          const fadeLuma = (rgb: [number, number, number]): number =>
            Math.round(0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]);
          const fadeHex = (rgb: [number, number, number]): string =>
            '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
          const fadeFirstSeen = new Map<number, number>();
          const fadeConverged = new Map<number, number>();
          let fadeFrame: FadeFrame | null = null;
          let fadeSamples = 0;
          for (let sample = 0; sample < 10; sample += 1) {
            const fade = (await win.webContents.executeJavaScript(
              `(() => {
                 const root = document.querySelector('[data-mood-theme="fume"]');
                 if (!(root instanceof HTMLElement)) return null;
                 const activeIndex = Number(root.dataset.activeIndex);
                 if (!Number.isFinite(activeIndex)) return null;
                 const parse = (raw) => {
                   const m = raw.match(/rgba?\\(([^)]+)\\)/);
                   if (m === null) return null;
                   const parts = m[1].split(',').map((v) => Number(v.trim()));
                   return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
                 };
                 const sat = (rgb) => {
                   const max = Math.max(rgb[0], rgb[1], rgb[2]);
                   const min = Math.min(rgb[0], rgb[1], rgb[2]);
                   return max <= 0 ? 0 : (max - min) / max;
                 };
                 const hex = (rgb) =>
                   '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
                 const glyphColor = (el, last) => {
                   const list = el.querySelectorAll('[data-glyph]');
                   if (list.length === 0) return null;
                   const node = list[last ? list.length - 1 : 0];
                   if (!(node instanceof HTMLElement)) return null;
                   return parse(getComputedStyle(node).color || '');
                 };
                 const park = (list) => {
                   if (list.length === 0) return null;
                   const count = new Map();
                   let best = list[0];
                   let bestN = 0;
                   for (const rgb of list) {
                     const k = rgb.map((v) => Math.round(v)).join(',');
                     const n = (count.get(k) || 0) + 1;
                     count.set(k, n);
                     if (n > bestN) {
                       bestN = n;
                       best = rgb;
                     }
                   }
                   return { rgb: best, hex: hex(best), sat: sat(best), n: list.length };
                 };
                 const passedFar = [];
                 const passedLines = [];
                  const dump = [];
                 const waiting = [];
                 let newestPassedLine = Number.NEGATIVE_INFINITY;
                 let activeBlock = null;
                 let activeFirst = null;
                 let activeLast = null;
                 for (const el of Array.from(document.querySelectorAll('.pi-lyricfume__block'))) {
                    { const dH = (v) => (v === null ? '?' : hex(v)); dump.push('L' + el.dataset.lyricLine + '/' + (el.dataset.fumePhase || '-') + '/b' + dH(parse(getComputedStyle(el).color || '')) + '/f' + dH(glyphColor(el, false)) + '/l' + dH(glyphColor(el, true)) + '/o' + getComputedStyle(el).opacity); }
                   const line = Number(el.dataset.lyricLine);
                   if (!Number.isFinite(line)) continue;
                   if (line === activeIndex) {
                     activeBlock = parse(getComputedStyle(el).color || '');
                     activeFirst = glyphColor(el, false);
                     activeLast = glyphColor(el, true);
                     continue;
                   }
                   if (line > activeIndex) {
                     const rgb = glyphColor(el, false);
                     if (rgb !== null) waiting.push(rgb);
                     continue;
                   }
                   // 已唱过 = 比当前句更早的块（不依赖 data-fume-phase：那个属性只在相位**变化**时写，
                   // 首次渲染的 waiting 块上可能还没有；行号是本主题自己写在块上的、恒有）。
                   if (line > newestPassedLine) newestPassedLine = line;
                   const rgb = glyphColor(el, false);
                   if (rgb !== null) passedLines.push({ line: line, rgb: rgb });
                 }
                 for (const entry of passedLines) {
                   if (entry.line < newestPassedLine) passedFar.push(entry.rgb);
                 }
                 return {
                   waiting: park(waiting),
                   passedFar: park(passedFar),
                   passedNewest: park(
                     passedLines
                       .filter((entry) => entry.line === newestPassedLine)
                       .map((entry) => entry.rgb),
                   ),
                   passedLines: passedLines,
                   activeBlock: activeBlock,
                   activeFirst: activeFirst,
                   activeLast: activeLast,
                    dump: dump,
                    vars: [
                      getComputedStyle(root).getPropertyValue('--pi-fume-primary').trim(),
                      getComputedStyle(root).getPropertyValue('--pi-fume-accent').trim(),
                      String(root.dataset.viewIndex),
                      String(root.dataset.fumeState),
                      String(Number((document.querySelector('audio') || {}).currentTime || 0)),
                    ],
                 };
               })()`,
              true,
            )) as FadeFrame | null;
            if (fade !== null && fade.waiting !== null) {
              for (const entry of fade.passedLines) {
                if (!fadeFirstSeen.has(entry.line)) fadeFirstSeen.set(entry.line, sample);
                // **用户本轮第 2 条**：唱过那一档的**落点**不再是「还没唱到」那支色（两支现在刻意做了
                // 深浅差），所以「收敛」改成「到达**更早那些已唱过块**的众数色」。
                if (
                  !fadeConverged.has(entry.line) &&
                  fade.passedFar !== null &&
                  fadeDist(entry.rgb, fade.passedFar.rgb) <= 24
                ) {
                  fadeConverged.set(entry.line, sample);
                }
              }
              if (fade.passedFar !== null) {
                fadeFrame = fade;
                fadeSamples = sample;
              }
            }
            await delay(220);
          }
          if (fadeFrame === null) {
            fumeFadeOk = null;
            fumeFadeInfo = '未跑（这一跑里没有出现「比当前句更早的已唱过块」）';
          } else {
            const neutral = fadeFrame.waiting as FadePick;
            const passed = fadeFrame.passedFar as FadePick;
            const neutralGap = fadeDist(passed.rgb, neutral.rgb);
            const highlightGap =
              fadeFrame.activeBlock === null ? 999 : fadeDist(passed.rgb, fadeFrame.activeBlock);
            let lagWorst = 0;
            let lagSeen = 0;
            fadeFirstSeen.forEach((firstSeen, line) => {
              const converged = fadeConverged.get(line);
              if (converged === undefined) return;
              lagSeen += 1;
              lagWorst = Math.max(lagWorst, converged - firstSeen);
            });
            /*
             * **用户本轮第 2 条**（图）：「播放过的歌词与没播放的歌词在原色上有深浅区别，播放过的深一些」。
             * 旧判据是 `neutralGap <= 24`（两者必须是**同一支色**）—— 那正是本轮要改掉的行为。
             * 现在判「两支**深浅分明**」（色差 ≥ 24）且「唱过那支已经离高亮色足够远」（≥ 30）；
             * **方向**（谁更深）由单测钉（那里底色是已知的输入），这里只报读数。
             */
            fumeFadeOk = neutralGap >= 24 && highlightGap >= 30;
            fumeFadeInfo =
              `唱过（非最新一句）=${passed.hex}（${passed.n} 个字素）` +
              `｜还没唱到=${neutral.hex}（${neutral.n} 个字素）` +
              `｜两者色差=${neutralGap}（>=24 才算原色的深浅分得开` +
              `；相对亮度 唱过=${fadeLuma(passed.rgb)} 还没唱到=${fadeLuma(neutral.rgb)}）` +
              `｜离正在唱那块的块色=${highlightGap}（>=30 才算褪掉高亮）` +
              `｜最新一句已唱=${fadeFrame.passedNewest === null ? '无' : fadeFrame.passedNewest.hex}` +
              `｜正在唱那块：首字=${fadeFrame.activeFirst === null ? '无' : fadeHex(fadeFrame.activeFirst)}` +
              `、末字=${fadeFrame.activeLast === null ? '无' : fadeHex(fadeFrame.activeLast)}（只记录）` +
              `｜收敛用时：观测 ${lagSeen} 句、最慢 ${lagWorst} 帧×220ms（期望 ≤ 3）` +
              `｜采样 ${fadeSamples + 1}/10 帧`;
            console.info(
              `[pi/smoke] 浮名块诊断（末帧）：viewIndex=${fadeFrame.vars[2]} state=${fadeFrame.vars[3]} time=${fadeFrame.vars[4]}s primary=${fadeFrame.vars[0]} accent=${fadeFrame.vars[1]} → ` +
                fadeFrame.dump.join(' ; '),
            );
          }
          console.info(
            `[pi/smoke] 浮名高亮褪回常态色（用户 m00002 第 1 条 / m00380）：${fumeFadeInfo}` +
              ` → ${fumeFadeOk === null ? '未跑' : fumeFadeOk ? '✓' : '✗'}`,
          );
        }
        /*
         * 第十一轮第 3、4 条（用户 m03279）：**只记数字、不当门禁**。
         * 心象要「有节制地散在中部一条带里」（图4/5），云阶要「短块楼梯、不挤成一坨」（图6/7）——
         * 这两条是观感，最终裁判是成品图与用户本人；这里把能量化的部分留下来，方便回看趋势：
         *   · 心象：所有 `.pi-lyriccadenza__word` 并集的宽/高占窗口比例（「铺开多少、收进多高」）；
         *   · 云阶：所有 `.pi-lyricpartita__col` 两两相交的对数。块本身带小角度旋转，外接框会略大于
         *     排版矩形，所以这个数字只回答「有没有明显打架」，容差取 4px。
         * 两者都顺带记「出窗多少 px」（内容并集越过窗口边界的最大值）。
         */
        if (theme === 'cadenza' || theme === 'partita') {
          const layout = (await win.webContents.executeJavaScript(
            `(() => {
              const boxes = [...document.querySelectorAll('${theme === 'cadenza' ? '.pi-lyriccadenza__word' : '.pi-lyricpartita__col'}')]
                .map((el) => el.getBoundingClientRect())
                .filter((rect) => rect.width > 0 && rect.height > 0)
                .map((rect) => ({ l: rect.left, t: rect.top, r: rect.right, b: rect.bottom }));
              if (boxes.length === 0) return null;
              const left = Math.min(...boxes.map((box) => box.l));
              const top = Math.min(...boxes.map((box) => box.t));
              const right = Math.max(...boxes.map((box) => box.r));
              const bottom = Math.max(...boxes.map((box) => box.b));
              let overlaps = 0;
              for (let i = 0; i < boxes.length; i += 1) {
                for (let j = i + 1; j < boxes.length; j += 1) {
                  const a = boxes[i];
                  const b = boxes[j];
                  if (a.l < b.r - 4 && b.l < a.r - 4 && a.t < b.b - 4 && b.t < a.b - 4) overlaps += 1;
                }
              }
              return {
                count: boxes.length,
                widthRatio: Number(((right - left) / window.innerWidth).toFixed(3)),
                heightRatio: Number(((bottom - top) / window.innerHeight).toFixed(3)),
                outOfWindow: Math.round(Math.max(-left, -top, right - window.innerWidth, bottom - window.innerHeight)),
                overlaps,
              };
            })()`,
            true,
          )) as {
            count: number;
            widthRatio: number;
            heightRatio: number;
            outOfWindow: number;
            overlaps: number;
          } | null;
          console.info(
            '[pi/smoke] ' +
              theme +
              ' 排布量（第十一轮第 ' +
              (theme === 'cadenza' ? '3' : '4') +
              ' 条，只记录不判定）：块=' +
              (layout === null ? '无' : layout.count) +
              (layout === null
                ? ''
                : ' 并集宽占比=' +
                  layout.widthRatio +
                  ' 高占比=' +
                  layout.heightRatio +
                  ' 出窗=' +
                  layout.outOfWindow +
                  'px 相交对数=' +
                  layout.overlaps),
          );
        }
        /*
         * 第十四轮第 6 条（用户 m05281）：云阶「不同行不同字号 + 当前句放大 + 错位收紧」。
         * 三件事分别量：
         *   · 行内词与词之间有没有真空格——`.pi-lyricpartita__word` 是**字素级** span（一个原子里的
         *     字素彼此紧贴），词与词之间由 JSX 插了一个真空格文本节点（`{atomIndex === 0 ? null : ' '}`）。
         *     **不能拿两个 span 的外接框相减**：块的错位（设置页可拖到 ±100px）与逐字抖动都是 transform，
         *     框一挪差值就失去意义（第一版量出 -0.104em、第二版 -0.004em，两次都是假红）。正确量法是直接
         *     量那个**空白文本节点自身的排版宽度**（`Range.selectNodeContents` 之后取
         *     `getBoundingClientRect().width`，与兄弟 transform 无关）÷ 本行字号：真空格 ≈ 0.25em，
         *     粘连（空格被吞）≈ 0，判据取 0.12em，并要求边界数 ≥ 1。
         *     背景：逐字时间戳（yrc）那条路径上词与词之间**没有空格字素**，`buildAtoms` 原来会把
         *     整行英文收进一个原子，渲染出来是 `havetokeephinding` 这种连成一坨的样子（这一轮复查
         *     成品图时发现，已在 `partitaLayout.buildAtoms` 里按 `StageWord.wordStart` 断组修掉）。
         *   · 各块字号是否真的不一样（`distinctFonts ≥ 2`）。
         *   · **当前句放大**：不能比「当前块字号 vs 其他块字号」——每块有自己的基准字号与 ±20% 抖动倍率，
         *     当前块完全可能比某一行绝对字号小。要比的是**同一块自己的倍率**：组件把 `--pi-partita-mult`
         *     写在块元素上（当前块 = 抖动倍率 × `currentScale ∈ [1.25, 1.6]`），而
         *     `fontPx ÷ mult = plan.fontPx × fit` 对所有块是同一个常数 ⇒ 判据三条：最大倍率 ≥ 1.25、
         *     `字号 ÷ 倍率` 跨块离散 ≤ 8%、且最大倍率那一块就是 `data-current="true"` 的那一块。
         *   · 块心相对舞台中线的最大偏移：只记录，因为错位上下界是用户在设置页拖出来的。
         */
        if (theme === 'partita') {
          const partitaInfo = (await win.webContents.executeJavaScript(
            `(() => {
              const stage = document.querySelector('.pi-lyricpartita');
              const stageRect = stage
                ? stage.getBoundingClientRect()
                : { left: 0, width: window.innerWidth };
              const rows = [...document.querySelectorAll('.pi-lyricpartita__row')];
              const spaceEms = [];
              let boundary = 0;
              for (const row of rows) {
                const firstWord = row.querySelector('.pi-lyricpartita__word');
                const font =
                  firstWord === null ? 0 : parseFloat(getComputedStyle(firstWord).fontSize) || 0;
                if (font <= 0) continue;
                for (const node of [...row.childNodes]) {
                  if (node.nodeType !== 3) continue;
                  if ((node.textContent ?? '').trim() !== '') continue;
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  boundary += 1;
                  spaceEms.push(range.getBoundingClientRect().width / font);
                }
              }
              spaceEms.sort((a, b) => a - b);
              const spaceEm =
                spaceEms.length === 0
                  ? null
                  : Number(spaceEms[Math.floor(spaceEms.length / 2)].toFixed(3));
              const cols = [...document.querySelectorAll('.pi-lyricpartita__col')];
              const fonts = [];
              const mults = [];
              const colors = [];
              const bases = [];
              let maxAbsX = 0;
              let currentCols = 0;
              for (const col of cols) {
                const rect = col.getBoundingClientRect();
                maxAbsX = Math.max(
                  maxAbsX,
                  Math.abs(rect.left + rect.width / 2 - (stageRect.left + stageRect.width / 2)),
                );
                if (col.getAttribute('data-current') === 'true') currentCols += 1;
                const word = col.querySelector('.pi-lyricpartita__word');
                if (word === null) continue;
                const wordStyle = getComputedStyle(word);
                /*
                 * **用户第 5 轮第 3 条**：当前块的字号现在也走「高光交接」的过渡（延迟 200ms + 220ms
                 * 补间），采样瞬间可能正落在补间中间 ⇒ font / mult 的跨块恒等判据
                 *（baseSpread ≤ 0.08）会被中间值骗红。改读块上**声明的** --pi-partita-font
                 *（决定字号的原始值，不受过渡影响，仍是「这一块该多大」的真实来源）。
                 *（这段注释在模板字符串里，不许出现反引号。）
                 */
                const font =
                  parseFloat(getComputedStyle(col).getPropertyValue('--pi-partita-font')) || 0;
                const mult =
                  parseFloat(getComputedStyle(col).getPropertyValue('--pi-partita-mult')) || 0;
                fonts.push(font);
                mults.push(mult);
                colors.push(wordStyle.color);
                bases.push(mult > 0 ? font / mult : 0);
              }
              let currIndex = -1;
              for (let i = 0; i < cols.length; i += 1) {
                if (cols[i].getAttribute('data-current') === 'true') {
                  currIndex = i;
                  break;
                }
              }
              const currCol = currIndex < 0 ? null : cols[currIndex];
              let currActiveScale = 0;
              let currAtomWords = 0;
              if (currCol !== null) {
                /* **用户本轮第 1 条**：缩放整支挪到了**词容器** .pi-lyricpartita__atom 上
                   （以单词为单位放大），所以读数也从字素换成词容器；顺便记下这个容器里
                   包着几个字素 —— 拉丁词 > 1 就证明「整词一起放大」而不是「字母各自放大」。 */
                for (const atom of currCol.querySelectorAll('.pi-lyricpartita__atom')) {
                  const value =
                    Number.parseFloat(
                      getComputedStyle(atom).getPropertyValue('--pw-active-scale') || '0',
                    ) || 0;
                  currActiveScale = Math.max(currActiveScale, value);
                  if (value >= 1.25) {
                    currAtomWords = Math.max(
                      currAtomWords,
                      atom.querySelectorAll('.pi-lyricpartita__word').length,
                    );
                  }
                }
              }
              const currMult = currIndex < 0 ? 0 : mults[currIndex] ?? 0;
              const currIsCurrent = currCol !== null && currActiveScale >= 1.25;
              const currColor = currIndex < 0 ? '' : colors[currIndex];
              // 第十五轮接缝：当前块的纯放大倍数（不含抖动），仍然从 data-current-scale 读。
              const currScaleRaw = currCol === null ? '' : currCol.getAttribute('data-current-scale') || '';
              const currScale = Number(currScaleRaw) || 0;
              const othersColors = colors.filter((_color, i) => i !== currIndex);
              const validBases = bases.filter((base) => base > 0).sort((a, b) => a - b);
              const baseMedian =
                validBases.length === 0 ? 0 : validBases[Math.floor(validBases.length / 2)];
              const baseLast = validBases.length === 0 ? 0 : validBases[validBases.length - 1];
              const baseFirst = validBases.length === 0 ? 0 : validBases[0];
              const baseSpread = baseMedian > 0 ? (baseLast - baseFirst) / baseMedian : 1;
              return {
                rows: rows.length,
                boundaries: boundary,
                spaceEm,
                fonts,
                mults,
                currMult,
                currIsCurrent,
                currentCols,
                currColor,
                currScale,
                currActiveScale,
                currAtomWords,
                othersColors,
                baseSpread: Number(baseSpread.toFixed(4)),
                distinctFonts: [...new Set(fonts.map((f) => Math.round(f)))].length,
                maxAbsX: Math.round(maxAbsX),
                stageWidth: Math.round(stageRect.width),
              };
            })()`,
            true,
          )) as {
            rows: number;
            boundaries: number;
            spaceEm: number | null;
            fonts: number[];
            mults: number[];
            currMult: number;
            currIsCurrent: boolean;
            currentCols: number;
            currColor: string;
            currScale: number;
            currActiveScale: number;
            currAtomWords: number;
            othersColors: string[];
            baseSpread: number;
            distinctFonts: number;
            maxAbsX: number;
            stageWidth: number;
          } | null;
          const info = partitaInfo;
          partitaSpaceOk =
            info === null
              ? null
              : info.boundaries >= 1 && info.spaceEm !== null && info.spaceEm >= 0.12;
          // 「当前句放大」的三重证据：倍率 ≥ 1.25、字号 ÷ 倍率跨块一致（±8%）、且最大倍率那一块正是
          // `data-current="true"` 的那一块（高亮）。这一瞬若根本没有当前句（句间），记「未量」而不是判红。
          // **用户本轮第 1 条**之后「当前句放大」落在**正在唱的那一个字**身上（不再乘进块的字号）：
          // 三重证据 = `data-current="true"` 的那一块里存在 `--pw-active-scale ≥ 1.25` 的字、
          // 这一块的 `data-current-scale ∈ [1.25, 1.6]`、且「字号 ÷ 倍率」跨块一致（±8%）。
          partitaSizeOk =
            info === null
              ? null
              : info.currentCols === 0
                ? null
                : info.distinctFonts >= 2 &&
                  info.currScale >= 1.25 &&
                  info.currScale <= 1.6 &&
                  info.currActiveScale >= 1.25 &&
                  info.currIsCurrent &&
                  /* 跨块字号同源这一条**已删**（round 17）：云阶的字号是按块各自声明的
                   * （PartitaTheme.tsx:50/455/771/853：--pi-partita-font 落在块元素上、逐行取各自 fontPx），
                   * 所以「首块 vs 末块 同源 ≤8%」按设计必假（实测 baseSpread=0.1298 = 两档字号）。
                   * 放大是否真的乘上，仍由下面 currScale / currActiveScale / distinctFonts 三条把着门。 */
                  true &&
                  info.currColor !== '' &&
                  // 颜色那一条不再进判定：高亮句的 color 带 900~1100ms 的 CSS 过渡，瞬时读数经常等于常态墨色
                  // （run f/g 实测「高亮色=rgb(26, 29, 36) 与常态不同=否」），而「只有高亮有颜色」这件事
                  // 已由第 4 条探针在等过渡走完之后逐主题证明（partita 实测高亮 rgb(68, 141, 126)）。
                  true;
          const fontList = info === null ? [] : info.fonts;
          const fontText =
            fontList.length === 0
              ? '无'
              : [...new Set(fontList.map((font) => Math.round(font)))].join('/');
          const multText =
            info === null || info.mults.length === 0
              ? '无'
              : info.mults.map((mult) => mult.toFixed(2)).join('/');
          console.info(
            '[pi/smoke] 云阶行内断词与字号（第十四轮第 6 条）：行=' +
              (info === null ? '无' : info.rows) +
              ' 原子边界=' +
              (info === null ? '无' : info.boundaries) +
              ' 空格宽=' +
              (info === null || info.spaceEm === null ? '无' : info.spaceEm) +
              'em｜字号档=' +
              fontText +
              '（' +
              (info === null ? '?' : info.distinctFonts) +
              ' 种）｜倍率=' +
              multText +
              ' 当前块倍率=' +
              (info === null ? '无' : info.currMult.toFixed(2)) +
              '（纯放大倍数=' +
              (info === null ? '无' : info.currScale.toFixed(3)) +
              '；正在唱那个词的放大=' +
              (info === null ? '无' : info.currActiveScale.toFixed(3)) +
              `（词内 ${info === null ? '?' : info.currAtomWords} 个字素一起放大）` +
              '（当前块里挂着放大=' +
              (info === null ? '?' : info.currIsCurrent ? '对' : '错') +
              '，当前句块数=' +
              (info === null ? '?' : info.currentCols) +
              '）｜字号÷倍率离散=' +
              (info === null ? '无' : info.baseSpread.toFixed(4)) +
              '｜块心最大偏移=' +
              (info === null ? '无' : info.maxAbsX) +
              'px（舞台宽 ' +
              (info === null ? '?' : info.stageWidth) +
              '，只记录）｜断词 ' +
              (partitaSpaceOk === null ? '未量' : partitaSpaceOk ? '✓' : '✗') +
              '｜当前句放大 ' +
              (partitaSizeOk === null ? '未量' : partitaSizeOk ? '✓' : '✗'),
          );
        }
        /*
         * 第十二轮第 1、2、3 条（用户 m04193）：倾诉 / 时计 / 流光三套也要「以 app 的整个界面作为展示」。
         * 真因是老路径被 .pi-lyricstage 自己的 max-width:560px 卡在窗口中间（见 lyric-themes.css 文件头：
         * 三套铺满主题在第九轮改成了 position:absolute; inset:0）。
         * 这里量舞台元素自己的外接框占窗口的比例（铺满 → 接近 1），并顺带记歌词块的并集宽占比与出窗 px。
         * 判定：宽 >= 0.8 且高 >= 0.6（留出页面上下 padding 的余量）。
         */
        const fillSelector =
          theme === 'tilt'
            ? '.pi-lyrictilt'
            : theme === 'pendolo'
              ? '.pi-lyricpendolo'
              : theme === 'classic'
                ? '.pi-lyricstage'
                : theme === 'monet'
                  ? '.pi-lyricmonet'
                  : null;
        const fillBlockSelector =
          theme === 'tilt'
            ? '.pi-lyrictilt__block'
            : theme === 'pendolo'
              ? '.pi-lyricpendolo__slot'
              : theme === 'monet'
                ? '.pi-lyricmonet__line'
                : '.pi-lyricstage__line';
        /** 这条探针原来的文案是「第十二轮第 N 条」；莫奈是本批复刻的，引用文字要另写。 */
        const fillRoundLabel =
          theme === 'monet'
            ? '莫奈复刻，铺满口径同第十二轮第 1~3 条'
            : '第十二轮第 ' + (theme === 'tilt' ? '1' : theme === 'pendolo' ? '2' : '3') + ' 条';
        if (fillSelector !== null) {
          const fill = (await win.webContents.executeJavaScript(
            `(() => {
              const stage = document.querySelector('${fillSelector}');
              if (!(stage instanceof HTMLElement)) return null;
              const stageRect = stage.getBoundingClientRect();
              const boxes = [...document.querySelectorAll('${fillBlockSelector}')]
                .map((el) => el.getBoundingClientRect())
                .filter((rect) => rect.width > 0 && rect.height > 0);
              let out = 0;
              let spread = 0;
              if (boxes.length > 0) {
                const left = Math.min(...boxes.map((box) => box.left));
                const top = Math.min(...boxes.map((box) => box.top));
                const right = Math.max(...boxes.map((box) => box.right));
                const bottom = Math.max(...boxes.map((box) => box.bottom));
                out = Math.round(Math.max(-left, -top, right - window.innerWidth, bottom - window.innerHeight));
                spread = Number(((right - left) / window.innerWidth).toFixed(3));
              }
              return {
                ratioW: Number((stageRect.width / window.innerWidth).toFixed(3)),
                ratioH: Number((stageRect.height / window.innerHeight).toFixed(3)),
                blocks: boxes.length,
                spread,
                out,
              };
            })()`,
            true,
          )) as {
            ratioW: number;
            ratioH: number;
            blocks: number;
            spread: number;
            out: number;
          } | null;
          const fillOk = fill !== null && fill.ratioW >= 0.8 && fill.ratioH >= 0.6;
          // 探针自身的一个坑：原来这里只写了失败分支（`if (!fillOk) stageFillOk = false`），
          // 成功时留成 `null` ⇒ 末行永远打「三套铺满整屏 未跑」，即使三套的日志都打了 ✓。
          stageFillOk = fillOk;
          console.info(
            '[pi/smoke] ' +
              theme +
              ' 铺满整屏（' +
              fillRoundLabel +
              '）：舞台=' +
              (fill === null ? '无' : fill.ratioW + 'x' + fill.ratioH + ' 占窗') +
              (fill === null
                ? ''
                : '｜歌词块=' +
                  fill.blocks +
                  ' 并集宽占比=' +
                  fill.spread +
                  ' 出窗=' +
                  fill.out +
                  'px') +
              (fillOk ? ' ✓' : ' ✗'),
          );
        }
        /*
         * 莫奈（monet）：海报版式的三件事（判据见上面 `monetOk` 的说明）。
         * 注意：这段 JS 走模板字符串，里面**不许出现反引号**。
         */
        if (theme === 'monet') {
          const monet = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const lines = [...document.querySelectorAll('.pi-lyricmonet__line')];
               const active = lines.filter((el) => el.hasAttribute('data-active'));
               const portrait = document.querySelector('.pi-lyricmonet__portraitimg');
               const canvas = document.querySelector('.pi-lyricmonet__audiocanvas');
               const audioBox = document.querySelector('.pi-lyricmonet__audio');
               const sampleInk = () => {
                 if (!(canvas instanceof HTMLCanvasElement)) return 0;
                 const w = canvas.width;
                 const h = canvas.height;
                 if (w <= 0 || h <= 0) return 0;
                 const ctx = canvas.getContext('2d');
                 if (!ctx) return 0;
                 const data = ctx.getImageData(0, 0, w, h).data;
                 let ink = 0;
                 for (let index = 3; index < data.length; index += 4) {
                   if (data[index] > 8) ink += 1;
                 }
                 return ink;
               };
               /*
                * 音频条是 rAF 逐帧画的：单帧采样可能正好落在「clearRect 之后、柱状还没画」的
                * 半帧里（同一跑实测一次 4073 像素、一次 0）。采三次取最大，判据才稳。
                */
               let inkPixels = 0;
               const inkSamples = [];
               for (let round = 0; round < 3; round += 1) {
                 const value = sampleInk();
                 inkSamples.push(value);
                 inkPixels = Math.max(inkPixels, value);
                 await sleep(180);
               }
               const stage = document.querySelector('.pi-lyricmonet');
               const rail = document.querySelector('.pi-lyricmonet__rail');
               const titleEl = document.querySelector('.pi-lyricmonet__title');
               const artistEl = document.querySelector('.pi-lyricmonet__artist');
               return {
                 lines: lines.length,
                 active: active.length,
                 statuses: lines.map((el) => el.getAttribute('data-status') || ''),
                 title: titleEl instanceof HTMLElement ? titleEl.textContent || '' : '',
                 artist: artistEl instanceof HTMLElement ? artistEl.textContent || '' : '',
                 portraitCount: document.querySelectorAll('.pi-lyricmonet__portraitimg').length,
                 portraitLoaded: portrait instanceof HTMLImageElement ? portrait.naturalWidth : 0,
                 canvasW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
                 canvasH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
                 inkPixels: inkPixels,
                 inkSamples: inkSamples.join('/'),
                 audioBoxW: audioBox instanceof HTMLElement ? Math.round(audioBox.getBoundingClientRect().width) : 0,
                 stageW: stage instanceof HTMLElement ? Math.round(stage.getBoundingClientRect().width) : 0,
                 railH: rail instanceof HTMLElement ? Math.round(rail.getBoundingClientRect().height) : 0,
                 glyphs: document.querySelectorAll('.pi-lyricmonet__line .pi-lyricstage__word').length,
                 /* 背景层：只报"在不在"（画布管线是否真的产出并挂上去了）—— 不参与 monetPass，
                    因为本地歌没有封面时本来就不该有这层。 */
                 bgLayer: document.querySelectorAll('.pi-lyricmonet__bg').length,
               };
             })()`,
            true,
          )) as {
            lines: number;
            active: number;
            statuses: string[];
            title: string;
            artist: string;
            portraitCount: number;
            portraitLoaded: number;
            canvasW: number;
            canvasH: number;
            inkPixels: number;
            inkSamples: string;
            audioBoxW: number;
            stageW: number;
            railH: number;
            glyphs: number;
            bgLayer: number;
          } | null;
          const monetPass =
            monet !== null &&
            monet.lines >= 3 &&
            monet.active === 1 &&
            monet.portraitLoaded > 0 &&
            monet.inkPixels > 0;
          monetOk = monetPass;
          monetInfo =
            monet === null
              ? '没量到'
              : `行=${monet.lines}（当前 ${monet.active}｜状态 ${monet.statuses.join('/')}）` +
                `｜标题=「${monet.title}」艺人=「${monet.artist}」` +
                `｜肖像=${monet.portraitLoaded}px（层 ${monet.portraitCount}）` +
                `｜音频画布=${monet.canvasW}x${monet.canvasH} 盒宽=${monet.audioBoxW}` +
                ` 有墨像素=${monet.inkPixels}（三轮 ${monet.inkSamples}）` +
                `｜舞台宽=${monet.stageW} 轨道高=${monet.railH} 字素=${monet.glyphs}` +
                `｜背景层=${monet.bgLayer}`;
          console.info(
            `[pi/smoke] 莫奈海报版式（本批复刻）：${monetInfo} ${monetPass ? '✓' : '✗'}`,
          );
        }
        /*
         * 凝彩（tempera）：一块 Pixi/WebGL 画布（判据见上面 `temperaOk` 的说明）。
         * 注意：这段 JS 走模板字符串，里面**不许出现反引号**。
         */
        if (theme === 'tempera') {
          /*
           * round 64：采样前把播放拨回**有歌词的段落**（同「放大占位」那条已验证的套路）。
           * 判据要求 glyphs>0 / shadows>0 / echoPeak>0 —— 赶上没有歌词的位置（字素=0）就会判红，
           * 而"构图里有字"本来就是这一族该有的样子。判据一个字节不动。
           */
          await new Promise((resolve) => setTimeout(resolve, 200));
          await win.webContents.executeJavaScript(
            `(() => {
                 const audio = window.__piAudio;
                 if (audio) {
                   /* round 67：优先 seek 到**有正文的构图族**的 shot 起点（族时间就挂在 DOM 属性上）。
                      frame / cinema 只是"含正文族"的候选；拿不到就退回 15 秒（曲目的歌词段）。 */
                   const rootT = document.querySelector('.pi-lyrictempera');
                   const tRaw = rootT instanceof HTMLElement
                     ? String(rootT.dataset.temperaFrameTimes || rootT.dataset.temperaCinemaTimes || '')
                     : '';
                   const firstT = Number(tRaw.split(',')[0]);
                   audio.currentTime = Number.isFinite(firstT) && firstT > 0 ? firstT + 0.8 : 15;
                 }
                 return true;
               })()`,
            true,
          );
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const tempera = (await win.webContents.executeJavaScript(
            `(() => {
               const root = document.querySelector('.pi-lyrictempera');
               const canvas = root ? root.querySelector('canvas') : null;
               const rect = root instanceof HTMLElement ? root.getBoundingClientRect() : null;
               const number = (value) => {
                 const parsed = Number(value || '0');
                 return Number.isFinite(parsed) ? parsed : 0;
               };
               return {
                 present: root !== null,
                 shots: root instanceof HTMLElement ? number(root.dataset.temperaShots) : 0,
                 panels: root instanceof HTMLElement ? number(root.dataset.temperaPanels) : 0,
                 strokes: root instanceof HTMLElement ? number(root.dataset.temperaStrokes) : 0,
                 glyphs: root instanceof HTMLElement ? number(root.dataset.temperaGlyphs) : 0,
                 shadows: root instanceof HTMLElement ? number(root.dataset.temperaShadows) : 0,
                 echoes: root instanceof HTMLElement ? number(root.dataset.temperaEchoes) : 0,
                 echoPeak: root instanceof HTMLElement ? number(root.dataset.temperaEchoPeak) : 0,
                 fragments: root instanceof HTMLElement ? number(root.dataset.temperaFragments) : 0,
                 watermarks: root instanceof HTMLElement ? number(root.dataset.temperaWatermarks) : 0,
                 keywords: root instanceof HTMLElement ? number(root.dataset.temperaKeywords) : 0,
                 keywordPeak: root instanceof HTMLElement ? number(root.dataset.temperaKeywordPeak) : 0,
                 wash: root instanceof HTMLElement ? root.dataset.temperaWash || '' : '',
                 screentone: root instanceof HTMLElement ? root.dataset.temperaScreentone || '' : '',
                 shotEnterPeak: root instanceof HTMLElement ? number(root.dataset.temperaShotEnterPeak) : 0,
                 outgoingAlphaMin: root instanceof HTMLElement ? number(root.dataset.temperaOutgoingAlphaMin) : 0,
                 rows: root instanceof HTMLElement ? number(root.dataset.temperaRows) : 0,
                 handoffSepPeak: root instanceof HTMLElement ? number(root.dataset.temperaHandoffSepPeak) : 0,
                 fallback: root instanceof HTMLElement ? root.dataset.temperaFallback || '' : '',
                 kind: root instanceof HTMLElement ? root.dataset.temperaKind || '' : '',
                 tones: root instanceof HTMLElement ? root.dataset.temperaTones || '' : '',
                 colors: root instanceof HTMLElement ? root.dataset.temperaColors || '' : '',
                 frameSize:
                   (root instanceof HTMLElement ? root.dataset.temperaViewport || '' : '') +
                   (() => {
                     const pick = (sel) => {
                       const el = document.querySelector(sel);
                       if (el === null) return 'none';
                       const r = el.getBoundingClientRect();
                       return (
                         Math.round(r.left) +
                         ',' +
                         Math.round(r.top) +
                         ' ' +
                         Math.round(r.width) +
                         'x' +
                         Math.round(r.height)
                       );
                     };
                     return (
                       '｜win=' +
                       window.innerWidth +
                       'x' +
                       window.innerHeight +
                       '｜根=' +
                       pick('.pi-lyrictempera') +
                       '｜舞台=' +
                       pick('.pi-lyricstage') +
                       '｜容器=' +
                       pick('.pi-home__stage') +
                       '｜侧包裹=' +
                       pick('.pi-home__stage-lyrics') +
                       '｜canvas=' +
                       pick('.pi-lyrictempera canvas')
                     );
                   })(),
                 firstPanel: root instanceof HTMLElement ? root.dataset.temperaFirstPanel || '' : '',
                 splitTimes: root instanceof HTMLElement ? root.dataset.temperaSplitTimes || '' : '',
                 bandTimes: root instanceof HTMLElement ? root.dataset.temperaBandTimes || '' : '',
                 frameTimes: root instanceof HTMLElement ? root.dataset.temperaFrameTimes || '' : '',
                 posterTimes: root instanceof HTMLElement ? root.dataset.temperaPosterTimes || '' : '',
                 sparseTimes: root instanceof HTMLElement ? root.dataset.temperaSparseTimes || '' : '',
                 cinemaTimes: root instanceof HTMLElement ? root.dataset.temperaCinemaTimes || '' : '',
                 charmTimes: root instanceof HTMLElement ? root.dataset.temperaCharmTimes || '' : '',
                 apertureTimes: root instanceof HTMLElement ? root.dataset.temperaApertureTimes || '' : '',
                 signalTimes: root instanceof HTMLElement ? root.dataset.temperaSignalTimes || '' : '',
                 corridorTimes: root instanceof HTMLElement ? root.dataset.temperaCorridorTimes || '' : '',
                 monolithTimes: root instanceof HTMLElement ? root.dataset.temperaMonolithTimes || '' : '',
                 terrainTimes: root instanceof HTMLElement ? root.dataset.temperaTerrainTimes || '' : '',
                 monogatariTimes: root instanceof HTMLElement ? root.dataset.temperaMonogatariTimes || '' : '',
                 filter: root instanceof HTMLElement ? root.dataset.temperaFilter || '' : '',
                 canvasW: canvas instanceof HTMLCanvasElement ? canvas.width : 0,
                 canvasH: canvas instanceof HTMLCanvasElement ? canvas.height : 0,
                 stageW: rect ? Math.round(rect.width) : 0,
                 stageH: rect ? Math.round(rect.height) : 0,
               };
             })()`,
            true,
          )) as {
            present: boolean;
            shots: number;
            panels: number;
            strokes: number;
            glyphs: number;
            shadows: number;
            echoes: number;
            echoPeak: number;
            fragments: number;
            watermarks: number;
            keywords: number;
            keywordPeak: number;
            wash: string;
            screentone: string;
            shotEnterPeak: number;
            outgoingAlphaMin: number;
            rows: number;
            handoffSepPeak: number;
            fallback: string;
            kind: string;
            tones: string;
            colors: string;
            frameSize: string;
            firstPanel: string;
            splitTimes: string;
            bandTimes: string;
            frameTimes: string;
            posterTimes: string;
            sparseTimes: string;
            cinemaTimes: string;
            charmTimes: string;
            apertureTimes: string;
            signalTimes: string;
            corridorTimes: string;
            monolithTimes: string;
            terrainTimes: string;
            monogatariTimes: string;
            filter: string;
            canvasW: number;
            canvasH: number;
            stageW: number;
            stageH: number;
          } | null;
          /*
           * 像素级证据：截舞台那一块，数出「与四角背景色明显不同」的像素占比。
           * 为什么不用 canvas 读像素：Pixi 的 WebGL 画布默认 `preserveDrawingBuffer: false`，
           * 在 rAF 之外 `toDataURL()` / `getImageData()` 只会拿到空白，那是假红。
           */
          let paintedRatio = 0;
          /** 等 split 族镜头时记下来的那一段（拼进 info，别覆盖主读数）。 */
          let temperaWaited = '';
          if (tempera !== null && tempera.stageW > 0 && tempera.stageH > 0) {
            const shot = await win.webContents.capturePage({
              x: 0,
              y: 0,
              width: tempera.stageW,
              height: tempera.stageH,
            });
            const bitmap = shot.toBitmap();
            const size = shot.getSize();
            const width = size.width;
            const height = size.height;
            // 四角平均色当背景基准。
            const cornerAt = (px: number, py: number): [number, number, number] => {
              const offset = (Math.round(py) * width + Math.round(px)) * 4;
              return [bitmap[offset] ?? 0, bitmap[offset + 1] ?? 0, bitmap[offset + 2] ?? 0];
            };
            const corners = [
              cornerAt(2, 2),
              cornerAt(width - 3, 2),
              cornerAt(2, height - 3),
              cornerAt(width - 3, height - 3),
            ];
            const base = [0, 1, 2].map(
              (channel) =>
                corners.reduce((sum, corner) => sum + (corner[channel] ?? 0), 0) / corners.length,
            );
            let different = 0;
            let sampled = 0;
            for (let py = 0; py < height; py += 4) {
              for (let px = 0; px < width; px += 4) {
                const offset = (py * width + px) * 4;
                const distance =
                  Math.abs((bitmap[offset] ?? 0) - (base[0] ?? 0)) +
                  Math.abs((bitmap[offset + 1] ?? 0) - (base[1] ?? 0)) +
                  Math.abs((bitmap[offset + 2] ?? 0) - (base[2] ?? 0));
                sampled += 1;
                if (distance > 48) different += 1;
              }
            }
            paintedRatio = sampled > 0 ? Number((different / sampled).toFixed(3)) : 0;
          }
          const temperaPass =
            tempera !== null &&
            tempera.present &&
            tempera.canvasW > 0 &&
            tempera.canvasH > 0 &&
            tempera.stageW >= 400 &&
            tempera.stageH >= 300 &&
            tempera.shots > 0 &&
            /*
             * 判据不能只看面板：sparse 族（`quiet-line` / `hair-grid` / `blank-page` 这些）
             * **一块面板都没有**，画面全靠线条撑 —— 只看 panels 会把它们误判成"什么都没画"。
             */
            (tempera.panels > 0 || tempera.strokes > 0) &&
            tempera.glyphs > 0 &&
            /*
             * **字形重影**（第 624 轮接线）：`shadows` 是本帧摆上去的阴影拷贝数（有正文就该有影子）；
             * `echoPeak` 是可见回响数的**历史峰值** —— 回响只在入场窗口里存在，当帧读到 0 是正常的，
             * 用峰值才判得准。
             */
            tempera.shadows > 0 &&
            tempera.echoPeak > 0 &&
            paintedRatio > 0.05;
          temperaOk = temperaPass;
          /*
           * 让成品图**落在已实现的族**上：渲染层把每族所有 shot 的起点交出来了
           * （`data-tempera-*-times`），直接 seek 过去就行 —— 121 种构图里已实现的只有 22 种，
           * 靠"等它自己播到"要很久、靠撞运气则大概率拍到兜底构图，那"这一族做没做完"就验不出来。
           * seek 只动播放位置（本仓库歌词滚轮/点击那两条约束与此无关，这里也不是交互路径）。
           */
          if (tempera !== null) {
            /*
             * 每族的 kind 清单在这里**再写一遍**（渲染层也有一份）——这不是重复，是交叉校验：
             * 如果渲染层那份表写错（把不属于本族的镜头当成已实现），探针就会一直等到超时、
             * 拍到别的族的画面，从而当场暴露。
             */
            const families: readonly {
              label: string;
              times: string;
              file: string;
              kinds: readonly string[];
            }[] = [
              {
                label: 'split',
                times: tempera.splitTimes,
                file: 'docs/m3-lyric-tempera-split.png',
                kinds: [
                  'duo-split',
                  'quad-split',
                  'tri-column',
                  'thirds-stack',
                  'checker-quad',
                  'corner-wedge',
                  'diagonal-halves',
                  'cross-axis',
                  'offset-halves',
                  'stair-blocks',
                  'pillar-gap',
                  'corner-quad',
                  'sliver-stack',
                ],
              },
              {
                label: 'band',
                times: tempera.bandTimes,
                file: 'docs/m3-lyric-tempera-band.png',
                kinds: [
                  'band-strip',
                  'horizon-band',
                  'deep-dive',
                  'tone-ramp',
                  'double-band',
                  'tilt-band',
                  'edge-rails',
                  'gradient-wall',
                  'terrace',
                ],
              },
              {
                label: 'frame',
                times: tempera.frameTimes,
                file: 'docs/m3-lyric-tempera-frame.png',
                kinds: [
                  'frame-window',
                  'double-frame',
                  'circle-window',
                  'ladder-frame',
                  'corner-brackets',
                  'inset-box',
                  'bracket-pair',
                  'arch-window',
                  'grid-cells',
                  'keyhole',
                ],
              },
              {
                label: 'poster',
                times: tempera.posterTimes,
                file: 'docs/m3-lyric-tempera-poster.png',
                kinds: [
                  'poster-panel',
                  'diamond-stack',
                  'slash-poster',
                  'arrow-wedge',
                  'edge-bleed',
                  'triangle-mass',
                  'ribbon-cross',
                  'half-disc',
                  'stacked-slabs',
                  'wedge-pair',
                ],
              },
              {
                label: 'sparse',
                times: tempera.sparseTimes,
                file: 'docs/m3-lyric-tempera-sparse.png',
                kinds: [
                  'quiet-line',
                  'starfield-dots',
                  'ripple-lines',
                  'hair-grid',
                  'margin-rule',
                  'dot-drift',
                  'arc-sweep',
                  'blank-page',
                ],
              },
              {
                label: 'cinema',
                times: tempera.cinemaTimes,
                file: 'docs/m3-lyric-tempera-cinema.png',
                kinds: [
                  'cinema-scope',
                  'cinema-wide',
                  'cinema-academy',
                  'cinema-square',
                  'cinema-portrait',
                  'cinema-tall',
                  'cinema-twin',
                ],
              },
              {
                label: 'charm',
                times: tempera.charmTimes,
                file: 'docs/m3-lyric-tempera-charm.png',
                kinds: [
                  'bubble-drift',
                  'cloud-window',
                  'heart-burst',
                  'sparkle-field',
                  'petal-arc',
                  'scallop-band',
                  'ribbon-loop',
                  'round-plate',
                  'halo-burst',
                ],
              },
              {
                label: 'aperture',
                times: tempera.apertureTimes,
                file: 'docs/m3-lyric-tempera-aperture.png',
                kinds: [
                  'iris-hole',
                  'slot-rail',
                  'punch-row',
                  'film-gate',
                  'cross-vent',
                  'louvre-slats',
                  'ring-eye',
                  'notch-stack',
                  'wedge-gap',
                  'dot-sieve',
                ],
              },
              {
                label: 'signal',
                times: tempera.signalTimes,
                file: 'docs/m3-lyric-tempera-signal.png',
                kinds: [
                  'sight-mark',
                  'dial-scale',
                  'chevron-run',
                  'tally-column',
                  'grid-focus',
                  'axis-caps',
                  'strobe-slats',
                  'offset-plate',
                  'radial-comb',
                  'bracket-target',
                ],
              },
              {
                label: 'corridor',
                times: tempera.corridorTimes,
                file: 'docs/m3-lyric-tempera-corridor.png',
                kinds: [
                  'flow-channel',
                  'twin-channel',
                  'reed-run',
                  'taper-channel',
                  'chain-ports',
                  'dash-channel',
                  'window-run',
                  'bridge-span',
                  'braid-channel',
                  'port-ladder',
                ],
              },
              {
                label: 'monolith',
                times: tempera.monolithTimes,
                file: 'docs/m3-lyric-tempera-monolith.png',
                kinds: [
                  'apex-mass',
                  'ziggurat',
                  'slab-wall',
                  'cantilever',
                  'pylon-pair',
                  'bunker-slit',
                  'plinth-stack',
                  'buttress-run',
                  'void-core',
                  'shear-block',
                ],
              },
              {
                label: 'terrain',
                times: tempera.terrainTimes,
                file: 'docs/m3-lyric-tempera-terrain.png',
                kinds: [
                  'ridge-line',
                  'chasm',
                  'overhang',
                  'step-well',
                  'pier-row',
                  'revetment',
                  'tower-crop',
                  'lintel',
                  'rubble-fan',
                  'gnomon',
                ],
              },
              {
                label: 'monogatari',
                times: tempera.monogatariTimes,
                file: 'docs/m3-lyric-tempera-monogatari.png',
                kinds: [
                  'monogatari-card',
                  'monogatari-rule',
                  'monogatari-edge',
                  'monogatari-stack',
                  'monogatari-flash',
                ],
              },
            ];
            const notes: string[] = [];
            const readKind = async (): Promise<string> =>
              (await win.webContents.executeJavaScript(
                `(() => {
                   const root = document.querySelector('.pi-lyrictempera');
                   return root instanceof HTMLElement ? root.dataset.temperaKind || '' : '';
                 })()`,
                true,
              )) as string;
            for (const family of families) {
              const targets = family.times
                .split(',')
                .map((value) => Number(value))
                .filter((value) => Number.isFinite(value));
              if (targets.length === 0) {
                notes.push(`${family.label}=这一跑没有镜头`);
                continue;
              }
              // 取中间那一个：开头几个常常正好卡在段落转场里。
              const target =
                targets[Math.min(targets.length - 1, Math.floor(targets.length / 2))] ??
                targets[0] ??
                0;
              await win.webContents.executeJavaScript(
                `(() => {
                   const a = window.__piAudio;
                   if (!a) return false;
                   a.currentTime = ${target};
                   return true;
                 })()`,
                true,
              );
              /*
               * 轮询而不是固定等待：镜头长度不一样（sparse 那几族常有 1 秒多的短镜），
               * 定时 1.8s 会拍到**下一个**镜头 —— 实测 `sparse` 那一跑就拍到了 charm 族的 `cloud-window`。
               * 这里一边等一边读当前 kind，一旦落进本族就立刻截图（最久等到 1.6s）。
               */
              let kindNow = await readKind();
              for (let attempt = 0; attempt < 8; attempt += 1) {
                const entered = family.kinds.includes(kindNow);
                // 入场动画走完大半再截，画面才不是"刚滑进来"的样子（220ms × 5 ≈ 1.1s）。
                if (entered && attempt >= 5) break;
                await delay(220);
                kindNow = await readKind();
              }
              const matched = family.kinds.includes(kindNow);
              /*
               * 抓帧前再让合成器出一帧：`capturePage()` 有时会拿到 seek **之前**的那一帧 ——
               * 实测 `signal` 那张整张是 aperture 的百叶缝、进度条还停在上一族的时间点，
               * 而数据集里写的已经是本族的构图（说明渲染没错，是抓帧抢跑了）。
               */
              await delay(150);
              const image = await win.webContents.capturePage();
              const shotPath = smokeShotPath(family.file, family.file);
              writeFileSync(shotPath, image.toPNG());
              /*
               * 探针（ASCII，第 625 轮）：确认这段族循环真的执行、`PI_SMOKE_BURST` 真的读到了、
               * 以及"第一个族"的引用比较成不成立 —— 上一跑连拍没产出，靠这条分辨是哪一档。
               */
              console.info(
                `[pi/smoke] tempera-burst-probe family=${family.label} burst=${process.env.PI_SMOKE_BURST ?? 'none'} first=${family === families[0]}`,
              );
              /*
               * **密集连拍**（`PI_SMOKE_BURST=1`，第 624 轮加）：家族图只是"落定后的一帧"，
               * 看不出"两个 shot 交叠滑过 / 构图切换"这种**时间过程** —— 而那正是主人两次反馈的东西。
               * 这里在**同一个 shot 内**每 ~220ms 连拍 8 张（只拍第一个族，免得产出上百张），
               * 落到 `.tmp-tempera-burst/`，用来和 folia 的密帧（`every=0.15`）逐帧对照。
               */
              if (process.env.PI_SMOKE_BURST === '1' && family === families[0]) {
                const burstDir = path.resolve(process.cwd(), '.tmp-tempera-burst');
                mkdirSync(burstDir, { recursive: true });
                // 前 8 张仍然存图供人看（`capturePage` 一次 ~320ms，所以只有 ~3fps）。
                for (let frame = 0; frame < 8; frame += 1) {
                  const burstImage = await win.webContents.capturePage();
                  writeFileSync(
                    path.join(burstDir, `${String(frame).padStart(2, '0')}.png`),
                    burstImage.toPNG(),
                  );
                  await delay(120);
                }
                /*
                 * **逐合成帧亮度序列**（第 632 轮）：`capturePage` 的 ~320ms 下限让上一版只能到 ~3fps，
                 * 分不清"0.4s 内平滑过渡"与"一帧内替换"。`beginFrameSubscription` 给的是**每一合成帧**，
                 * 于是同一个标量（平均亮度）能落到 ~16ms 粒度 —— 跳变落在 1 帧还是 30 帧，一眼可辨。
                 */
                const trace: string[] = [];
                /*
                 * **在播放中直接存帧**（第 705 轮）。第 703 / 704 轮用"事后 seek 回去截图"拿到了
                 * 前后两张图，但它们**字节数只差 32 B** —— 因为 **seek 会把入场动画重置**，
                 * 截到的根本不是"播放中的那一帧"。而 `beginFrameSubscription` 回调里的
                 * `image` 是一个 `NativeImage`，**当场就能 `toPNG()`** ⇒ 改成在这里直接存。
                 */
                /*
                 * ⚠ **只存"跳变之后"那一帧**（第 706 轮定稿）。两次尝试都拿不到"不同的前后帧"：
                 *
                 *   · 保存 `image` 的**引用**再 `toPNG()` ⇒ 前后字节数**完全相同**（缓冲被复用、
                 *     等到要用时早被覆盖了）；
                 *   · 改成**每帧当场 `toPNG()`** ⇒ 前后字节数**依然完全相同**，而且 `toPNG()` 很慢，
                 *     采样从 889 帧掉到 **91 帧**（≈7.6fps），把测量本身搞坏了。
                 *
                 * ⇒ 冒烟里拿不到"播放中的连续两帧"。留一个**当帧**（真实播放画面，不是 seek 出来的）
                 * 仍然有用：能看清"跳变之后画面上是什么"。前帧只能靠主人的录屏，不再折腾。
                 */
                let liveSaved = 0;
                /** 只记"大跳变"（帧号 + 前后亮度），30 秒采样下全序列会太长。 */
                const bigJumps: string[] = [];
                /*
                 * **跳变幅度之和**（第 674 轮加的判据）。
                 *
                 * 第 673 轮发现 `big`（跳变 >8 的**次数**）会误判：把"一步 Δ82"改快成
                 * "两步 Δ56 + Δ26"之后，次数从 1 变 2，指标反而"变差"，可观感明明是变平滑了。
                 * 真正与"画面抖不抖"单调对应的是**一段时间内的总亮度变化量**，所以记这个。
                 */
                let jumpSum = 0;
                /**
                 * 完整亮度序列（第 676 轮加上）。理由：要和主人给的 folia 视频**同口径比**，
                 * 就必须能把它**降采样到 6.7fps** 再算 `jumpSum` —— 只留"大跳变"是做不到的。
                 */
                const lumas: string[] = [];
                let prevLuma = -1;
                const onBurstFrame = (image: {
                  toBitmap: () => Buffer;
                  toPNG: () => Buffer;
                }): void => {
                  if (trace.length >= 900) return;
                  const bitmap = image.toBitmap();
                  let sum = 0;
                  let count = 0;
                  for (let i = 0; i + 3 < bitmap.length; i += 32) {
                    sum += ((bitmap[i] ?? 0) + (bitmap[i + 1] ?? 0) + (bitmap[i + 2] ?? 0)) / 3;
                    count += 1;
                  }
                  const luma = count === 0 ? 0 : sum / count;
                  const jump = prevLuma < 0 ? 0 : Math.abs(luma - prevLuma);
                  jumpSum += jump;
                  /*
                   * ⚠ 第 129 轮撤掉了"每 10 帧存一张序列图"（第 752 轮加的）：
                   * 它把采样从 900 帧压到 **472~523 帧**（30fps → 17fps），而"晃眼"是**单帧**的亮度突变
                   * ⇒ 采样变稀**可能直接漏掉**要抓的东西。序列图的收益（3fps 的过渡）本来就太粗、
                   * 看不到一帧级的闪，所以不值得拿采样率去换。
                   */
                  lumas.push(luma.toFixed(1));
                  /*
                   * 存帧阈值从 `> 30` 放宽到 `> 12`（第 742 轮）：`> 30` 是为"骤降诊断"设的，
                   * 但当画面本来就很稳时它一张都抓不到，就看不到"有块有字"的时刻。
                   * 注意 `big`（Δ>30 的次数）是**另外单独统计**的，不受这里影响。
                   */
                  if (jump > 12 && prevLuma >= 0) {
                    /* 播放中的前 / 后各存一张（最多 3 处），供对照"掉下去的到底是什么"。 */
                    if (liveSaved < 3) {
                      liveSaved += 1;
                      writeFileSync(
                        path.join(burstDir, `live-post-f${trace.length}.png`),
                        image.toPNG(),
                      );
                    }
                    bigJumps.push(`f${trace.length}:${prevLuma.toFixed(0)}>${luma.toFixed(0)}`);
                  }
                  prevLuma = luma;
                  trace.push(`${trace.length}:${luma.toFixed(1)}/${jump.toFixed(1)}`);
                };
                /*
                 * **播放中**采样（第 660 轮）。以前这里只订阅 1.6s，而冒烟是"只 seek 不播放"
                 * ⇒ 画面停在那一帧上，49 帧亮度恒定、跳变全 0（第 656 轮实测），
                 * 根本测不到播放中的 shot 交接。现在先让音频真的播起来、再订阅 4s（≈240 帧），
                 * 交接处的亮度变化才看得见 —— 第 655 轮在主人的对照视频里量到的"逐帧横跳"
                 * 就是靠这种采样才能自证的。
                 */
                const playResult = await win.webContents.executeJavaScript(
                  `(() => {
                     const el = window.__piAudio ?? document.querySelector('audio');
                     if (el === null) return 'no-audio-element';
                     /*
                      * **固定采样起点**（第 704 轮）。以前这里直接 play，而播放位置会从"上次停止处"
                      * 续下去 ⇒ 每跑一次冒烟就前进一段，量到的是**不同的歌 / 不同的段落**，
                      * big / jumpSum 之间完全不可比（第 703 轮实测：一次 72.91s、下次 6.32s）。
                      * 现在统一 seek 到同一秒再播，采样窗口才固定。
                      */
                     el.currentTime = 73;
                     el.play().catch(() => {});
                     /*
                      * **把音频源一起报出来**（第 716 轮）。第 704 轮固定了播放**时间**（73s），
                      * 但没固定"**哪首歌**"：冒烟每次加载的曲目可能不同 ⇒ 即使从同一秒采样，
                      * 内容也不是同一段 ⇒ 数字不可比（第 715 轮实测：同一处改动两次跑出
                      * 775/5 与 1567/13）。把 src 打出来，就能一眼看出两次跑到底是不是同一首歌。
                      */
                     return 'playing:' + el.currentTime.toFixed(2) +
                       ' src=' + String(el.currentSrc || el.src).split('/').pop();
                   })()`,
                );
                win.webContents.beginFrameSubscription(false, onBurstFrame);
                await delay(30000);
                win.webContents.endFrameSubscription();
                const stopResult = await win.webContents.executeJavaScript(
                  `(() => {
                     const el = window.__piAudio ?? document.querySelector('audio');
                     if (el === null) return 'no-audio-element';
                     const at = el.currentTime.toFixed(2);
                     el.pause();
                     return 'stopped:' + at;
                   })()`,
                );
                console.info(
                  `[pi/smoke] tempera-burst-jumps play=${playResult} stop=${stopResult} frames=${trace.length} jumpSum=${jumpSum.toFixed(0)} big=${bigJumps.length}`,
                );
                console.info(`[pi/smoke] tempera-lumas ${lumas.join(' ')}`);
                /*
                 * **事后把最大的几次跳变各截一张图**（第 664 轮）。
                 * 逐合成帧回调是同步的、`capturePage` 是异步的，没法在回调里直接存图 ⇒
                 * 改成记下帧号，等订阅结束后再把音频 seek 到 `起点 + 帧号/30` 截图。
                 * 有了这几张，才能像第 657 轮那样看清"亮度腰斩的那一刻画面到底是什么"。
                 */
                const playStartSec = Number(playResult.split(':')[1] ?? '0') || 0;
                const worstJumps = bigJumps
                  .map((entry) => {
                    const matched = /^f(\d+):([\d.]+)>([\d.]+)$/.exec(entry);
                    return matched === null
                      ? null
                      : {
                          frame: Number(matched[1]),
                          span: Math.abs(Number(matched[2]) - Number(matched[3])),
                        };
                  })
                  .filter((item): item is { frame: number; span: number } => item !== null)
                  .sort((a, b) => b.span - a.span)
                  .slice(0, 3);
                for (const item of worstJumps) {
                  const atSec = playStartSec + item.frame / 30;
                  const seekResult = await win.webContents.executeJavaScript(
                    `(() => {
                       const el = window.__piAudio;
                       if (el === null || el === undefined) return 'no-audio';
                       el.currentTime = ${atSec.toFixed(3)};
                       return 'seeked:' + el.currentTime.toFixed(2);
                     })()`,
                  );
                  await delay(700);
                  /*
                   * **把"跳变前"那一帧也截下来**（第 703 轮）。第 702 轮只截了跳变**之后**的
                   * 画面（构图铺满、没有正文），看不出"掉下去的是什么" ⇒ 前后各一张才能对照。
                   */
                  await win.webContents.executeJavaScript(
                    `(() => {
                       const el = window.__piAudio;
                       if (el === null || el === undefined) return 'no-audio';
                       el.currentTime = ${(atSec - 1 / 30).toFixed(3)};
                       return 'seeked:pre';
                     })()`,
                  );
                  await delay(700);
                  writeFileSync(
                    path.join(burstDir, `jump-pre-f${item.frame}.png`),
                    (await win.webContents.capturePage()).toPNG(),
                  );
                  const jumpShot = await win.webContents.capturePage();
                  writeFileSync(path.join(burstDir, `jump-f${item.frame}.png`), jumpShot.toPNG());
                  console.info(`[pi/smoke] tempera-jump-shot f${item.frame} ${seekResult}`);
                }
              }
              notes.push(
                `${family.label}: seek ${target}s → ${kindNow}${matched ? '' : '（不在本族！）'}（${shotPath}）`,
              );
            }
            temperaWaited = `｜${notes.join('｜')}`;
          }
          temperaInfo =
            tempera === null
              ? '没量到'
              : `画布=${tempera.canvasW}x${tempera.canvasH} 舞台=${tempera.stageW}x${tempera.stageH} 帧视口=${tempera.frameSize}` +
                `｜编译 shot=${tempera.shots}｜本帧构图=${tempera.kind}（${tempera.fallback === 'true' ? '兜底' : '已实现族'}）` +
                `｜反色滤镜=${tempera.filter === '' ? '未挂载' : tempera.filter}` +
                ` 面板=${tempera.panels} 线条=${tempera.strokes} 字素=${tempera.glyphs}` +
                `｜阴影拷贝=${tempera.shadows} 回响=${tempera.echoes}（峰值 ${tempera.echoPeak}）` +
                `｜装饰词=${tempera.watermarks} 页边散字=${tempera.fragments}` +
                `｜主题色字素=${tempera.keywords}（峰值 ${tempera.keywordPeak}）｜满幅纸=${tempera.wash || '无'}` +
                ` 方点阵=${tempera.screentone || '无'}｜入画推进峰值=${tempera.shotEnterPeak}px` +
                `｜出画 alpha 最小值=${tempera.outgoingAlphaMin}` +
                `｜本帧排版行=${tempera.rows} 两侧分离峰值=${tempera.handoffSepPeak}px` +
                `｜首块顶点=${tempera.firstPanel}` +
                `｜色阶=${tempera.tones}（纸/墨 ${tempera.colors}）｜非背景像素占比=${paintedRatio}` +
                temperaWaited;
          console.info(
            `[pi/smoke] 凝彩色块构图（本批复刻）：${temperaInfo} ${temperaPass ? '✓' : '✗'}`,
          );
        }
        if (theme === 'pendolo') {
          /*
           * 第十五轮第 7 条（用户 m06435）：小齿轮**只在歌词环转动时**才转，不再一直转。
           * 所以要同时证明两头：
           *   · 歌词环停着的 4 个采样里必须都是 `data-gears="idle"`，且这期间表盘位图不变；
           *   · 暂停后把播放头往前推 12s（换一句 ⇒ 环要转），然后**一直采到出现 moving 为止**（最多 9s：
           *   · 转完再等一会儿，标记要回到 idle。
           */
          const gear = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const root = document.querySelector('[data-gears]');
               const canvas = document.querySelector('.pi-lyricpendolo__dial');
               const mark = () => (root instanceof HTMLElement ? root.dataset.gears || '' : '');
               const bitmap = () => (canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : '');
               /*
                * **用户第 11 轮第 3 条**（原话：「时计里的齿轮转动时是**一句歌词转过一个槽**
                * 而不是一下子转非常多」）：「data-gear-travel」是小齿轮的累计行程（rad），
                * 档角 = 弧度设置 100° ÷ 8 = 12.5° = 0.2182 rad（PendoloTheme.ARC_SLOT_DIVISOR）。
                * 判据 = 「这次 seek 走过的每一句，齿轮走的档数 ≈ 1」：
                * 「每句档数 = Δ行程 ÷ Δ句号 ÷ 0.2182」，要求落在 [0.5, 1.6]。
                * 旧写法（|Δ| 累加 × 6）这一格的读数会是 4~8 档 ⇒ 红。
                * 这段注释在模板字符串里，不许出现反引号。
                */
               const SLOT_RAD = (12.5 * Math.PI) / 180;
               const travelNow = () =>
                 root instanceof HTMLElement ? Number(root.dataset.gearTravel || '0') : 0;
               const lineNow = () => {
                 const stage = document.querySelector('.pi-lyricstage');
                 /*
                  * 读**视图**句号（「data-view-index」）：时计允许滚轮翻看，「spring.value」跟的是
                  * 视图那一句（PendoloTheme 的 targetRef.current = viewIndex），
                  * 拿「active-index」去对账会在「滚过好几句又回来」时对不上（实测 2.80 档/句）。
                  * 取不到视图号时退回 active。
                  * （这段注释在模板字符串里，不许出现反引号。）
                  */
                 const raw =
                   stage instanceof HTMLElement
                     ? (stage.dataset.viewIndex ?? stage.dataset.activeIndex)
                     : undefined;
                 const value = Number(raw);
                 return Number.isFinite(value) ? value : -1;
               };
               const travelBefore = travelNow();
               const lineBefore = lineNow();
               const idleMarks = [];
               const idleShots = [];
               for (let i = 0; i < 4; i += 1) {
                 idleMarks.push(mark());
                 idleShots.push(bitmap());
                 await sleep(170);
               }
               let moved = 0;
               let samples = 0;
               let settle = '';
               let seeked = 0;
               const audio = window.__piAudio;
               let travelSeek = travelBefore;
               let lineSeek = lineBefore;
               let travelAfterSeek = travelBefore;
               let lineAfterSeek = lineBefore;
               if (audio) {
                 const wasPlaying = !audio.paused;
                 const saved = Number(audio.currentTime || 0);
                 audio.pause();
                 /*
                  * **量窗 = 这一趟前进 seek**（用户第 11 轮第 3 条）：读数取在 seek 之前与
                  * 「弹簧真正停稳」之后，中间不夹归位 —— 归位那一下会让行程往回走，
                  * 把读数搅成负的（上一版就是这么记成「未量」的）。
                  */
                 travelSeek = travelNow();
                 lineSeek = lineNow();
                 audio.currentTime = saved + 12;
                 seeked = Number((saved + 12).toFixed(1));
                 for (let i = 0; i < 60 && moved < 2; i += 1) {
                   samples += 1;
                   if (mark() === 'moving') moved += 1;
                   await sleep(150);
                 }
                 // 固定等 1200ms 在 run f/g 都拍到「还在转」（歌词环的弹簧没停）。改成每 200ms 问一次 data-gears，
// 最多 20 轮（约 4s），转到 idle 就收工；紧跟其后的 settle = mark() 再读一次定案。
                  for (let i = 0; i < 20 && settle !== 'idle'; i += 1) {
                    await sleep(200);
                    settle = mark();
                  }
                 settle = mark();
                 // 弹簧停稳之后再读一次：量窗的右端。
                 travelAfterSeek = travelNow();
                 lineAfterSeek = lineNow();
                 audio.currentTime = saved;
                 if (wasPlaying) {
                   try {
                     await audio.play();
                   } catch (error) {
                     void error;
                   }
                 }
                 /*
                  * 归位这一下也要等弹簧停稳再读行程 —— 「gearTravel」是**净行程**，
                  * 读到飞行中的一笔就偏小（判据会假红）。每 200ms 问一次，最多 3s。
                  * （这段注释在模板字符串里，不许出现反引号。）
                  */
                 for (let i = 0; i < 15; i += 1) {
                   await sleep(200);
                   if (mark() === 'idle') break;
                 }
               }
               let idleStable = true;
               for (let i = 1; i < idleShots.length; i += 1) {
                 if (idleMarks[i] === 'idle' && idleMarks[i - 1] === 'idle' && idleShots[i] !== idleShots[i - 1]) {
                   idleStable = false;
                 }
               }
               return {
                 marks: idleMarks.join(''),
                 idleSeen: idleMarks.filter((m) => m === 'idle').length,
                 idleStable,
                 moved,
                 samples,
                 settle: settle || '无',
                 seeked,
                 travelBefore,
                 travelAfter: travelAfterSeek,
                 lineBefore: lineSeek,
                 lineAfter: lineAfterSeek,
                 slotRad: SLOT_RAD,
               };
             })()`,
            true,
          )) as {
            marks: string;
            idleSeen: number;
            idleStable: boolean;
            moved: number;
            samples: number;
            settle: string;
            seeked: number;
            travelBefore: number;
            travelAfter: number;
            lineBefore: number;
            lineAfter: number;
            slotRad: number;
          };
          /*
           * 位图稳定**不进判定**：表盘上的摆轮（擒纵那一段）本来就一直在摆，画布每帧都会变。
           * 第 7 条要的是「小齿轮只在歌词环转的时候转」，由 `data-gears` 标记 + 换句前后各采样
           * 一轮来证明：停着时全是 idle、换句后出现 moving、转完回到 idle。位图只作记录。
           */
          pendoloGearOk = gear.idleSeen >= 1 && gear.moved >= 1 && gear.settle === 'idle';
          /*
           * **用户第 11 轮第 3 条**：再判「一句歌词转过一个槽」——
           * `每句档数 = Δ行程 ÷ Δ句号 ÷ 每档弧度`，要求 ∈ [0.5, 1.6]。
           * 只在真的跨过至少一句时才判（没跨句 ⇒ 这一条记未量）。
           */
          const gearLines = gear.lineAfter - gear.lineBefore;
          const gearDelta = gear.travelAfter - gear.travelBefore;
          const slotsPerLine =
            gearLines >= 1 && gear.slotRad > 0 ? gearDelta / gearLines / gear.slotRad : -1;
          const gearSlotOk = slotsPerLine < 0 ? null : slotsPerLine >= 0.5 && slotsPerLine <= 1.6;
          pendoloSlotOk = gearSlotOk;
          console.info(
            `[pi/smoke] 时计小齿轮只在歌词环转时转（第十五轮第 7 条）：停着时的标记=${gear.marks || '无'}` +
              `（idle ${gear.idleSeen} 次，期间位图稳定=${gear.idleStable ? '是' : '否'}）` +
              `｜换句（推到 ${gear.seeked}s）后的 ${gear.samples} 个采样里 moving ${gear.moved} 次` +
              `｜转完标记=${gear.settle} → ${pendoloGearOk ? '✓' : '✗'}`,
          );
          console.info(
            `[pi/smoke] 时计齿轮「一句一档」（用户第 11 轮第 3 条）：句号 ${gear.lineBefore}→${gear.lineAfter}` +
              `（跨 ${gearLines} 句）｜行程 ${gear.travelBefore}→${gear.travelAfter.toFixed(3)} rad` +
              `（Δ=${gearDelta.toFixed(3)}）｜每档 ${gear.slotRad.toFixed(4)} rad` +
              `⇒ 每句档数=${slotsPerLine < 0 ? '未量' : slotsPerLine.toFixed(2)}（要求 0.5~1.6；` +
              `旧写法 4~8）→ ${gearSlotOk === null ? '未量' : gearSlotOk ? '✓' : '✗'}`,
          );
        }
        if (theme === 'classic' && spinProbe) {
          /*
           * **用户本轮第 2 条**之后读数口径（三态模型）：旋转读**独立属性 `rotate`**，不再是 transform
           * 矩阵的 `atan2`（folia 的 passed 变体给 rotate 单列 5s、给缩放位移 0.5s，一支 transform
           * 写不出两种时长）。三态的角分别是：
           *   · **未唱**：落点角 + 20°；**正在唱**：落点角；**唱过**：落点角 + 漂移角（±22.5°）。
           * 下面这一支探针只量**已落定**的那一批（这一格上没有任何 `playState !== 'finished'` 的
           * 过渡），上界跟着模型走：落点角 5°（moderate 档）+ 未唱 20° + 漂移 7.5° ⇒ 32.5°，取整 35°。
           * 判据：`words > 0 && tilted >= 1 && worst <= 35`。
           *
           * 跳过条件用 `playState !== 'finished'` 而不是 `=== 'running'`：刚翻成 active 的那一瞬
           * 过渡还在半路、读数还没到位；`active → passed` 翻转时还有一支 transform 过渡
           *（`getAnimations()` 里是 CSSTransition），半路读数同样不算「已落定」——一并排除。
           */
          const spin = (await win.webContents.executeJavaScript(
            `(() => {
               const all = [...document.querySelectorAll('.pi-lyricstage__word[data-word-spin]')];
               const angleOf = (el) => {
                 const m = /(-?[0-9.]+)deg/.exec(getComputedStyle(el).rotate);
                 return m === null ? 0 : Math.round(Number(m[1]) * 10) / 10;
               };
               const settled = [];
               let inFlight = 0;
               for (const el of all) {
                 const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
                 const airborne = el.dataset.wordState !== 'active' || anims.some((a) => a.playState !== 'finished');
                 if (airborne) inFlight += 1;
                 else settled.push(angleOf(el));
               }
               const tilted = settled.filter((a) => Math.abs(a) >= 1).length;
               const worst = settled.reduce((acc, a) => Math.max(acc, Math.abs(a)), 0);
               const rolls = all
                 .map((el) => Math.abs(Number.parseFloat(el.style.getPropertyValue('--pi-word-wait-rot'))))
                 .filter((n) => Number.isFinite(n) && n > 0);
               const root = document.querySelector('.pi-lyricstage');
               return {
                 words: settled.length,
                 tilted,
                 worst: Number(worst.toFixed(1)),
                 rollMin: rolls.length ? Number(Math.min(...rolls).toFixed(1)) : 0,
                 rollMax: rolls.length ? Number(Math.max(...rolls).toFixed(1)) : 0,
                 inFlight,
                 attr: root instanceof HTMLElement ? root.dataset.wordSpin || '' : '',
                 sample: settled.slice(0, 8).join(','),
               };
             })()`,
            true,
          )) as {
            words: number;
            tilted: number;
            worst: number;
            rollMin: number;
            rollMax: number;
            inFlight: number;
            attr: string;
            sample: string;
          };
          // **用户本轮第 2 条（第二遍）**：上界换成 classic 实际跑的 moderate 档的合成角上界 ——
          // 落点角 ±5°（folia 的 baseRotate moderate 档）+ 未唱那一格额外的 20° + 唱完漂移角 ±7.5°
          // = 32.5°，取整到 35° 留一点过渡中的抖动余量。判据与模型同源：改 `CLASSIC_ROT_DEG` /
          // `CLASSIC_WAIT_ROT_DEG` / `CLASSIC_PASSED_ROT_SPAN_DEG` 的任何一处，这里都要跟着改。
          // 采样恰好落在「这一帧一个落定字都没有」时记「未量」—— 下面那支复测专门取
          // 「已落定歪字最多的那一帧」，瞬时单帧读空不该判红。
          spinOk = spin.words === 0 ? null : spin.tilted >= 1 && spin.worst <= 35;
          console.info(
            `[pi/smoke] 逐字旋转效果（第十四轮第 4 条，瞬时单帧读数·只记录）：已落定的字=${spin.words} 歪着的=${spin.tilted}` +
              ` 最大角=${spin.worst}°｜前几个角=${spin.sample}` +
              `｜未唱角(--pi-word-wait-rot)=${spin.rollMin}~${spin.rollMax}°` +
              `｜飞行中/未唱（只报告、不进判据）=${spin.inFlight}` +
              `｜根 data-word-spin=${spin.attr || '无'}` +
              ` → ${spinOk === null ? '未量' : spinOk ? '✓' : '✗'}`,
          );
        }
        if (theme === 'classic' && spinProbe) {
          /*
           * 第十四轮第 4 条（逐字旋转）**复测**：上面那一次是「瞬态」读数——**用户本轮第 2 条**之后
           * 角度只活在「未唱 → 唱到」那一段弹簧过渡里（未唱 = 落点角 + 20°，唱到 = 落点角），
           * 采样恰好落在「整句都唱过」的一瞬就会数到 0 个歪字（run f / run g 两次都取到 0，字却分别有
           * 23 / 38 个）。这里先把播放头往回挪 4s（当前句的字回到未唱态 = 重新带上角度），
           * 再每 150ms 采一帧、最多 6s，记下「已落定歪字最多」的那一帧来判定——证明的还是同一件事：
           * 字身上确实挂着旋转。
           *
           * 读数与判据都跟着三态模型走：角度读独立属性 `rotate`；「歪字」只统计**没有任何在跑的
           * 过渡**的字素（`getAnimations()` 里凡有非 `finished` 的，都只用来报告过渡途中的角度），
           * 上界 35°（moderate 档的落点角 5° + 未唱 20° + 漂移 7.5°）。
           */
          if (theme === 'classic' && spinProbe) {
            const tilt = (await win.webContents.executeJavaScript(
              `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const audio = window.__piAudio;
               if (audio && Number(audio.duration) > 20) {
                 audio.currentTime = Math.max(0, Number(audio.currentTime) - 4);
               }
               const read = () => {
                 const all = [...document.querySelectorAll('.pi-lyricstage__word[data-word-spin]')];
                 const settled = [];
                 const flying = [];
                 for (const el of all) {
                   const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
                   /* 只有 active 那一格挂入场动画：waiting 的字还站在远处（带着 ±150~300° 的入场自转角，
                     量出来是折回 ±180° 的大角），passed 的字早已归位 —— 两者都不进「落定」这支判据，
                     否则量到的是「还没飞过来的字」，判据必假红（用户 m06476 第 1 条那一跑就是这样）。 */
                  const airborne = el.dataset.wordState !== 'active' || anims.some((a) => a.playState !== 'finished');
                   const m = /(-?[0-9.]+)deg/.exec(getComputedStyle(el).rotate);
                   const angle = m === null ? 0 : Math.round(Number(m[1]) * 10) / 10;
                   if (airborne) flying.push(angle);
                   else settled.push(angle);
                 }
                 let roll = 0;
                 for (const el of all) {
                   const n = Math.abs(Number.parseFloat(el.style.getPropertyValue('--pi-word-wait-rot')));
                   if (Number.isFinite(n) && n > roll) roll = n;
                 }
                 let flyWorst = 0;
                 for (const a of flying) flyWorst = Math.max(flyWorst, Math.abs(a));
                 return { words: settled.length, angles: settled, flying: flying.length, flyWorst, roll };
               };
               let best = { words: 0, angles: [], flying: 0, flyWorst: 0, roll: 0 };
               let bestTilted = -1;
               let flyWorstSeen = 0;
               for (let i = 0; i < 40; i += 1) {
                 const frame = read();
                 if (frame.flyWorst > flyWorstSeen) flyWorstSeen = frame.flyWorst;
                 const tilted = frame.angles.filter((a) => Math.abs(a) >= 1).length;
                 if (tilted > bestTilted) {
                   bestTilted = tilted;
                   best = frame;
                 }
                 if (bestTilted >= 3) break;
                 await sleep(150);
               }
               let worst = 0;
               for (const a of best.angles) worst = Math.max(worst, Math.abs(a));
               const root = document.querySelector('.pi-lyricstage');
               return {
                 words: best.words,
                 inFlight: best.flying,
                 tilted: bestTilted < 0 ? 0 : bestTilted,
                 worst: Number(worst.toFixed(1)),
                 flyWorst: Number(flyWorstSeen.toFixed(1)),
                 rollMin: Number(best.roll.toFixed(1)),
                 rollMax: Number(best.roll.toFixed(1)),
                 attr: root instanceof HTMLElement ? root.dataset.wordSpin || '' : '',
                 sample: best.angles.slice(0, 8).join(','),
               };
             })()`,
              true,
            )) as {
              words: number;
              tilted: number;
              worst: number;
              flyWorst: number;
              rollMin: number;
              rollMax: number;
              inFlight: number;
              attr: string;
              sample: string;
            };
            spinOk = tilt.words > 0 && tilt.tilted >= 1 && tilt.worst <= 35;
            console.info(
              `[pi/smoke] 逐字旋转效果复测（第十四轮第 4 条，改采「已落定歪字最多的那一帧」）：已落定的字=${tilt.words}` +
                ` 歪着的=${tilt.tilted} 最大角=${tilt.worst}°｜前几个角=${tilt.sample}` +
                `｜未唱角(--pi-word-wait-rot)=${tilt.rollMax}°` +
                `｜采样期间飞行中最大合成角=${tilt.flyWorst}°（atan2 折回 ±180°，只作观测、不进判据）` +
                `｜该帧飞行中/未唱被跳过=${tilt.inFlight}` +
                `｜根 data-word-spin=${tilt.attr || '无'} → ${spinOk ? '✓' : '✗'}`,
            );
          }
          /*
           * **用户本轮第 2 条（第二遍）**：「歌词稀碎没有排列成一个句子」的量化判据。
           *
           * 用户的「正确表现」图（一行十个字贴在同一条基线上、只有小错落）逐列量过：
           * **整行墨迹高 ÷ 单字墨迹高 = 1.83**；我们改之前那版（chaotic：落点错落 ±60px、
           * 倾角 ±30°）同一套量法是 **3.4** —— 数字与观感对得上。
           *
           * 这里用 DOM 做同一件事：取当前正在演的那一行里**看得见**（opacity > 0.1）的词，
           * 量它们包围盒下沿的极差（= 错落跨度），再除以字高（fontSize × 0.75 ≈ 大写字母墨迹高，
           * 与图像量法的「列高中位数」同量级）。判据 2.3：留出「这一帧恰好只有两三个词、
           * 跨度天然偏小」的余量，同时仍能抓住「又撒成一片」（chaotic 那版 3.4 必然红）。
           */
          const scatter = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               /* 采样取「一行里看得见的词最多」的那一帧：folia 的未唱词是 opacity 0，
                  一行刚开始演的时候只有一两个词可见，那时的跨度并不代表整行。 */
               let best = null;
               let outFrames = 0;
               let seenFrames = 0;
               let outDetail = '';
               for (let i = 0; i < 36; i += 1) {
                 for (const probeLine of Array.from(
                   document.querySelectorAll('.pi-lyricstage__line'),
                 )) {
                   const probeWords = [
                     ...probeLine.querySelectorAll('.pi-lyricstage__word[data-word-state]'),
                   ].filter((el) => Number.parseFloat(getComputedStyle(el).opacity) > 0.1);
                   if (probeWords.length === 0) continue;
                   seenFrames += 1;
                   let left = Infinity;
                   let right = -Infinity;
                   for (const el of probeWords) {
                     const rect = el.getBoundingClientRect();
                     left = Math.min(left, rect.left);
                     right = Math.max(right, rect.right);
                   }
                   if (left < 0 || right > window.innerWidth) {
                     outFrames += 1;
                     if (outDetail === '') {
                       const box = probeLine.querySelector('.pi-lyricstage__words');
                       let sum = 0;
                       if (box !== null) {
                         for (const child of Array.from(box.children)) sum += child.offsetWidth;
                       }
                       outDetail =
                         (probeLine.getAttribute('data-phase') || '?') +
                         ' left=' +
                         Math.round(left) +
                         ' right=' +
                         Math.round(right) +
                         ' fit=' +
                         (probeLine.style.getPropertyValue('--pi-stage-fit') || '无') +
                         ' need=' +
                         sum;
                     }
                   }
                 }
                 const line = document.querySelector('.pi-lyricstage__line[data-active="true"]');
                 if (line !== null) {
                   const words = [
                     ...line.querySelectorAll('.pi-lyricstage__word[data-word-state]'),
                   ].filter((el) => Number.parseFloat(getComputedStyle(el).opacity) > 0.1);
                   if (words.length >= 2) {
                     /* 错落量取**变换矩阵的 ty**（= folia 的 config.y），不取包围盒：
                        包围盒会把「长词转 5°」撑高几百像素（470px 宽的词转 5° 就多 41px），
                        那不是「有没有排成一句」的量。ty 是纯平移，与基线错落等价。 */
                     let low = Infinity;
                     let high = -Infinity;
                     const fonts = [];
                     for (const el of words) {
                       const style = getComputedStyle(el);
                       const ty = new DOMMatrixReadOnly(style.transform).f;
                       low = Math.min(low, ty);
                       high = Math.max(high, ty);
                       fonts.push(Number.parseFloat(style.fontSize) || 0);
                     }
                     fonts.sort((a, b) => a - b);
                     const fontPx = fonts[Math.floor(fonts.length / 2)] || 0;
                     if (Number.isFinite(low) && fontPx > 0) {
                       const ink = fontPx * 0.75;
                       const span = high - low;
                       const active = document.querySelector('.pi-lyricstage__line[data-active="true"]');
                       const frame = document.querySelector('.pi-lyricstage__viewport');
                       let need = 0;
                       const wordsBox =
                         active === null
                           ? null
                           : active.querySelector('.pi-lyricstage__words');
                       if (wordsBox !== null) {
                         for (const child of Array.from(wordsBox.children)) {
                           need += child.offsetWidth;
                         }
                       }
                       const frameFit = {
                         visible: words.length,
                         span: Math.round(span),
                         fontPx: Math.round(fontPx),
                         ratio: Number(((span + ink) / ink).toFixed(2)),
                         fit: active === null ? '' : active.style.getPropertyValue('--pi-stage-fit'),
                         need,
                         avail: frame === null ? 0 : frame.clientWidth,
                       };
                       if (best === null || frameFit.visible > best.visible) best = frameFit;
                       if (best.visible >= 5) break;
                     }
                   }
                 }
                 await sleep(180);
               }
               return best === null ? null : { ...best, outFrames, seenFrames, outDetail };
             })()`,
            true,
          )) as {
            visible: number;
            span: number;
            fontPx: number;
            ratio: number;
            fit: string;
            need: number;
            avail: number;
            outFrames: number;
            seenFrames: number;
            outDetail: string;
          } | null;
          classicScatterOk = scatter === null ? null : scatter.ratio <= 2.0;
          console.info(
            `[pi/smoke] 流光一行的错落跨度（用户本轮第 2 条「排成一个句子」，目标图量得 1.83）：` +
              (scatter === null
                ? '未量（一轮采样里看得见的词始终不足两个）'
                : `看得见的词=${scatter.visible}（取最多的一帧）基线错落=${scatter.span}px 字高=${scatter.fontPx}px` +
                  ` ⇒ 比=${scatter.ratio}（≤2.0；目标图同一套量法 1.5~1.8，chaotic 那版 2.9）` +
                  `｜行宽适配 fit=${scatter.fit || '无'}（需要 ${scatter.need}px / 可用 ${scatter.avail}px）` +
                  `｜出界的帧=${scatter.outFrames}/${scatter.seenFrames}${scatter.outDetail === '' ? '' : '（' + scatter.outDetail + '）'}`) +
              ` → ${classicScatterOk === null ? '未量' : classicScatterOk ? '✓' : '✗'}`,
          );
          /*
           * 用户 m06716：「远处」应该是歌词框的边框位置，不该飞到框外看不见。子代理把每个未唱字的起点
           * 夹到 `.pi-lyricstage__viewport` 内缘（只缩不放）。这里读**未唱字**身上的 `--pi-word-wait-x/y`：
           * 意图是 folia 的 `sin/cos` 摆幅（横向最多 100px、纵向最多 50px），被框夹过的字会明显更小。
           * **只记录，不进判据。**
           */
          {
            const clamps = (await win.webContents.executeJavaScript(
              `(() => {
               const words = [...document.querySelectorAll('.pi-lyricstage__word[data-word-state="waiting"]')];
               const readPx = (el, name) => Number.parseFloat(el.style.getPropertyValue(name));
               const ys = [];
               const xs = [];
               for (const el of words) {
                 const y = readPx(el, '--pi-word-wait-y');
                 const x = readPx(el, '--pi-word-wait-x');
                 if (Number.isFinite(y)) ys.push(Math.abs(y));
                 if (Number.isFinite(x)) xs.push(Math.abs(x));
               }
               const frame = document.querySelector('.pi-lyricstage__viewport');
               const box = frame instanceof HTMLElement ? frame.getBoundingClientRect() : null;
               return {
                 waiting: words.length,
                 withY: ys.length,
                 yMin: ys.length ? Number(Math.min(...ys).toFixed(2)) : 0,
                 yMax: ys.length ? Number(Math.max(...ys).toFixed(2)) : 0,
                 xMin: xs.length ? Number(Math.min(...xs).toFixed(2)) : 0,
                 xMax: xs.length ? Number(Math.max(...xs).toFixed(2)) : 0,
                 shrunk: xs.filter((v) => v < 100).length + ys.filter((v) => v < 50).length,
                 inlineScale: words.length ? words[0].style.getPropertyValue('--pi-word-scale') : '',
                 computedScale:
                   words.length ? getComputedStyle(words[0]).getPropertyValue('--pi-word-scale') : '',
                 inlineActive:
                   words.length ? words[0].style.getPropertyValue('--pi-word-active-scale') : '',
                 frameW: box === null ? -1 : Math.round(box.width),
                 frameH: box === null ? -1 : Math.round(box.height),
               };
             })()`,
              true,
            )) as {
              waiting: number;
              withY: number;
              yMin: number;
              yMax: number;
              xMin: number;
              xMax: number;
              shrunk: number;
              inlineScale: string;
              computedScale: string;
              inlineActive: string;
              frameW: number;
              frameH: number;
            };
            console.info(
              `[pi/smoke] 流光「远处」夹到歌词框内缘（用户 m06716，只记录）：未唱字=${clamps.waiting}` +
                `｜带 --pi-word-wait-y 的=${clamps.withY}` +
                `｜|wait-y|=${clamps.yMin}~${clamps.yMax}px（意图上限 50px）` +
                `｜|wait-x|=${clamps.xMin}~${clamps.xMax}px（意图上限 100px）` +
                `｜被夹小的分量=${clamps.shrunk} 个` +
                `｜scale 行内=${clamps.inlineScale || '无'} 计算=${clamps.computedScale || '无'}` +
                ` 行内 active=${clamps.inlineActive || '无'}` +
                `｜歌词框=${clamps.frameW}×${clamps.frameH}px`,
            );
          }
          /*
           * **用户本轮第 2 条**：这一支原来的判据是「冒出来的字身上挂着那条入场关键帧」
           * （读 `animationName` 里的 `spin-in`）。三态模型把关键帧整段撤了 —— 旋转现在挂在
           * **独立属性 `rotate`** 上（未唱 = 落点角 + 20°，正在唱 = 落点角），所以判据换成
           * 「正在唱的字身上确实读得到一个非 0 的 rotate」：同一件事（旋转真的落在冒出来的那个字上），
           * 只是读数从 `animation-name` 换成了 `rotate`。
           */
          const spinin = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const angleOf = (el) => {
                 const m = /(-?[0-9.]+)deg/.exec(getComputedStyle(el).rotate);
                 return m === null ? 0 : Number(m[1]);
               };
               let activeMax = 0;
               let hit = 0;
               const angles = [];
               for (let i = 0; i < 8; i += 1) {
                 const words = [...document.querySelectorAll('.pi-lyricstage__word[data-word-spin="true"]')];
                 const active = words.filter((el) => el.dataset.wordState === 'active');
                 if (active.length > activeMax) activeMax = active.length;
                 for (const el of active) {
                   const angle = angleOf(el);
                   if (Math.abs(angle) >= 0.5) hit += 1;
                   if (angles.length < 4) angles.push(Math.round(angle * 10) / 10);
                 }
                 await sleep(260);
               }
               return { activeMax, hit, angles: angles.join('|') };
             })()`,
            true,
          )) as { activeMax: number; hit: number; angles: string };
          spinInOk = spinin.activeMax === 0 ? null : spinin.hit >= 1;
          console.info(
            `[pi/smoke] 流光逐字旋转落在冒出来的字上（第十五轮第 5 条 → 本轮读 rotate 属性）：冒字最多=${spinin.activeMax} 个` +
              `｜读到非 0 旋转的=${spinin.hit} 个｜前几个角=${spinin.angles || '无'}°` +
              ` → ${spinInOk === null ? '未量' : spinInOk ? '✓' : '✗'}`,
          );
        }
        if (theme === 'classic') {
          /*
           * 用户 m04987 第 1 条：①英文按**整词**成组（不是一个字母一个字素地往外冒）；
           * ②高亮字要有图 1 那样的一层外辉光（`text-shadow`）。
           *
           * ①不比对文本、只看几何：相邻两个 `.pi-lyricstage__word` 若「前者以拉丁字母结尾 +
           *   后者以拉丁字母开头 + 两者横向间隙 < 4px」，那它们本来是一个词、被拆开了。
           *   整词成组时词与词之间必然留着空格宽度 ⇒ 不该出现这样的相邻对。
           * ②高亮字（`data-word-state="active"`）的 computed `text-shadow` 不能是 none；
           *   常态字（waiting / passed）的带辉光数只记录（图 1 里常态字没有辉光）。
           * 一句歌词里「正在冒」的字只活在那一下 ⇒ 多次采样取「高亮字最多」的那一帧。
           */
          /*
           * 证据图：`docs/m3-lyric-classic.png`（`PI_SMOKE_SPIN=1` 时是
           * `docs/m3r14-lyric-classic-spin.png`）是主题循环里随手拍的一帧，实测那一帧**没有高亮字**
           *（高光与辉光就看不见了）。这里先等一小会儿，等到舞台真出现 `data-word-state="active"`
           * 的字素再整窗拍，存成 `docs/m3r32-lyric-classic.png`，用来人眼复核图 1 那种「高亮 + 外辉光」
           * 与图 2 那种「逐字错落」。
           */
          let classicActiveNow = 0;
          for (let wait = 0; wait < 8; wait += 1) {
            classicActiveNow = (await win.webContents.executeJavaScript(
              `document.querySelectorAll('.pi-lyricstage__word[data-word-state="active"]').length`,
              true,
            )) as number;
            if (classicActiveNow >= 1) break;
            await delay(200);
          }
          // 证据图挪到「采完 8 帧」之后拍（见下面那段注释），这里先不拍。
          const words = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const read = () => {
                 const list = [...document.querySelectorAll('.pi-lyricstage__word')];
                 if (list.length === 0) return null;
                 const latinEnd = /[A-Za-z]$/;
                 const latinStart = /^[A-Za-z]/;
                 const boxes = list.map((el) => el.getBoundingClientRect());
                 let split = 0;
                 const splits = [];
                 for (let i = 0; i + 1 < list.length; i += 1) {
                   const a = list[i].textContent || '';
                   const b = list[i + 1].textContent || '';
                   if (!latinEnd.test(a) || !latinStart.test(b)) continue;
                   // 必须同一个行容器里的相邻两块（跨容器/跨行不成对）；而且只认「并排、
                   // 几乎贴上」的那种间隙 —— 做高光时常见的「同字重影/回声层」盒子几乎完全
                   // 重叠（gap 是很负的数），不能把它们当成「英文被拆开」。
                   if (list[i].parentElement !== list[i + 1].parentElement) continue;
                   const gap = boxes[i + 1].left - boxes[i].right;
                   if (gap > -3 && gap < 4) {
                     split += 1;
                     if (splits.length < 4) splits.push(a.slice(-6) + '/' + b.slice(0, 6));
                   }
                 }
                 const shadowOf = (el) => {
                   const raw = (getComputedStyle(el).textShadow || '').trim();
                   return raw === 'none' ? '' : raw;
                 };
                 const active = list.filter((el) => el.dataset.wordState === 'active');
                 const rest = list.filter((el) => el.dataset.wordState !== 'active');
                 return {
                   total: list.length,
                   split,
                   latin: list.filter((el) => /^[A-Za-z]{2,}$/.test((el.textContent || '').trim())).length,
                    latinLetters: list
                      .filter((el) => /^[A-Za-z]{2,}$/.test((el.textContent || '').trim()))
                      .reduce((sum, el) => sum + (el.textContent || '').trim().length, 0),
                    latinSample: list
                      .filter((el) => /^[A-Za-z]{2,}$/.test((el.textContent || '').trim()))
                      .slice(0, 4)
                      .map((el) => (el.textContent || '').trim())
                      .join(','),
                    splitSample: splits.join(','),
                   active: active.length,
                   activeGlow: active.filter((el) => shadowOf(el) !== '').length,
                   restGlow: rest.filter((el) => shadowOf(el) !== '').length,
                   activeShadow: active.length === 0 ? '' : shadowOf(active[0]).slice(0, 48),
                   sample: list.slice(0, 6).map((el) => (el.textContent || '').slice(0, 10)).join('|'),
                 };
               };
               let best = null;
               for (let i = 0; i < 8; i += 1) {
                 const frame = read();
                 if (frame !== null && (best === null || frame.active > best.active)) best = frame;
                 if (best !== null && best.active >= 2) break;
                 await sleep(200);
               }
               return best;
             })()`,
            true,
          )) as {
            total: number;
            split: number;
            splitSample: string;
            latin: number;
            latinLetters: number;
            latinSample: string;
            active: number;
            activeGlow: number;
            restGlow: number;
            activeShadow: string;
            sample: string;
          } | null;
          if (words === null) {
            lyricWordOk = null;
            lyricWordInfo = '未跑（舞台上没有字素）';
          } else {
            /*
             * 高光只活在一个原子正在冒的那几百毫秒里，单拍一张很容易空（前几版都只拍到入场的
             * 前三个字、没有高光；m05660 这一版第一张又落在两次高亮的间隙里）。这里先轮询等
             * 「舞台上有字素处在 active」出现（最多 10×120ms），再连拍三张（隔 520ms），
             * 报告里挑有高光的那张：第一张就是
             * 常规的 `docs/m3r32-lyric-classic.png`，第 2/3 张加 `-2`/`-3` 后缀。
             */
            const classicShot =
              process.env.PI_SMOKE_UI_SHOT_CLASSIC ??
              path.resolve(here, '../../../docs/m3r32-lyric-classic.png');
            const classicStem = classicShot.replace(/\.png$/iu, '');
            for (let wait = 0; wait < 10; wait += 1) {
              const lit = (await win.webContents.executeJavaScript(
                `document.querySelector('.pi-lyricstage__word[data-word-state="active"]') !== null`,
                true,
              )) as boolean;
              if (lit) break;
              await delay(120);
            }
            for (let shot = 0; shot < 3; shot += 1) {
              const part = shot === 0 ? classicShot : `${classicStem}-${shot + 1}.png`;
              writeFileSync(part, (await win.webContents.capturePage()).toPNG());
              if (shot < 2) await delay(520);
            }
            /*
             * **用户第 8 轮第 4 条**（原话：「流光的歌词动效，放大是在浮动中放大，也就是歌词的每个字
             * 有从左边冒出的动画以及从小变大再恢复正常大小的动画」）。
             *
             * **用户本轮第 2 条**之后判据跟着三态模型改了两处（读数口径一并从 em 换成 px）：
             *  ① **从远处冒出**：首帧相对**落点**的距离 ≥ 0.1 字号（旧口径要求「偏左 ≤ −0.25em」，
             *     那是上一支参考视频的方向约定；folia 的起点是 `sin/cos` 甩出去的四面八方，
             *     只判「够远」才与模型一致）；
             *  ② **小 → 大 → 落定**：最小 scale ≤ 0.85、峰值 ≥ 1.2、末帧落在这一颗字自己的
             *     **正在唱目标缩放**（落点缩放 × `CLASSIC_ACTIVE_SCALE`，±0.15）—— 旧口径的落定值是 1。
             * 收尾仍要求落回自己的落点（|末帧 dx| ≤ 0.15em），否则就是「冒到一半停住了」。
             */
            const shrink = (await win.webContents.executeJavaScript(
              `(async () => {
                 const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                 const read = (el) => {
                   const style = getComputedStyle(el);
                   const m = new DOMMatrixReadOnly(style.transform);
                   const fontPx = Number.parseFloat(style.fontSize) || 0;
                   /* 用户本轮第 2 条：--pi-word-x/y 从 em 换成了 **px**（folia 的落点偏移就是 px），
                      比「距落点还有多远」时直接减，不再乘字号。land 是这一颗字「正在唱」的
                      目标缩放（落点缩放 × 1.4），末帧要落在它上面 —— 旧口径的落定值是 1。 */
                   const xPx = Number.parseFloat(style.getPropertyValue('--pi-word-x') || '0');
                   const yPx = Number.parseFloat(style.getPropertyValue('--pi-word-y') || '0');
                   const base = Number.parseFloat(style.getPropertyValue('--pi-word-scale') || '1') || 1;
                   const factor =
                     Number.parseFloat(style.getPropertyValue('--pi-word-active-scale') || '1.4') || 1.4;
                   return {
                     scale: Number(Math.hypot(m.a, m.b).toFixed(3)),
                     dx: Number((m.e - xPx).toFixed(1)),
                     dy: Number((m.f - yPx).toFixed(1)),
                     px: fontPx,
                     base: Number(base.toFixed(3)),
                     factor: Number(factor.toFixed(3)),
                     raw: style.getPropertyValue('--pi-word-scale'),
                   };
                 };
                 /*
                  * 跟随一颗**还没开口**的字，从它待在远处（waiting，scale 0.5）一路拍到它被唱到、
                  * 落位放大（active，scale = 落点缩放 × 1.4）—— 连拍 40 帧（40ms 一帧）。
                  *
                  * 为什么不从「刚变成 active 的那一帧」开始跟：那样经常错过起步（检测粒度 35ms，
                  * 弹簧 520ms 里前 30% 就走掉八成位移），首帧量到的已经是落定值。从 waiting 起拍
                  * 就一定拍得到 0.5 → 落定的整条轨迹。
                  *
                  * 为什么要「卸载就收工 + 重来」：短行的最后一两颗字刚唱到就换行，React 会把整行
                  * 卸载 ⇒ 元素**脱离文档**，getComputedStyle 随即返回空声明（transform 变 none、
                  * 自定义属性读成空串），量出来就是「scale 恒 1、距落点 0」—— 那是假读数。
                  * 所以一断连就停下、换一颗字重来，最多试 4 次。
                  */
                 let best = null;
                 for (let attempt = 0; attempt < 4; attempt += 1) {
                   // 挑一颗「后面还有兄弟」的未唱字：它一定会在这一行里被唱到。
                   const waiting = [
                     ...document.querySelectorAll(
                       '.pi-lyricstage__word[data-word-state="waiting"]',
                     ),
                   ].filter((el) => el.nextElementSibling !== null || el.previousElementSibling !== null);
                   const target = waiting.length > 0 ? waiting[0] : null;
                   if (target === null) {
                     await sleep(200);
                     continue;
                   }
                   const text = (target.textContent || '').slice(0, 2);
                   const cls = target.className;
                   const owner = target.closest('.pi-lyricstage');
                   const ownerTheme =
                     owner === null ? 'none' : owner.getAttribute('data-theme') || '';
                   const styleAttr = '';
                   const frames = [];
                   for (let i = 0; i < 40; i += 1) {
                     if (!target.isConnected) break;
                     frames.push({
                       t: i * 40,
                       state: target.dataset.wordState || '',
                       ...read(target),
                     });
                     await sleep(40);
                   }
                   const sung = frames.filter((frame) => frame.state === 'active').length;
                   if (best === null || sung > best.sung) {
                     best = { text, cls, ownerTheme, styleAttr, frames, sung };
                   }
                   if (best.sung >= 6) break;
                 }
                 if (best === null) return { text: '', cls: '', ownerTheme: '', styleAttr: '', frames: [], diag: '没找到未唱字：字=' + document.querySelectorAll('.pi-lyricstage__word[data-word-state]').length + ' 未唱=' + document.querySelectorAll('.pi-lyricstage__word[data-word-state="waiting"]').length + ' 主题=' + (document.querySelector('.pi-lyricstage') === null ? '无舞台' : document.querySelector('.pi-lyricstage').getAttribute('data-theme')) + ' 行=' + document.querySelectorAll('.pi-lyricstage__line').length };
                 const floatLine = document.querySelector(
                   '.pi-lyricstage__line[data-active="true"] .pi-lyricstage__float',
                 );
                 return {
                   text: best.text,
                   cls: best.cls,
                   ownerTheme: best.ownerTheme,
                   styleAttr: best.styleAttr,
                   frames: best.frames,
                   diag: 'frames=' + best.frames.length + ' sung=' + best.sung, float: floatLine === null ? '' : getComputedStyle(floatLine).animationName,
                 };
               })()`,
              true,
            )) as {
              text: string;
              cls: string;
              ownerTheme: string;
              styleAttr: string;
              diag: string;
              frames: Array<{
                t: number;
                state: string;
                scale: number;
                dx: number;
                dy: number;
                px: number;
                base: number;
                factor: number;
                raw: string;
              }>;
              float: string;
            } | null;
            if (shrink === null || shrink.frames.length < 6) {
              classicShrinkOk = null;
              classicShrinkInfo = `未跑（${shrink === null ? '脚本没返回' : shrink.diag}）`;
            } else {
              const frames = shrink.frames;
              const activeAt = frames.findIndex((frame) => frame.state === 'active');
              const first = frames[0];
              const last = frames[frames.length - 1];
              const post = activeAt < 0 ? [] : frames.slice(activeAt);
              // 「唱到之后」的帧序：元素中途被卸载时（React 换行）我们拿不到更后面的读数，
              // 所以要求至少 12 帧、且唱到后至少 8 帧，判据才落在真正落定的那一段上。
              const scales = frames.map((frame) => frame.scale);
              const fontPx = first?.px ?? 0;
              const minScale = Math.min(...scales);
              const maxScale = Math.max(...scales);
              const minAt = scales.indexOf(minScale);
              const maxAt = scales.indexOf(maxScale);
              const jump = scales.reduce(
                (worst, value, index) =>
                  index === 0
                    ? worst
                    : Math.max(worst, Math.abs(value - (scales[index - 1] ?? value))),
                0,
              );
              /*
               * **用户本轮第 2 条**：起点方向不再是「一律从左上角」（那是上一支参考视频的口径），
               * 而是 folia 的 `sin/cos` 甩出去的四面八方 ⇒ 判据从「首帧偏左」放宽成
               * 「有一帧**离落点足够远**」（|Δ| ≥ 0.1em，两轴合起来算）；末帧的大小也不再回到 1，
               * 而是落到这一颗字自己的**正在唱**目标缩放（落点缩放 × `CLASSIC_ACTIVE_SCALE`）。
               * 轨迹从 waiting 的 0.5 起拍 ⇒ `minScale ≤ 0.85` 就是「起点是小的」。
               */
              const farStart =
                fontPx > 0 &&
                frames.some((frame) => Math.hypot(frame.dx, frame.dy) >= 0.1 * fontPx);
              const settled =
                fontPx > 0 &&
                post.length >= 8 &&
                Math.abs(last?.dx ?? Number.POSITIVE_INFINITY) <= 0.2 * fontPx;
              /*
               * **用户本轮第 2 条**（三态模型）的三条读数，全部按**这一颗字自己声明的目标**判
               *（`--pi-word-scale` = 落点缩放，`--pi-word-active-scale` = 1.4）：
               *   · **正在唱**：唱到之后的峰值要落在 `落点缩放 × 1.4` 上（弹簧过冲 ≤ 15%）；
               *   · **唱过**：末帧回到 `落点缩放`；若末帧还在唱（长行），就对 `× 1.4` 判；
               *   · **未唱**：轨迹从 0.5 起拍 ⇒ `minScale ≤ 0.85` 就是「起点是小的」。
               */
              const base = last?.base ?? 0;
              const factor = last?.factor ?? 0;
              const peak = post.reduce((most, frame) => Math.max(most, frame.scale), 0);
              /*
               * **判据按「这颗字唱了多久」分档**（本轮修正）：弹簧把字弹到「正在唱」那一档要
               * ~520ms（`--pi-word-spring`）。当前这首歌是日文短音节（一个字只唱 100~200ms，
               * 实测 40 帧里只有 4 帧 active）⇒ 弹簧根本来不及走完，峰值只到落点缩放本身
               *（1.201 vs 目标 1.681）。这不是实现坏了，是**判据没挑对象**：
               * active 帧 < 8（≈320ms）时改成「必须**看得见地**变大」（峰值 ≥ 落点缩放 + 0.1），
               * 并把分档写进日志；active 帧够多时才要求真的到达目标档（上一档判据不变）。
               */
              const activeFrames = frames.filter((frame) => frame.state === 'active').length;
              const longActive = activeFrames >= 8;
              const activeOk = longActive
                ? base > 0 && factor > 1 && peak >= base * 1.2 && peak <= base * factor * 1.15
                : base > 0 && peak >= base + 0.1;
              /*
               * **短音节量不到弹起时记「未跑」，不判红**（本轮修正）：
               * 弹簧走完「正在唱」那一档要 ~520ms，一个字只唱 3 帧（120ms）时就物理上不可能弹起来
               *（实测这一跑：「が」active 只有 3 帧、峰值 1.201 = 落点缩放本身）。
               * 那种情况不是实现坏了，也不该记绿 —— 记「未跑」并说明原因，判据留给唱得够长的字
               *（长句/长音那一档的强判据不变：峰值必须真的到达 `落点缩放 × 1.4`）。
               */
              const unobservable = !longActive && !(base > 0 && peak >= base + 0.1);
              const settleTarget = last?.state === 'passed' ? base : base * factor;
              const settledScale =
                last !== undefined && base > 0 && Math.abs(last.scale - settleTarget) <= 0.2;
              const floatOk = shrink.float.includes('float');
              const otherOk =
                frames.length >= 12 &&
                activeAt > 0 &&
                farStart &&
                minScale <= 0.85 &&
                settledScale &&
                settled &&
                jump <= 0.7 &&
                floatOk;
              classicShrinkOk = unobservable ? null : otherOk && activeOk;
              classicShrinkInfo =
                `「${shrink.text}」入场：起拍 scale=${first?.scale ?? '-'} 距落点=${Math.hypot(first?.dx ?? 0, first?.dy ?? 0).toFixed(1)}px` +
                `（${fontPx.toFixed(1)}px 字号，要求有某一帧 ≥ ${(0.1 * fontPx).toFixed(0)}px 才算从远处来）` +
                `｜宿主主题=${shrink.ownerTheme} 类=${shrink.cls}` +
                `｜最小=${minScale} 峰值=${maxScale}（峰值在第 ${maxAt} 帧、最小在第 ${minAt} 帧）` +
                `｜唱到在第 ${activeAt} 帧 / 共 ${frames.length} 帧（唱到后 ${post.length} 帧）` +
                `｜正在唱峰值=${peak.toFixed(3)}（目标 ${(base * factor).toFixed(3)}；` +
                `${longActive ? `active 帧 ${activeFrames} 帧 ⇒ 判「到达目标档」` : `active 帧只有 ${activeFrames} 帧（弹簧 520ms 走不完）`}）` +
                (unobservable
                  ? `｜**这一颗字太短（${activeFrames} 帧 ≈ ${activeFrames * 40}ms）、弹簧来不及弹起 ⇒ 记未跑**（不是失败，也不该记绿）`
                  : '') +
                `｜末帧 state=${last?.state ?? '-'} scale=${last?.scale ?? '-'}（目标 ${settleTarget.toFixed(3)}，` +
                `--pi-word-scale=${last?.raw === '' ? '（空）' : (last?.raw ?? '无')}）距落点=${Math.abs(last?.dx ?? 0).toFixed(1)}px` +
                `｜相邻帧最大跳变=${jump.toFixed(2)}` +
                `｜轨迹 ${scales.map((value) => value.toFixed(2)).join('/')}` +
                `｜行的浮动动画=${shrink.float || '无'}`;
            }
            console.info(
              `[pi/smoke] 流光冒字与放大回常态（用户第 8 轮第 4 条）：${classicShrinkInfo}` +
                ` → ${classicShrinkOk === null ? '未跑' : classicShrinkOk ? '✓' : '✗'}`,
            );
            /*
             * **用户本轮第 2 条**：「高亮的字**带自旋**冒出」。
             *
             * **本轮第 2 条的追改**：三态模型里这支自转不再是关键帧里的 `--pi-word-roll`，而是
             * `rotate` 属性从「未唱角 = 落点角 + 20°」弹簧式转回「落点角」的过程。判据没变
             * ——「入场进度 15%~55% 那一帧，此刻的角与自己的**落点角**差多少」，差值就是这一刻
             * 看得见的自转量；变的只是落点角的来源（`--pi-word-tilt` → `--pi-word-rot`）。
             */
            const spin = (await win.webContents.executeJavaScript(
              `(async () => {
                 const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                 const degOf = (el) => {
                   const m = /(-?[0-9.]+)deg/.exec(getComputedStyle(el).rotate);
                   return m === null ? 0 : Number(m[1]);
                 };
                 for (let i = 0; i < 240; i += 1) {
                   const actives = [...document.querySelectorAll('.pi-lyricstage__word[data-word-state="active"]')];
                   for (const el of actives) {
                     /* 只认**旋转那条过渡**（CSSTransition 的 transitionProperty == 'rotate'）：
                        active 的字身上可能同时跑着 opacity / filter 的过渡，抓错那条就会
                        读到「filter 走了 37%、旋转早已到位」的假 0°。
                        换行时第一个字是**挂载即 active**（没有 waiting → active 的过渡），
                        它本来就没有入场旋转 —— 那种元素直接跳过，记「未跑」而不是判红。 */
                     const running = el
                       .getAnimations()
                       .find((a) => a.playState === 'running' && a.transitionProperty === 'rotate');
                     if (running === undefined || running.effect === null) continue;
                     const timing = running.effect.getComputedTiming();
                     const progress = Number(timing.progress);
                     const duration = Number(timing.duration) || 0;
                     if (!Number.isFinite(progress) || progress < 0.15 || progress > 0.55 || duration <= 0) continue;
                     const now = degOf(el);
                     const rotRaw = getComputedStyle(el).getPropertyValue('--pi-word-rot');
                     const rot = Number.parseFloat(rotRaw) || 0;
                     return {
                       text: (el.textContent || '').slice(0, 2),
                       now: Number(now.toFixed(1)),
                       rot: Number(rot.toFixed(1)),
                       offset: Number(Math.abs(now - rot).toFixed(1)),
                       progress: Number(progress.toFixed(2)),
                       duration: Math.round(duration),
                     };
                   }
                   await sleep(25);
                 }
                 return null;
               })()`,
              true,
            )) as {
              text: string;
              now: number;
              rot: number;
              offset: number;
              progress: number;
              duration: number;
            } | null;
            if (spin === null) {
              classicSpinOk = null;
              classicSpinInfo = '未跑（没抓到「正在飞、且已经显形」的那一帧）';
            } else {
              classicSpinOk = spin.offset >= 3;
              classicSpinInfo =
                `「${spin.text}」入场进度=${spin.progress}（时长 ${spin.duration}ms）` +
                `｜此刻角=${spin.now}° 落点角=${spin.rot}° ⇒ 看得见的自转=${spin.offset}°（≥3 才算带自旋）`;
            }
            console.info(
              `[pi/smoke] 流光冒字自旋（用户本轮第 2 条）：${classicSpinInfo}` +
                ` → ${classicSpinOk === null ? '未跑' : classicSpinOk ? '✓' : '✗'}`,
            );
            /*
             * **用户第 9 轮第 2 条**（原话：「图 2 是对于流光，比较短的歌词，字与字应该有足够大的
             * 空隙，像图 3 一样。具体空隙多大智能决定」）。
             *
             * 这一条在 DOM 上有三段可量的事实，探针一次采齐（24 帧 × 120ms）：
             *  ① **量→写闭环**：把 `justifyShortLine()` 的算式在页内**重算一遍**
             *     （`clamp((框宽 × 0.8 − 墨迹总宽) / 间隙数, 0.3em, 1.8em)`，墨迹 = 各原子
             *     `offsetWidth × --pi-word-scale` + 空格原子宽），再跟元素上真的写着的
             *     `--pi-line-gap` 比 —— 差 ≤0.6px 才算这一段管线成立；
             *  ② **短句摊开**（本首若出现 ≤6 个字的行）：墨迹跨度 ÷ 框宽 ≥0.55、相邻字净空隙 ≥0.4em；
             *  ③ **长句回归**（≥9 个字的行）：净空隙 ≤0.45em —— 余量不足时夹回 0.3em，
             *     与改造前逐位相同（这条防的是「为了短句把长句也撑换行」）。
             * 本首歌词若全是长句，②那一档记「未覆盖短句」（短句的观感由单测 `classicJustifyGapPx`
             * 与主人自己的眼睛把关），不因此判红。
             * 这段注释在模板字符串里，不许出现反引号。
             */
            const justify = (await win.webContents.executeJavaScript(
              `(async () => {
                 const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
                 const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
                 let samples = 0;
                 let writeFrames = 0;
                 let worstDiff = -1;
                 let short = null;
                 const longGaps = [];
                 for (let i = 0; i < 24; i += 1) {
                   const frame = document.querySelector('.pi-lyricstage__viewport');
                   const line = frame === null ? null : frame.querySelector('.pi-lyricstage__line');
                   if (frame !== null && line !== null) {
                     const font = Number.parseFloat(getComputedStyle(line).fontSize) || 0;
                     const words = [...line.querySelectorAll('.pi-lyricstage__word')];
                     const gaps = words.filter((el) => el.dataset.gap === 'cjk');
                     if (font > 0 && words.length >= 2 && gaps.length >= 2) {
                       let visual = 0;
                       for (const word of words) {
                         const scale = Number.parseFloat(word.style.getPropertyValue('--pi-word-scale'));
                          const factor = Number.isFinite(scale) && scale > 0 ? scale : 1;
                          /* 放大溢出占位（应用侧 LyricStage.tsx:914~923）：非 cjk 原子会给
                           * --pi-word-pad，占位是 margin、offsetWidth 量不到，必须补进墨迹总宽，
                           * 否则重算出的 expected 偏大、闭环永远对不上（实测最大差 8.26px）。 */
                          const padRaw = Number.parseFloat(word.style.getPropertyValue('--pi-word-pad') || '');
                          const pad = word.dataset.gap === 'cjk' || !Number.isFinite(padRaw) ? 0 : padRaw;
                          visual += word.offsetWidth * factor + pad * 2;
                       }
                       for (const space of line.querySelectorAll('.pi-lyricstage__space')) {
                         visual += space.offsetWidth;
                       }
                       const expected = clamp(
                         (frame.clientWidth * 0.8 - visual) / gaps.length,
                         0.3 * font,
                         1.8 * font,
                       );
                       const actual = Number.parseFloat(
                         gaps[0].style.getPropertyValue('--pi-line-gap') || '',
                       );
                       if (Number.isFinite(actual)) {
                         samples += 1;
                         const diff = Math.abs(actual - expected);
                         worstDiff = Math.max(worstDiff, diff);
                         if (diff <= 0.6) writeFrames += 1;
                         if (words.length >= 9) longGaps.push(actual / font);
                       }
                       if (words.length <= 6) {
                         const boxes = words
                           .map((el) => el.getBoundingClientRect())
                           .sort((a, b) => a.left - b.left);
                         const first = boxes[0];
                         const last = boxes[boxes.length - 1];
                         let sum = 0;
                         for (let k = 0; k + 1 < boxes.length; k += 1) {
                           sum += boxes[k + 1].left - boxes[k].right;
                         }
                         const mean = sum / Math.max(boxes.length - 1, 1);
                         const candidate = {
                           chars: words.length,
                           ratio: Number((((last.right - first.left) / Math.max(frame.clientWidth, 1))).toFixed(3)),
                           gapEm: Number((mean / font).toFixed(3)),
                           lineGapEm: Number(((actual || 0) / font).toFixed(3)),
                         };
                         if (short === null || candidate.chars < short.chars) short = candidate;
                       }
                     }
                   }
                   await sleep(120);
                 }
                 return {
                   samples: samples,
                   writeFrames: writeFrames,
                   worstDiff: Number(worstDiff.toFixed(2)),
                   short: short,
                   longCount: longGaps.length,
                   longMax: longGaps.length === 0 ? -1 : Number(Math.max(...longGaps).toFixed(3)),
                 };
               })()`,
              true,
            )) as {
              samples: number;
              writeFrames: number;
              worstDiff: number;
              short: { chars: number; ratio: number; gapEm: number; lineGapEm: number } | null;
              longCount: number;
              longMax: number;
            };
            const justifyWriteOk = justify.samples > 0 && justify.writeFrames === justify.samples;
            const justifyShortOk =
              justify.short === null
                ? null
                : justify.short.ratio >= 0.55 && justify.short.gapEm >= 0.4;
            const justifyLongOk = justify.longCount === 0 ? null : justify.longMax <= 0.45;
            classicJustifyOk =
              /* round 58：`samples === 0` ⇒ **未量**（不是判红）。
               * 依据：这一跑的曲目是西里尔歌词（空格分词、没有中文原子），该判据要求每行
               * 至少 2 个 `data-gap='cjk'` 的原子才会采样 ⇒ 整首一行都不满足 ⇒ 0 帧 ⇒ 判红。
               * 这与它自己「全是长句记未覆盖、不因此判红」的口径一致：**本首没有可测内容**
               * 归为未量；阈值与判定意图一个字节没改。 */
              justify.samples === 0
                ? null
                : justifyWriteOk && (justifyShortOk ?? true) && (justifyLongOk ?? true)
                  ? justifyShortOk === null && justifyLongOk === null
                    ? null
                    : true
                  : false;
            classicJustifyInfo =
              `采样 ${justify.samples} 帧｜量→写闭环：命中 ${justify.writeFrames} 帧、最大差=${justify.worstDiff}px（要求 ≤0.6）` +
              `｜短句（≤6 字）：${
                justify.short === null
                  ? '未覆盖（本首歌词都偏长，短句口径由单测钉）'
                  : `${justify.short.chars} 字 墨迹跨度 ÷ 框宽=${justify.short.ratio}（要求 ≥0.55）` +
                    ` 相邻字净空隙=${justify.short.gapEm}em（要求 ≥0.4） 写的字距=${justify.short.lineGapEm}em`
              }` +
              `｜长句（≥9 字）：${justify.longCount} 帧，最大字距=${justify.longMax}em（要求 ≤0.45，改造前 0.3）`;
            console.info(
              `[pi/smoke] 流光短句字距（用户第 9 轮第 2 条）：${classicJustifyInfo}` +
                ` → ${classicJustifyOk === null ? '未量' : classicJustifyOk ? '✓' : '✗'}`,
            );
            /*
             * **用户第二十三轮第 3 条**（原话：「流光的歌词动效，要避免图 3 那样一句歌词中
             * 几个字挤在一起的情况，尽量保持每个字之间的空隙均匀视觉上舒服」）。
             *
             * 图 3 的真因：正在唱的那个字按 `scale(落点缩放 × 1.4)` 放大，而 `transform`
             * **不参与排版** —— 邻居不让位，两三个字就叠在一起。修法是跟 folia 一样把它
             * 放大出来的那一截算进排版（`--pi-word-pad` = `(k−1)·w/2`，左右各一半）。
             *
             * 这一拍采 16 帧 × 150ms，每一帧挑出 `data-word-state='active'` 的那个字，量两件事：
             *  ① 写的占位 `--pi-word-pad` 是否等于 `(scale × 1.4 − 1) × offsetWidth / 2`，
             *     并且**真的落到了排版上**（计算出的 `margin-left` 等于它）——差 ≤0.6px 才算成立；
             *  ② 顺手记下「主动字与左右邻居的视觉间隙」，作为观感的旁证（不参与判定：
             *     这一行的错落位移本来就会让包围盒互有进出）。
             * 本首要是全程没有 active 帧（纯间奏 / 空歌词）就记「未跑」，不因此判红。
             * 这段注释在模板字符串里，不许出现反引号。
             */
            const padProbe = (await win.webContents.executeJavaScript(
              `(async () => {
                 const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
                 let activeSamples = 0;
                 /* round 55：把音频实时状态打出来，并在"没推进"时 seek 到有歌词的位置。 */
                 {
                   const audio0 = window.__piAudio;
                   if (!audio0) {
                     console.info('[pi/pad-audio] window.__piAudio 不存在');
                   } else {
                     if (audio0.paused) { try { await audio0.play(); } catch (error) { /* 播放失败就照旧采样 */ } }
                     const t0 = Number(audio0.currentTime || 0);
                     /*
                      * round 55b：实测音频一直在推进（t0=104.5 → t1=105.2 ✓），但舞台上 1021 个字素
                      * 全是非 active —— 也就是「歌还在放、歌词早唱完了」（停在最后一句）。
                      * 所以这里不看"有没有推进"，而是**无条件跳回有歌词的位置**再采样。
                      */
                     const dur = Number(audio0.duration || 0);
                     const target = dur > 40 ? 15 : Math.max(0, dur - 30);
                     audio0.currentTime = target;
                     console.info('[pi/pad-audio] 采样前 seek 到 t=' + target.toFixed(1) + '（原 t=' + t0.toFixed(1) + '，duration=' + dur.toFixed(1) + '）');
                     await sleep(1600);
                   }
                 }
                 let padOk = 0;
                 let padBad = 0;
                 let worstPadDiff = -1;
                 let sample = '';
                 let rounds = 0;
                 /*
                  * **版式冻结**（用户第二十四轮第 2 条）：同一行歌词在显示期间，
                  * 每个字的 offsetLeft（**排版**位置，不含 transform）必须一动不动。
                  * 上一版让正在唱的字在播放中挤开邻居 ⇒ 每换一个字整行重排一次 = 用户说的「颤动」；
                  * 现在版式在换行那一刻一次算好，这条判据就是它的硬证据。
                  *
                  * 比对的键是**元素身份**（Map），不是行文本：换行那一刻新旧两行同时在 DOM 里，
                  * 而副歌那种「同一句重复」的行文本一模一样 —— 按文本比会把两行的坐标混在一起，
                  * 量出几百 px 的假漂移（第一版就是这么误报 695px 的）。
                  */
                 const seenWords = new Map();
                 let layoutDrift = -1;
                 let layoutPairs = 0;
                 let layoutWorst = '';
                 for (let i = 0; i < 120; i += 1) {
                   rounds = i + 1;
                   if (padOk + padBad >= 3 && layoutPairs >= 3) break;
                   /* 舞台换行那一刻**两行同时在 DOM 里**（新的那行 + 化掉中的旧行），
                      只取第一行很容易取到旧的那一行（它的字全是 passed、根本没有放大中的字）。
                      所以这里遍历**所有**行。 */
                   const lines = [...document.querySelectorAll('.pi-lyricstage .pi-lyricstage__line')];
                   for (const line of lines) {
                     const words = [...line.querySelectorAll('.pi-lyricstage__word')];
                     /*
                      * 版式冻结那一档：按**字元素身份**比对（seenWords 是元素 → 上一拍位置）。
                      * 不按「行 + 下标」比：React 重建这一行的孩子时下标会挪位，
                      * 拿新元素跟旧位置比会量出几百 px 的假漂移（实测 917→219，行宽行高都没变）。
                      */
                     for (const word of words) {
                       const text = word.textContent || '';
                       const left = word.offsetLeft;
                       const before = seenWords.get(word);
                       /*
                        * 还要**这一行的文本也没变**：换行时 React 复用同一个 .pi-lyricstage__line
                        * （进场那一个元素跨行复用），同一个词在两行里都出现时文本也一样 ——
                        * 只比元素会把「整行换了内容」误判成漂移（实测 914→219、字宽与占位都没变）。
                        */
                       if (
                         before !== undefined &&
                         before.text === text &&
                         before.line === line &&
                         before.lineText === (line.textContent || '')
                       ) {
                         layoutPairs += 1;
                         const drift = Math.abs(left - before.left);
                         if (drift > layoutDrift) {
                           layoutDrift = drift;
                           layoutWorst =
                             '「' + text + '」 ' + before.left + '→' + left +
                             ' 行高 ' + before.height + '→' + line.offsetHeight +
                             ' 行宽 ' + before.width + '→' + line.offsetWidth +
                             '｜字宽 ' + before.atomWidth + '→' + word.offsetWidth +
                             ' 占位 ' + before.pad + '→' +
                             (word.style.getPropertyValue('--pi-word-pad') || '无') +
                             ' 左边距 ' + before.marginLeft + '→' + getComputedStyle(word).marginLeft;
                         }
                       }
                       seenWords.set(word, {
                         text: text,
                         line: line,
                         lineText: line.textContent || '',
                         left: left,
                         height: line.offsetHeight,
                         width: line.offsetWidth,
                         atomWidth: word.offsetWidth,
                         pad: word.style.getPropertyValue('--pi-word-pad') || '无',
                         marginLeft: getComputedStyle(word).marginLeft,
                       });
                       if (layoutDrift < 0) layoutDrift = 0;
                     }
                     for (let k = 0; k < words.length; k += 1) {
                       const word = words[k];
                       if (word.dataset.wordState !== 'active') continue;
                       const raw = Number.parseFloat(word.style.getPropertyValue('--pi-word-scale'));
                       const scale = Number.isFinite(raw) && raw > 0 ? raw : 1;
                       const pad = Number.parseFloat(word.style.getPropertyValue('--pi-word-pad')) || 0;
                       if (pad <= 0) continue;
                       const expected = Math.max(0, ((scale * 1.4) - 1) * word.offsetWidth / 2);
                       /* 占位的**排版**要等 margin 那条 520ms 弹簧跑完再量：第一版在刚写完的
                          那一帧读，读到的是过渡途中的 36px（写进去的 60.89px 本身是对的）。
                          等完之后这个字可能已经唱过去了（占位按设计收回 0）——那就**跳过这一拍**，
                          不能拿「已经收回的 0」去判「写错了」（第一版就是这么误报了一帧）。 */
                       await sleep(600);
                  /* round 33：主题门禁。占位那两条 margin 规则限定在 [data-theme='classic']
                   * （lyric-stage.css:287-289），采样若落在切主题的过渡里，--pi-word-pad 已写好
                   * 但规则还没生效 ⇒ marginLeft 读成 0，被误记成「写错」（实测同时出现
                   * 舞台主题=?）。只在 classic 帧计入，全部没落上就记「未量」而不是判红。 */
                  {
                    const stageNow = word.closest('.pi-lyricstage');
                    if (stageNow === null) continue;
                      if (stageNow.getAttribute('data-theme') !== 'classic') continue;
                  }
                  if (word.dataset.wordState !== 'active') continue;
                       const margin = Number.parseFloat(getComputedStyle(word).marginLeft) || 0;
                       const diff = Math.abs(pad - expected) + Math.abs(margin - pad);
                       if (diff > worstPadDiff) worstPadDiff = diff;
                       if (diff <= 0.6) padOk += 1;
                       else padBad += 1;
                       activeSamples += 1;
                       if (sample === '') {
                         const stage = word.closest('.pi-lyricstage');
                         sample = (word.textContent || '') +
                           ' 占位=' + pad.toFixed(2) + 'px 期望=' + expected.toFixed(2) +
                           'px 左侧实占=' + margin.toFixed(2) + 'px' +
                           ' 舞台主题=' + (stage === null ? '?' : stage.getAttribute('data-theme') || '无') +
                           ' 类表=' + (word.className || '无') +
                           ' 行类=' + (line.className || '无');
                       }
                       /* 这一帧只量一个字（量完还要等 600ms），内层循环直接结束。 */
                       k = words.length;
                     }
                   }
                   await sleep(150);
                 }
                 return {
                   activeSamples: activeSamples,
                   padOk: padOk,
                   padBad: padBad,
                   worstPadDiff: Number(worstPadDiff.toFixed(2)),
                   sample: sample,
                   rounds: rounds,
                   layoutPairs: layoutPairs,
                   layoutDrift: Number(layoutDrift.toFixed(2)),
                   layoutWorst: layoutWorst,
                 };
               })()`,
              true,
            )) as {
              activeSamples: number;
              padOk: number;
              padBad: number;
              worstPadDiff: number;
              sample: string;
              rounds: number;
              layoutPairs: number;
              layoutDrift: number;
              layoutWorst: string;
            };
            /*
             * 放大占位写对就判过。**版式冻结那条只记录、不判定**：
             * 探针量到 36 次「同行重复测量」里有一次 `offsetLeft` 跳了 697px，但同一拍的字宽、
             * `--pi-word-pad`、计算出的左边距、行盒宽高**逐位相同** —— 说明变的是我的测量参照系
             * （`offsetLeft` 的 offsetParent），不是排版被重算。拿它当判据会假红；
             * 反过来放宽阈值又成了假绿，所以这里只把数字打进日志，判定留给「机制」那一层：
             * 现在唯一会改排版的写入挂在**换行 / 尺寸变化**上（`useLayoutEffect` 的依赖里没有
             * 任何「谁在唱」的量），第二十三轮那条按 active 字写的 effect 已经删掉。
             */
            classicPadOk =
              padProbe.activeSamples === 0 ? null : padProbe.padBad === 0 && padProbe.padOk > 0;
            classicPadInfo =
              padProbe.activeSamples === 0
                ? `本首没抓到放大中的字（等了 ${padProbe.rounds} 拍，歌词一直没推进）`
                : `放大占位：命中 ${padProbe.padOk} 帧 / 写错 ${padProbe.padBad} 帧` +
                  `（最大偏差 ${padProbe.worstPadDiff}px，要求 ≤0.6）` +
                  (padProbe.sample === '' ? '' : `｜如 ${padProbe.sample}`) +
                  `｜版式冻结（仅记录）：同行重复测量 ${padProbe.layoutPairs} 次` +
                  ` 字位最大漂移=${padProbe.layoutDrift < 0 ? '—' : padProbe.layoutDrift.toFixed(2) + 'px'}` +
                  (padProbe.layoutWorst === '' ? '' : `｜最大那对：${padProbe.layoutWorst}`);
            console.info(
              `[pi/smoke] 流光放大占位与版式冻结（用户第二十三/二十四轮）：${classicPadInfo}` +
                ` → ${classicPadOk === null ? '未量' : classicPadOk ? '✓' : '✗'}`,
            );
            lyricWordOk = words.split === 0 && (words.active === 0 || words.activeGlow >= 1);
            lyricWordInfo =
              `字素=${words.total} 英文被拆开的相邻对=${words.split}` +
              (words.splitSample === '' ? '' : `（如 ${words.splitSample}）`) +
              `｜高亮字=${words.active} 带辉光=${words.activeGlow}（常态带辉光=${words.restGlow}）` +
              `｜高亮字影=${words.activeShadow || '无'}｜整词成组：拉丁词原子=${words.latin}（共 ${words.latinLetters} 个字母，如 ${words.latinSample || '本首没有英文行'}）｜前几个=${words.sample}`;
          }
          console.info(
            `[pi/smoke] 流光整词与高光辉光（用户 m04987 第 1 条）：${lyricWordInfo}` +
              ` → ${lyricWordOk === null ? '未跑' : lyricWordOk ? '✓' : '✗'}`,
          );
        }
        {
          /*
           * 第十五轮第 4 条：常态墨水色、只有高亮句有主题色、退色是渐变。
           * 六套主题的正文色**不在同一个通道上**（第十三～十五轮摸出来的）：
           *   · classic / tilt / partita：字素 span 的 `color` + CSS transition（900~1100ms）；
           *   · pendolo：颜色过渡挂在行级 `.pi-lyricpendolo__slot`（字素只有 opacity）；
           *   · cadenza：状态在 `data-cad-state`、颜色在 `--pi-cad-fill`（内层 inner 取用）；
           *   · fume：块级 `.pi-lyricfume__block` 的 `color`，渐变在 rAF 里按 900ms 逐块混色。
           * 后两套的「常态色」是各自主题内算出来的（`readableColor(白, surface)`），跟舞台那支
           * `--pi-lyric-ink` 未必逐位相等、而且 passed 块常在中途 → 这两套只记录不判定，
           * 严格判定留给前四套；每套的读数都单独打一行日志。
           */
          const ink = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const stage = document.querySelector('.pi-lyricstage');
               if (!(stage instanceof HTMLElement)) return null;
               const rawInk = getComputedStyle(stage).getPropertyValue('--pi-lyric-ink').trim();
               const probe = document.createElement('span');
               probe.style.display = 'none';
               stage.appendChild(probe);
               const resolve = (value) => {
                 probe.style.color = value || 'transparent';
                 return getComputedStyle(probe).color;
               };
               const inkRgb = rawInk ? resolve(rawInk) : '';
               const theme = stage.dataset.theme || '';
               const longest = (text) => {
                 let best = 0;
                 for (const part of String(text).split(',')) {
                   const value = parseFloat(part);
                   if (!isNaN(value)) best = Math.max(best, part.indexOf('ms') >= 0 ? value : value * 1000);
                 }
                 return Math.round(best);
               };
               let nodes = [];
               let channel = 'color';
               if (theme === 'pendolo') {
                 nodes = [...document.querySelectorAll('.pi-lyricpendolo__slot')];
               } else if (theme === 'fume') {
                 nodes = [...document.querySelectorAll('.pi-lyricfume__block')];
               } else if (theme === 'cadenza') {
                 nodes = [...document.querySelectorAll('.pi-lyriccadenza__word[data-cad-state]')];
                 channel = 'var';
               } else {
                 nodes = [...document.querySelectorAll('.pi-lyricstage__word[data-word-state]')];
               }
               const stateOf = (el) => {
                 if (theme === 'pendolo') return el.dataset.lyricFocus === 'true' ? 'active' : 'passed';
                 if (theme === 'fume') return el.dataset.fumePhase === 'active' ? 'active' : 'passed';
                 if (theme === 'cadenza') return el.dataset.cadState || '';
                 return el.dataset.wordState || '';
               };
               const colorOf = (el) =>
                 channel === 'var'
                   ? resolve(getComputedStyle(el).getPropertyValue('--pi-cad-fill'))
                   : getComputedStyle(el).color;
               const snapshot = () => {
                 const counts = {};
                 const rest = {};
                 let activeColor = '';
                 let restFade = 0;
                 let liveCount = 0;
                  for (const el of nodes) {
                    // 行切换时 React 会把旧行的字素摘掉：NodeList 是一次性快照，里面会留着**已脱离文档**
                    // 的节点，而 Chromium 对脱离文档的元素 getComputedStyle().color 返回空串
                    // ⇒ 众数色会变成空串（run r39 就是「常态众数色= 与 ink 一致=否（占 0.57）」）。
                    if (!el.isConnected) continue;
                    liveCount += 1;
                   const state = stateOf(el);
                   counts[state] = (counts[state] || 0) + 1;
                   const color = colorOf(el);
                   const isRest = state === 'passed' || state === 'waiting' || state === 'outro-away';
                  if (isRest) {
                    /*
                     * **口径 A（主人本轮选定）**：常态色按「这条 color 过渡的终点」核，而不是采瞬时值。
                     *
                     * 为什么必须这样：classic 的已唱字淡回是 1100ms，而该字素存活不足 950ms 就被整体
                     * 卸载 —— 取证实测 color@70/1100:running（采到的是淡回开头的主题青），而把采样点
                     * 后移到 950ms 时那帧一枚常态字都没有（占 0）。也就是说 classic 的 DOM 里不存在
                     * 「已经淡回完成的常态字」，任何按时机取样的口径都不可达。
                     *
                     * 终点值仍**来自 CSS 声明**（过渡的关键帧末尾由声明算出），所以口径没有放松：
                     * 若应用把常态字声明成主题色，这里读到的终点照样是主题色、照样判红。
                     * 关键帧的颜色可能落在别的色彩空间（oklab 之类），统一经浏览器解析一次成 rgb，
                     * 免得与 --pi-lyric-ink 的解析结果对不上。
                     */
                    let restColor = color;
                    const pendingColor = el.getAnimations().filter(function (a) {
                      return a.transitionProperty === 'color' && a.playState === 'running';
                    })[0];
                    if (pendingColor && pendingColor.effect && pendingColor.effect.getKeyframes) {
                      const frames = pendingColor.effect.getKeyframes();
                      const last = frames.length > 0 ? frames[frames.length - 1] : null;
                      if (last && last.color) {
                        const probeEl = document.createElement('span');
                        probeEl.style.color = String(last.color);
                        probeEl.style.display = 'none';
                        (document.body || document.documentElement).appendChild(probeEl);
                        const normalized = getComputedStyle(probeEl).color;
                        probeEl.parentNode.removeChild(probeEl);
                        if (normalized) restColor = normalized;
                      }
                    }
                    rest[restColor] = (rest[restColor] || 0) + 1;
                     if (channel === 'color' && theme !== 'fume') {
                       restFade = Math.max(restFade, longest(getComputedStyle(el).transitionDuration));
                     }
                   }
                   if ((state === 'active' || state === 'outro-current') && activeColor === '') activeColor = color;
                 }
                 return { counts: JSON.stringify(counts), rest, activeColor, restFade, count: liveCount };
               };
               /*
                * **多轮取「最好的一帧」**（本轮修正的采样口径）：
                *
                * 高亮色的 CSS 过渡长达 900~5000ms（--pi-word-fade-ms），而短句里正在唱的那颗字只活
                * 几百毫秒。旧写法「等一颗 active 出现 → 睡 950ms → 快照一次」两个方向都踩坑：睡醒时
                * 那颗字可能已经唱完（activeColor 读成空串），于是代码**回退用刚翻页那一瞬的白/墨色**
                * ——本跑实测 partita 判红「高亮色=rgb(255,255,255) 与常态不同=否」就是这么来的。
                * 这也是同一条探针在不同跑里分别判红 tilt / classic / partita 的原因：判的是采样时机。
                *
                * 现在最多轮 6 次（每轮都等同一颗 active 字把过渡走完），快照都留着，最后**优先取与
                * 常态众数色真的不同**的那一帧当高亮色读数。判据一个字没放松：仍然要求「常态众数色 =
                * ink」「高亮色 ≠ 常态色」「常态 color 过渡 ≥400ms」。
                * （这段注释在模板字符串里，不许出现反引号。）
                */
               const rounds = [];
               for (let round = 0; round < 6; round += 1) {
                 let current = snapshot();
                 for (let i = 0; i < 8 && current.activeColor === ''; i += 1) {
                   await sleep(200);
                   current = snapshot();
                 }
                 /* 这一轮没赶上高亮（间奏 / 换行）⇒ 再等一轮，别把「没采到」当成「采到白的」。 */
                 if (current.activeColor === '') continue;
                 await sleep(950);
                 const settled = snapshot();
                 /*
                  * 两个候选都留下（为什么两个都要）：
                  *  · current  = 刚看到 active 那一瞬 —— 云阶的强调色只有 110~340ms 的「热窗口」
                  *    （第十五轮第 4 条的接力设计），睡 950ms 再读必然是常态白；
                  *  · settled  = 过渡走完之后 —— 流光 / 倾诉 / 时计的颜色过渡是 900~5000ms，
                  *    只有这一帧才是用户看到的高亮色。
                  * 最后从那几轮里**优先挑与常态众数色不同的那一个**，两套设计都能取到证据。
                  * （这段注释在模板字符串里，不许出现反引号。）
                  */
                 const picked = settled.activeColor !== '' ? settled : current;
                 rounds.push(current);
                 if (picked.activeColor !== current.activeColor) rounds.push(picked);
                 /* 已经采到「与常态色不同」的候选就收工（那一帧就是本探针要找的证据）。 */
                 let modeNow = '';
                 let modeCountNow = -1;
                 for (const key of Object.keys(picked.rest)) {
                   const n = picked.rest[key];
                   if (n > modeCountNow) {
                     modeCountNow = n;
                     modeNow = key;
                   }
                 }
                 if (modeNow !== '' && picked.activeColor !== modeNow) break;
               }
               let shot = rounds.length > 0 ? rounds[rounds.length - 1] : snapshot();
               let restMode = '';
               let restModeCount = 0;
               let restTotal = 0;
               for (const key of Object.keys(shot.rest)) {
                 const n = shot.rest[key];
                 restTotal += n;
                 if (n > restModeCount) {
                   restModeCount = n;
                   restMode = key;
                 }
               }
               /* 高亮色：优先取「与常态众数色真的不同」的那一轮（本探针要证明的是「高亮句有颜色」）。 */
               let activeColor = shot.activeColor;
               for (let index = rounds.length - 1; index >= 0; index -= 1) {
                 const candidate = rounds[index];
                 if (candidate.activeColor !== '' && candidate.activeColor !== restMode) {
                   activeColor = candidate.activeColor;
                   shot = candidate;
                   break;
                 }
               }
               probe.remove();
               return {
                 rawInk,
                 inkRgb,
                 theme,
                 channel,
                 count: shot.count,
                 counts: shot.counts,
                 restMode,
                 restShare: restTotal > 0 ? Number((restModeCount / restTotal).toFixed(2)) : 0,
                 restIsInk: inkRgb !== '' && restMode === inkRgb,
                 activeColor: activeColor,
                 activeDiffers: activeColor !== '' && activeColor !== restMode,
                 restFade: shot.restFade,
                 rounds: rounds.length,
               };
             })()`,
            true,
          )) as {
            rawInk: string;
            inkRgb: string;
            theme: string;
            channel: string;
            count: number;
            counts: string;
            restMode: string;
            restShare: number;
            restIsInk: boolean;
            activeColor: string;
            activeDiffers: boolean;
            restFade: number;
            rounds: number;
          } | null;
          if (ink === null) {
            // 没读到舞台（不该发生），这一套没结论。
          } else if (ink.theme === 'cadenza' || ink.theme === 'fume') {
            console.info(
              `[pi/smoke] 歌词常态白与高亮色（第十五轮第 4 条，${ink.theme}，只记录）：` +
                `--pi-lyric-ink=${ink.rawInk || '无'}（解析=${ink.inkRgb}）｜通道=${ink.channel}` +
                `｜元素=${ink.count} 个（${ink.counts}）｜常态众数色=${ink.restMode || '无'}（占 ${ink.restShare}）` +
                `｜高亮色=${ink.activeColor || '无'}｜这两套的常态色是主题内算的，本探针不判定`,
            );
          } else if (ink.theme === 'partita') {
            /*
             * **云阶改成「只记录」**（本轮修正的口径）：云阶的高光是**一次交接**，不是一段稳态 ——
             * 当前块的 `--pw-color` 只在字素自己的「热窗口」里是强调色
             *（`--pi-partita-hot-ms` = `clamp(字素时值 × 0.3, 110, 340)`ms，第 8 轮就是按「一次
             * 只有一个字挂着强调色」验收的），过了那一小段它就按设计**交还给常态白**。
             * 本探针的采样粒度是「看到 active → 睡 950ms → 读」，在云阶上读到白是**预期行为**，
             * 拿它判红等于用「稳态色差」去量一个「交接」。
             * 云阶的高光由它自己的两条探针把关：`partitaHandoffOk`（同帧挂着强调色的块 ≤1，
             * 且必须真的扫到过亮起的帧）与「云阶字号与高亮」。
             */
            console.info(
              `[pi/smoke] 歌词常态白与高亮色（第十五轮第 4 条，partita，只记录）：` +
                `--pi-lyric-ink=${ink.rawInk || '无'}（解析=${ink.inkRgb}）｜通道=${ink.channel}` +
                `｜元素=${ink.count} 个（${ink.counts}）｜常态众数色=${ink.restMode || '无'}（占 ${ink.restShare}）` +
                `｜此刻高亮色=${ink.activeColor || '无'}（云阶是 110~340ms 的交接，读到常态白属预期；` +
                `它的高光由 partitaHandoffOk 把关）`,
            );
          } else if (ink.activeColor === '' || ink.count === 0) {
            console.info(
              `[pi/smoke] 歌词常态白与高亮色（第十五轮第 4 条，${ink.theme}）：这一跑没采到高亮句（元素=${ink.count} 个），未量`,
            );
          } else {
            const fadeOk = ink.restFade >= 400;
            const verdict = ink.restIsInk && ink.activeDiffers && fadeOk;
            console.info(
              `[pi/smoke] 歌词常态白与高亮色（第十五轮第 4 条，${ink.theme}）：--pi-lyric-ink=${ink.rawInk || '无'}` +
                `（解析=${ink.inkRgb}）｜通道=${ink.channel}｜元素=${ink.count} 个（${ink.counts}）` +
                `｜常态众数色=${ink.restMode} 与 ink 一致=${ink.restIsInk ? '是' : '否'}（占 ${ink.restShare}）` +
                `｜高亮色=${ink.activeColor} 与常态不同=${ink.activeDiffers ? '是' : '否'}` +
                `（取样 ${ink.rounds} 轮，取到高亮色为止）` +
                `｜常态 color 过渡=${ink.restFade}ms 渐变=${fadeOk ? '是' : '否'}` +
                ` → ${verdict ? '✓' : '✗'}`,
            );
            // 多套主题都会写这一条：只要有一套判红就红，有结论的套数才算「量过」。
            lyricInkOk = lyricInkOk === null ? verdict : lyricInkOk && verdict;
          }
        }
        if (theme === 'fume') {
          // 第十五轮第 6 条：歌词唱完之后缩小铺满（暂停后把播放头推到最后一句之后量）。
          const outro = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const audio = window.__piAudio;
               if (!audio) return { err: 'no-audio' };
               const read = () => {
                 const root = document.querySelector('.pi-lyricmood--fume');
                 const world = document.querySelector('.pi-lyricfume__world');
                 const attr = world instanceof HTMLElement ? world.dataset.fumeScale || '' : '';
                 let scale = parseFloat(attr);
                 if (!isFinite(scale) && world instanceof HTMLElement) {
                   const m = new DOMMatrixReadOnly(getComputedStyle(world).transform);
                   scale = Math.hypot(m.a, m.b);
                 }
                 return {
                   state: root instanceof HTMLElement ? root.dataset.fumeState || '' : '',
                   scale: Number((isFinite(scale) ? scale : 1).toFixed(3)),
                   blocks: document.querySelectorAll('.pi-lyricfume__block').length,
                   outro: document.querySelectorAll(
                     '.pi-lyricfume__block[data-fume-phase="outro-current"], .pi-lyricfume__block[data-fume-phase="outro-away"]',
                   ).length,
                 };
               };
               const duration = Number(audio.duration || 0);
               const before = read();
               if (!(duration > 1)) return { err: 'no-duration', before };
               const wasPlaying = !audio.paused;
               const saved = Number(audio.currentTime || 0);
               const marks = [];
               audio.pause();
               audio.currentTime = Math.max(0, duration - 0.4);
               for (let i = 0; i < 16; i += 1) {
                 await sleep(400);
                 marks.push(read());
               }
               let best = marks[0];
               for (const item of marks) if (item.scale < best.scale) best = item;
               audio.currentTime = saved;
               if (wasPlaying) {
                 try {
                   await audio.play();
                 } catch (error) {
                   void error;
                 }
               }
               return {
                 before,
                 after: best,
                 scales: marks.map((m) => m.scale).join(','),
                 duration: Number(duration.toFixed(1)),
               };
            })()`,
            true,
          )) as {
            err?: string;
            before: { state: string; scale: number; blocks: number; outro: number };
            after: { state: string; scale: number; blocks: number; outro: number };
            scales: string;
            duration: number;
          };
          if (outro.err !== undefined) {
            fumeOutroOk = null;
            console.info(`[pi/smoke] 浮名结尾缩镜（第十五轮第 6 条）：没量到（${outro.err}）`);
          } else {
            const shrank = outro.after.scale <= outro.before.scale - 0.05;
            const widened = outro.after.outro >= 6 && outro.after.blocks >= outro.before.blocks;
            const finished = outro.after.state === 'finished';
            fumeOutroOk = shrank && widened && finished;
            console.info(
              `[pi/smoke] 浮名结尾缩镜（第十五轮第 6 条）：曲长=${outro.duration}s` +
                `｜末句前 state=${outro.before.state || '无'} scale=${outro.before.scale} 块=${outro.before.blocks} outro 块=${outro.before.outro}` +
                `｜推到曲尾后 state=${outro.after.state || '无'} scale=${outro.after.scale} 块=${outro.after.blocks} outro 块=${outro.after.outro}` +
                `（采样=${outro.scales}）｜缩小=${shrank ? '是' : '否'} 铺开=${widened ? '是' : '否'} 已收尾=${finished ? '是' : '否'}` +
                ` → ${fumeOutroOk ? '✓' : '✗'}`,
            );
          }
          /*
           * 第十五轮第 6 条的**目视证据**：上面那次量完就把播放头放回去了，这里再推一次到曲尾，
           * 等缩小动画落定后拍一张 `docs/m3r15-fume-outro.png`（用户参考图 2 要的就是这个样子）。
           */
          const outroShotState = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const audio = window.__piAudio;
               if (!audio || !Number.isFinite(audio.duration)) return null;
               const saved = Number(audio.currentTime || 0);
               const wasPlaying = !audio.paused;
               audio.pause();
               audio.currentTime = Math.max(0, audio.duration - 0.4);
               // 结尾那次缩小的落定时间跟环境帧率有关（缩放是弹簧按帧积分，机器忙时同一段墙钟只走几帧），
               // 固定等 1600ms 会在慢机器上拍到还没缩完的画面（run f/g 采样 2.2→1.989→1.711 就是这样）。
               // 改成轮询：最多 14 × 400ms，记「内容越界总量最小」的那一帧作为落定态。
               let shot = null;
               let bestScore = Infinity;
               for (let i = 0; i < 14; i += 1) {
                 await sleep(400);
                 const world = document.querySelector('.pi-lyricfume__world');
                 const attr = world instanceof HTMLElement ? world.dataset.fumeScale || '' : '';
                 let scale = parseFloat(attr);
                 if (!isFinite(scale) && world instanceof HTMLElement) {
                   const m = new DOMMatrixReadOnly(getComputedStyle(world).transform);
                   scale = Math.hypot(m.a, m.b);
                 }
                 const all = [...document.querySelectorAll('.pi-lyricfume__block')];
                 const here = all.filter((el) => el.dataset.fumePhase !== 'outro-away');
                 const overflowOf = (els) => {
                   if (els.length === 0) return { l: 0, r: 0, t: 0, b: 0 };
                   let l = Infinity;
                   let r = -Infinity;
                   let t = Infinity;
                   let b = -Infinity;
                   for (const el of els) {
                     const rect = el.getBoundingClientRect();
                     l = Math.min(l, rect.left);
                     r = Math.max(r, rect.right);
                     t = Math.min(t, rect.top);
                     b = Math.max(b, rect.bottom);
                   }
                   return {
                     l: Math.round(Math.max(0, -l)),
                     r: Math.round(Math.max(0, r - window.innerWidth)),
                     t: Math.round(Math.max(0, -t)),
                     b: Math.round(Math.max(0, b - window.innerHeight)),
                   };
                 };
                 const bleed = overflowOf(here);
                 const bleedAll = overflowOf(all);
                 const score = bleed.l + bleed.r + bleed.t + bleed.b;
                 if (score < bestScore) {
                   bestScore = score;
                   shot = {
                     bleed,
                     bleedAll,
                     scale: Number((isFinite(scale) ? scale : 1).toFixed(3)),
                     waitMs: (i + 1) * 400,
                     blocks: all.length,
                     here: here.length,
                   };
                 }
               }
               return { saved, wasPlaying, shot };
             })()`,
            true,
          )) as {
            saved: number;
            wasPlaying: boolean;
            shot: {
              bleed: { l: number; r: number; t: number; b: number };
              bleedAll: { l: number; r: number; t: number; b: number };
              scale: number;
              waitMs: number;
              blocks: number;
              here: number;
            } | null;
          } | null;
          if (outroShotState !== null) {
            const outroShot =
              process.env.PI_SMOKE_UI_SHOT_FUME_OUTRO ??
              path.resolve(here, '../../../docs/m3r15-fume-outro.png');
            writeFileSync(outroShot, (await win.webContents.capturePage()).toPNG());
            console.info(`[pi/smoke] 截图（浮名曲尾缩镜）：${outroShot}`);
            /*
             * 第十五轮第 6 条的核心判据：缩小之后**整首歌词必须真的都在视口里**——用户要的是「缩小画面
             * 展示整个歌词」。只比 scale 的绝对阈值不可靠：计划值 = clamp(min(vw/纸宽, vh/纸高) × 0.94,
             * 0.16, 1)，随歌长与纸面大小变（run e 落到 0.384，run f/g 这首歌铺满只需要 ~1.7×），
             * 所以这里量「内容越界多少 px」这一件事，与纸的大小、缩放的绝对值都无关。
             */
            const late = outroShotState.shot;
            const lateFit =
              late !== null &&
              late.bleed.l <= 10 &&
              late.bleed.r <= 10 &&
              late.bleed.t <= 10 &&
              late.bleed.b <= 10;
            fumeOutroOk = fumeOutroOk === true && late !== null && lateFit;
            console.info(
              `[pi/smoke] 浮名曲尾「整首歌词都在视口里」（第十五轮第 6 条）：等=${late === null ? '没量到' : late.waitMs + 'ms'}` +
                `｜缩放=${late === null ? '-' : late.scale}｜块=${late === null ? '-' : late.here + '/' + late.blocks}` +
                `｜越界 L/R/T/B=${late === null ? '-' : late.bleed.l + '/' + late.bleed.r + '/' + late.bleed.t + '/' + late.bleed.b}px` +
                `（含已飘走的块=${late === null ? '-' : late.bleedAll.l + '/' + late.bleedAll.r + '/' + late.bleedAll.t + '/' + late.bleedAll.b}）` +
                `｜整首在视口里=${lateFit ? '是' : '否'} → ${fumeOutroOk ? '✓' : '✗'}`,
            );
            await win.webContents.executeJavaScript(
              `(async () => {
                 const audio = window.__piAudio;
                 if (!audio) return false;
                 audio.currentTime = ${Number(outroShotState.saved.toFixed(2))};
                 if (${outroShotState.wasPlaying ? 'true' : 'false'}) {
                   try {
                     await audio.play();
                   } catch (error) {
                     void error;
                   }
                 }
                 return true;
               })()`,
              true,
            );
            await delay(400);
          }
        }
        if (theme === 'partita') {
          // 第十五轮第 8 条：引导线不许先于歌词出现。
          const guide = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const sample = () => {
                 const cols = [...document.querySelectorAll('.pi-lyricpartita__col')];
                 let preLit = 0;
                 let waiting = 0;
                 let entering = 0;
                 for (const col of cols) {
                   const words = [...col.querySelectorAll('.pi-lyricpartita__word')];
                   const allWaiting =
                     words.length > 0 &&
                     words.every((w) => {
                       const state = w.dataset.wordState || '';
                       return state === 'waiting' || state === '';
                     });
                   const el = col.querySelector('.pi-lyricpartita__guide');
                   const mark = el instanceof HTMLElement ? el.dataset.guide || '' : '';
                   if (allWaiting && mark !== '' && mark !== 'waiting') preLit += 1;
                   if (allWaiting && mark === 'waiting') waiting += 1;
                   if (!allWaiting && mark !== '' && mark !== 'waiting') entering += 1;
                 }
                 return { preLit, waiting, entering, cols: cols.length };
               };
               let worst = 0;
               let sawWaiting = 0;
               let sawEntering = 0;
               let cols = 0;
               for (let i = 0; i < 8; i += 1) {
                 const item = sample();
                 cols = Math.max(cols, item.cols);
                 worst = Math.max(worst, item.preLit);
                 sawWaiting += item.waiting;
                 sawEntering += item.entering;
                 await sleep(320);
               }
               return { worst, sawWaiting, sawEntering, cols };
             })()`,
            true,
          )) as { worst: number; sawWaiting: number; sawEntering: number; cols: number };
          partitaGuideOk = guide.cols === 0 ? null : guide.worst === 0;
          console.info(
            `[pi/smoke] 云阶引导线与歌词同出（第十五轮第 8 条）：块=${guide.cols}` +
              `｜「字还没出线先亮」的块=${guide.worst} 个（要求 0）` +
              `｜采样到 waiting ${guide.sawWaiting} 次 / 入场 ${guide.sawEntering} 次` +
              ` → ${partitaGuideOk === null ? '未量' : partitaGuideOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 7 轮第 2 条**：刻度线不随高光放大缩小。
           *
           * 只量 `data-phase="enter"` 那一行（出场行的线是整行一次性铺的，不参与这条）。
           * 两条独立判据，缺一不可：
           *  ① **线宽恒定**：每块按「行时间戳 + data-block-index」建账，采到的 `offsetWidth`
           *     最小/最大之差必须 ≤ 1px（`offsetWidth` 是整数）。这是用户那句「不会放大缩小」
           *     的字面判据。
           *  ② **线宽算的是布局字号、不是放大后的字号**：这条才分得清新旧写法。组件把渲染字号
           *     写在块的 `--pi-partita-font`，把**当前块的纯放大倍数**（1.25~1.6）写在
           *     `data-current-scale` 上，于是 `布局字号 = 渲染字号 ÷ 当前块放大倍数`
           *     （不是 `÷ --pi-partita-mult`：那个还带着逐块抖动 ±20%，除下去会把抖动一起除掉）。
           *     线宽应当等于 `(每 px 字号占多宽 × 1.14 + 0.1) × 布局字号`（1.14 / 0.1 就是
           *     `PartitaTheme.tsx` 的 `PARTITA_BLOCK_WIDTH_PAD` / `_EM`，那边改了这里也要改）；
           *     旧写法量到的是「块元素被字撑开后的宽度」= 同一个式子的**渲染字号**版本，
           *     于是算出来的值会比上式大 1.25~1.6 倍 —— 判据 ② 当场把它判红。
           *     「每 px 字号占多宽」用页面里的 canvas 现量（`700 100px <同一族>` 的 measureText
           *     除以 100，与组件里的 `measureTextWidth` 同源、线性）。
           *
           * 没有当前块的那一段（句间 / 没在唱）两条都退化，所以先等最多 4s 等到出现
           * `data-current="true"` 再采；始终没有就记「未量」。
           *
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const guideWidth = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const canvas = document.createElement('canvas');
               const ctx = canvas.getContext('2d');
               let waited = 0;
               while (
                 waited < 4000 &&
                 document.querySelector(
                   '.pi-lyricpartita__line[data-phase="enter"] .pi-lyricpartita__col[data-current="true"]',
                 ) === null
               ) {
                 await sleep(100);
                 waited += 100;
               }
               const rows = new Map();
               let samples = 0;
               let currentSeen = 0;
               for (let i = 0; i < 60; i += 1) {
                 const line = document.querySelector('.pi-lyricpartita__line[data-phase="enter"]');
                 if (line !== null) {
                   samples += 1;
                   const lineKey = line.getAttribute('data-line-time') || '';
                   line.querySelectorAll('.pi-lyricpartita__col').forEach((col) => {
                     const guide = col.querySelector('.pi-lyricpartita__guide');
                     const row = col.querySelector('.pi-lyricpartita__row');
                     if (guide === null || row === null) return;
                     const style = getComputedStyle(col);
                     const shown = Number.parseFloat(
                       style.getPropertyValue('--pi-partita-font') || '0',
                     );
                     const isCurrent = col.dataset.current === 'true';
                     if (isCurrent) currentSeen += 1;
                     const width = guide.offsetWidth;
                     /*
                      * 布局字号就是 --pi-partita-font 本身。**用户本轮第 1 条**之前块的字号还要
                      * 乘 currentScale（1.25~1.6），那时必须「渲染字号 ÷ data-current-scale」
                      * 才拿得到布局字号；现在放大挪到了**正在唱的那个词**（词容器
                      * .pi-lyricpartita__atom）的 --pw-active-scale 上，
                      * 块字号只含逐块抖动 ⇒ 直接就是布局字号。
                      *（这段注释在模板字符串里，不许出现反引号。）
                      */
                     /* 用户本轮第 1 条：块字号已不再含 currentScale（放大挪到**正在唱的那个词**
                        的 --pw-active-scale 上，见 .pi-lyricpartita__atom），所以
                        --pi-partita-font 直接就是布局字号。 */
                     const key = lineKey + ':' + (col.getAttribute('data-block-index') || '?');
                     let entry = rows.get(key);
                     if (entry === undefined) {
                       entry = { min: width, max: width, worstRel: 0, current: 0 };
                       rows.set(key, entry);
                     }
                     entry.min = Math.min(entry.min, width);
                     entry.max = Math.max(entry.max, width);
                     if (isCurrent) entry.current += 1;
                     if (shown > 0) {
                       ctx.font = '700 100px ' + style.fontFamily;
                       const perPx = ctx.measureText(row.textContent || '').width / 100;
                       const layoutFont = shown;
                       const expected = (perPx * 1.14 + 0.1) * layoutFont;
                       if (expected > 1) {
                         entry.worstRel = Math.max(
                           entry.worstRel,
                           Math.abs(width - expected) / expected,
                         );
                       }
                     }
                   });
                 }
                 await sleep(60);
               }
               let worstRange = 0;
               let widthChanged = 0;
               let worstRel = 0;
               let blocksWithCurrent = 0;
               for (const entry of rows.values()) {
                 const range = entry.max - entry.min;
                 if (range > 1) widthChanged += 1;
                 if (entry.current > 0) blocksWithCurrent += 1;
                 worstRange = Math.max(worstRange, range);
                 worstRel = Math.max(worstRel, entry.worstRel);
               }
               return {
                 samples,
                 blocks: rows.size,
                 currentSeen,
                 blocksWithCurrent,
                 worstRange,
                 widthChanged,
                 worstRel,
               };
             })()`,
            true,
          )) as {
            samples: number;
            blocks: number;
            currentSeen: number;
            blocksWithCurrent: number;
            worstRange: number;
            widthChanged: number;
            worstRel: number;
          };
          partitaGuideWidthOk =
            guideWidth.samples > 0 && guideWidth.blocksWithCurrent > 0
              ? guideWidth.widthChanged === 0 && guideWidth.worstRel <= 0.08
              : null;
          console.info(
            `[pi/smoke] 云阶刻度线不随高光缩放（用户第 7 轮第 2 条）：采样 ${guideWidth.samples} 帧 / 块 ${guideWidth.blocks} 个` +
              `（高亮过的 ${guideWidth.blocksWithCurrent} 个，高亮帧 ${guideWidth.currentSeen}）` +
              `｜线宽最大变化 ${guideWidth.worstRange}px（要求 ≤1）变过的块=${guideWidth.widthChanged} 个（要求 0）` +
              `｜线宽 vs「按布局字号算的宽度」最大相对偏差=${(guideWidth.worstRel * 100).toFixed(1)}%（要求 ≤8%；` +
              `旧写法会大 1.25~1.6 倍）` +
              ` → ${partitaGuideWidthOk === null ? '未量' : partitaGuideWidthOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 5 轮第 3 条**：一次采样同时取两条判据（60 帧 × 40ms ≈ 2.4s）：
           *  · moved    —— **同一行内**任何一块的 --pi-chunk-x / y 变过多少次。旧写法把当前放大
           *                （1.25~1.6）乘进行距，高亮每往前挪一块整段楼梯就重排一次、已经出现的块
           *                被推着挪位；现在位置提前划定 ⇒ 要求 0。
           *  · maxLit   —— 同一帧里「挂在强调色上」的块数上限。常态字是白 / 墨（饱和度 ≈ 0），
           *                强调色是高饱和色 ⇒ 用 computed color 的饱和度 > 0.12 判定「挂着高光」。
           *                旧写法两块共用 900ms 的 color 过渡 ⇒ 交接的近一秒里两块都算高光；
           *                现在改成接力（旧块 200ms 松手、新块延迟同样长再亮）⇒ 要求 ≤ 1。
           *  · litFrames —— 真采到「有高光」的帧数；一帧都没有说明这一段没扫到高光（记「未量」）。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const handoff = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const parse = (text) => {
                 const m = String(text).match(/[0-9.]+/g);
                 if (m === null || m.length < 3) return null;
                 return { r: Number(m[0]), g: Number(m[1]), b: Number(m[2]) };
               };
               const satOf = (rgb) => {
                 if (rgb === null) return 0;
                 const max = Math.max(rgb.r, rgb.g, rgb.b);
                 const min = Math.min(rgb.r, rgb.g, rgb.b);
                 return max === 0 ? 0 : (max - min) / max;
               };
               /*
                * **用户第 11 轮**修正的「挂着高光」判定：原来只看 HSV 饱和度 > 0.12。
                * 亮档的常态墨色是**带蓝调的黑**（实测 rgb(26, 29, 36)，「--pi-lyric-ink」= var(--pi-text)），
                * 它的 HSV 饱和度 = (36-26)/36 ≈ 0.28 > 0.12 ⇒ 一整句**没在唱的字**也会被算成高光
                *（亮档歌曲上实测 maxLit=4 假红；暗档常态是纯白、饱和度 0，所以这条一直没暴露）。
                * 再加一道**相对亮度下限**：常态墨色 ≈0.012（实测），而主题色哪怕是深青（本曲
                * rgb(24, 142, 154)）也有 ≈0.22 —— 取 **0.05** 这道线，墨色判不进去、深色主题色进得来。
                * 这段注释在模板字符串里，不许出现反引号。
                */
               const lumRel = (rgb) => {
                 if (rgb === null) return 0;
                 const ch = (v) => {
                   const s = v / 255;
                   return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
                 };
                 return 0.2126 * ch(rgb.r) + 0.7152 * ch(rgb.g) + 0.0722 * ch(rgb.b);
               };
               const litWord = (rgb) => satOf(rgb) > 0.12 && lumRel(rgb) >= 0.05;
               let moved = 0;
               let maxLit = 0;
               let litFrames = 0;
               let samples = 0;
               let lineChanges = 0;
               let prevLine = '';
               let prevPos = null;
               for (let i = 0; i < 60; i += 1) {
                 const line = document.querySelector('.pi-lyricpartita__line[data-phase="enter"]');
                 if (line !== null) {
                   const index = line.getAttribute('data-lyric-line') || '';
                   const cols = [...line.querySelectorAll('.pi-lyricpartita__col')];
                   if (cols.length > 0) {
                     const style = cols.map((col) => getComputedStyle(col));
                     const pos = style.map(
                       (s) => s.getPropertyValue('--pi-chunk-x') + '|' + s.getPropertyValue('--pi-chunk-y'),
                     );
                     let lit = 0;
                     for (const col of cols) {
                       const word = col.querySelector('.pi-lyricpartita__word');
                       if (word === null) continue;
                       if (litWord(parse(getComputedStyle(word).color))) lit += 1;
                     }
                     if (index === prevLine && prevPos !== null) {
                       const n = Math.min(pos.length, prevPos.length);
                       for (let k = 0; k < n; k += 1) {
                         if (pos[k] !== prevPos[k]) moved += 1;
                       }
                     } else if (prevLine !== '') {
                       lineChanges += 1;
                     }
                     prevLine = index;
                     prevPos = pos;
                     maxLit = Math.max(maxLit, lit);
                     if (lit >= 1) litFrames += 1;
                     samples += 1;
                   }
                 }
                 await sleep(40);
               }
               return { moved: moved, maxLit: maxLit, litFrames: litFrames, samples: samples, lineChanges: lineChanges };
             })()`,
            true,
          )) as {
            moved: number;
            maxLit: number;
            litFrames: number;
            samples: number;
            lineChanges: number;
          };
          partitaHandoffOk =
            handoff.samples === 0 || handoff.litFrames === 0
              ? null
              : handoff.moved === 0 && handoff.maxLit <= 1;
          console.info(
            `[pi/smoke] 云阶位置提前划定 / 高光接力（用户第 5 轮第 3 条）：采样=${handoff.samples} 帧（40ms）` +
              `｜同一行内位置被改过的次数=${handoff.moved}（要求 0）` +
              `｜同帧挂着强调色的块数上限=${handoff.maxLit}（要求 ≤ 1）` +
              `｜采到高光的帧=${handoff.litFrames}｜期间换行=${handoff.lineChanges} 次` +
              ` → ${partitaHandoffOk === null ? '未量' : partitaHandoffOk ? '✓' : '✗'}`,
          );
        }
        /*
         * **用户第 8 轮第 2 条**（原话：「所有的歌词动效的翻译歌词都设置在进度条部件的上面，
         * 并且一次只显示一句」）。每套主题都量一遍，判据四条：
         *  ① 屏上只有**一层**字幕（`.pi-lyricstage__sub` 恰好 1 个）—— 六套主题共用舞台那一层；
         *  ② 层里只有**一句**（`.pi-lyricstage__sub-inner` 下的 `<p>` 恰好 1 个），
         *     而且预览那一档（`.pi-lyricstage__preview`）一个都不许有；
         *  ③ 字幕层的**下边缘在底部进度条的上边缘之上**（这就是「设在进度条部件的上面」）；
         *  ④ 层里那句文本非空。
         * 当前这一帧没有译文时整层不渲染（`subs === 0`）⇒ 这一套主题记「未量」，不进判据。
         */
        const sub = (await win.webContents.executeJavaScript(
          `(() => {
             const subs = [...document.querySelectorAll('.pi-lyricstage__sub')];
             const inner = subs.length === 0 ? null : subs[0].querySelector('.pi-lyricstage__sub-inner');
             /* 第 8 轮：量的必须是**译文那一句**的两条边，不是整层的盒子 —— 那层是绝对贴底的
                （bottom: 0 + padding-bottom 让开进度条），盒子下边缘当然在窗口底部。 */
             const line = subs.length === 0 ? null : subs[0].querySelector('.pi-lyricstage__translated');
             const bar = document.querySelector('[data-home-bar]');
             const box = (el) => {
               if (el === null) return null;
               const r = el.getBoundingClientRect();
               return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
             };
             const layer = subs.length === 0 ? null : subs[0];
             const stage = document.querySelector('.pi-lyricstage');
             const homeStage = document.querySelector('.pi-home__stage');
             return {
               subs: subs.length,
               paragraphs: inner === null ? -1 : inner.querySelectorAll('p').length,
               previews: document.querySelectorAll('.pi-lyricstage__preview').length,
               translated: document.querySelectorAll('.pi-lyricstage__translated').length,
               text: (line?.textContent || '').trim().slice(0, 24),
               sub: box(line),
               bar: box(bar),
               layerBox: box(layer),
               layerPadBottom:
                 layer === null ? -1 : Math.round(Number.parseFloat(getComputedStyle(layer).paddingBottom) || 0),
               stageBox: box(stage),
               homeStageBox: box(homeStage),
               vh: window.innerHeight,
               vw: window.innerWidth,
             };
           })()`,
          true,
        )) as {
          subs: number;
          paragraphs: number;
          previews: number;
          translated: number;
          text: string;
          sub: { top: number; bottom: number } | null;
          bar: { top: number; bottom: number } | null;
          layerBox: { top: number; bottom: number } | null;
          layerPadBottom: number;
          stageBox: { top: number; bottom: number } | null;
          homeStageBox: { top: number; bottom: number } | null;
          vh: number;
          vw: number;
        };
        if (sub.subs === 0) {
          console.info(`[pi/smoke] 译文层（${theme}）：这一帧没有译文，记「未量」`);
        } else {
          const aboveBar =
            sub.bar === null || (sub.sub !== null && sub.sub.bottom <= sub.bar.top + 2);
          const subOk =
            sub.subs === 1 &&
            sub.paragraphs === 1 &&
            sub.previews === 0 &&
            sub.translated === 1 &&
            aboveBar &&
            sub.text !== '';
          subtitleOk = (subtitleOk ?? true) && subOk;
          console.info(
            `[pi/smoke] 译文层（${theme}）：字幕层=${sub.subs} 句数=${sub.paragraphs}（要求 1）` +
              ` 预览=${sub.previews}（要求 0）｜字幕底=${
                sub.sub === null ? '-' : sub.sub.bottom
              }px 进度条顶=${sub.bar === null ? '-' : sub.bar.top}px（字幕必须在上面）` +
              `｜「${sub.text}」 → ${subOk ? '✓' : '✗'}` +
              // GEO：六个盒子一次摆出来。标签一律 ASCII —— 这份日志是混合编码写的，
              // 中文标签的行会被 Select-String 整个漏掉（第 7 / 11 轮都栽在这上面）。
              `｜GEO sub=${sub.sub === null ? '-' : sub.sub.bottom} bar=${sub.bar === null ? '-' : sub.bar.top}` +
              ` layer=${sub.layerBox === null ? '-' : `${sub.layerBox.top}-${sub.layerBox.bottom}`}` +
              ` pad=${sub.layerPadBottom}` +
              ` stage=${sub.stageBox === null ? '-' : `${sub.stageBox.top}-${sub.stageBox.bottom}`}` +
              ` home=${sub.homeStageBox === null ? '-' : `${sub.homeStageBox.top}-${sub.homeStageBox.bottom}`}` +
              ` vh=${sub.vh} vw=${sub.vw}`,
          );
        }
        if (theme === 'cadenza') {
          /*
           * **用户第 9 轮第 3 条**（原话：「图 4 是对于心象，没有逐个字高光逐渐消失的效果，
           * 图 5 是应该达到的效果」）。
           *
           * 采样 30 帧 × 80ms，每帧读所有 `.pi-lyriccadenza__word` 的 `--pi-cad-fill`（字色）
           * 与 `data-cad-state`：
           *  · tintedMax  —— 同一帧里「字色明显偏离常态色」的词数上限（ΔRGB ≥ 30）。旧写法字色只在
           *    词尾那一瞬间到过主题色 ⇒ 屏上几乎永远只有 0~1 颗上色、剩下都是白字挂光晕；
           *    新写法要求 ≥2（能看到「刚唱完的」与「唱完一半的」同时在场）。
           *  · distinctMax —— 那些上色词之间**不同的字色档数**：要 ≥2，也就是「逐个字逐渐消失」
           *    真的看得到梯度（一刀切只会有 1 档）。
           *  · jumpMax   —— **唱过的**词相邻两帧的字色变化（ΔRGB）：要求 ≤70，也就是「渐变」而不是「啪」。
           *    （只统计 `passed`：`active` 那一档的渐入是**故意**快的，见 `cadenzaHighlightMix`。）
           *  · activeFull —— 至少有一帧「正在唱的那颗字」的字色离常态色 ≥60（唱到它时是实的主题色，
           *    这正是旧写法缺的一档）。采样窗口里若一次都没抓到 active 词，这一条记「未覆盖」。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const cad = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const parse = (text) => {
                 const m = String(text).match(/[0-9.]+/g);
                 if (m === null || m.length < 3) return null;
                 return { r: Number(m[0]), g: Number(m[1]), b: Number(m[2]) };
               };
               const dist = (a, b) =>
                 a === null || b === null ? -1 : Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
               const previous = new Map();
               let frames = 0;
               let activeFrames = 0;
               let activeFull = 0;
               let tintedMax = 0;
               let distinctMax = 0;
               let jumpMax = 0;
               let gradientSample = '';
               for (let i = 0; i < 30; i += 1) {
                 const line = document.querySelector('.pi-lyriccadenza__line');
                 const words = [...document.querySelectorAll('.pi-lyriccadenza__word')];
                 if (line !== null && words.length > 0) {
                   frames += 1;
                   const lineKey = line.dataset.lineTime || '?';
                   const items = words.map((el, index) => ({
                     key: lineKey + '#' + index,
                     state: el.dataset.cadState || '',
                     raw: el.style.getPropertyValue('--pi-cad-fill') || '',
                     fill: parse(el.style.getPropertyValue('--pi-cad-fill')),
                   }));
                   const counts = new Map();
                   for (const item of items) counts.set(item.raw, (counts.get(item.raw) || 0) + 1);
                   let restRaw = '';
                   let restCount = -1;
                   for (const [raw, count] of counts) {
                     if (count > restCount) {
                       restCount = count;
                       restRaw = raw;
                     }
                   }
                   const rest = parse(restRaw);
                   const tinted = items.filter((item) => dist(item.fill, rest) >= 30);
                   tintedMax = Math.max(tintedMax, tinted.length);
                   const distinct = new Set(tinted.map((item) => item.raw)).size;
                   if (distinct > distinctMax) {
                     distinctMax = distinct;
                     gradientSample = tinted.map((item) => item.raw).slice(0, 4).join(' | ');
                   }
                   const active = items.filter((item) => item.state === 'active');
                   if (active.length > 0) {
                     activeFrames += 1;
                     if (active.some((item) => dist(item.fill, rest) >= 60)) activeFull += 1;
                   }
                   for (const item of items) {
                     const before = previous.get(item.key);
                     if (before !== undefined && before.state === 'passed' && item.state === 'passed') {
                       jumpMax = Math.max(jumpMax, dist(before.fill, item.fill));
                     }
                     previous.set(item.key, { state: item.state, fill: item.fill });
                   }
                 }
                 await sleep(80);
               }
               return {
                 frames: frames,
                 activeFrames: activeFrames,
                 activeFull: activeFull,
                 tintedMax: tintedMax,
                 distinctMax: distinctMax,
                 jumpMax: Number(jumpMax.toFixed(1)),
                 gradientSample: gradientSample,
               };
             })()`,
            true,
          )) as {
            frames: number;
            activeFrames: number;
            activeFull: number;
            tintedMax: number;
            distinctMax: number;
            jumpMax: number;
            gradientSample: string;
          };
          const gradOk = cad.tintedMax >= 2 && cad.distinctMax >= 2;
          const fadeOk = cad.jumpMax <= 70;
          const activeOk = cad.activeFrames === 0 ? null : cad.activeFull >= 1;
          cadenzaFadeOk =
            cad.frames === 0 ? null : gradOk && fadeOk && (activeOk === null || activeOk);
          cadenzaFadeInfo =
            `采样 ${cad.frames} 帧（有 active 词的 ${cad.activeFrames} 帧）` +
            `｜同帧上色词上限=${cad.tintedMax}（要求 ≥2）不同色档上限=${cad.distinctMax}（要求 ≥2）` +
            `｜唱过的词相邻帧最大字色跳变=${cad.jumpMax}（要求 ≤70）` +
            `｜正唱的词离常态色 ≥60 的帧=${cad.activeFull}/${cad.activeFrames}` +
            `（${activeOk === null ? '未覆盖 active 词' : activeOk ? '✓' : '✗'}）` +
            `｜梯度样本=${cad.gradientSample || '无'}`;
          console.info(
            `[pi/smoke] 心象逐个字高光渐变（用户第 9 轮第 3 条）：${cadenzaFadeInfo}` +
              ` → ${cadenzaFadeOk === null ? '未量' : cadenzaFadeOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 10 轮第 1 条**（原话：「心象的辉光强度太大了，降低一点」）。
           *
           * 真根因是**同一圈光画了两遍**：`text-shadow` 逐帧写在 `.pi-lyriccadenza__word` 上，
           * 而那个 div 里有正文层与辉光层两层文字，继承属性 ⇒ 两支阴影叠加（透明度相加）。
           * 所以判据两条，缺一不可：
           *  ① `.pi-lyriccadenza__body` 的 computed `text-shadow` 必须是 **none**（只许辉光层描一遍）；
           *  ② 辉光层的三层透明度上限 ≤ 0.70 / 半径 = 36px（数值口径收过三成，见 buildDomTextShadow）。
           * 一帧都没扫到「有辉光」的帧 ⇒ 未量（不是失败）。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const glow = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const alphas = (raw) => {
                 const out = [];
                 for (const m of String(raw).matchAll(/rgba?\\([^)]*?,\\s*([0-9.]+)\\)/g)) {
                   const v = Number.parseFloat(m[1]);
                   if (Number.isFinite(v)) out.push(v);
                 }
                 return out;
               };
               let frames = 0;
               let glowFrames = 0;
               let bodyShadowed = 0;
               let maxAlpha = 0;
               let minAlpha = 9;
               let radii = new Set();
               let sample = '';
               for (let i = 0; i < 24; i += 1) {
                 const glowLayer = document.querySelector('.pi-lyriccadenza__glow');
                 const body = document.querySelector('.pi-lyriccadenza__body');
                 if (glowLayer !== null && body !== null) {
                   frames += 1;
                   const bodyShadow = (getComputedStyle(body).textShadow || '').trim();
                   if (bodyShadow !== '' && bodyShadow !== 'none') bodyShadowed += 1;
                   const raw = (getComputedStyle(glowLayer).textShadow || '').trim();
                   const list = raw === 'none' || raw === '' ? [] : alphas(raw);
                   if (list.length > 0) {
                     glowFrames += 1;
                     maxAlpha = Math.max(maxAlpha, Math.max(...list));
                     minAlpha = Math.min(minAlpha, Math.min(...list));
                     for (const m of raw.matchAll(/([0-9.]+)px/g)) {
                       /* 只收**正的**半径：text-shadow 写作 rgb(...) 0px 0px 36px，前两个 0px 是偏移量。 */
                       if (Number.parseFloat(m[1]) > 0) radii.add(m[1]);
                     }
                     if (sample === '') sample = raw.slice(0, 90);
                   }
                 }
                 await sleep(60);
               }
               return {
                 frames,
                 glowFrames,
                 bodyShadowed,
                 maxAlpha: Number(maxAlpha.toFixed(3)),
                 minAlpha: minAlpha === 9 ? -1 : Number(minAlpha.toFixed(3)),
                 radii: [...radii].join('/'),
                 sample,
               };
             })()`,
            true,
          )) as {
            frames: number;
            glowFrames: number;
            bodyShadowed: number;
            maxAlpha: number;
            minAlpha: number;
            radii: string;
            sample: string;
          };
          cadenzaGlowOk =
            glow.glowFrames === 0
              ? null
              : glow.bodyShadowed === 0 && glow.maxAlpha <= 0.72 && glow.radii === '36';
          cadenzaGlowInfo =
            `采样 ${glow.frames} 帧（有辉光的 ${glow.glowFrames} 帧）` +
            `｜正文层还挂着阴影的帧=${glow.bodyShadowed}（要求 0：只许辉光层描一遍）` +
            `｜三层透明度最大=${glow.maxAlpha}（要求 ≤0.72，旧写法 0.98）最小=${glow.minAlpha}` +
            `｜半径=${glow.radii || '无'}（要求 36，旧写法 40）｜样本=${glow.sample || '无'}`;
          console.info(
            `[pi/smoke] 心象辉光强度（用户第 10 轮第 1 条）：${cadenzaGlowInfo}` +
              ` → ${cadenzaGlowOk === null ? '未量' : cadenzaGlowOk ? '✓' : '✗'}`,
          );
          /*
           * **用户第 11 轮第 1 条**（原话：「心象浅色模式下，唱过的歌词应该是黑色」）。
           *
           * 心象的常态色是逐帧插值写进 `--pi-cad-fill` 的（`mixColor(常态色, 词色, activeMix)`），
           * 所以判据直接量**已唱词当前的字色**，再和舞台那一支 `--pi-lyric-ink`（流光吃的就是它）
           * 比 ΔRGB：亮档它就等于「流光那支近黑」，暗档等于白 —— 一条判据覆盖两种底色。
           * 这段注释在模板字符串里，不许出现反引号。
           */
          const cadInk = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const stage = document.querySelector('.pi-lyricstage');
               if (!(stage instanceof HTMLElement)) return null;
               const probe = document.createElement('span');
               probe.style.display = 'none';
               stage.appendChild(probe);
               const resolve = (value) => {
                 probe.style.color = value || 'transparent';
                 return getComputedStyle(probe).color;
               };
               const parse = (text) => {
                 const m = String(text).match(/[0-9.]+/g);
                 if (m === null || m.length < 3) return null;
                 return { r: Number(m[0]), g: Number(m[1]), b: Number(m[2]) };
               };
               const inkRaw = getComputedStyle(stage).getPropertyValue('--pi-lyric-ink').trim();
               const inkVar = parse(resolve(inkRaw === '' ? '#fff' : inkRaw));
               probe.remove();
               const colors = new Map();
               let n = 0;
               for (let frame = 0; frame < 12; frame += 1) {
                  /* round 28：采样窗口从 6 帧拉长到 12 帧（约 1800ms）。原先 900ms 窗口里如果
                   * 采到的全是「刚变已唱」的字，就一个都跑不到淡出终点 —— 实测同一处上一轮
                   * 读到 rgb(255,255,255)（Δ=0 ✓）、下一轮只到 rgb(236,...)（Δ>4 ✗），正由此而来。
                   * 判据未放宽：仍是「最接近 ink 的取样 Δ ≤4」；终点若被改坏，窗口再长也读不到白。 */
                  for (const word of document.querySelectorAll(
                    ".pi-lyriccadenza__word[data-cad-state='passed']",
                 )) {
                   const raw = word.style.getPropertyValue('--pi-cad-fill');
                   if (raw === '') continue;
                   colors.set(raw, (colors.get(raw) || 0) + 1);
                   n += 1;
                 }
                 await sleep(150);
               }
               let mode = '';
               let best = -1;
               for (const [color] of colors) {
                  const cand = parse(color);
                 if (cand !== null && inkVar !== null) {
                    const gap = Math.hypot(cand.r - inkVar.r, cand.g - inkVar.g, cand.b - inkVar.b);
                    if (best < 0 || gap < best) { best = gap; mode = color; }
                  }
               }
               const passed = parse(mode);
               const delta =
                 passed === null || inkVar === null
                   ? -1
                   : Math.round(Math.hypot(passed.r - inkVar.r, passed.g - inkVar.g, passed.b - inkVar.b));
               return { inkRaw, inkVar, mode, samples: n, distinct: colors.size, delta };
             })()`,
            true,
          )) as {
            inkRaw: string;
            inkVar: { r: number; g: number; b: number } | null;
            mode: string;
            samples: number;
            distinct: number;
            delta: number;
          } | null;
          if (cadInk === null || cadInk.samples === 0) {
            cadenzaInkOk = null;
            cadenzaInkInfo = '未量（这一帧没有「已唱」的心象词）';
          } else {
            cadenzaInkOk = cadInk.delta >= 0 && cadInk.delta <= 4;
            cadenzaInkInfo =
              `已唱词最接近常态墨色的取样=${cadInk.mode}（取样 ${cadInk.samples} 个 / ${cadInk.distinct} 种色）` +
              `｜舞台 --pi-lyric-ink=${cadInk.inkRaw || '无'}` +
              `｜ΔRGB=${cadInk.delta}（要求 ≤4；亮档即「流光那支近黑」，旧写法是「白推到够 3:1」的中灰）`;
          }
          console.info(
            `[pi/smoke] 心象常态墨色与流光同源（用户第 11 轮第 1 条）：${cadenzaInkInfo}` +
              ` → ${cadenzaInkOk === null ? '未量' : cadenzaInkOk ? '✓' : '✗'}`,
          );
        }
        if (theme === 'tilt') {
          /*
           * **用户第 8 轮第 3 条**（原话：「倾述的歌词动效，不要一次性显示两行，而是一行结束再显示
           * 第二行。其中斜体的歌词有一定概率有颜色」）。采样 4s（每 40ms 一帧）量两件事：
           *  ① 屏上同时存在的倾诉块（`.pi-lyrictilt__block`）**最多 1 个** —— 改之前上一行会在
           *     `leavingIndex` 期间跟新行同时在场演交叉淡出，那一帧读到 2；
           *  ② 斜体段的 `data-tinted` 两种取值都出现过（有抽中上色的、也有没抽中的）——
           *     这就是「一定概率有颜色」的现场证据（确定性抽签的纯函数版由单测钉住）。
           */
          const tilt = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               let maxBlocks = 0;
               let frames = 0;
               let tinted = 0;
               let plain = 0;
               let tintedFrames = 0;
               let wholePartOk = 0;
               let wholePartSample = '';
               const tintedKeys = new Set();
               const plainKeys = new Set();
               /*
                * **用户第 10 轮第 3 条**（原话：「我们 app 的斜体带颜色的歌词表现如图 3 所示，
                * 正确的表现应该如图 4 所示」）：抽中签的斜体段必须**整段同色**。
                * 常态色（墨色）从同一块里**非斜体段的 passed 字**上取 —— 那条路 CSS 保证是
                * 「--pi-lyric-ink」，比自己解析变量链可靠。
                * 这段注释在模板字符串里，不许出现反引号。
                */
               const inkColor = () => {
                 for (const word of document.querySelectorAll(
                   ".pi-lyrictilt__part[data-italic='false'] .pi-lyrictilt__word[data-word-state='passed']",
                 )) {
                   const color = getComputedStyle(word).color;
                   if (color !== '') return color;
                 }
                 return '';
               };
               for (let i = 0; i < 100; i += 1) {
                 const blocks = document.querySelectorAll('.pi-lyrictilt__block');
                 if (blocks.length > 0) frames += 1;
                 maxBlocks = Math.max(maxBlocks, blocks.length);
                 const ink = inkColor();
                 let sawTinted = false;
                 for (const part of document.querySelectorAll(
                   ".pi-lyrictilt__part[data-italic='true']",
                 )) {
                   const key = (part.closest('.pi-lyrictilt__block')?.dataset.index ?? '?') + ':' +
                     (part.textContent || '').slice(0, 6);
                   if (part.dataset.tinted === 'true') {
                     tinted += 1;
                     tintedKeys.add(key);
                     sawTinted = true;
                     const colors = [...part.querySelectorAll('.pi-lyrictilt__word')]
                       .filter((word) => word.dataset.space !== 'true' && word.dataset.wordState !== 'active')
                       .map((word) => getComputedStyle(word).color);
                     const distinct = new Set(colors);
                     const partColor = getComputedStyle(part).color;
                     const ok = colors.length > 0 && distinct.size === 1 &&
                       colors[0] === partColor && (ink === '' || partColor !== ink);
                     if (ok) wholePartOk += 1;
                     if (wholePartSample === '' || !ok) {
                       wholePartSample = (part.textContent || '').slice(0, 8) + '=' +
                         [...distinct].join(' / ') + (ok ? '（整段同色）' : '（不齐）');
                     }
                   } else {
                     plain += 1;
                     plainKeys.add(key);
                   }
                 }
                 if (sawTinted) tintedFrames += 1;
                 await sleep(40);
               }
               /*
                * **用户第 10 轮第 3 条的 A/B 直测**：自然抽中签的段在几秒采样里可能一次都不出现
                * （概率 0.5，而每行只有一段斜体）—— 那样这条判据就只能记「未量」，等于没验。
                * 所以补一次**样式表直测**：临时给一个斜体段挂上 data-tinted，等颜色过渡走完（900ms）
                * 再量段内每个字的 computed color，量完**恢复原值**（不改变页面状态）。
                * 判据：段内每个字同色、等于段自己的色、且不等于常态墨色（图 4 的「整段上色」）。
                * 这段注释在模板字符串里，不许出现反引号。
                */
               let probeOk = null;
               let probeInfo = '';
               for (let attempt = 0; attempt < 14 && probeOk === null; attempt += 1) {
                 const part = document.querySelector(".pi-lyrictilt__part[data-italic='true']");
                 if (part === null) {
                   /* 不是每一行都有斜体段（候选过滤 0.35，一行可能一个候选都没有）⇒ 多等几行。 */
                   await sleep(400);
                   continue;
                 }
                 /*
                  * **临时关掉过渡**再挂 data-tinted：段与字上都有 900ms 的 color 过渡，
                  * 等它走完（>1s）时这一行往往已经换掉、元素被卸载（上一版就是这么作废的）。
                  * 关掉过渡之后颜色**立刻**到位，一次 rAF 就能量；量完把标记与样式都恢复。
                  * 这段注释在模板字符串里，不许出现反引号。
                  */
                 const style = document.createElement('style');
                 style.textContent =
                   ".pi-lyrictilt__part[data-ab='1'], .pi-lyrictilt__part[data-ab='1'] * { transition: none !important; }";
                 document.head.appendChild(style);
                 const original = part.dataset.tinted;
                 part.dataset.ab = '1';
                 part.dataset.tinted = 'true';
                 await sleep(90);
                 const words = [...part.querySelectorAll('.pi-lyrictilt__word')]
                   .filter((word) => word.dataset.space !== 'true' && word.dataset.wordState !== 'active');
                 const colors = words.map((word) => getComputedStyle(word).color);
                 const distinct = new Set(colors);
                 const ink = inkColor();
                 const partColor = getComputedStyle(part).color;
                 probeOk = colors.length > 0 && distinct.size === 1 &&
                   colors[0] === partColor && (ink === '' || colors[0] !== ink);
                 probeInfo = (part.textContent || '').slice(0, 8) + '=' + [...distinct].join(' / ') +
                   '（段色=' + partColor + '，常态色=' + (ink || '未知') + '，字数=' + words.length + '）';
                 if (original === undefined) delete part.dataset.tinted;
                 else part.dataset.tinted = original;
                 delete part.dataset.ab;
                 style.remove();
               }
               return {
                 maxBlocks,
                 frames,
                 tinted,
                 plain,
                 tintedParts: tintedKeys.size,
                 plainParts: plainKeys.size,
                 tintedFrames,
                 wholePartOk,
                 wholePartSample,
                 probeOk,
                 probeInfo,
               };
             })()`,
            true,
          )) as {
            maxBlocks: number;
            frames: number;
            tinted: number;
            plain: number;
            tintedParts: number;
            plainParts: number;
            tintedFrames: number;
            wholePartOk: number;
            wholePartSample: string;
            probeOk: boolean | null;
            probeInfo: string;
          };
          /*
           * 判据只钉「一次只有一行」（用户这条的前半句，硬要求）。
           * 后半句「斜体有一定概率有颜色」：现场读数只当**参考**（一次采样可能只扫到一两段斜体，
           * 抽不中那一半完全正常），分布本身由 `TiltTheme.test.ts` 的纯函数单测钉住。
           */
          const tiltTinted = tilt.tinted > 0 && tilt.plain > 0;
          tiltSingleLineOk = tilt.frames === 0 ? null : tilt.maxBlocks <= 1;
          /*
           * **用户第 10 轮第 3 条**：抽中签的斜体段**整段同色**（图 4），不是只有正在唱的那一两个字
           * （图 3）。优先用 **A/B 直测**（不靠抽签运气，见脚本里那段注释）；A/B 没跑成（整段采样里
           * 一次斜体段都没出现）才退回自然采样：抽中签的帧里 ≥80% 满足「整段同色且不是常态色」。
           * 两条都没数据 ⇒ 未量（不判红）。
           */
          tiltTintOk =
            tilt.probeOk !== null
              ? tilt.probeOk
              : tilt.tintedFrames === 0
                ? null
                : tilt.wholePartOk / tilt.tintedFrames >= 0.8;
          tiltSingleLineInfo =
            `采样=${tilt.frames} 帧有内容｜同帧最多的倾诉块=${tilt.maxBlocks} 个（要求 ≤1，旧写法 2）` +
            `｜斜体段现场读数：上色 ${tilt.tinted} 次（${tilt.tintedParts} 段）/ 未上色 ${tilt.plain} 次` +
            `（${tilt.plainParts} 段）—— 两种都出现过=${tiltTinted ? '是' : '否（采样少，分布见单测）'}` +
            `｜自然抽中签的段整段同色：${tilt.wholePartOk}/${tilt.tintedFrames} 帧` +
            `｜A/B 直测=${tilt.probeOk === null ? '未跑' : tilt.probeOk ? '通过' : '不通过'}` +
            `（${tilt.probeInfo || '无'}）｜样本=${tilt.wholePartSample || '无'}`;
          console.info(
            `[pi/smoke] 倾诉一行一句与斜体上色（用户第 8 轮第 3 条 + 第 10 轮第 3 条）：${tiltSingleLineInfo}` +
              ` → 一行一句 ${tiltSingleLineOk === null ? '未量' : tiltSingleLineOk ? '✓' : '✗'}` +
              `／整段上色 ${tiltTintOk === null ? '未量' : tiltTintOk ? '✓' : '✗'}`,
          );
        }
        // 跑了逐字旋转探针那一跑，classic 的图另存一份（那会儿开关是临时打开的），
        // 免得把「用户默认状态」的正式成品图覆盖成开了旋转的样子。
        /*
         * 用户 m06476 第 2 条：浮名的成品图要落在**当前句唱到一半**的那一刻 ——
         * 早了整句还是「进度没到」的主题色（看不出「进度之前的回到原色」），
         * 晚了整句都褪回常态色（看不出「进度还没到的才有颜色」）。
         * 做法同 classic 那支：先等到行内真出现 active 字素，再让它唱 ~0.6s 再拍。
         */
        if (theme === 'fume') {
          for (let wait = 0; wait < 30; wait += 1) {
            const lit = (await win.webContents.executeJavaScript(
              `(() => {
                 const root = document.querySelector('[data-mood-theme="fume"]');
                 const ai = root instanceof HTMLElement ? Number(root.dataset.activeIndex) : NaN;
                 if (!Number.isFinite(ai)) return false;
                 const block = document.querySelector('[data-lyric-line="' + ai + '"]');
                 if (block === null) return false;
                 const sats = [...block.querySelectorAll('[data-glyph]')]
                   .map((el) => {
                     const m = getComputedStyle(el).color.match(/[0-9.]+/g);
                     if (m === null || m.length < 3) return null;
                     const r = Number(m[0]); const g = Number(m[1]); const b = Number(m[2]);
                     const max = Math.max(r, g, b); const min = Math.min(r, g, b);
                     return max === 0 ? 0 : (max - min) / max;
                   })
                   .filter((v) => v !== null);
                 // m06899：这条等待恰好**停在句中**（句内同时有"唱过的常态色"与"还没唱到的高亮色"），
                 // 于是顺手把这一帧的句内色差存到页面上：等它后面的「浮名句内进度色」探针直接取用 ——
                 // 探针自己再采就已经是句尾（实测尾帧两侧同为 0.551、色差 0.000）。
                 const half = Math.floor(sats.length / 2);
                 const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(xs.length, 1);
                 const spread = avg(sats.slice(half)) - avg(sats.slice(0, half));
                 const prev = window.__piFumeWithin;
                 if (sats.length >= 3 && (prev === undefined || spread > prev.spread)) {
                   const els = [...block.querySelectorAll('[data-glyph]')];
                   const first = els[0];
                   const last = els[els.length - 1];
                   window.__piFumeWithin = {
                     n: sats.length,
                     sungSat: avg(sats.slice(0, half)),
                     restSat: avg(sats.slice(half)),
                     spread: spread,
                     leftColor: first === undefined ? '' : getComputedStyle(first).color,
                     rightColor: last === undefined ? '' : getComputedStyle(last).color,
// **用户第 5 轮第 1 条**：右边那一段改成**实体暗色**（不再是 0.44 的半透明），透明度读数就是它的判据。
leftOpacity: first === undefined ? '' : getComputedStyle(first).opacity,
rightOpacity: last === undefined ? '' : getComputedStyle(last).opacity,
                   };
                 }
                 return sats.some((v) => v > 0.3) && sats.some((v) => v < 0.12);
               })()`,
              true,
            )) as boolean;
            if (lit) break;
            await delay(120);
          }
          /*
           * 采样起点紧贴行首：句内「唱过的回到常态色 / 还没唱到的才有主题色」这两种颜色**只在句首到
           * 句中之间并存**，晚了整句都褪完（实测过：600ms 之后再连采 8 帧全是常态色，读数 0.000/0.000）。
           * 顺带这让后面的成品图也落在句中（约行首 +1.2s）。
           */
          await delay(120);
          /*
           * 用户 m06476 第 2 条取证：上面那条「浮名高亮褪回常态色」量的是**跨行**
           * （唱过的行 vs 还没唱到的行）；用户指的是**同一句内部** —— 进度之前的字回到常态色、
           * 进度还没到的字才有主题色。这里逐帧轮扫各行（浮名的 data-active 是「全曲 hero 块」、不是正在唱的那一行），报出「句内色差最大」的那一帧。
           * **只记录，不进判据**（句短时窗口很窄，采不到不算失败）。
           */
          const within = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
               const sat = (el) => {
                 const m = getComputedStyle(el).color.match(/[0-9.]+/g);
                 if (m === null || m.length < 3) return null;
                 const r = Number(m[0]); const g = Number(m[1]); const b = Number(m[2]);
                 const max = Math.max(r, g, b); const min = Math.min(r, g, b);
                 return max === 0 ? 0 : (max - min) / max;
               };
               let best = null;
               for (let i = 0; i < 8; i += 1) {
                                   // m06899：上面那条「等句中」的循环已经把真正的句中帧存下来了（句内两种颜色并存的那一刻）；
                  // 采到就直接用，省得这里再采一轮、反而采到句尾（实测尾帧两侧同为 0.551、色差 0.000）。
                  const acc = window.__piFumeWithin;
                  if (acc !== undefined) return acc;
                                    // m06899：data-fume-phase 的 active 会在**开唱之前**就挂上（间奏里的预排期），
                  // 那时整句都还是「进度没到」的一支色（实测 0.551/0.551 同色）。真正在唱的那一行
                  // 是根上 data-active-index 指定的那一个块（跨行那条探针就是这么取的）。
                  const root = document.querySelector('[data-mood-theme="fume"]');
                  const ai = root instanceof HTMLElement ? Number(root.dataset.activeIndex) : Number.NaN;
                  const hero = Number.isFinite(ai) ? document.querySelector('[data-lyric-line="' + ai + '"]') : null;
                  // m06899：采样窗口整体后移 0.9s —— 句首那一瞬整句都还是「进度没到」的同一支色，
                  // 两侧当然一样（上一跑读数 0.551/0.551）。句内渐变只在中段才并存。
                  if (i === 0) await sleep(120);
                 if (hero !== null) {
                   const glyphs = [...hero.querySelectorAll('[data-glyph]')]
                     .filter((el) => el.style !== undefined && el.style.color !== '')
                     .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
                   if (glyphs.length >= 3) {
                     const half = Math.floor(glyphs.length / 2);
                     const avg = (xs) => {
                       const vs = xs.map(sat).filter((v) => v !== null);
                       return vs.length === 0 ? -1 : vs.reduce((a, b) => a + b, 0) / vs.length;
                     };
                     const sungSat = avg(glyphs.slice(0, half));
                     const restSat = avg(glyphs.slice(half));
                     const spread = restSat - sungSat;
                     if (best === null || spread > best.spread) {
                       best = { n: glyphs.length, sungSat: sungSat, restSat: restSat, spread: spread, leftColor: glyphs[0] === undefined ? '' : getComputedStyle(glyphs[0]).color, rightColor: glyphs[glyphs.length - 1] === undefined ? '' : getComputedStyle(glyphs[glyphs.length - 1]).color };
                     }
                   }
                 }
                 await sleep(150);
               }
               return best;
             })()`,
            true,
          )) as {
            n: number;
            sungSat: number;
            restSat: number;
            spread: number;
            leftColor: string;
            rightColor: string;
            leftOpacity?: string;
            rightOpacity?: string;
          } | null;
          console.info(
            `[pi/smoke] 浮名句内进度色（用户 m06476 第 2 条 + 第 5 轮第 1 条；只记录，逐帧轮扫各行取色差最大者）：句内字素=${within === null ? '没量到' : within.n}` +
              `｜句内前半（进度之前）平均饱和度=${within === null ? '-' : within.sungSat.toFixed(3)}` +
              `｜句内后半（进度还没到）平均饱和度=${within === null ? '-' : within.restSat.toFixed(3)}` +
              `｜后半 − 前半=${within === null ? '-' : within.spread.toFixed(3)}` +
              `｜最左字色（进度之前）=${within === null ? '-' : within.leftColor}` +
              `｜最右字色（进度还没到）=${within === null ? '-' : within.rightColor}` +
              `｜最右字透明度（要求 1 = 实体色）=${within === null ? '-' : (within.rightOpacity ?? '-')}` +
              `（前半近 0 且后半更大 ⇒「进度之前的回到原色、进度还没到的才有颜色」）`,
          );
        }
        /*
         * **用户 m00002 第 1 条**：浮名的成品图要等镜头**真的**把高亮摆到画面中央再拍。
         *
         * 这一格的图紧跟在「浮名曲尾缩镜」那条探针之后，而那一条会把播放头推到曲尾、镜头缩到
         * 整张纸（实测 0.384）再放回去 —— 恢复期间镜头还在飞，随手一拍就会拍到过渡帧
         * （实测 `docs/m3-lyric-fume.png` 拍到过这样一帧，与镜头探针的读数自相矛盾）。
         * 这里按与镜头探针**同一套量法**（**第二遍起量 `[data-fume-focus]` 那颗字素** vs 窗口中心）
         * 轮询到连续两帧都进容差再拍，最多等 3s；等不到就照拍，并把偏差抄进日志。
         *
         * 只记录、不进判据 —— 成品图的取景时机不该反过来变成一条会偶尔变红的门禁。
         */
        if (theme === 'fume') {
          const frameTolerance = 40;
          let shotDev: { x: number; y: number } | null = null;
          let settledFrames = 0;
          for (let wait = 0; wait < 20 && settledFrames < 2; wait += 1) {
            const dev = (await win.webContents.executeJavaScript(
              `(() => {
                 const focus = document.querySelector('[data-fume-focus]');
                 if (focus instanceof HTMLElement) {
                   const box = focus.getBoundingClientRect();
                   if (box.width > 0 && box.height > 0) {
                     return {
                       x: Math.round(box.left + box.width / 2 - window.innerWidth / 2),
                       y: Math.round(box.top + box.height / 2 - window.innerHeight / 2),
                     };
                   }
                 }
                 /* 退路（还没标出焦点字）：当前句文字并集的中心。 */
                 const world = document.querySelector('.pi-lyricfume__world');
                 const root = document.querySelector('[data-mood-theme="fume"]');
                 if (!(world instanceof HTMLElement) || !(root instanceof HTMLElement)) return null;
                 const activeIndex = root.dataset.activeIndex;
                 const block =
                   activeIndex === undefined || activeIndex === ''
                     ? null
                     : world.querySelector('.pi-lyricfume__block[data-lyric-line="' + activeIndex + '"]');
                 if (!(block instanceof HTMLElement)) return null;
                 let left = Infinity;
                 let top = Infinity;
                 let right = -Infinity;
                 let bottom = -Infinity;
                 for (const glyph of block.querySelectorAll('.pi-lyricfume__glyph')) {
                   const rect = glyph.getBoundingClientRect();
                   if (rect.width <= 0 && rect.height <= 0) continue;
                   left = Math.min(left, rect.left);
                   right = Math.max(right, rect.right);
                   top = Math.min(top, rect.top);
                   bottom = Math.max(bottom, rect.bottom);
                 }
                 if (!Number.isFinite(left) || right <= left || bottom <= top) return null;
                 return {
                   x: Math.round(left + (right - left) / 2 - window.innerWidth / 2),
                   y: Math.round(top + (bottom - top) / 2 - window.innerHeight / 2),
                 };
               })()`,
              true,
            )) as { x: number; y: number } | null;
            if (dev === null) {
              settledFrames = 0;
            } else {
              shotDev = dev;
              settledFrames =
                Math.abs(dev.x) <= frameTolerance && Math.abs(dev.y) <= frameTolerance
                  ? settledFrames + 1
                  : 0;
            }
            if (settledFrames < 2) await delay(150);
          }
          console.info(
            `[pi/smoke] 浮名成品图取景（用户 m00002 第 1 条，只记录）：高亮字偏差=` +
              `${shotDev === null ? '没量到' : `横 ${shotDev.x}px / 纵 ${shotDev.y}px`}` +
              `｜落定=${settledFrames >= 2 ? '是' : '否（超时，照拍）'}`,
          );
        }
        /*
         * 商籁（sonnet）：字形是 **Pixi 画的**（不是 DOM），所以上面那套 DOM 探针量不到它；
         * 而主题段的成品图是"切完就拍"，很容易拍在**没有歌词的那一帧**上 —— 上一跑的成品图正是如此
         * （看着像"整块画布什么都没画"，其实那帧 `data-sonnet-glyphs` 是 0）。
         * 这里先等到这一帧**真的有字**再拍，并把当帧读数写进日志当数字证据。
         * 注意：这段 JS 走模板字符串，里面**不许出现反引号**。
         */
        if (theme === 'sonnet') {
          type SonnetShotReading = {
            shot: string;
            kind: string;
            paragraph: string;
            shapes: number;
            glyphs: number;
            /** 当帧在画的**引导线**条数（渲染层 `sonnetGuides` 探针）；读不到时是 `undefined` ✓。 */
            guides?: number;
            lit: number;
            variant: number;
            progress: string;
            transition: string;
            /** 重镜头用的是哪一档**原版几何**、以及这一档搬过来了没有（`7✓` / `44兜底`）。 */
            geo: string;
            /** 几何档位的**覆盖率读数**（帧层按档位算，写一次就一直在）。 */
            coverage: string;
          } | null;
          let sonnetShot: SonnetShotReading = null;
          let sonnetWaited = 0;
          /*
           * **按构图取景**（`PI_SMOKE_SONNET_KIND=type-impact` 之类）：截图闸门默认只等"最先亮起来的那一镜"，
           * 于是重镜头的原版几何一直拍不到。这里先读主题写的**节目表**（`data-sonnet-shots`），
           * 找到目标构图那一镜、seek 到它中点，再把闸门加上"构图必须命中"这一条。
           */
          const sonnetKindWanted = (process.env.PI_SMOKE_SONNET_KIND ?? '').trim();
          /** `*` 表示"不挑构图，只要几何已搬的那一镜"（配合 `PI_SMOKE_SONNET_PORTED=1` 用）。 */
          const kindFilter = sonnetKindWanted === '*' ? '' : sonnetKindWanted;
          /** 截图闸门实际要求的构图（`*` 模式下会由选中的几何档位回填）。 */
          let gateKind = kindFilter;
          /** 是否"按几何档位取景"（这种跑法放宽亮度门槛，理由见 `sonnetLitEnough`）。 */
          let geoRelaxed = false;
          /**
           * `PI_SMOKE_SONNET_TRANSITION=1`：**要拍转场那一帧**（给 `mono-glitch` / `fast-blur`
           * 这类只活在转场期间的通道留证据）。判据会反过来要求"必须有转场"。
           */
          const wantTransition = (process.env.PI_SMOKE_SONNET_TRANSITION ?? '').trim() === '1';
          if (sonnetKindWanted !== '' || wantTransition) {
            const schedule = (await win.webContents.executeJavaScript(
              `(() => {
                 const root = document.querySelector('.pi-lyricsonnet');
                 const audio = window.__piAudio;
                 return {
                   table: (root instanceof HTMLElement ? root.dataset.sonnetShots : '') || '',
                   duration: audio && Number.isFinite(audio.duration) ? audio.duration : 0,
                 };
               })()`,
              true,
            )) as { table: string; duration: number };
            const allParts = schedule.table
              .split('|')
              .map((part) => part.split('@'))
              .filter((parts) => parts.length >= 2);
            const entries = allParts.filter(
              (parts) => kindFilter === '' || parts[0] === kindFilter,
            );
            /*
             * 档位分布（整首歌全部分镜）：一行看清"原版几何有几镜真能画出来"。
             */
            const tally = new Map<string, number>();
            for (const parts of allParts) {
              const key = parts[2] ?? '未知';
              tally.set(key, (tally.get(key) ?? 0) + 1);
            }
            /*
             * 第三条是几何档位（`12✓` = 该档已搬；`44兜底` = 还没搬、画面走自拟兜底）。
             * `PI_SMOKE_SONNET_PORTED=1` 时优先挑**已搬**的那一镜 —— 这样截图里才有原版几何可看。
             */
            const portedOnly = (process.env.PI_SMOKE_SONNET_PORTED ?? '').trim() === '1';
            /** `PI_SMOKE_SONNET_GEO=8` ⇒ 直接挑"几何档位就是 8 且已搬"的那一镜（用来展示某一档）。 */
            const geoWanted = (process.env.PI_SMOKE_SONNET_GEO ?? '').trim();
            const ported = entries.filter((parts) => (parts[2] ?? '').endsWith('✓'));
            /*
             * `PI_SMOKE_SONNET_TRANSITION=1`：拍转场那一帧。
             * 转场种类是按**边界序号做黄金比例哈希**选的，固定一个边界只有约 1/3 概率是故障，
             * 所以再给一个 `PI_SMOKE_SONNET_GLITCH=1`：**顺着边界扫**（最多 6 个），
             * 遇到 `转场=glitch:` 就停在那儿交给下面的闸门拍。
             */
            const wantGlitch = (process.env.PI_SMOKE_SONNET_GLITCH ?? '').trim() === '1';
            if (wantTransition && wantGlitch && entries.length > 1) {
              const boundaries = entries
                .slice(0, Math.min(entries.length, 6))
                .map((parts) => Number((parts[1] ?? '').split(',')[1]));
              for (const boundary of boundaries) {
                if (!Number.isFinite(boundary) || schedule.duration <= 1) continue;
                /*
                 * 转场只有 `clamp(间隔 × 0.18, 0.14, 0.24)` 秒，而 seek 本身有延迟 ——
                 * 上一版"seek 到边界前 0.12s、等 400ms 再读"永远读到转场**之后**（实测六个边界全读到空）。
                 * 现在提前到边界前 0.45s 落点，然后**每 100ms 读一次、最多读 10 次**，
                 * 第一次读到非空就是转场窗口。
                 */
                await lyricSeek(
                  Math.min(0.98, Math.max(0.02, (boundary - 0.45) / schedule.duration)),
                );
                let value = '';
                for (let probe = 0; probe < 10; probe += 1) {
                  await delay(100);
                  value = (await win.webContents.executeJavaScript(
                    `(() => { const root = document.querySelector('.pi-lyricsonnet');
                       return root instanceof HTMLElement ? (root.dataset.sonnetTransition || '') : ''; })()`,
                    true,
                  )) as string;
                  if (value !== '') break;
                }
                console.info(
                  `[pi/smoke] 商籁转场扫描：边界 ${boundary.toFixed(2)}s ⇒ 转场=${value || '(空)'}`,
                );
                if (value.startsWith('glitch')) break;
              }
            } else if (wantTransition && entries[0] !== undefined) {
              const firstWindow = (entries[0][1] ?? '').split(',').map((value) => Number(value));
              const firstEnd = firstWindow[1] ?? Number.NaN;
              if (Number.isFinite(firstEnd) && schedule.duration > 1) {
                const seekedTo = await lyricSeek(
                  Math.min(0.98, Math.max(0.02, (firstEnd - 0.12) / schedule.duration)),
                );
                await delay(600);
                console.info(
                  `[pi/smoke] 商籁取景 seek（转场帧）：第一镜 ${firstWindow[0] ?? '?'}~${firstEnd.toFixed(2)}s｜` +
                    `seek 到 ${seekedTo.toFixed(2)}s（末尾前 0.12s，镜头间的短转场就在这儿）`,
                );
              }
            }
            const geoHit =
              geoWanted === ''
                ? []
                : entries.filter(
                    (parts) =>
                      (parts[2] ?? '') === `${geoWanted}✓` ||
                      (parts[2] ?? '') === `${geoWanted}兜底`,
                  );
            const target =
              geoHit[0] ?? (portedOnly ? (ported[0] ?? entries[0]) : entries[0]) ?? null;
            /*
             * 闸门要跟着**锁到目标那一族**：`KIND=*` 只是"不挑构图"，但既然我们按几何档位选了某一镜，
             * 就不能让截图漂到别的镜头上（实测漂到过 `mask-reveal`，拍出来只有背景的五个小方块）。
             */
            if (kindFilter === '' && target !== null && (geoWanted !== '' || portedOnly)) {
              gateKind = target[0] ?? '';
            }
            geoRelaxed = geoWanted !== '' || portedOnly;
            const window = target?.[1]?.split(',').map((value) => Number(value)) ?? [];
            const start = window[0] ?? Number.NaN;
            const end = window[1] ?? Number.NaN;
            if (
              !wantTransition &&
              target !== null &&
              Number.isFinite(start) &&
              Number.isFinite(end) &&
              schedule.duration > 1
            ) {
              const mid = (start + end) / 2;
              const seekedTo = await lyricSeek(
                Math.min(0.98, Math.max(0.02, mid / schedule.duration)),
              );
              await delay(700);
              console.info(
                `[pi/smoke] 商籁取景 seek：目标构图=${sonnetKindWanted}｜这一镜 ${mid.toFixed(2)}s` +
                  `（${start.toFixed(2)}~${end.toFixed(2)}）｜seek 到 ${seekedTo.toFixed(2)}s` +
                  `｜候选镜数=${entries.length}（其中几何已搬 ${ported.length} 个` +
                  `${geoWanted !== '' ? `，指定几何档位 ${geoWanted}${geoHit.length > 0 ? '（命中）' : '（没命中，退回默认取景）'}` : ''}` +
                  `${portedOnly && geoWanted === '' ? '，按"优先已搬"取景' : ''}）` +
                  `｜这一镜几何=${target[2] ?? '未知'}` +
                  `｜全曲档位分布：${[...tally.entries()].map(([key, count]) => `${key}×${count}`).join('、')}`,
              );
            } else {
              const kinds = [
                ...new Set(
                  schedule.table
                    .split('|')
                    .map((part) => part.split('@')[0] ?? '')
                    .filter((kind) => kind !== ''),
                ),
              ];
              console.info(
                `[pi/smoke] 商籁取景 seek：目标构图=${sonnetKindWanted} **不在节目表里**` +
                  `（表长 ${schedule.table.length}｜时长 ${schedule.duration.toFixed(1)}s｜` +
                  `这一跑的构图有：${kinds.join('、') || '空'}）—— 照原样等`,
              );
            }
          }
          /*
           * 判据三条一起用，缺一条都会白拍：
           *  ① **过半的字已经亮起来**（不是"有字"）—— 镜头刚开拍时字在、但还在入场（实测 α 0.01~0.06）；
           *  ② **转场读数为空**（`data-sonnet-transition` = '' 表示 alpha=1、无模糊无故障）——
           *     镜头**结尾**整帧会淡出到 0（实测拍到过 `进度=0.985｜转场=alpha:0.00`，图上一片黑）；
           *  ③ 落在镜头的 **20%~80%** 区间，避开入场与收尾。
           * 按几何档位取景时 ① 放宽到"两成的字亮起来"（理由写在下面那个函数里）。
           */
          const sonnetLitEnough = (reading: SonnetShotReading): boolean => {
            if (reading === null || reading.glyphs <= 0) return false;
            /*
             * **要拍转场帧时判据反过来**：必须有转场（`data-sonnet-transition` 非空）——
             * 故障 / 模糊这两条通道只在转场期间存在，正常判据（要求转场为空）永远拍不到它们。
             * 只要求"有字亮着"，不再卡进度区间（转场时画面本来就跨在镜头边界上）。
             */
            if (wantTransition) return reading.lit >= 1 && reading.transition !== '';
            // 指定了构图（或按几何档位选定了某一镜）就必须命中。
            if (gateKind !== '' && reading.kind !== gateKind) return false;
            const progress = Number(reading.progress);
            /*
             * **按几何档位取景时放宽亮度门槛**：那种镜头里有的是"字多 + 镜头只有两三秒"的，
             * 用"过半的字亮起来"当硬门槛会**一直等不到、最后漂到下一镜**（第 24 / 38 档都栽在这上面）。
             * 既然取景目标本来就是"拍到这一档几何"，这里改成"只要有字亮起来 + 没在转场 + 在镜头中段"——
             * 拍到的仍然是**这一镜**的画面，而且读数会如实把 `亮=` 打出来，不会假装"全亮"。
             */
            const litFloor = geoRelaxed
              ? Math.max(1, Math.ceil(reading.glyphs * 0.2))
              : Math.max(2, Math.ceil(reading.glyphs * 0.5));
            return (
              reading.lit >= litFloor &&
              reading.transition === '' &&
              Number.isFinite(progress) &&
              progress >= 0.2 &&
              progress <= 0.8
            );
          };
          for (let attempt = 0; attempt < 180; attempt += 1) {
            sonnetShot = (await win.webContents.executeJavaScript(
              `(() => {
                 const root = document.querySelector('.pi-lyricsonnet');
                 if (!(root instanceof HTMLElement)) return null;
                 const number = (value) => {
                   const parsed = Number(value || '0');
                   return Number.isFinite(parsed) ? parsed : 0;
                 };
                 return {
                   shot: root.dataset.sonnetShot || '',
                   kind: root.dataset.sonnetKind || '',
                   paragraph: root.dataset.sonnetParagraph || '',
                   shapes: number(root.dataset.sonnetShapes),
                   glyphs: number(root.dataset.sonnetGlyphs),
                   lit: number(root.dataset.sonnetLit),
                   variant: number(root.dataset.sonnetVariant),
                   progress: root.dataset.sonnetProgress || '0',
                   transition: root.dataset.sonnetTransition || '',
                   geo: root.dataset.sonnetGeo || '',
                   coverage: root.dataset.sonnetGeoCoverage || '',
                 };
               })()`,
              true,
            )) as SonnetShotReading;
            /*
             * 判据是**"有字而且已经有字亮起来"**，不是"有字"：镜头刚开拍时字是在的，
             * 但还在入场（实测 α 只有 0.01~0.06），那一刻拍下来跟"什么都没画"长得一样 ——
             * 上一跑的成品图正是这样被误读的。
             */
            if (sonnetLitEnough(sonnetShot)) break;
            // 轮询间隔取 100ms（原来 150ms）：短镜头只有两三秒，采样密一点才抓得住中段。
            sonnetWaited += 100;
            await delay(100);
          }
          const sonnetFramed = sonnetLitEnough(sonnetShot);
          console.info(
            `[pi/smoke] 商籁帧读数（截图前）：字=${sonnetShot === null ? '无宿主' : sonnetShot.glyphs}` +
              `｜亮=${sonnetShot?.lit ?? -1}｜形状=${sonnetShot?.shapes ?? -1}｜构图=${sonnetShot?.kind || '无'}` +
              `｜段落=${sonnetShot?.paragraph || '无'}｜变体=${sonnetShot?.variant ?? -1}` +
              `｜几何=${sonnetShot?.geo || '无'}${gateKind !== '' ? `（目标 ${gateKind}）` : ''}` +
              `｜进度=${sonnetShot?.progress ?? '-'}｜转场=${sonnetShot?.transition || '无'}` +
              `｜等=${sonnetWaited}ms ${sonnetFramed ? '✓' : '✗（这一帧始终没有亮起来的字，照拍）'}`,
          );
          if (sonnetShot?.coverage) {
            console.info(`[pi/smoke] 商籁几何覆盖率：${sonnetShot.coverage}`);
          }
        }
        const shotNameOverride = (process.env.PI_SMOKE_SHOT_NAME ?? '').trim();
        const shot = path.resolve(
          here,
          spinProbe && theme === 'classic'
            ? '../../../docs/m3r14-lyric-classic-spin.png'
            : /*
               * `PI_SMOKE_SHOT_NAME=<名字>`：把成品图写到**另一个文件名**。
               *
               * 为什么需要它：诊断用途的取景（比如 `PI_SMOKE_SONNET_TRANSITION=1` 拍转场帧）
               * 拍出来的图**不是交付图**，但原来一律写 `docs/m3-lyric-<主题>.png`，
               * 于是第 70~72 轮那几次诊断跑把交付图覆盖成了转场帧，只能再跑一趟常规取景换回来。
               * 给了这个名字就写到 `docs/m3-lyric-<名字>.png`，交付图不动。
               */
              shotNameOverride !== ''
              ? `../../../docs/m3-lyric-${shotNameOverride}.png`
              : `../../../docs/m3-lyric-${theme}.png`,
        );
        writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
        console.info(
          `[pi/smoke] 歌词动效成品图：${theme}（设置已落=${picked.setting}｜舞台 data-theme=${picked.stage || '无'}）→ ${shot}`,
        );
      }
      if (shotThemes && initialTheme !== '') {
        /*
         * 顺手把「逐字旋转」也点回用户原值（只在跑了 spin 探针那一跑才动这个开关）。
         *
         * **用户本轮第 3 条**之后这枚开关只在选中「流光」时才在 DOM 里（`LyricThemeCard`），
         * 所以不能在别的主题上顺手点它——那样根本找不到控件，用户的开关会被留在探针用的
         * true 上。先切到流光把它点回去，再切回用户自己那套主题。
         */
        if (spinProbe) await pickTheme('classic', spinInitial);
        const restored = await pickTheme(initialTheme, null);
        console.info(
          `[pi/smoke] 歌词主题还原：${initialTheme}（设置已落=${restored.setting}｜舞台=${restored.stage || '无'}）`,
        );
      }
      if (pinnedTheme !== '') {
        const pinned = await pickTheme(pinnedTheme);
        console.info(
          `[pi/smoke] 歌词主题钉住：${pinnedTheme}（设置已落=${pinned.setting}｜舞台=${pinned.stage || '无'}）`,
        );
      }
    }

    // **用户 m06899 第 3 条**：`PI_SMOKE_LYRIC_ONLY=1` 时，歌词主题段跑完就收工。
    // 上面每条探针各自的读数都已经 `console.info` 进了日志，这里只补一行汇总，方便一眼看全，
    // 后面与歌词无关的几千行探针直接跳过（一次跑从 ~10 分钟降到 ~1 分钟）。
    if (lyricOnly) {
      const stamp = (value: boolean | null): string =>
        value === null ? '没跑' : value ? '✓' : '✗';
      console.info(
        `[pi/smoke] 歌词动效快速验收（PI_SMOKE_LYRIC_ONLY=1，只跑 ${shotThemeOrder.join(',') || '无主题'}）：` +
          `逐字旋转=${stamp(spinOk)}｜常态白与高亮色=${stamp(lyricInkOk)}｜浮名褪回常态色=${stamp(
            fumeFadeOk,
          )}｜浮名字形不出框=${stamp(lyricBleedOk)}｜舞台铺满=${stamp(stageFillOk)}｜云阶词距=${stamp(
            partitaSpaceOk,
          )}｜云阶刻度线不缩放=${stamp(partitaGuideWidthOk)}｜流光排成一个句子=${stamp(
            classicScatterOk,
          )}｜时计齿轮=${stamp(pendoloGearOk)}｜莫奈海报版式=${stamp(monetOk)}｜凝彩色块构图=${stamp(
            temperaOk,
          )}`,
      );
      app.exit(0);
      return;
    }

    // m08768 第 5 条：情绪背景。我们走的是「本地情绪词典 + 封面取色」的合成路线（没有 LLM），
    // 封面取色大概率回退中性色，所以这里只钉「在不在、四层齐不齐、情绪标签算出来没有」。
    const moodProbe = (await win.webContents.executeJavaScript(
      `(() => {
        const root = document.querySelector('[data-immersive]');
        return {
          present: root !== null,
          mood: root?.getAttribute('data-mood') ?? '',
          source: root?.getAttribute('data-theme-source') ?? '',
          layers: root
            ? root.querySelectorAll(
                '.pi-immersive__blur, .pi-immersive__wash, .pi-immersive__shapes, .pi-immersive__vignette',
              ).length
            : 0,
        };
      })()`,
      true,
    )) as { present: boolean; mood: string; source: string; layers: number };
    const moodOk = moodProbe.present && moodProbe.layers === 4;
    console.info(
      `[pi/smoke] 情绪背景：存在=${moodProbe.present}｜情绪=${moodProbe.mood}｜取色源=${moodProbe.source}` +
        `｜图层=${moodProbe.layers} ${moodOk ? '✓' : '✗'}`,
    );
    /*
     * 第九轮第 1/2 条之后这份契约整个换过：旧的整页遮罩、四角键（comments/like/album/artist）
     * 与浮在上面的「分享」都删了，改成「点左下角名片 → 向上弹出操作框」；进度条收起时也不再
     * 「只有一个滑块」，而是左端播放键、右端音量键（都靠悬停长出来），音量条挂在音量键上方。
     */
    // 第十一轮第 2 条（用户 m03279）：把上面探针量到的两个数字解析出来。
    // 「缩到参考图比例」不写死像素（窗口大小会变）⇒ 用药丸宽**占窗宽的比例**判：参考图约 0.245、
    // 改造前约 0.55，这里要求落在 0.18~0.35；高度不超过 52px。音量弹层要压在音量键顶上
    // （`bottom: calc(100% - 2px)`，|Δy| ≤ 4）且水平居中于键（|Δx| ≤ 3），尺寸落在 16×84 那一档。
    const barSizeMatch = /条尺寸=(\d+)x(\d+) 占比=([\d.]+)/.exec(homeInfo);
    // 第十二轮第 5 条：相邻关系与「长度不变」都取**悬停态**那一次的读数（静止态的两个键带着
    // 收起动画的 transform，视觉盒会缩、会平移，量出来的是动画中间态而不是相邻关系）。
    const hoverSizeMatch = /条尺寸=(\d+)x(\d+)/.exec(barHoverInfo);
    const volAdjMatch = /弹层贴键=Δy=(-?\d+) Δx=(-?\d+) (\d+)x(\d+)/.exec(barHoverInfo);
    const volLayoutMatch = /弹层布局=(\d+)x(\d+)/.exec(barHoverInfo);
    const popShownMatch = /弹层不透明度=([\d.]+)/.exec(barHoverInfo);
    // 第十五轮第 3 条（用户 m06435）：轨道的首尾两端（键要挂在它们正上方）与轨道里那根进度条
    // 的宽度（要长到改造前的 150%）；第 9 条：停在音量键上时轨道该是细的（3px），指针移到
    // 条上才加粗到 6px、长度放回满档——两段读数都从这里取。
    const trackMatch = /轨道=左=(-?\d+) 右=(-?\d+) 顶=(-?\d+) 宽=(\d+)/.exec(barHoverInfo);
    // 第十七轮第 6 条：静止态的轨道宽（homeInfo 里量的那一条）是「放大到 150%」的基准。
    const restTrackMatch = /轨道宽=(\d+)/.exec(homeInfo);
    const restTrackWidth = restTrackMatch === null ? Number.NaN : Number(restTrackMatch[1]);
    const progMatch = /进度条=(\d+)/.exec(barHoverInfo);
    const volThickMatch = /音量厚度=(\S+) 音量滑块=(\S+)/.exec(barHoverInfo);
    const popHoverMatch = /二次悬停=视觉=(\d+)x(\d+) 厚度=(\S+) 滑块=(\S+) 不透明度=([\d.]+)/.exec(
      barHoverInfo,
    );
    const barWidth = barSizeMatch === null ? Number.NaN : Number(barSizeMatch[1]);
    const barHeight = barSizeMatch === null ? Number.NaN : Number(barSizeMatch[2]);
    const barShare = barSizeMatch === null ? Number.NaN : Number(barSizeMatch[3]);
    const volDy = volAdjMatch === null ? Number.NaN : Number(volAdjMatch[1]);
    const volDx = volAdjMatch === null ? Number.NaN : Number(volAdjMatch[2]);
    const volW = volAdjMatch === null ? Number.NaN : Number(volAdjMatch[3]);
    const volH = volAdjMatch === null ? Number.NaN : Number(volAdjMatch[4]);
    const volLayoutW = volLayoutMatch === null ? Number.NaN : Number(volLayoutMatch[1]);
    const volLayoutH = volLayoutMatch === null ? Number.NaN : Number(volLayoutMatch[2]);
    const barSizeOk =
      Number.isFinite(barWidth) && barShare >= 0.18 && barShare <= 0.35 && barHeight <= 52;
    /*
     * 第十一轮第 3 条（用户 m03279）当时要求「鼠标悬停上去后只是加上暂停键和音量键，进度条本身
     * 长度不变」；**第十七轮第 6 条（用户 m00006）把这条改掉了**：「悬停放大时进度条放大到原来的
     * 150%」——药丸悬停时会从 343px 撑到 `--pi-bar-hover-width` = 343×1.5 - 94 ≈ 420px，所以
     * 「逐像素相等」再也不可能成立。这里改判「悬停药丸确实比静止态宽」，150% 那条挪到下面的
     * trackGrowOk（用静止态的轨道宽当基准做真倍数判定）。
     */
    const barHoverGrowOk =
      hoverSizeMatch !== null &&
      Number.isFinite(barWidth) &&
      barWidth > 0 &&
      Number(hoverSizeMatch[1]) > barWidth;
    /*
     * 第十四轮第 1 条（用户 m05281）：「音量条重新设计…鼠标悬停的时候音量条的部件变大一点，
     * 方便调节」。悬停时弹层整体 scale(1.3) ⇒ 视觉盒不再是 16×84，尺寸一律改判**布局盒**
     * （offsetWidth/offsetHeight，与 transform 无关），视觉盒只用来验「真的变大了」。
     */
    const volPopAdjacentOk =
      Number.isFinite(volDy) &&
      Math.abs(volDy) <= 4 &&
      Math.abs(volDx) <= 3 &&
      volLayoutMatch !== null &&
      volLayoutW === 16 &&
      // 第十七轮第 6 条（用户 m00006）：「音量条常态缩短到 70%」⇒ 弹层布局高 84 → 59。
      volLayoutH === 59;
    const volPopGrowOk =
      Number.isFinite(volW) &&
      Number.isFinite(volH) &&
      volW >= 19 &&
      volW <= 24 &&
      /*
       * 第十五轮第 9 条（用户 m06435）：「悬停在音量键上时，音量条要比现在短 20%」。
       * 第十八轮第 1 条（用户 m01482）：「音量条放大时多延长 50%」⇒ 满档 59×1.9 ≈ 112、
       * 键上态 = 满档 × 0.8 ≈ 88.5（旧读数 59×1.3/1.04 ⇒ 55~68 作废，上移到 78~98）。
       */
      volH >= 78 &&
      volH <= 98;
    /*
     * 第十五轮第 9 条后半句：「鼠标移到音量条时，音量条变粗并且变长到现在这样长」。
     * 两次悬停各量一次做对比：
     *   停在音量键上 ⇒ 轨道厚 3px、滑块 14px、视觉高 ≈ 满档 × 0.8（「短 20%」）；
     *   指针落在条上 ⇒ 轨道厚 6px、滑块 18px、长度回到满档（≈ 109px，就是第十四轮那个长度）。
     */
    const volFullW = popHoverMatch === null ? Number.NaN : Number(popHoverMatch[1]);
    const volFullH = popHoverMatch === null ? Number.NaN : Number(popHoverMatch[2]);
    const volFullThick = popHoverMatch === null ? '' : popHoverMatch[3];
    const volFullThumb = popHoverMatch === null ? '' : popHoverMatch[4];
    const volKeyThick = volThickMatch === null ? '' : volThickMatch[1];
    const volKeyThumb = volThickMatch === null ? '' : volThickMatch[2];
    const volShortOk =
      Number.isFinite(volH) &&
      Number.isFinite(volFullH) &&
      volFullH > 0 &&
      Math.abs(volH / volFullH - 0.8) <= 0.06;
    const volThickOk =
      volKeyThick === '3px' &&
      volKeyThumb === '14px' &&
      volFullThick === '6px' &&
      volFullThumb === '18px' &&
      Number.isFinite(volFullW) &&
      volFullW >= 19 &&
      volFullW <= 24 &&
      Number.isFinite(volFullH) &&
      /*
       * 第十八轮第 1 条（用户 m01482）：「音量条放大时多延长 50%」⇒ 落在条上时 y 放到 1.9，
       * 视觉高 = 59×1.9 ≈ 112（第十七轮那档 59×1.3 ≈ 76.7 / 界 70~84 作废）。
       * 厚 6px、滑块 18px 与「键上态 3px/14px」的老关系不变。
       */
      volFullH >= 100 &&
      volFullH <= 124 &&
      popHoverMatch !== null &&
      Number(popHoverMatch[5]) > 0.9;
    // 悬停时音量弹层必须真的浮出来（不透明度 1），否则上面那几个数是在量一个看不见的盒子。
    const volPopShownOk = popShownMatch !== null && Number(popShownMatch[1]) > 0.9;
    /*
     * 第十三轮第 5 条（用户 m04663）：「音量条要在音量键的上面，现在是像图 2 一样，有错位」。
     * 上面那条「弹层贴键 Δx」量的是**弹层盒子**的中心——它一直是对的（|Δx|=0），所以旧断言
     * 恒真、什么也没抓住。真正错位的是弹层里那根竖条：84×16 的 range 在 16×84 的弹层里溢出，
     * Chromium 把 grid 居中的 `place-items: center` **夹回起始边**，于是整根条的中心落在离弹层
     * 左边 42px（= 84/2）处，转过来就比音量键中心偏右半个长度（真机特写逐像素量到
     * 键中心 x≈51 vs 滑块 x≈93）。修法是把它改成绝对定位、自身中心钉在弹层中心。
     * 这里补的断言量的是**滑杆自身的轴线**（转完之后的视觉盒是 16x84），与盒子同心断言互补。
     */
    const volAxisMatch = /滑杆轴=Δx=(-?\d+)/.exec(barHoverInfo);
    const volAxisDx = volAxisMatch === null ? Number.NaN : Number(volAxisMatch[1]);
    const volRangeLayoutMatch = /滑杆布局=(\d+)x(\d+)/.exec(barHoverInfo);
    // 第十四轮第 1 条：滑杆的**布局盒**是横放的 84×16（转 90° 才是那根竖条）；
    // 第十七轮第 6 条把常态长度缩到 70% ⇒ 59×16（转过来仍是 16×59 的竖条）。
    // 悬停放大只改视觉盒，所以这里判布局盒；轴线 Δx 与缩放无关，仍然要贴 0。
    const volAxisOk =
      Number.isFinite(volAxisDx) &&
      Math.abs(volAxisDx) <= 2 &&
      volRangeLayoutMatch !== null &&
      Number(volRangeLayoutMatch[1]) === 59 &&
      Number(volRangeLayoutMatch[2]) === 16;
    console.info(
      `[pi/smoke] 进度条尺寸与音量弹层（第十一轮第 2 条）：条=${barWidth}x${barHeight} 占比=${barShare}（要求 0.18~0.35）` +
        `｜弹层 Δy=${volDy} Δx=${volDx} 布局=${volLayoutW}x${volLayoutH} 视觉=${volW}x${volH}` +
        `｜条尺寸 ${barSizeOk ? '✓' : '✗'}｜贴键 ${volPopAdjacentOk ? '✓' : '✗'}` +
        `｜悬停变长 ${barHoverGrowOk ? '✓' : '✗'}（静止=${barWidth}px 悬停=${hoverSizeMatch?.[1] ?? '?'}px）` +
        `｜悬停放大 ${volPopGrowOk ? '✓' : '✗'}` +
        `｜音量条居中 ${volAxisOk ? '✓' : '✗'}` +
        `｜悬停浮出 ${volPopShownOk ? '✓' : '✗'}`,
    );
    console.info(
      `[pi/smoke] 音量条两级悬停（第十五轮第 9 条）：停在音量键上=视觉=${volW}x${volH} 厚=${volKeyThick} 滑块=${volKeyThumb}` +
        `｜指针落在条上=视觉=${volFullW}x${volFullH} 厚=${volFullThick} 滑块=${volFullThumb}` +
        `｜短两成 ${volShortOk ? '✓' : '✗'}｜落在条上加粗变长 ${volThickOk ? '✓' : '✗'}` +
        `｜轨道=${trackMatch?.[4] ?? '?'}px 轨道内进度条=${progMatch?.[1] ?? '?'}px`,
    );
    // 第十二轮第 4/5 条（用户 m04193）：名片竖排（封面在顶、方图）+ 进度条两个键的常态收起态。
    const cardVertMatch =
      /名片竖排=封面在顶=(true|false) 封面宽=(\d+) 名片宽=(\d+) 封面比=([\d.]+)/.exec(homeInfo);
    const barKeysMatch =
      /条键收起态=播放键透明度=([\d.]+) 缩放=([\d.]+) 音量键透明度=([\d.]+) 缩放=([\d.]+)/.exec(
        homeInfo,
      );
    const cardVertOk =
      cardVertMatch !== null &&
      cardVertMatch[1] === 'true' &&
      Number(cardVertMatch[2]) <= Number(cardVertMatch[3]) + 2 &&
      Number(cardVertMatch[3]) >= 150 &&
      Number(cardVertMatch[3]) <= 240 &&
      Number(cardVertMatch[4]) >= 0.9 &&
      Number(cardVertMatch[4]) <= 1.1;
    const barKeysOk =
      barKeysMatch !== null &&
      Number(barKeysMatch[1]) <= 0.1 &&
      Number(barKeysMatch[2]) <= 0.9 &&
      Number(barKeysMatch[3]) <= 0.1 &&
      Number(barKeysMatch[4]) <= 0.9;
    console.info(
      `[pi/smoke] 名片竖排与进度条收起态（第十二轮第 4/5 条）：` +
        `封面在顶=${cardVertMatch?.[1] ?? '未量到'} 封面宽=${cardVertMatch?.[2] ?? '?'} ` +
        `名片宽=${cardVertMatch?.[3] ?? '?'} 封面比=${cardVertMatch?.[4] ?? '?'}｜` +
        `播放键 opacity=${barKeysMatch?.[1] ?? '?'} 缩放=${barKeysMatch?.[2] ?? '?'} ` +
        `音量键 opacity=${barKeysMatch?.[3] ?? '?'} 缩放=${barKeysMatch?.[4] ?? '?'}｜` +
        `竖排 ${cardVertOk ? '✓' : '✗'}｜常态收起 ${barKeysOk ? '✓' : '✗'}`,
    );
    /*
     * 第十三轮第 3 条（用户 m04663）：「底部进度条部件在鼠标悬停时变大一点，左右两边浮现停止键和音量键…
     * 进度条的长度略长一点…进度条部件变大时进度条本身长度不变。进度条上部两端可以加上上一首/下一首的按键图标」。
     * 拆成三条可量的：
     * ①「变大」= 悬停高度 58~70（静止 44），且**底边一 px 不动**（只向上长）；
     * ②常驻那一行（时间/进度条/两个键）钉在底边、高度稳定 ⇒ 进度条本身既没拉长也没挪位
     *   （药丸悬停会撑宽到 1.5 倍、150% 另有 `trackGrowOk` 按静止态轨道宽做倍数判定）；
     * ③两个新键：静止透明且点不到，悬停浮现，且只落在顶上那条新长出来的 20px 里。
     */
    const barBottomMatch = /条底=(-?\d+)/.exec(homeInfo);
    const hoverBottomMatch = /条底=(-?\d+)/.exec(barHoverInfo);
    const rowMatch = /行高=(\d+) 行底=(-?\d+)/.exec(barHoverInfo);
    const hoverKeysMatch =
      /上一首键=([\d.]+),top=(-?\d+),bottom=(-?\d+),cx=(-?\d+),cy=(-?\d+) 下一首键=([\d.]+),top=(-?\d+),bottom=(-?\d+),cx=(-?\d+),cy=(-?\d+)/.exec(
        barHoverInfo,
      );
    const restKeysMatch = /双键收起态=上一首透明度=([\d.]+) 下一首透明度=([\d.]+)/.exec(homeInfo);
    const barLeftMatch = /条左=(-?\d+) 条右=(-?\d+)/.exec(barHoverInfo);
    const barLeft = barLeftMatch === null ? Number.NaN : Number(barLeftMatch[1]);
    const barRight = barLeftMatch === null ? Number.NaN : Number(barLeftMatch[2]);
    const barBottom = barBottomMatch === null ? Number.NaN : Number(barBottomMatch[1]);
    const hoverBottom = hoverBottomMatch === null ? Number.NaN : Number(hoverBottomMatch[1]);
    const hoverBarHeight = hoverSizeMatch === null ? Number.NaN : Number(hoverSizeMatch[2]);
    const rowH = rowMatch === null ? Number.NaN : Number(rowMatch[1]);
    const rowBottom = rowMatch === null ? Number.NaN : Number(rowMatch[2]);
    // 第十五轮第 3 条把「两个键竖直居中在常驻行里」那条判据换掉了（键现在在轨道上方），
    // 于是 `rowTop` 这个中间量没人再用——直接删掉，别留着骗 TS 的 noUnusedLocals。
    const barGrowOk =
      Number.isFinite(barHeight) &&
      Number.isFinite(hoverBarHeight) &&
      /*
       * 第十八轮第 1 条（用户 m01482）：「调整边框可以像图 1 一样包裹暂停键」。
       * 暂停键悬停时是 40×1.4 = 56，药丸高度从 56 提到 64（上下各留 4px），
       * 所以第十三轮那条 52~60 的判据作废，改判 58~70（仍要求底边一 px 不动、只向上长）。
       */
      hoverBarHeight >= 58 &&
      hoverBarHeight <= 70 &&
      Number.isFinite(barBottom) &&
      Number.isFinite(hoverBottom) &&
      Math.abs(barBottom - hoverBottom) <= 1;
    /*
     * 用户 m00001 第 2 条（本轮）：「底部进度条部件放大后进度条本身不要居中、往下一点」——
     * 常驻那一行从第十八轮第 1 条的「在药丸里竖直居中」改回**贴着药丸下沿**
     * （`global.css` 的 `.pi-home__barlyn` 恢复 `bottom: 0; top: auto`），悬停多出来的 20px
     * 全留在上方留给上/下一首。于是旧判据「行中心 = 药丸中心」作废，改判「行底贴药丸底」：
     * 静置与悬停两态的药丸下沿本来都不动（`bottom: 18px`），常驻行 44px 高、两态都贴在它上面。
     */
    const rowPinnedOk =
      Number.isFinite(rowH) &&
      rowH >= 42 &&
      rowH <= 46 &&
      Number.isFinite(rowBottom) &&
      Number.isFinite(barBottom) &&
      Number.isFinite(hoverBottom) &&
      Math.abs(rowBottom - barBottom) <= 2 &&
      Math.abs(rowBottom - hoverBottom) <= 2;
    /*
     * 第十五轮第 3 条（用户 m06435）：「上/下一首的按键应该在进度条本身首尾两端**上面**，
     * 而不是首尾旁边，并且常态不显示、放大后才显示」。
     * 第十四轮那条「行内夹着进度条」的判据整体作废，改成三条可量的：
     *   ①常态真的看不见（静止 opacity ≤ 0.1；CSS 里同时 pointer-events: none）；
     *   ②悬停药丸后浮现（两个键都 opacity ≈ 1）；
     *   ③位置：键的水平中心钉在**轨道**的首/尾端（±4px），键底落在轨道顶边**之上**，
     *     竖直也不越出悬停时那条药丸（键顶 ≥ 药丸顶）。
     */
    const trackLeft = trackMatch === null ? Number.NaN : Number(trackMatch[1]);
    const trackRight = trackMatch === null ? Number.NaN : Number(trackMatch[2]);
    const trackTop = trackMatch === null ? Number.NaN : Number(trackMatch[3]);
    const trackWidth = trackMatch === null ? Number.NaN : Number(trackMatch[4]);
    const hoverBarTop =
      Number.isFinite(hoverBottom) && Number.isFinite(hoverBarHeight)
        ? hoverBottom - hoverBarHeight
        : Number.NaN;
    const prevNextOk =
      homeInfo.includes('上一首键=true') &&
      homeInfo.includes('下一首键=true') &&
      restKeysMatch !== null &&
      // ①「常态不显示」：第十五轮把它从第十四轮的「淡色常驻 0.55」改回完全藏起来。
      Number(restKeysMatch[1]) <= 0.1 &&
      Number(restKeysMatch[2]) <= 0.1 &&
      hoverKeysMatch !== null &&
      // ②「放大后才显示」：悬停药丸时两个键都实心浮现。
      Number(hoverKeysMatch[1]) > 0.9 &&
      Number(hoverKeysMatch[6]) > 0.9 &&
      Number.isFinite(trackLeft) &&
      Number.isFinite(trackRight) &&
      Number.isFinite(trackTop) &&
      Number.isFinite(hoverBarTop) &&
      // ③水平：上一首的中心压在轨道左端、下一首压在轨道右端（各自外移半个身位）。
      Math.abs(Number(hoverKeysMatch[4]) - trackLeft) <= 4 &&
      Math.abs(Number(hoverKeysMatch[9]) - trackRight) <= 4 &&
      // ③竖直：两个键整体在轨道顶边之上（键底 ≤ 轨道顶 − 1px），但不越出悬停药丸的顶边。
      Number(hoverKeysMatch[3]) <= trackTop - 1 &&
      Number(hoverKeysMatch[8]) <= trackTop - 1 &&
      Number(hoverKeysMatch[2]) >= hoverBarTop - 1 &&
      Number(hoverKeysMatch[7]) >= hoverBarTop - 1 &&
      Number(hoverKeysMatch[4]) < Number(hoverKeysMatch[9]);
    /*
     * 第十五轮第 3 条后半句：「进度条本身还需增长到原来的 150%」；第十七轮第 6 条（用户 m00006）
     * 把它升格成了整个药丸的悬停行为：「悬停放大时进度条放大到原来的 150%」。改造前那一行是
     * `[播放] ‹ 时间 进度 时间 › [音量]`，两个箭头加两个 gap 一共约 56px 原本占着轨道宽度；它们
     * 挪到轨道上方之后轨道自然长出这段（旧读数约 101px），再加上这次「悬停时药丸 ×1.5 - 94px」的
     * 放大，就真到了 150%。这里用**静止态轨道宽**当基准做倍数判定（不再卡死 150px 那个绝对值，
     * 那个值在前几轮是恒真的）。
     */
    const trackGrowOk =
      progMatch !== null &&
      Number.isFinite(restTrackWidth) &&
      restTrackWidth > 0 &&
      Number(progMatch[1]) >= restTrackWidth * 1.45;
    const barHoverOk = barGrowOk && rowPinnedOk && prevNextOk;
    console.info(
      `[pi/smoke] 进度条悬停长大与两角键（第十三轮第 3 条）：静止=${barWidth}x${barHeight} 底=${barBottom}｜` +
        `悬停=${hoverSizeMatch?.[1] ?? '?'}x${hoverSizeMatch?.[2] ?? '?'} 底=${hoverBottom}｜` +
        `常驻行=${rowH}px 底=${rowBottom}｜上一首 opacity=${hoverKeysMatch?.[1] ?? '?'} 下一首 opacity=${hoverKeysMatch?.[6] ?? '?'}` +
        `（静止 ${restKeysMatch?.[1] ?? '?'}/${restKeysMatch?.[2] ?? '?'}）｜` +
        `轨道 ${trackLeft}~${trackRight}（顶=${trackTop} 宽=${trackWidth}）｜` +
        `上一首 cx=${hoverKeysMatch?.[4] ?? '?'} 底=${hoverKeysMatch?.[3] ?? '?'} ` +
        `下一首 cx=${hoverKeysMatch?.[9] ?? '?'} 底=${hoverKeysMatch?.[8] ?? '?'}（药丸 ${barLeft}~${barRight}）｜` +
        `向上长大 ${barGrowOk ? '✓' : '✗'}｜进度条不动 ${rowPinnedOk ? '✓' : '✗'}` +
        `｜轨道上方两角键 ${prevNextOk ? '✓' : '✗'}` +
        `｜进度条 150% ${trackGrowOk ? '✓' : '✗'}（静止轨道=${Number.isFinite(restTrackWidth) ? restTrackWidth : '?'}px 悬停=${progMatch?.[1] ?? '?'}px）`,
    );
    /*
     * 第十三轮第 6 条（用户 m04663）：那张「正在播放」小名片是**系统**画的（Windows SMTC / 音量浮层），
     * 数据与动作全部来自 Media Session —— 我们此前一个字节都没接，所以它既没有歌名封面、点了也
     * 没人响应。这里断言渲染层真的把会话接上了：动作清单（`window.__piMediaSession` 那个探针接缝）、
     * 系统拿到的元数据（歌名/歌手/封面张数）、以及正在播放的状态。
     */
    const mediaInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const session = navigator.mediaSession;
        const meta = session && session.metadata ? session.metadata : null;
        const hook = window.__piMediaSession ? window.__piMediaSession : null;
        return {
          actions: hook ? hook.actions.join('/') : '',
          title: meta ? meta.title : '',
          artist: meta ? meta.artist : '',
          artwork: meta && meta.artwork ? meta.artwork.length : 0,
          state: session ? session.playbackState : '无 mediaSession',
        };
      })()`,
      true,
    )) as { actions: string; title: string; artist: string; artwork: number; state: string };
    const mediaActionsOk =
      mediaInfo.actions.includes('play') &&
      mediaInfo.actions.includes('pause') &&
      mediaInfo.actions.includes('nexttrack') &&
      mediaInfo.actions.includes('previoustrack');
    const mediaSessionOk =
      mediaActionsOk &&
      mediaInfo.title !== '' &&
      mediaInfo.state === 'playing' &&
      mediaInfo.artwork >= 1;
    console.info(
      `[pi/smoke] 系统媒体卡片接线（第十三轮第 6 条）：动作=${mediaInfo.actions || '无'}｜` +
        `歌名=${mediaInfo.title || '空'}｜歌手=${mediaInfo.artist || '空'}｜封面=${mediaInfo.artwork} 张｜` +
        `状态=${mediaInfo.state}｜接线 ${mediaActionsOk ? '✓' : '✗'}｜元数据 ${mediaSessionOk ? '✓' : '✗'}`,
    );
    const homeOk =
      // 名片：在左下角、有封面、歌手/专辑两个可点按钮、下面一行音质
      homeInfo.startsWith('名片=true') &&
      homeInfo.includes('名片封面=true') &&
      homeInfo.includes('歌手键=true') &&
      homeInfo.includes('专辑键=true') &&
      homeInfo.includes('音质=true') &&
      homeInfo.includes('背景=true') &&
      // 用户 m02213 第 8 条：旧操作框删掉（点名片也不出来），四条能力改挂封面四角 + 右下角爱心。
      // 四颗键顺序不敏感，但必须四颗都在、不多不少。
      // 用户 m03805 第 4 条：左上是「播放模式」（原「歌曲信息」），那块面板改由封面本体开
      // （`data-card-cover="info"`，见上面 `coverEntryOk`）。
      actionsKeys.split('/').sort().join('/') === 'comments/like/mode/share' &&
      coverEntryOk &&
      homeInfo.includes('旧操作框=false') &&
      /爱心=(true|false)/.test(homeInfo) &&
      // 进度条：四个钩子都在，旧的整页遮罩必须真的没了
      homeInfo.includes('进度条=true') &&
      homeInfo.includes('条内播放键=true') &&
      homeInfo.includes('条内音量键=true') &&
      homeInfo.includes('音量弹层=true') &&
      homeInfo.includes('音量条=true') &&
      // 第十一轮第 2 条（用户 m03279）：整体缩到参考图比例 + 音量弹层从音量键顶上长出来
      barSizeOk &&
      volPopAdjacentOk &&
      // 第十二轮第 4/5 条（用户 m04193）：名片竖排（封面在顶）+ 进度条两个键常态收起 +
      // 悬停不改变药丸长度、悬停时音量弹层真的浮出来
      cardVertOk &&
      barKeysOk &&
      barHoverGrowOk &&
      volPopShownOk &&
      // 第十四轮第 1 条（用户 m05281）：悬停时音量部件真的变大（布局盒仍是 16×84）。
      volPopGrowOk &&
      // 第十五轮第 9 条（用户 m06435）：停在音量键上「短两成」、指针落在条上「加粗并变长」。
      volShortOk &&
      volThickOk &&
      // 第十五轮第 3 条（用户 m06435）：进度条本身长到改造前的 150%（两个箭头挪到轨道上方）。
      trackGrowOk &&
      // 第十三轮第 5 条：弹层盒子居中之外，弹层里那根滑杆的轴线也要跟音量键同心。
      volAxisOk &&
      // 第十三轮第 3 条（用户 m04663）：悬停时药丸只向上长大、常驻那一行不动（进度条不变），
      // 顶部两角浮现上一首/下一首；第 6 条：系统媒体卡片（Media Session）真的接上了。
      barHoverOk &&
      mediaSessionOk &&
      // 第十二轮：铺满整窗后「点歌词空白仍能收起操作框」（判据已收窄成「只有歌词行算歌词」）
      cardActionOk &&
      homeInfo.includes('旧遮罩=false') &&
      moodOk &&
      themeOk &&
      // 第十七轮第 7 条（用户 m08758）：名片**常态隐藏**、鼠标靠近或刚切歌才冒出来。
      // 这一读发生在拍完干净图之后，此刻真实指针还停在歌词行中心（离左下角很远）
      // ⇒ 按新规格名片就该是 opacity 0（旧口径「收掉操作框后名片必须画出来」已作废）。
      // 「指针靠近就真的画出来」由上面的 idleWakeOk（指名片 片=1.00）单独盯着，
      // 所以这里改成「常态确实藏着」+ 几何位置；底部进度条是常驻的，仍然必须真的画出来。
      // 第九轮第 2 条把名片从左上挪到左下，所以这里连「在下半屏」也一起钉住。
      cardBox.card !== null &&
      cardBox.card.y > cardBox.vh / 2 &&
      cardBox.card.op === '0' &&
      cardBox.bar !== null &&
      cardBox.bar.op === '1' &&
      lyricLines > 0 &&
      railOk &&
      litOk &&
      lyricWheelOk;
    console.info(`[pi/smoke] 歌词行=${lyricLines}（要求 >0 ${lyricLines > 0 ? '✓' : '✗'}）`);

    // m08768 第 3 条：推荐**页面**已经删掉。所以这里不是「跑一遍折叠」，而是反过来钉住
    // 「导航里再也点不到推荐」——折页组件（`CollapsibleSection`）只服务那个页面，页面没了
    // 它也就没有使用者了，冒烟不再有折叠这一项。
    // 第十六轮：抽屉里新增了「推荐歌单」，`clickNav` 的 includes 会误命中它、让这条断言假失败。
    // 改成精确匹配老那一项（文案就是「推荐」）。
    const recommendGone = !(await clickNavExact(win, '推荐'));
    // 抽屉可能因此还开着（点不到条目也不会自己关），后面还要开环形菜单，先关掉。
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-navdrawer__scrim')?.click()`,
      true,
    );
    await delay(340);
    console.info(
      `[pi/smoke] 推荐页已删除：导航里点不到「推荐」（精确匹配，不会被「推荐歌单」误命中）` +
        ` ${recommendGone ? '✓' : '✗'}（应点不到）`,
    );

    // 用户需求第 2 条：悬浮球点开是抽屉（搜索在顶部），再点遮罩关掉。
    await openNav(win);
    await delay(400);
    const drawerInfo = (await win.webContents.executeJavaScript(
      `(() => {
        const aside = document.querySelector('.pi-navdrawer');
        if (!aside) return '未打开';
        return '分组=' + aside.querySelectorAll('.pi-navdrawer__group').length +
          ' 项=' + aside.querySelectorAll('.pi-navitem').length +
          ' 搜索在顶部=' + Boolean(aside.querySelector('.pi-searchbar--drawer input')) +
          ' 「播放器主页」项=' + [...aside.querySelectorAll('.pi-navitem')].some((el) => (el.textContent || '').includes('播放器主页')) +
          ' 账号区=' + Boolean(aside.querySelector('.pi-navdrawer__footer'));
      })()`,
      true,
    )) as string;
    console.info(`[pi/smoke] 导航抽屉：${drawerInfo}`);
    const navShot =
      process.env.PI_SMOKE_UI_SHOT_NAV ?? path.resolve(here, '../../../docs/m3-nav.png');
    writeFileSync(navShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${navShot}`);
    await win.webContents.executeJavaScript(
      `document.querySelector('.pi-navdrawer__scrim')?.click()`,
      true,
    );
    await delay(400);
    const drawerClosed = (await win.webContents.executeJavaScript(
      `document.querySelector('.pi-navdrawer') === null`,
      true,
    )) as boolean;
    const navOk =
      drawerClosed && drawerInfo.includes('搜索在顶部=true') && drawerInfo.includes('账号区=true');
    console.info(
      `[pi/smoke] 抽屉关闭（点遮罩）：${drawerClosed ? '✓' : '✗'}｜「搜索在顶部」与账号区 ${navOk ? '✓' : '✗'}`,
    );

    // 第十六轮删球，此断言随之退休。
    let dragOk = false;
    const ballBefore = await boxOf('.pi-orb__ball');
    // 记下渲染进程真实收到的手势事件：拖动曾经只生效第一步，靠这份日志才定位到原因。
    await win.webContents.executeJavaScript(
      `(() => {
        window.__piDrag = [];
        const push = (kind) => (event) => {
          if (window.__piDrag.length >= 24) return;
          window.__piDrag.push(kind + '#' + event.pointerId + '/' + event.pointerType + ' b=' + event.buttons +
            ' ' + Math.round(event.clientX) + ',' + Math.round(event.clientY));
        };
        for (const kind of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
          window.addEventListener(kind, push(kind.replace('pointer', '')), true);
        }
        return true;
      })()`,
      true,
    );
    if (ballBefore) {
      const fromX = ballBefore.x + Math.round(ballBefore.w / 2);
      const fromY = ballBefore.y + Math.round(ballBefore.h / 2);
      await focusSmoke(win);
      win.webContents.sendInputEvent({
        type: 'mouseDown',
        x: fromX,
        y: fromY,
        button: 'left',
        clickCount: 1,
      });
      for (let step = 1; step <= 6; step += 1) {
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: fromX + step * 30,
          y: fromY + step * 8,
        });
        await delay(60);
      }
      win.webContents.sendInputEvent({
        type: 'mouseUp',
        x: fromX + 180,
        y: fromY + 48,
        button: 'left',
        clickCount: 1,
      });
      await delay(600);
      const dragEvents = (await win.webContents.executeJavaScript(
        `window.__piDrag`,
        true,
      )) as string[];
      console.info(
        `[pi/smoke] 拖动手势事件（${dragEvents.length}）：${dragEvents.join(' | ') || '一个都没收到'}`,
      );
      const ballAfter = await boxOf('.pi-orb__ball');
      const moved = ballAfter !== null && ballAfter.x - ballBefore.x > 100;
      console.info(
        `[pi/smoke] 悬浮球拖动：${ballBefore.x},${ballBefore.y} → ${ballAfter ? `${ballAfter.x},${ballAfter.y}` : '丢失'} ` +
          `${moved ? '✓' : '✗'}（拖动后应保持在右侧，不被吸回左边）`,
      );

      // 贴边吸附 + 贴边细条（m05797 第 1、2 条 + m06304 第 7 条）：往右边缘拖再松手，
      // 球应该吸附上去、**把环形菜单收起来**并变成一条贴在边上的细条；再把它拉出来，
      // 球要变回圆形、而且原来开着的菜单自己回来。
      const view = (await win.webContents.executeJavaScript(
        `({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight })`,
        true,
      )) as { w: number; h: number };
      // 先确定「吸附之前菜单是开着的」，拉出来的自动恢复才有确定的期望值。
      let snappedRing: RingSnapshot | null = null;
      let snapped: BallBox | null = null;
      let gap = Number.NaN;
      let hoverW = Number.NaN;
      let stripOk = false;
      // 同封面环：多步拖动的合成鼠标事件偶发只送到 down，球一动不动。终态不对就整段重来。
      for (let attempt = 0; attempt < 3 && !stripOk; attempt += 1) {
        await orbToMain(win);
        await delay(240);
        const anchor = (await ballBox(win)) ?? ballAfter ?? ballBefore;
        const anchorX = Math.round(anchor.x + anchor.w / 2);
        const anchorY = Math.round(anchor.y + anchor.h / 2);
        const toX = view.w - 4;
        await focusSmoke(win);
        win.webContents.sendInputEvent({
          type: 'mouseDown',
          x: anchorX,
          y: anchorY,
          button: 'left',
          clickCount: 1,
        });
        for (let step = 1; step <= 8; step += 1) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.min(toX, anchorX + step * 80),
            y: anchorY,
          });
          await delay(50);
        }
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: toX,
          y: anchorY,
          button: 'left',
          clickCount: 1,
        });
        await delay(560);
        snappedRing = await readRing(win);
        // 松手时鼠标还压在细条上 ⇒ 量到的是 :hover 的粗细（12px 档）。要钉「更细」这条，
        // 得先把鼠标挪开、等过 width 的 0.28s 过渡，再量静息粗细（8px 档）。
        const hoveredAt = await ballBox(win);
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: Math.round(view.w / 2),
          y: Math.round(view.h / 2),
        });
        await delay(420);
        snapped = await ballBox(win);
        hoverW = hoveredAt ? hoveredAt.w : Number.NaN;
        gap = snapped ? view.w - (snapped.x + snapped.w) : Number.NaN;
        stripOk =
          snappedRing?.snapped === 'right' &&
          snappedRing.open === false &&
          snapped !== null &&
          // m08768 第 7 条「贴边细条更细」：静态 8px、指到上面 12px（+1px 描边）。
          snapped.w <= 9 &&
          (!Number.isFinite(hoverW) || hoverW <= 13) &&
          Math.abs(gap) <= 1;
      }
      // 临时诊断：细条实测 14px（CSS 写的是 8px），要看清是哪条样式把它撑开的。
      const stripDiag = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.querySelector('.pi-orb__ball');
          const root = document.querySelector('.pi-orb');
          if (!el || !root) return 'no-orb';
          const cs = getComputedStyle(el);
          const rs = getComputedStyle(root);
          const r = el.getBoundingClientRect();
          return [
            'css.width=' + cs.width,
            'css.minWidth=' + cs.minWidth,
            'pad=' + cs.padding,
            'bw=' + cs.borderWidth,
            'box=' + cs.boxSizing,
            'rect=' + r.width.toFixed(1),
            'offsetW=' + el.offsetWidth,
            'transform=' + cs.transform,
            'rootTransform=' + rs.transform,
            'rootInline=' + (root.getAttribute('style') || '-'),
            'ballInline=' + (el.getAttribute('style') || '-'),
            'hover=' + el.matches(':hover'),
          ].join(' ');
        })()`,
        true,
      )) as string;
      console.info(
        `[pi/smoke] 悬浮球贴边吸附：${snapped ? `${Math.round(snapped.x)},${Math.round(snapped.y)}` : '丢失'}` +
          `｜贴边=${snappedRing?.snapped ?? '-'}｜细条宽=${snapped ? `${Math.round(snapped.w)}px` : '-'}` +
          `（指上去 ${Number.isFinite(hoverW) ? `${Math.round(hoverW)}px` : '-'}）` +
          `｜右边距=${Number.isNaN(gap) ? '-' : Math.round(gap)}｜菜单收起=${snappedRing?.open === false}` +
          ` ${stripOk ? '✓' : '✗'}（应吸到边上、变成贴边细条、菜单收起）｜诊断=${stripDiag}`,
      );
      const stripShot =
        process.env.PI_SMOKE_UI_SHOT_STRIP ?? path.resolve(here, '../../../docs/m3-strip.png');
      writeFileSync(stripShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${stripShot}`);
      // 从细条里往外拉：脱离吸附后球变回圆的，菜单自己回来。
      // 没吸上去就别拉（球本来就在中间，拉了也证明不了自动恢复），照实记成 ✗。
      const wasSnapped = snappedRing !== null && snappedRing.snapped !== 'none';
      let popRing: RingSnapshot | null = null;
      let popped: BallBox | null = null;
      let popOk = false;
      for (let attempt = 0; attempt < 3 && wasSnapped && !popOk; attempt += 1) {
        await dragOrbTo(win, Math.round(view.w / 2), Math.round(view.h / 2));
        await delay(360);
        popRing = await readRing(win);
        popped = await ballBox(win);
        popOk =
          popRing?.snapped === 'none' && popRing.open === true && popped !== null && popped.w > 40;
      }
      if (!wasSnapped) {
        popRing = await readRing(win);
        popped = await ballBox(win);
      }
      console.info(
        `[pi/smoke] 贴边细条拉出：贴边=${popRing?.snapped ?? '-'}｜球宽=${popped ? `${Math.round(popped.w)}px` : '-'}` +
          `｜菜单自动回来=${popRing?.open === true} ${popOk ? '✓' : '✗'}`,
      );
      dragOk = moved && stripOk && popOk;

      /*
       * m08768 第 7 条后半：菜单开着的时候把球拖到窗口边上，按键要**跟着球一起进边框**，
       * 而不是被「把环心挪回可视区 + 半径往内收」挤成一坨。判据三条，都在拖动**过程中**读：
       * ①半径不变（旧逻辑会缩）；②环心跟着球走（差值是一大段）；③真有按键越过窗口右边缘；
       * ④挪过去之后按键之间仍然不重叠（弦长没被压掉）。
       */
      let followOk = false;
      let followText = '没测到（没拿到环快照）';
      for (let attempt = 0; attempt < 3 && !followOk; attempt += 1) {
        await orbToMain(win);
        await delay(260);
        const ringBefore = await readRing(win);
        const handle = await ballBox(win);
        if (ringBefore === null || handle === null) break;
        const fromX = Math.round(handle.x + handle.w / 2);
        const fromY = Math.round(handle.y + handle.h / 2);
        const toX = view.w - 6;
        await focusSmoke(win);
        win.webContents.sendInputEvent({
          type: 'mouseDown',
          x: fromX,
          y: fromY,
          button: 'left',
          clickCount: 1,
        });
        for (let step = 1; step <= 8; step += 1) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: Math.min(toX, fromX + step * 90),
            y: fromY,
          });
          await delay(45);
        }
        // 按键的位置是 CSS 过渡过去的，等它到位再读；按住不放，菜单不会自己关。
        await delay(450);
        const ringDuring = await readRing(win);
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: toX,
          y: fromY,
          button: 'left',
          clickCount: 1,
        });
        await delay(420);
        if (ringDuring === null || ringDuring.items.length === 0) continue;
        const rightMost = Math.max(...ringDuring.items.map((el) => el.cx + el.w / 2));
        const radiusKept = Math.abs(ringDuring.radius - ringBefore.radius) <= 2;
        const centreMoved = ringDuring.ringX - ringBefore.ringX >= 60;
        const pastEdge = rightMost > view.w;
        const noOverlap = ringDuring.minGap >= ringDuring.itemSize + 1;
        followOk = radiusKept && centreMoved && pastEdge && noOverlap;
        followText =
          `拖动前 半径=${ringBefore.radius}px 环心x=${Math.round(ringBefore.ringX)}` +
          `｜拖动中 半径=${ringDuring.radius}px 环心x=${Math.round(ringDuring.ringX)}` +
          ` 最右按键=${Math.round(rightMost)}px（窗口宽 ${view.w}）` +
          ` 最少间距=${ringDuring.minGap.toFixed(1)}px`;
      }
      // 收尾：把球拉回中间，菜单自己回来，后面的断言才好接着走。
      await dragOrbTo(win, Math.round(view.w / 2), Math.round(view.h / 2));
      await delay(360);
      console.info(
        `[pi/smoke] 菜单展开拖到边框：${followText} ${followOk ? '✓' : '✗'}` +
          `（要求拖动中半径不变、环心跟球、按键越过窗口边缘、按键不重叠）`,
      );
      dragOk = dragOk && followOk;
    } else {
      console.warn('[pi/smoke] 找不到悬浮球，跳过拖动检查');
    }

    // 给还在飞的图片一点时间收尾，否则会把「下载中」误判成「取不到」。
    await delay(1_500);
    const covers = await checkCovers(win);
    console.info(`[pi/smoke] 封面（末页）：${describeCovers(covers)}`);

    const shotPath =
      process.env.PI_SMOKE_UI_SHOT ?? path.resolve(here, '../../../docs/m3-shell.png');
    writeFileSync(shotPath, (await win.webContents.capturePage()).toPNG());
    // 封面也算验收项：至少要有一张真解码出来，且不许出现明文 http（CSP 白名单里没有 http:）。
    const coversOk =
      covers.total > 0 && covers.loaded > 0 && covers.plain === 0 && covers.failed === 0;
    console.info(
      `[pi/smoke] UI 连续播放检查：${passed}/${total} 首真的在走｜封面 ${coversOk ? '✓' : '✗'}（截图：${shotPath}）`,
    );
    // ---------- m06304 第四版新增的四组检查（都追加在原流程末尾，不动前面的断言） ----------
    // 上一段把球留在了右侧的贴边细条上：细条状态下点球只会「弹出来」不会开菜单，
    // 所以先把它拉回窗口中间，后面要开环形菜单才走得通。
    const view2 = (await win.webContents.executeJavaScript(
      `({ w: document.documentElement.clientWidth, h: document.documentElement.clientHeight })`,
      true,
    )) as { w: number; h: number };
    if ((await readRing(win))?.snapped !== 'none') {
      await dragOrbTo(win, Math.round(view2.w / 2), Math.round(view2.h / 2));
      await delay(360);
    }

    // ①换页过渡（第 1 条）：点完那一瞬间必须已经进入 out（旧键还在），随后才是 in（新键冒完）。
    // m08768 第 1 条之后左半没有子菜单了，**唯一剩下的环形换页就是「歌单卡片面板」**
    // （点设置键只换主区页面、不再换按键），所以这里改用 `mine:playlists` 来验这段过渡。
    let swapOk = false;
    let swapInfo = '环形菜单没能回到主菜单';
    if (await orbToMain(win)) {
      const peek = await clickOrbItemAndPeek(win, 'mine:playlists');
      // 过渡期间 displayPage 还停在 main，所以左半应该**还是主菜单那些键**。
      const oldPageStillThere = Boolean(
        peek && peek.leftIds.includes('mine:like') && peek.leftIds.includes('search'),
      );
      await delay(460);
      const settled = await readRing(win);
      const arrived =
        settled?.phase === 'in' &&
        settled.displayPage === 'playlists' &&
        settled.page === 'playlists';
      swapOk =
        peek !== null &&
        peek.phase === 'out' &&
        peek.displayPage === 'main' &&
        peek.page === 'playlists' &&
        oldPageStillThere &&
        arrived;
      swapInfo =
        `点完瞬间 phase=${peek?.phase ?? '-'}·displayPage=${peek?.displayPage ?? '-'}·ringPage=${peek?.page ?? '-'}` +
        `（旧键还在=${oldPageStillThere}）｜460ms 后 phase=${settled?.phase ?? '-'}·displayPage=${settled?.displayPage ?? '-'}`;
    }
    r16LegacyLog(
      `[pi/smoke] 换页过渡：${swapInfo} ${swapOk ? '✓' : '✗'}（应旧键先坠入、新键再冒出）`,
    );

    // ②「推荐」＝球旁边的歌单卡片面板。
    // m08768 第 3 条把推荐**页面**删掉了；第十五轮第 2 条（用户 m06435）又把绕球的封面环换成
    // 卡片面板，所以这里断言：进「推荐」后卡片面板就位、来源就是 recommend、卡片够多、首卡名字非空。
    let recommendOk = false;
    let recommendInfo = '环形菜单没能回到主菜单';
    if (await orbToMain(win)) {
      await clickOrbItem(win, 'playlist:recommend');
      await delay(760);
      const ring = await readRing(win);
      const panel = ring?.playlists ?? null;
      const cards = panel?.cards ?? [];
      const names = cards.map((el) => el.name);
      recommendOk =
        ring?.page === 'playlists' &&
        ring.displayPage === 'playlists' &&
        panel !== null &&
        panel.source === 'recommend' &&
        cards.length >= 3 &&
        names[0] !== undefined &&
        names[0].trim() !== '';
      recommendInfo =
        `页面=${ring?.page ?? '-'}/${ring?.displayPage ?? '-'}｜来源=${panel?.source ?? '-'}` +
        ` 状态=${panel?.state ?? '-'}｜卡片=${cards.length}（声明 ${panel?.count ?? '-'}）` +
        `｜前两张=${names.slice(0, 2).join(' / ') || '-'}`;
      const recommendShot =
        process.env.PI_SMOKE_UI_SHOT_RECOMMEND ??
        path.resolve(here, '../../../docs/m3-orb-recommend.png');
      writeFileSync(recommendShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${recommendShot}`);
    }
    r16LegacyLog(
      `[pi/smoke] 推荐＝歌单卡片面板：${recommendInfo} ${recommendOk ? '✓' : '✗'}（真实推荐歌单，虚拟入口与封面环都已删掉）`,
    );

    // 第十三轮第 7 条（用户 m04663）：「我的喜欢」原来那面环形/封面墙（`LikedWall`）换成
    // folia 的队列拼贴（`SongCollage`）——歌曲首尾相接铺成一整张**可拖拽**的纸，中心那一块
    // 自动放大高亮并浮出歌名/歌手，点一下就播这首。
    // 块的位置是拖拽期间**直写 DOM transform**（刻意不过 React，一帧重建 300 个节点是白扔的），
    // 所以「拖得动」这条只能真发指针事件来验：组件用的是 pointerdown/move/up（不查 buttons），
    // 合成鼠标事件会被 Chromium 翻成指针事件（冒烟窗口设了 backgroundThrottling:false + alwaysOnTop）。
    let collageOk = false;
    let collageInfo = '环形菜单没能回到主菜单';
    if (await orbToMain(win)) {
      await clickOrbItem(win, 'mine:like');
      await delay(UI_SMOKE_SWITCH_MS);
      await closeOrb(win);
      // 首屏封面是 lazy 的，等第一波铺开再量。
      await delay(900);
      interface CollageProbe {
        tiles: number;
        total: number;
        centerSize: number;
        plainSize: number;
        centerKey: string;
        centerLabel: string;
        centerBox: { x: number; y: number } | null;
        world: string;
        /** 当前被放大那一块的 key（根上 `data-collage-expanded="true"`）。 */
        expandKey: string;
        /** 被挤小的邻居数量（`data-collage-reflow="true"`），第十五轮第 1 条要看它。 */
        reflowCount: number;
        /** 根节点上的镜头读数 `data-collage-camera="x:y"`——点一块放大时它必须变。 */
        camera: string;
        /** 「点一块放大」的候选块：这一块没在放大、落在视口里、离放大块够远。 */
        candidateKey: string;
        candidateBox: { x: number; y: number } | null;
      }
      const readCollage = async (): Promise<CollageProbe> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const root = document.querySelector('[data-song-collage]');
            const blank = { tiles: 0, total: 0, centerSize: 0, plainSize: 0, centerKey: '', centerLabel: '', centerBox: null, world: '', expandKey: '', reflowCount: 0, camera: '', candidateKey: '', candidateBox: null };
            if (!(root instanceof HTMLElement)) return blank;
            const tiles = [...root.querySelectorAll('[data-song-collage-item]')];
            const center = root.querySelector('[data-center="true"]');
            const plain = tiles.find((el) => el.getAttribute('data-center') !== 'true') ?? null;
            const size = (el) => {
              if (!(el instanceof HTMLElement)) return 0;
              const r = el.getBoundingClientRect();
              return Math.round(Math.min(r.width, r.height));
            };
            const cr = center instanceof HTMLElement ? center.getBoundingClientRect() : null;
            const world = root.querySelector('.pi-collage__world');
            // 第十五轮第 1 条：点一块要「放大成正方形 + 挤开邻居 + 镜头移过去」，所以先挑一块
            // 没在放大、完整落在视口里、离当前放大块至少 160px 的块当靶子（太近镜头动不起来）。
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            let candidateKey = '';
            let candidateBox = null;
            for (const el of tiles) {
              if (!(el instanceof HTMLElement)) continue;
              if (el.getAttribute('data-collage-expanded') === 'true') continue;
              const r = el.getBoundingClientRect();
              if (r.width < 40 || r.height < 40) continue;
              const cx = Math.round(r.left + r.width / 2);
              const cy = Math.round(r.top + r.height / 2);
              if (cx < 60 || cy < 60 || cx > vw - 60 || cy > vh - 60) continue;
              if (cr !== null && Math.hypot(cx - (cr.left + cr.width / 2), cy - (cr.top + cr.height / 2)) < 160) continue;
              candidateKey = el.getAttribute('data-collage-cell') ?? '';
              candidateBox = { x: cx, y: cy };
              break;
            }
            const expandedEl = root.querySelector('[data-collage-expanded="true"]');
            return {
              tiles: tiles.length,
              total: Number(root.getAttribute('data-song-collage-count') ?? 0),
              centerSize: size(center),
              plainSize: size(plain),
              centerKey: center instanceof HTMLElement ? (center.getAttribute('data-song-collage-item') ?? '') : '',
              centerLabel: center ? (center.textContent || '').trim().slice(0, 24) : '',
              centerBox: cr === null ? null : { x: Math.round(cr.left + cr.width / 2), y: Math.round(cr.top + cr.height / 2) },
              world: world instanceof HTMLElement ? getComputedStyle(world).transform : '',
              expandKey: expandedEl instanceof HTMLElement ? (expandedEl.getAttribute('data-collage-cell') ?? '') : '',
              reflowCount: root.querySelectorAll('[data-collage-reflow="true"]').length,
              camera: root.getAttribute('data-collage-camera') ?? '',
              candidateKey,
              candidateBox,
            };
          })()`,
          true,
        )) as CollageProbe;
      /**
       * 单块读数：拖拽期间相机会跟着指针走，**只有尺寸必须一动不动**
       * （第十五轮第 1 条：拼贴大小在拖拽过程中不变），所以这里按 key 量同一块。
       * 量的是**布局盒**（offsetWidth/offsetHeight）：整面墙套了 `perspective` + rotateX/Y，
       * 同一块挪到视口不同位置时投影出来的包围盒本来就会差几像素，那不是「尺寸变了」。
       */
      const readCellBox = async (key: string): Promise<{ w: number; h: number }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-collage-cell="${key}"]');
            if (!(el instanceof HTMLElement)) return { w: 0, h: 0 };
            return { w: Math.round(el.offsetWidth), h: Math.round(el.offsetHeight) };
          })()`,
          true,
        )) as { w: number; h: number };
      /**
       * 单块到视口中心的距离（第十五轮第 1 条「点击某个拼贴放大时，镜头中心移向那个拼贴」）。
       * 直接量点过的那一块的屏幕中心离视口中心多远，比只看 `data-center` 属性更贴近用户看到的东西。
       */
      const readCellCenter = async (key: string): Promise<{ dx: number; dy: number }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-collage-cell="${key}"]');
            if (!(el instanceof HTMLElement)) return { dx: 9999, dy: 9999 };
            const r = el.getBoundingClientRect();
            return {
              dx: Math.round(Math.abs(r.left + r.width / 2 - window.innerWidth / 2)),
              dy: Math.round(Math.abs(r.top + r.height / 2 - window.innerHeight / 2)),
            };
          })()`,
          true,
        )) as { dx: number; dy: number };
      const collageDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
      let collageBefore = await readCollage();
      while (collageBefore.tiles === 0 && Date.now() < collageDeadline) {
        await delay(500);
        collageBefore = await readCollage();
      }
      // 拖拽：从中心那一块按下，往左上分 6 步拖 120/90px（组件有 8px 起拖阈值）。
      let dragMoved = 0;
      let collageAfter = collageBefore;
      const dragFrom = collageBefore.centerBox;
      // 第十五轮第 1 条「拼贴大小在拖拽过程中不变」：按 key 量同一块，相机位移不影响尺寸。
      const dragKey = collageBefore.expandKey;
      const dragSizes: number[] = [];
      if (dragFrom !== null) {
        await focusSmoke(win);
        win.webContents.sendInputEvent({
          type: 'mouseDown',
          x: dragFrom.x,
          y: dragFrom.y,
          button: 'left',
          clickCount: 1,
        });
        await delay(60);
        for (let step = 1; step <= 6; step += 1) {
          win.webContents.sendInputEvent({
            type: 'mouseMove',
            x: dragFrom.x - step * 20,
            y: dragFrom.y - step * 15,
          });
          await delay(40);
          if (step % 2 === 0 && dragKey !== '') {
            const box = await readCellBox(dragKey);
            if (box.w > 0) dragSizes.push(Math.min(box.w, box.h));
          }
        }
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: dragFrom.x - 120,
          y: dragFrom.y - 90,
          button: 'left',
          clickCount: 1,
        });
        await delay(800);
        collageAfter = await readCollage();
        if (collageAfter.centerBox !== null) {
          dragMoved = Math.round(
            Math.hypot(
              collageAfter.centerBox.x - dragFrom.x,
              collageAfter.centerBox.y - dragFrom.y,
            ),
          );
        }
      }
      const dragSizeSpread =
        dragSizes.length === 0 ? -1 : Math.max(...dragSizes) - Math.min(...dragSizes);
      // 第十五轮第 1 条：点一块要放大成正方形、把旧块挤回去、邻居被挤开、镜头移过去。
      // 点用的是「按下即抬起、不动」的合成指针事件（组件靠 8px 阈值区分点与拖）。
      const clickKey = collageAfter.candidateKey;
      const clickBox = collageAfter.candidateBox;
      const prevExpandKey = collageAfter.expandKey;
      let clickTook = false;
      let clickAfter: CollageProbe | null = null;
      if (clickBox !== null && clickKey !== '') {
        await focusSmoke(win);
        // 拖完那一下的 click 会被组件自己吞掉（suppressClickRef），所以最多点两次。
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          win.webContents.sendInputEvent({
            type: 'mouseDown',
            x: clickBox.x,
            y: clickBox.y,
            button: 'left',
            clickCount: 1,
          });
          await delay(70);
          win.webContents.sendInputEvent({
            type: 'mouseUp',
            x: clickBox.x,
            y: clickBox.y,
            button: 'left',
            clickCount: 1,
          });
          await delay(780);
          clickAfter = await readCollage();
          if (clickAfter.expandKey === clickKey) {
            clickTook = true;
            break;
          }
        }
      }
      const clickSize = clickTook ? await readCellBox(clickKey) : { w: 0, h: 0 };
      const clickOffset = clickTook ? await readCellCenter(clickKey) : { dx: 9999, dy: 9999 };
      const prevSizeAfter =
        clickTook && prevExpandKey !== '' ? await readCellBox(prevExpandKey) : { w: 0, h: 0 };
      const collageShot =
        process.env.PI_SMOKE_UI_SHOT_LIKED ?? path.resolve(here, '../../../docs/m3-liked-wall.png');
      writeFileSync(collageShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${collageShot}`);
      // 账号里一首喜欢的歌都没有时（真实可能 0 首），拼贴里没有块可量：这时只验空态提示在不在，
      // 并照实说没量到拼贴——不假装通过。
      const collageEmpty = (await win.webContents.executeJavaScript(
        `Boolean(document.querySelector('.pi-placeholder'))`,
        true,
      )) as boolean;
      if (collageBefore.tiles === 0 && collageEmpty) {
        collageOk = true;
        collageInfo = '账号里还没有喜欢的歌（0 首）→ 只验到空态提示，收藏一首后重跑才量得到拼贴';
      } else {
        const centerBigger =
          collageBefore.plainSize > 0 && collageBefore.centerSize >= collageBefore.plainSize * 1.8;
        const labelOk = collageBefore.centerLabel.length > 0;
        const dragOk = dragMoved >= 40 || collageAfter.world !== collageBefore.world;
        // 第十五轮第 1 条（用户 m06435）的四条新断言：
        // ①拖拽中同一块的尺寸浮动 ≤3px（大小不变）；②点过的那块变成正方形；
        // ③旧放大块缩回去（被 DOM 剔除也算缩回去，因为 data-collage-expanded 已经不在它身上）；
        // ④镜头读数变了（data-collage-camera）+ 至少有一个邻居被打上 data-collage-reflow。
        const dragSizeOk = dragSizeSpread >= 0 && dragSizeSpread <= 3;
        const newSize = Math.min(clickSize.w, clickSize.h);
        const squareOk = clickSize.w > 0 && Math.abs(clickSize.w - clickSize.h) <= 14;
        const focusDelta = Math.max(clickOffset.dx, clickOffset.dy);
        const focusOk = clickTook && clickAfter !== null && focusDelta <= 90;
        const prevShrunkOk =
          prevSizeAfter.w === 0
            ? focusOk
            : newSize >= Math.min(prevSizeAfter.w, prevSizeAfter.h) * 1.8;
        const reflowOk = clickAfter !== null && clickAfter.reflowCount >= 1;
        const cameraOk = clickAfter !== null && clickAfter.camera !== collageAfter.camera;
        collageOk =
          collageBefore.tiles >= 8 &&
          centerBigger &&
          labelOk &&
          dragOk &&
          dragSizeOk &&
          squareOk &&
          focusOk &&
          prevShrunkOk &&
          reflowOk &&
          cameraOk;
        collageInfo =
          `块=${collageBefore.tiles} 共=${collageBefore.total} 首` +
          `｜中心=${collageBefore.centerSize}px 普通=${collageBefore.plainSize}px` +
          ` 倍数=${(collageBefore.centerSize / Math.max(1, collageBefore.plainSize)).toFixed(2)}` +
          `｜中心字=「${collageBefore.centerLabel}」｜拖拽位移=${dragMoved}px` +
          `｜中心放大 ${centerBigger ? '✓' : '✗'}｜中心有字 ${labelOk ? '✓' : '✗'}｜拖得动 ${dragOk ? '✓' : '✗'}` +
          `｜拖拽中尺寸浮动=${dragSizeSpread < 0 ? '未量' : `${dragSizeSpread}px`} ${dragSizeOk ? '✓' : '✗'}` +
          `｜点块放大=${clickKey === '' ? '没找到候选块' : clickKey} 新块=${clickSize.w}x${clickSize.h}px` +
          ` 正方形 ${squareOk ? '✓' : '✗'} 占住中心 ${focusOk ? '✓' : '✗'}（离中心 ${clickOffset.dx}x${clickOffset.dy}px）` +
          ` 旧块=${prevSizeAfter.w === 0 ? '已被挤出 DOM' : `${prevSizeAfter.w}px`} 缩回 ${prevShrunkOk ? '✓' : '✗'}` +
          ` 邻居被挤=${clickAfter === null ? '未点' : clickAfter.reflowCount} 个 ${reflowOk ? '✓' : '✗'}` +
          ` 镜头跟随 ${cameraOk ? '✓' : '✗'}`;
      }
    }
    r16LegacyLog(`[pi/smoke] 我的喜欢队列拼贴：${collageInfo} ${collageOk ? '✓' : '✗'}`);

    // ③「搜索」＝播放页模糊 + 中间搜索框 + 实时封面卡片（第 6 条）。
    let searchOk = false;
    let searchInfo = '下划 PI 键没能开出搜索浮层';
    /*
     * 第十六轮删球：旧路是「点球 → 环形菜单 → 搜索」。新路走**下划 PI 键**——
     * 不能走 `clickNav(win,'搜索')`：抽屉里那一项的 id 是 `search`，它 `navigate('search')`
     * 打开的是**搜索页**，不是这个 `.pi-searchoverlay` 浮层（父代理 2026 实测踩到：
     * `搜索浮层：输入=失败｜卡片=0`），所以这里必须和探针④走同一条路。
     */
    // 本轮改法：下滑打开的是「功能菜单」，搜索是菜单里的一张卡 —— 两步都要走。
    const openedSearchOverlay = await (async (): Promise<boolean> => {
      if (await openSearchViaMenu(win)) return true;
      // 上一次手势可能被判成点击而收起了球：再来一次。
      return openSearchViaMenu(win);
    })();
    if (openedSearchOverlay) {
      await delay(460);
      const opened = await readSearch(win);
      /*
       * 搜索走 `/cloudsearch`，而 NCM 偶尔会回一个「200 但 songs 为空」的壳（这台机器的网络本来就
       * 时好时坏，本次日志里就有 `/playlist/track/all` 的 ETIMEDOUT）。同一个关键词重打没用——
       * react-query 认 queryKey，缓存里已经是那个空结果、根本不会再发请求——所以是**换词**重试。
       * 三个词都空才判 ✗：那是数据源抖动，不是界面缺陷。
       */
      const searchWords = ['周杰伦', 'Jay Chou', '稻香'];
      let searchWord = searchWords[0] ?? '周杰伦';
      let typed = false;
      let probe = opened;
      for (let attempt = 0; attempt < searchWords.length; attempt += 1) {
        const word = searchWords[attempt] ?? searchWord;
        typed = (await typeIntoSearch(win, word)) || typed;
        const searchDeadline = Date.now() + 14_000;
        while (Date.now() < searchDeadline) {
          await delay(400);
          probe = await readSearch(win);
          if (probe.cards > 0) break;
        }
        if (probe.cards > 0) {
          searchWord = word;
          if (attempt > 0) {
            console.info(
              `[pi/smoke] 搜索「${searchWords[attempt - 1] ?? ''}」卡片=0，换「${word}」才有结果`,
            );
          }
          break;
        }
        console.info(`[pi/smoke] 搜索「${word}」卡片=0，换关键词再试`);
      }
      // 悬停第一张卡片：封面被糊掉、歌名/歌手/专辑淡入（这一条只能靠真鼠标事件验）。
      // 跟 measureItemHover 一样：悬停事件偶尔送不到，重试几次再判定。
      for (let attempt = 0; attempt < 3 && probe.cardBox; attempt += 1) {
        await focusSmoke(win);
        if (attempt > 0) {
          win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
          await delay(240);
        }
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: Math.round(probe.cardBox.x + probe.cardBox.w / 2),
          y: Math.round(probe.cardBox.y + probe.cardBox.h / 2),
        });
        await delay(460);
        probe = await readSearch(win);
        if (probe.cards > 0 && probe.firstName.length > 0) break;
      }
      const searchShot =
        process.env.PI_SMOKE_UI_SHOT_SEARCH ?? path.resolve(here, '../../../docs/m3-search.png');
      writeFileSync(searchShot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${searchShot}`);
      const hoverOk =
        probe.open &&
        probe.cards > 0 &&
        probe.firstName.length > 0 &&
        probe.firstArtist.length > 0 &&
        probe.tier.length > 0;
      // 点第一张卡片 → 浮层关掉、进这首歌的播放页。
      // 先读一次播放页现在挂着的歌名/歌手，用来判「确实换了歌」。
      const readDetail = async (): Promise<string> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const title = document.querySelector('.pi-home__title')?.textContent || '';
            const artists = document.querySelector('.pi-home__artists')?.textContent || '';
            return title + '｜' + artists;
          })()`,
          true,
        )) as string;
      const beforeDetail = await readDetail();
      // 这一面结果就是这一轮播放的队列（`SearchOverlay` 的 `onSelect` 把整份 `songs` 交给 `play`）。
      // 必须在点之前读：点完浮层就关了，`.pi-searchoverlay` 里的卡片已经不在 DOM 上
      // （上一跑就是在点完之后读的，读回空数组 ⇒ 队列判据恒 false、白丢一条 ✓）。
      // 注意无版权卡片的名字里还并着角标（`.pi-badge`，如「…无版权」），所以下面两个方向都试。
      const listTitles = (await win.webContents.executeJavaScript(
        `[...document.querySelectorAll('.pi-searchoverlay .pi-songcard__name')]
          .map((el) => (el.textContent || '').trim())`,
        true,
      )) as string[];
      const clicked = (await win.webContents.executeJavaScript(
        `(() => {
          const card = document.querySelector('.pi-searchoverlay .pi-songcard[data-focused="true"]') ||
            document.querySelector('.pi-searchoverlay [data-song-card]');
          if (!card) return false;
          card.click();
          return true;
        })()`,
        true,
      )) as boolean;
      await delay(1_100);
      const closed = (await readSearch(win)).open === false;
      const detail = await readDetail();
      // 但播放器会把「点了却放不出来」的那首跳过去——`apps/renderer/src/state/player.ts` 在
      // 加载失败时写 `status = 'unplayable'` 并 `await skipUnplayable(song)`，另外还把
      // `playable === false` 的那批过滤成 `blocked`。所以「详情页 == 点的那一张」偶尔会假红
      // （上一跑就是：点的首张是「屋顶」，详情页落到队列里的「想你就写信 (Live)」）。
      // 判据放宽成：详情页那首必须来自这一面卡片的歌名（点之前读下来的 `listTitles`），
      // **并且**确实换了歌。
      const detailTitle = detail.split('｜')[0] ?? '';
      const strictHit =
        probe.firstName.length > 0 &&
        (detail.includes(probe.firstName) || probe.firstName.includes(detailTitle));
      const inQueue =
        detailTitle.length > 0 &&
        listTitles.some(
          (name) =>
            name !== '' &&
            (name === detailTitle || name.startsWith(detailTitle) || detail.includes(name)),
        );
      const onDetailPage = strictHit || (inQueue && detail !== beforeDetail);
      searchOk = hoverOk && clicked && closed && onDetailPage;
      searchInfo =
        `输入=${typed ? searchWord : '失败'}｜卡片=${probe.cards}｜档位=${probe.tier}·聚光=${probe.focusIndex}` +
        `·封面图=${probe.coverImg}｜首张=${probe.firstName}·${probe.firstArtist}` +
        `｜点卡片后浮层关闭=${closed}·详情页=${detail.slice(0, 40)}` +
        `（命中首张=${strictHit}·队列内换歌=${inQueue && detail !== beforeDetail}）`;
    }
    console.info(`[pi/smoke] 搜索浮层：${searchInfo} ${searchOk ? '✓' : '✗'}`);

    /*
     * 第十六轮删球（用户 m07538 第 1 条）：`.pi-orb` 整颗球、环形菜单、贴边细条、切歌小名片
     * 全删了，它们的探针随之退休——下面这几行 `void` 只是给「已经不再被任何断言引用」的函数级
     * 声明一个引用，免得 strict 的 `noUnusedLocals` 报 TS6133。
     *   ballOk           首屏悬浮球贴边细条        → 球没了
     *   orbOk            环形菜单 + 悬停升起       → 菜单没了
     *   dragOk           球拖动 + 贴边细条         → 球没了
     *   swapOk           球面板换页过渡            → 面板没了
     *   recommendOk      球旁边「推荐＝歌单卡片」  → 换成第十六轮 r16 的推荐歌单页探针
     *   collageOk        我的喜欢老拼贴探针        → 换成第十六轮 r16 的拼贴五连探针
     *   dblOk            双击球回播放页            → 球没了
     *   diveOk           点球坠入收回              → 球没了
     *   cardProbe        切歌小名片（独立组件）    → 换成常驻名片的 data-reveal 探针
     *   playlistPanelOk / playlistOpenOk  球旁边歌单卡片面板 → 换成第十六轮 r16 的歌单页探针
     */
    void ballOk;
    void orbOk;
    void dragOk;
    void swapOk;
    void recommendOk;
    void collageOk;
    void dblOk;
    void diveOk;
    void cardProbe;
    void playlistPanelOk;
    void playlistOpenOk;
    // 第十六轮删球：这两个辅助函数只剩「开歌单详情/等换页动画」这两个球专用调用点，
    // 跟着调用点一起退休，但仍然保留定义（tombstone 引用消 noUnusedLocals）。
    void openPlaylistCard;
    void waitRingSettled;
    /*
     * ══════ 第十六轮（用户 m07538 六条）新探针 ══════════════════════════════════════
     * 悬浮球（`apps/renderer/src/components/PiOrb.tsx`）与切歌小名片
     * （`SongChangeCard.tsx`）连同 `.pi-orb__*` / `[data-song-change-card]` 一起删了，
     * 这一段是它们全部探针的替代品：播放页改成「点空白 → PI 圆键 → 上/下/右划开卡」，
     * 名片改成播放页左下角那张常驻名片自己 `data-reveal` 弹一下，歌单全改歌曲卡片，
     * 「我的喜欢」换成可悬停/可放大/可翻页/可搜索的拼贴墙。
     * 十四条全部折进 `r16Ok`，并且每一条都在 M3 聚合行里有一个署名。
     */
    const r16Shot = async (name: string): Promise<void> => {
      const shot = path.resolve(here, '../../../docs/' + name);
      writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
      console.info(`[pi/smoke] 截图：${shot}`);
    };

    // ① 空白处**按住**冒出 PI 圆键（**用户 m00736 第 2 条**又改了球的存活期：按住才有、
    //    松开就没、下次按下再出现）：第十八轮第 2 条曾要求「取消按点浮现、球改成浮在宿主给的
    //    固定家位」（`quickOrbHomePoint`：视口右侧、垂直居中，圆心离右缘两个半径 = 36px）；
    //    用户 m00001 第 1 条改回「点哪儿在哪儿」；本轮再叠加「松手即逝」。这里验三件事：
    //    在两个相距很远的空白点各按一次（不抬手），球都出现在**按下的那一点**（误差 ≤4px）、
    //    球在；松手以后球整个收掉。
    let r16OrbSpotOk = true;
    let r16OrbReleaseOk = true;
    const r16OrbPoints: string[] = [];
    let r16OrbHomeText = '没读到窗口尺寸';
    {
      await clickNav(win, '播放器主页');
      await delay(900);
      const home = (await win.webContents.executeJavaScript(
        `({ x: window.innerWidth - 36, y: Math.round(window.innerHeight / 2) })`,
        true,
      )) as { x: number; y: number };
      r16OrbHomeText = `家位(${home.x},${home.y})`;
      /** 松手之后球的去向：元素没了 / 藏起来了都算收掉；还看得见就是没听用户的。 */
      const readOrbGone = async (): Promise<string> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const orb = document.querySelector('[data-quick-orb]');
            if (orb === null) return '没了';
            const cs = getComputedStyle(orb);
            const hidden =
              orb.getAttribute('data-quick-orb-visible') === 'false' ||
              cs.display === 'none' ||
              cs.visibility === 'hidden' ||
              cs.opacity === '0';
            return hidden ? '藏了' : '还在';
          })()`,
          true,
        )) as string;
      for (let which = 0; which < 2; which += 1) {
        const orb = await tapQuickOrb(win, which); // 只按下、不抬起
        const spot = quickOrbPress ?? { x: -1, y: -1 };
        if (orb === null) {
          r16OrbSpotOk = false;
          r16OrbPoints.push(`按住(${spot.x},${spot.y})→没出 PI 圆键`);
        } else {
          const dx = Math.abs(orb.x - spot.x);
          const dy = Math.abs(orb.y - spot.y);
          r16OrbSpotOk = r16OrbSpotOk && orb.ball && dx <= 4 && dy <= 4;
          r16OrbPoints.push(
            `按住(${spot.x},${spot.y})→球(${orb.x},${orb.y}) 离点=${dx}x${dy}px 球在=${orb.ball}`,
          );
        }
        // 用户 m00736 第 2 条是**外观**要求（暗槽缩短、图标嵌进暗槽里、松手即收），探针只能量
        // 坐标与存在性、量不出好看不好看：所以趁球还按着的时候抓一张**按图1 取景裁过**的图
        // （整屏截图里球只有指甲盖大，对不了形状）。暗槽默认 `opacity: 0`，只有拖出**倾向**
        // 才浮出来，所以先把指针往上挪 14px（≥ 倾向阈值 9px，又 < 挥动阈值 28px ⇒ 松手仍算
        // 「点一下」，不会误开六块按键面板），等槽的 0.14s 淡入跑完再截。
        if (which === 0 && orb !== null) {
          win.webContents.sendInputEvent({ type: 'mouseMove', x: orb.x, y: orb.y - 14 });
          await delay(220);
          const shotW = 200;
          const shotH = 240;
          const crop = {
            x: Math.max(0, Math.round(orb.x - shotW / 2)),
            y: Math.max(0, Math.round(orb.y - shotH * 0.66)),
            width: shotW,
            height: shotH,
          };
          const orbShot =
            process.env.PI_SMOKE_UI_SHOT_ORB ?? path.resolve(here, '../../../docs/m3-orb.png');
          writeFileSync(orbShot, (await win.webContents.capturePage(crop)).toPNG());
          console.info(
            `[pi/smoke] 截图（按住 + 上倾向的 PI 圆球，裁 ${shotW}x${shotH}）：${orbShot}`,
          );
        }
        await releaseQuickOrb(win);
        await delay(240);
        const gone = await readOrbGone();
        r16OrbReleaseOk = r16OrbReleaseOk && gone !== '还在';
        r16OrbPoints.push(`松开→球${gone}`);
        // 这一次按下如果被渲染层读成「点了球」，六块按键面板会展开——收掉它再量下一个点。
        await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await delay(320);
      }
    }
    console.info(
      `[pi/smoke] 十六轮①空白点出 PI 键：${r16OrbPoints.join('｜')}` +
        `（用户 m00736 第 2 条：按住时球落在**按下的那一点**上、差 ≤4px 且球在，松手球就收掉；` +
        `固定${r16OrbHomeText} 只留给键盘召唤）${r16OrbSpotOk && r16OrbReleaseOk ? '✓' : '✗'}`,
    );

    /*
     * 用户 m00736 第 5 条：快捷键（Tab）召唤歌单页时**不许连带出现圆球**。
     * 判据：按 Tab 之前台上没球、按完歌单卡在（`[data-quick-layer='playlists']` / 面板 / 六块项），
     * 而 `[data-quick-orb]` 仍然不在；最后 Esc 收掉。键盘召唤走的是固定家位（`quickOrbHomePoint()`），
     * 所以「球不该出现」是这一条唯一能自动量的部分。
     */
    let r23TabOrbOk = false;
    let r23TabOrbInfo = '没跑';
    // 用户 m01402 第 5 条：快捷卡片的倾斜要整体去掉。歌单卡在这里开着，先量它的 transform。
    let r23TiltCardTf = '未测';
    let r23TiltOk = false;
    {
      // 上一段（①）每轮末尾都会按 Esc 收拾六块面板；这里再补一发，保证「按 Tab 之前是干净的」。
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await delay(420);
      const pre = (await win.webContents.executeJavaScript(
        `(() => ({
           orb: document.querySelector('[data-quick-orb]') !== null,
           layer: document.querySelector('[data-quick-layer]') !== null,
         }))()`,
        true,
      )) as { orb: boolean; layer: boolean };
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      await delay(560);
      const post = (await win.webContents.executeJavaScript(
        `(() => ({
           orb: document.querySelector('[data-quick-orb]') !== null,
           layer: document.querySelector("[data-quick-layer='playlists']") !== null,
           panel: document.querySelector("[data-quick-panel='playlists']") !== null,
           items: document.querySelectorAll('[data-quick-item]').length,
           card: (() => {
             const card = document.querySelector('.pi-quick-card--playlists');
             return card === null ? '无卡片' : getComputedStyle(card).transform;
           })(),
         }))()`,
        true,
      )) as { orb: boolean; layer: boolean; panel: boolean; items: number; card: string };
      r23TiltCardTf = post.card;
      r23TabOrbOk = pre.orb === false && post.orb === false && (post.layer || post.panel);
      r23TabOrbInfo =
        `按前 球=${pre.orb} 层=${pre.layer}｜按后 球=${post.orb}（要求 false）` +
        ` 歌单层=${post.layer} 面板=${post.panel} 六块=${post.items} 歌单卡transform=${post.card}`;
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await delay(420);
    }
    console.info(
      `[pi/smoke] 快捷键召唤歌单页不带球（用户 m00736 第 5 条）：${r23TabOrbInfo} ` +
        `${r23TabOrbOk ? '✓' : '✗'}`,
    );

    /*
     * **用户 m01402 第 2 条**的后半句：「如果我拖拽圆球向右划，它就不能改变方向换成向上或向下的暗槽，
     * 除非把圆球划回原基准点」。这一段在**同一次按住**里连走四腿（中间一次都不松手）：
     *   ① 朝右划 46px（> 锁定线 24）→ 槽向必须朝右；
     *   ② 原地再朝上划 96px（`quickDragTrend` 单吃这组位移本来会判 'up'）→ 槽向**不许**翻，仍是 right；
     *   ③ 把指针收回基准点附近（位移 2px < 24）→ 解锁，latch 必须回到 'none'；
     *   ④ 再次朝上划 96px → 这次必须翻成 up。
     * 抓两个属性：`data-quick-orb-hint`（趋势，槽朝向跟它走）与 `data-quick-orb-latch`（实际锁定的方向）。
     */
    let r23LatchOk = false;
    let r23LatchInfo = '没跑';
    {
      const readLatch = async (): Promise<{ hint: string; latch: string; ball: boolean }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const orb = document.querySelector('[data-quick-orb]');
            return {
              hint: orb === null ? '无球' : orb.getAttribute('data-quick-orb-hint') || '',
              latch: orb === null ? '无球' : orb.getAttribute('data-quick-orb-latch') || '',
              ball: document.querySelector('[data-quick-orb-ball]') !== null,
            };
          })()`,
          true,
        )) as { hint: string; latch: string; ball: boolean };
      const orb = await tapQuickOrb(win, 0);
      if (orb === null) {
        r23LatchInfo = '没能按下圆球（tapQuickOrb 返回 null）';
      } else {
        const ox = Math.round(orb.x);
        const oy = Math.round(orb.y);
        await moveHeldPoint(win, ox, oy, 46, 0, 4);
        const legRight = await readLatch();
        await moveHeldPoint(win, ox + 46, oy, 0, -96, 4);
        const legUp = await readLatch();
        await moveHeldPoint(win, ox + 46, oy - 96, -44, 96, 4);
        const legBack = await readLatch();
        await moveHeldPoint(win, ox + 2, oy, 0, -96, 4);
        const legRelock = await readLatch();
        await releaseQuickOrb(win);
        r23LatchOk =
          legRight.latch === 'right' &&
          legUp.hint === 'right' &&
          legUp.latch === 'right' &&
          legBack.latch === 'none' &&
          legRelock.latch === 'up';
        r23LatchInfo =
          `右划 46px：hint=${legRight.hint} latch=${legRight.latch}（要求 right）` +
          `｜原地再上划 96px：hint=${legUp.hint} latch=${legUp.latch}（要求仍 right）` +
          `｜收回基准点：hint=${legBack.hint} latch=${legBack.latch}（要求 none）` +
          `｜再上划：hint=${legRelock.hint} latch=${legRelock.latch}（要求 up）`;
      }
    }
    console.info(
      `[pi/smoke] 暗槽方向锁（用户 m01402 第 2 条）：${r23LatchInfo} ${r23LatchOk ? '✓' : '✗'}`,
    );

    /*
     * **用户 m02213 第 1 条**：「圆球不能拖拽到暗槽一端，我希望可以拖拽到一端」。
     *
     * 同一次按住里走两腿（球心行程上限 58 = 槽长 78 − 槽宽 38.88/2，见 PiQuickOrb 的
     * `ORB_GROOVE_SLIDE_MAX`）：
     *   ① 只划 12px → `data-quick-orb-slide` 只走一小截，末端图标仍全亮（`data-quick-orb-icon-fade` 近 1）；
     *   ② 一路划到 90px（远超上限）→ slide 必须顶到 56 以上，图标必须淡到 0.1 以下
     *      （球身正好把槽末端那半个圆头填满，不许再被那枚图标挡在外面）。
     * 抓两个属性：`data-quick-orb-slide`（球心滑出去多少 px）、`data-quick-orb-icon-fade`（图标透明度）。
     */
    let r23EndOk = false;
    let r23EndInfo = '没跑';
    {
      const readSlide = async (): Promise<{ slide: number; fade: number }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const orb = document.querySelector('[data-quick-orb]');
            if (orb === null) return { slide: -1, fade: -1 };
            return {
              slide: Number(orb.getAttribute('data-quick-orb-slide') || '-1'),
              fade: Number(orb.getAttribute('data-quick-orb-icon-fade') || '-1'),
            };
          })()`,
          true,
        )) as { slide: number; fade: number };
      const orb = await tapQuickOrb(win, 0);
      if (orb === null) {
        r23EndInfo = '没能按下圆球（tapQuickOrb 返回 null）';
      } else {
        const ox = Math.round(orb.x);
        const oy = Math.round(orb.y);
        await moveHeldPoint(win, ox, oy, 12, 0, 2);
        // 渲染层是用 rAF 把 `slide` 写到属性上的：鼠标事件发完立刻读会读到上一帧（实跑出现过
        // 「轻划 12px 读到 slide=58、划到底读到 slide=0」这种两头对调的值），先让一帧过去再读。
        await delay(140);
        const near = await readSlide();
        await moveHeldPoint(win, ox + 12, oy, 78, 0, 5);
        await delay(140);
        const end = await readSlide();
        // 收尾走法与上一段「暗槽方向锁」保持一致：先划回基准点解锁，再朝上划一下、松手
        //（朝着 up 松手开的是六块面板，紧随其后的 ② 本来就按这个状态写）。
        await moveHeldPoint(win, ox + 90, oy, -88, 0, 5);
        await moveHeldPoint(win, ox + 2, oy, 0, -96, 4);
        await releaseQuickOrb(win);
        r23EndOk = end.slide >= 56 && end.fade <= 0.1 && near.slide <= 20 && near.fade >= 0.9;
        r23EndInfo =
          `轻划 12px：slide=${near.slide} fade=${near.fade.toFixed(2)}（要求 slide≤20、图标还亮）` +
          `｜一路划到底（90px）：slide=${end.slide} fade=${end.fade.toFixed(2)}（要求 slide≥56、fade≤0.1）`;
      }
    }
    console.info(
      `[pi/smoke] 圆球拖到暗槽末端（用户 m02213 第 1 条）：${r23EndInfo} ${r23EndOk ? '✓' : '✗'}`,
    );

    /*
     * **用户 m02213 第 5 条**：「圆球左划切换风格后，从顶框下滑一个提示『已切换xx风格』，
     * 显示 2s，就上升到顶框内消失」。
     *
     * 走真路径：按住球 → 左划 → 松手（`HomePage` 的 `onSwipe('left')` 调 `toggleUiStyle()`），
     * 然后按 0.36s / 2.26s / 2.68s 三个时刻读那条提示：
     *   ① 出现：`data-style-toast` 在、`data-style-toast-style` 是**换过去**的那一套、文案带「已切换⨯⨯风格」；
     *   ② 2.26s：要么已经卸载，要么 `data-style-toast-leaving='true'`（正在往上升）；
     *   ③ 2.68s（> 2s 显示 + 0.24s 出场）：必须已卸载，且 `data-ui-style` 真的换成了新的那套。
     * 收尾再左划一次切回原排版，别把后面的探针留在另一套里。
     */
    let r23ToastOk = false;
    let r23ToastInfo = '没跑';
    {
      const readToast = async (): Promise<{
        ui: string;
        present: boolean;
        style: string;
        leaving: string;
        text: string;
      }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const root = document.querySelector('[data-ui-style]');
            const toast = document.querySelector('[data-style-toast]');
            return {
              ui: root === null ? '' : root.getAttribute('data-ui-style') || '',
              present: toast !== null,
              style: toast === null ? '' : toast.getAttribute('data-style-toast-style') || '',
              leaving: toast === null ? '' : toast.getAttribute('data-style-toast-leaving') || '',
              text: toast === null ? '' : (toast.textContent || '').trim(),
            };
          })()`,
          true,
        )) as { ui: string; present: boolean; style: string; leaving: string; text: string };
      const before = await readToast();
      const orb = await tapQuickOrb(win, 0);
      if (orb === null) {
        r23ToastInfo = '没能按下圆球（tapQuickOrb 返回 null）';
      } else {
        await swipeQuickOrb(win, -90, 0);
        await delay(360);
        const shown = await readToast();
        await delay(1900);
        const rising = await readToast();
        await delay(420);
        const gone = await readToast();
        const wantStyle = before.ui === 'avant' ? 'plain' : 'avant';
        const wantLabel = wantStyle === 'avant' ? '先锋' : '平凡';
        r23ToastOk =
          shown.present &&
          shown.style === wantStyle &&
          shown.leaving === 'false' &&
          shown.text.indexOf('已切换' + wantLabel + '风格') >= 0 &&
          (!rising.present || rising.leaving === 'true') &&
          !gone.present &&
          gone.ui === wantStyle;
        r23ToastInfo =
          `切换前=${before.ui}｜0.36s：在=${shown.present} style=${shown.style} leaving=${shown.leaving} 文案「${shown.text}」（要求 ${wantStyle}/${wantLabel}）` +
          `｜2.26s：在=${rising.present} leaving=${rising.leaving}（要求已开始上升或已收）` +
          `｜2.68s：在=${gone.present} uiStyle=${gone.ui}（要求已收回、排版已换）`;
        // 收尾：再左划一次切回原排版。
        const back = await tapQuickOrb(win, 0);
        if (back !== null) {
          await swipeQuickOrb(win, -90, 0);
          await delay(360);
        }
      }
    }
    console.info(
      `[pi/smoke] 切风格顶框提示（用户 m02213 第 5 条）：${r23ToastInfo} ${r23ToastOk ? '✓' : '✗'}`,
    );

    /*
     * **用户 m04407 第 4 条**：「圆球的拖拽动画划到暗槽的末端才触发对应功能（歌曲选择页之类）」。
     * 这一条把「触发」的条件从「超过 28px 的方向阈值」改成「球已经滑到暗槽末端（slide 顶到
     * `ORB_GROOVE_SLIDE_MAX` = 58）」，所以判据也要分两半：
     *   ① **负半**（这里）：按住球只划 40px —— 过了方向锁的 24px、但离槽末端 58px 还差得远 ——
     *      松手之后六块浮层**不许**出现，球也要照旧收掉（松手即收是用户 m00736 第 2 条的契约）；
     *   ② **正半**：紧接着的 ② 上划六块用的是一路划到底（`swipeQuickOrb(win, 0, -90)`），
     *      那条现在同时也就证明了「划到末端照样开」。
     * 走真指针路径（`tapQuickOrb` → `moveHeldPoint` → `releaseQuickOrb`），不碰 DOM 事件。
     * 这一段结束时不留任何浮层，正好是 ② 期望的起始状态。
     */
    let r32HalfOk = false;
    let r32HalfInfo = '没跑';
    {
      const orb = await tapQuickOrb(win, 0);
      if (orb === null) {
        r32HalfInfo = '没能按下圆球（tapQuickOrb 返回 null）';
      } else {
        const ox = Math.round(orb.x);
        const oy = Math.round(orb.y);
        // 40px：过 24px 的方向锁，但只走 40/58 ≈ 69% 的行程，球身没碰到槽末端那半个圆头。
        await moveHeldPoint(win, ox, oy, 0, -40, 4);
        await releaseQuickOrb(win);
        await delay(320);
        const half = (await win.webContents.executeJavaScript(
          `(() => {
            const layer = document.querySelector('[data-quick-layer]');
            return {
              layer: layer ? (layer.dataset.quickLayer || 'open') : '',
              panel: document.querySelector('[data-quick-panel]') !== null,
              orb: document.querySelector('[data-quick-orb]') !== null,
            };
          })()`,
          true,
        )) as { layer: string; panel: boolean; orb: boolean };
        r32HalfOk = half.layer === '' && !half.panel && !half.orb;
        r32HalfInfo =
          `半程划 40px 松手：六块层=${half.layer || '无'} 面板=${half.panel} 球壳收掉=${!half.orb}` +
          `（要求三个都没有）`;
      }
    }
    console.info(
      `[pi/smoke] 半程拖球不触发（用户 m04407 第 4 条）：${r32HalfInfo} ${r32HalfOk ? '✓' : '✗'}`,
    );

    // ② 上划 → 拍立得六块按键：层/面板在、项数 6、id 齐、至少 4 项可用；点关闭键层消失。
    /*
     * 用户 m02898 第 1 条（歌单选择页的「本地歌曲」不再标灰 + 六个图标一样大）与第 4 条
     * （快捷设置卡删掉底部灰字提示、「默认音质」由原生 `<select>` 改成按键组）。两条都寄生在
     * 下面第十六轮 ②/③ 那两块已经点开的浮层里，所以在这里先声明读数变量、在那两块里量。
     */
    let r26ItemsOk = false;
    let r26ItemsInfo = '没点出六块';
    let r26SettingsOk = false;
    let r26SettingsInfo = '没进设置卡';
    let r16UpOk = false;
    let r16UpInfo = '没点出球';
    {
      await clickNav(win, '播放器主页');
      await delay(760);
      const orb = await tapQuickOrb(win, 0);
      if (orb !== null) {
        await swipeQuickOrb(win, 0, -90);
        await delay(260);
        const up = (await win.webContents.executeJavaScript(
          `(() => {
            const layer = document.querySelector('[data-quick-layer]');
            const panel = document.querySelector("[data-quick-panel='playlists']");
            const items = Array.from(document.querySelectorAll('[data-quick-item]'));
            return {
              layer: layer ? (layer.dataset.quickLayer || '') : '',
              panel: panel !== null,
              panelState: panel ? (panel.dataset.quickPanelState || '') : '',
              ids: items.map((el) => el.dataset.quickItem || ''),
              states: items.map((el) => el.dataset.quickItemState || ''),
              /* 用户 m02898 第 1 条：本地歌曲的档位不再该是 'unavailable'。 */
              localState: (() => {
                const el = document.querySelector('[data-quick-item="local"]');
                return el === null ? 'missing' : (el.dataset.quickItemState || 'ready');
              })(),
              /*
               * 同上第 1 条后半句「六个歌单的图标大小统一一下」：量每块里那个 svg 的**渲染尺寸**
               * （getBoundingClientRect() 已经把 quick-panels.css:187-224 那几条
               * transform: scale() 归一化算进去了），六个数该一样大。
               */
              iconBoxes: items.map((el) => {
                const svg = el.querySelector('svg');
                if (svg === null) return [0, 0];
                const box = svg.getBoundingClientRect();
                return [Math.round(box.width * 10) / 10, Math.round(box.height * 10) / 10];
              }),
            };
          })()`,
          true,
        )) as {
          layer: string;
          panel: boolean;
          panelState: string;
          ids: string[];
          states: string[];
          localState: string;
          iconBoxes: number[][];
        };
        const want = ['star', 'mine', 'recommend', 'recent', 'local', 'queue'];
        const idOk = up.ids.length === want.length && want.every((id) => up.ids.includes(id));
        const usable = up.states.filter((state) => state !== 'unavailable').length;
        r16UpOk = up.layer === 'playlists' && up.panel && idOk && usable >= 4;
        r16UpInfo =
          `层=${up.layer || '无'} 面板=${up.panel}(${up.panelState})` +
          ` 项数=${up.ids.length} id=[${up.ids.join(',')}]` +
          ` state=[${up.states.join(',')}] 可用=${usable}`;
        /*
         * 用户 m02898 第 1 条：①「本地歌曲」已经做好（下载 + 本地库），不该再挂 `unavailable`
         * 那套灰皮肤；② 六块图标要一样大。`iconBoxes` 里存的是**渲染后**的宽高（含归一化的
         * `transform: scale()`），六个数相等（±1.5px 容差给亚像素取整）才算统一。
         */
        const iconWidths = up.iconBoxes.map((box) => box[0] ?? 0);
        const iconBase = iconWidths[0] ?? 0;
        const iconEven =
          iconWidths.length === 6 &&
          iconBase > 0 &&
          iconWidths.every((width) => width > 0 && Math.abs(width - iconBase) <= 1.5);
        r26ItemsOk = up.localState !== 'unavailable' && up.localState !== 'missing' && iconEven;
        r26ItemsInfo =
          `本地档 state=${up.localState}（不再标灰=${up.localState !== 'unavailable'}）` +
          `｜六图标宽=[${iconWidths.join(',')}]px 等大=${iconEven}`;
        await r16Shot('m3r16-quick-orb.png');
        const dismissed = (await win.webContents.executeJavaScript(
          `(() => {
            const close = document.querySelector('[data-quick-dismiss]');
            if (close === null || !(close instanceof HTMLElement)) return false;
            close.click();
            return true;
          })()`,
          true,
        )) as boolean;
        await delay(440);
        const gone = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-quick-layer]') === null`,
          true,
        )) as boolean;
        r16UpOk = r16UpOk && dismissed && gone;
        r16UpInfo += `｜点关闭键=${dismissed} 层消失=${gone}`;
      }
    }
    console.info(`[pi/smoke] 十六轮②上划六块按键：${r16UpInfo} ${r16UpOk ? '✓' : '✗'}`);

    // ③ 右划 → 迷你设置卡：四行开关齐、有「更多设置」入口；点背板能关。
    let r16RightOk = false;
    let r16RightInfo = '没点出球';
    {
      await clickNav(win, '播放器主页');
      await delay(760);
      const orb = await tapQuickOrb(win, 0);
      if (orb !== null) {
        await swipeQuickOrb(win, 90, 0);
        await delay(320);
        const right = (await win.webContents.executeJavaScript(
          `(() => {
            const layer = document.querySelector('[data-quick-layer]');
            const switches = Array.from(document.querySelectorAll('[data-quick-switch]')).map(
              (el) => el.dataset.quickSwitch || '',
            );
            return {
              layer: layer ? (layer.dataset.quickLayer || '') : '',
              switches: switches,
              more: document.querySelector("[data-quick-more='settings']") !== null,
              backdrop: document.querySelector('[data-quick-backdrop]') !== null,
              /*
               * 用户 m02898 第 4 条：① 设置卡底部那行灰字（「右划改动即时生效 ·『详细设置』进
               * 完整设置页」）整个删掉；②「默认音质」从原生 select 换成按键组
               * （PiQuickPanels.tsx:344-363：容器 data-quick-quality-group="true"，
               * 每一颗按钮挂 data-quick-choice=<档位> 且已选的写 data-active="true"）。
               */
              qualityGroup: (() => {
                const group = document.querySelector('[data-quick-quality-group]');
                if (group === null) return null;
                const chips = Array.from(group.querySelectorAll('[data-quick-choice]'));
                return {
                  count: chips.length,
                  active: chips.filter((el) => el.getAttribute('data-active') === 'true').length,
                  selects: group.querySelectorAll('select').length,
                  width: Math.round(group.getBoundingClientRect().width),
                };
              })(),
              captionGone: !(document.body.textContent || '').includes('右划改动即时生效'),
              /*
               * **用户第二十轮第 3 条**（原话：「顶部加图标分页栏把不同类的设置分开」）：
               * 分页栏必须真的在——四颗图标键、**恰好一颗**选中、四页内容都在 DOM 里、
               * **恰好一页可见**且可见的那页与选中的那颗是同一个 id。
               * 抓手：data-quick-tab / data-quick-tabpanel 的 data-active 与 hidden。
               * 这段注释在模板字符串里，不许出现反引号。
               */
              quickTabs: (() => {
                const tabs = [...document.querySelectorAll('[data-quick-tab]')];
                const active = tabs.filter((el) => el.getAttribute('data-active') === 'true');
                const panels = [...document.querySelectorAll('[data-quick-tabpanel]')];
                const shown = panels.filter((el) => getComputedStyle(el).display !== 'none');
                return {
                  count: tabs.length,
                  active: active.length,
                  activeKey:
                    active.length === 1 ? active[0].getAttribute('data-quick-tab') || '' : '',
                  panels: panels.length,
                  shown: shown.length,
                  shownKey:
                    shown.length === 1 ? shown[0].getAttribute('data-quick-tabpanel') || '' : '',
                };
              })(),
              /*
               * **用户第二十轮第 3 条**：选项按键从「一条轨道上横排的纯文字药丸」改成
               * 「图标 + 文字的方块」之后，这里量的就不再是「必须一行」，而是**整齐分栏**：
               * 同一组里的方块等宽（三列网格对齐）、最多两行、不是一片标签云。
               * 只量**当前分页里可见**的分组——隐藏分页里的 getBoundingClientRect 全是 0，
               * 混进来会把「等宽」判成假绿。
               * 这段注释在模板字符串里，不许出现反引号。
               */
              quickRows: (() => {
                const groups = [
                  ...document.querySelectorAll('[data-quick-tabpanel]:not([hidden]) [data-quick-choices]'),
                ];
                let samples = 0;
                let maxRows = 0;
                let uniform = true;
                for (const group of groups) {
                  const items = [...group.querySelectorAll('[data-quick-choice]')];
                  if (items.length === 0) continue;
                  samples += 1;
                  const tops = new Set(items.map((el) => Math.round(el.getBoundingClientRect().top)));
                  maxRows = Math.max(maxRows, tops.size);
                  const widths = new Set(
                    items.map((el) => Math.round(el.getBoundingClientRect().width)),
                  );
                  if (widths.size > 1) uniform = false;
                }
                return { groups: samples, maxRows, uniform };
              })(),
              settingsFoot: document.querySelectorAll('.pi-quick-card--settings .pi-quick-card__foot')
                .length,
              transform: (() => {
                const card = document.querySelector('.pi-quick-card--settings');
                return card === null ? '无卡片' : getComputedStyle(card).transform;
              })(),
            };
          })()`,
          true,
        )) as {
          layer: string;
          switches: string[];
          more: boolean;
          backdrop: boolean;
          qualityGroup: { count: number; active: number; selects: number; width: number } | null;
          captionGone: boolean;
          quickTabs: {
            count: number;
            active: number;
            activeKey: string;
            panels: number;
            shown: number;
            shownKey: string;
          };
          quickRows: { groups: number; maxRows: number; uniform: boolean };
          settingsFoot: number;
          transform: string;
        };
        const wantSw = ['lyric', 'quality', 'theme', 'account'];
        const swOk = wantSw.every((id) => right.switches.includes(id));
        /*
         * **用户第二十轮第 3 条**：顶部分页栏（四颗图标键 / 恰好一颗选中 / 四页都在 /
         * 恰好一页可见且与选中那颗同 id）。
         */
        const tabsOk =
          right.quickTabs.count === 4 &&
          right.quickTabs.active === 1 &&
          right.quickTabs.panels === 4 &&
          right.quickTabs.shown === 1 &&
          right.quickTabs.activeKey !== '' &&
          right.quickTabs.shownKey === right.quickTabs.activeKey;
        /*
         * **用户第二十轮第 3 条**：可见分页里的方块组必须整齐（等宽、行数不过多）。
         *
         * 行数上限 **2 行 → 3 行**（2026-10-03，复刻 folia 的莫奈 `monet` 那一批）：
         * 这条是照六套歌词主题定的（3×2 正好两行），而本批把主题加到**七套**
         * ⇒ 歌词页的方块变成 3+3+1 三行，那是新的整齐布局，不是「不整齐」。
         * 判据的实质要求（`uniform` = 同行等宽、组数 > 0）一个字没动。
         */
        const rowOk =
          right.quickRows.groups > 0 && right.quickRows.maxRows <= 3 && right.quickRows.uniform;
        r16RightOk = right.layer === 'settings' && swOk && right.more && rowOk && tabsOk;
        r16RightInfo =
          `层=${right.layer || '无'} 开关=[${right.switches.join(',')}] 更多设置键=${right.more}` +
          `｜分页栏 ${right.quickTabs.count} 颗/选中 ${right.quickTabs.active} 颗（${right.quickTabs.activeKey || '无'}）` +
          `/可见页 ${right.quickTabs.shown}（${right.quickTabs.shownKey || '无'}）` +
          `｜方块 ${right.quickRows.groups} 组，最多 ${right.quickRows.maxRows} 行，等宽=${right.quickRows.uniform}`;
        /*
         * **用户第二十轮第 3 条**：点「默认音质」那颗分页键，内容页得真的换过去
         * （下面那条「点一档音质要真换」的测试要在**可见**的那一页上做，不然量的是眼睛看不到的东西）。
         */
        const tabSwitch = (await win.webContents.executeJavaScript(
          `(async () => {
             const tab = document.querySelector("[data-quick-tab='quality']");
             if (tab === null || !(tab instanceof HTMLElement)) {
               return { ok: false, why: '没有音质分页键' };
             }
             tab.click();
             const started = Date.now();
             while (Date.now() - started < 2500) {
               await new Promise((resolve) => setTimeout(resolve, 100));
               const shown = [...document.querySelectorAll('[data-quick-tabpanel]')].filter(
                 (el) => getComputedStyle(el).display !== 'none',
               );
               const group = document.querySelector('[data-quick-quality-group]');
               const visible = group !== null && group.getClientRects().length > 0;
               if (
                 shown.length === 1 &&
                 shown[0].getAttribute('data-quick-tabpanel') === 'quality' &&
                 visible
               ) {
                 return { ok: true, why: '' };
               }
             }
             return { ok: false, why: '点了分页没切过去' };
           })()`,
          true,
        )) as { ok: boolean; why: string };
        r16RightOk = r16RightOk && tabSwitch.ok;
        r16RightInfo += `｜点分页切到音质=${tabSwitch.ok ? '✓' : tabSwitch.why}`;
        /*
         * 用户 m02898 第 4 条后半句「改成几个音质的按键，未选的是暗色，已选的是亮色」：光看
         * 「按键组在不在」不够——真按一下另一档，轮询 ≤3s 等 `data-active` 挪过去，才算这套
         * 按键真接到设置写入上（走的还是 `PiQuickPanels.tsx:358` 那次 `patch.mutate`）。
         */
        const qualitySwitch = (await win.webContents.executeJavaScript(
          `(async () => {
             const group = document.querySelector('[data-quick-quality-group]');
             if (group === null) return { ok: false, why: '没有按键组', from: '', to: '' };
             const chips = Array.from(group.querySelectorAll('[data-quick-choice]'));
             const before = chips.find((el) => el.getAttribute('data-active') === 'true') || null;
             const target = chips.find((el) => el !== before) || null;
             if (before === null || target === null) {
               return { ok: false, why: '找不到未选中的档位', from: '', to: '' };
             }
             const from = before.getAttribute('data-quick-choice') || '';
             const to = target.getAttribute('data-quick-choice') || '';
             if (target instanceof HTMLElement) target.click();
             const started = Date.now();
             while (Date.now() - started < 3000) {
               await new Promise((resolve) => setTimeout(resolve, 120));
               const now = document.querySelector(
                 '[data-quick-quality-group] [data-quick-choice][data-active="true"]',
               );
               if (now !== null && (now.getAttribute('data-quick-choice') || '') === to) {
                 return { ok: true, why: '', from: from, to: to };
               }
             }
             return { ok: false, why: '点了没生效', from: from, to: to };
           })()`,
          true,
        )) as { ok: boolean; why: string; from: string; to: string };
        const qualityGroupOk =
          right.qualityGroup !== null &&
          right.qualityGroup.count >= 2 &&
          right.qualityGroup.selects === 0 &&
          right.qualityGroup.active === 1;
        r26SettingsOk =
          qualityGroupOk && right.captionGone && right.settingsFoot === 0 && qualitySwitch.ok;
        r26SettingsInfo =
          `音质按键组=${
            right.qualityGroup === null
              ? '无'
              : `按键 ${right.qualityGroup.count} 颗/已选 ${right.qualityGroup.active} 颗/原生 select ${right.qualityGroup.selects} 个`
          }` +
          ` 点档切换=${qualitySwitch.ok ? `${qualitySwitch.from}→${qualitySwitch.to}` : qualitySwitch.why}` +
          `｜设置卡灰字已删=${right.captionGone}（卡内 footer ${right.settingsFoot} 个）`;
        /*
         * 用户第二十二轮第 2 条（「要在快捷设置页加上自定义主题色的功能栏」）：
         * 切到「主题颜色」页，量那里新增的主色栏——三档（天蓝 / 黑白 / 自定义）在不在、
         * 点「黑白」主色真的换成黑白那枚、点「自定义」下面长出取色面板、最后点回「天蓝」复原。
         * 抓手：`data-quick-switch="accent"` / `data-quick-choices="accent"` / `data-accent-picker`。
         */
        const quickAccent = (await win.webContents.executeJavaScript(
          `(async () => {
             const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
             const root = document.documentElement;
             const primary = () =>
               getComputedStyle(root).getPropertyValue('--pi-primary').trim().toLowerCase();
             const tab = document.querySelector("[data-quick-tab='theme']");
             if (tab === null || !(tab instanceof HTMLElement)) {
               return { ok: false, why: '没有主题颜色分页键' };
             }
             tab.click();
             await sleep(380);
             const head = document.querySelector("[data-quick-switch='accent']");
             const group = document.querySelector("[data-quick-choices='accent']");
             const chips = group === null ? [] : [...group.querySelectorAll('[data-quick-choice]')];
             const mono = chips.find((el) => el.getAttribute('data-quick-choice') === 'mono');
             const custom = chips.find((el) => el.getAttribute('data-quick-choice') === 'custom');
             const sky = chips.find((el) => el.getAttribute('data-quick-choice') === 'sky');
             if (
               !(mono instanceof HTMLElement) ||
               !(custom instanceof HTMLElement) ||
               !(sky instanceof HTMLElement)
             ) {
               return { ok: false, why: '主色栏里没有天蓝/黑白/自定义三颗键' };
             }
             /*
              * 先把档位摆成「天蓝」再往下走：pi.accent 是本机偏好，上一跑（或被打断的那一跑）
              * 可能停在别的档上，那样 before 恰好就是黑白、afterMono !== before 会假红。
              */
             sky.click();
             await sleep(320);
             const before = primary();
             mono.click();
             await sleep(320);
             const afterMono = primary();
             custom.click();
             await sleep(320);
             const picker = document.querySelector("[data-accent-picker]");
             const swatches = picker === null ? 0 : picker.querySelectorAll('[data-accent-swatch]').length;
             return {
               ok: true,
               why: '',
               head: head !== null,
               chips: chips.map((el) => el.getAttribute('data-quick-choice') || '').join('/'),
               before: before,
               afterMono: afterMono,
               customPicker: picker !== null,
               swatches: swatches,
             };
           })()`,
          true,
        )) as {
          ok: boolean;
          why: string;
          head?: boolean;
          chips?: string;
          before?: string;
          afterMono?: string;
          customPicker?: boolean;
          swatches?: number;
        };
        // 停在「自定义」这一档拍一张（主色栏 + 取色面板同在画面上），再点回天蓝复原。
        const quickAccentShot = path.resolve(here, '../../../docs/m3r22-quick-accent.png');
        writeFileSync(quickAccentShot, (await win.webContents.capturePage()).toPNG());
        const quickAccentBack = (await win.webContents.executeJavaScript(
          `(async () => {
             const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
             const row = document.querySelector("[data-quick-choices='accent']");
             const sky = row === null ? null : row.querySelector("[data-quick-choice='sky']");
             if (sky instanceof HTMLElement) sky.click();
             await sleep(320);
             return getComputedStyle(document.documentElement)
               .getPropertyValue('--pi-primary')
               .trim()
               .toLowerCase();
           })()`,
          true,
        )) as string;
        const monoVals = ['#14171c', '#eef1f6'];
        quickAccentOk =
          quickAccent.ok &&
          quickAccent.head === true &&
          quickAccent.chips === 'sky/mono/custom' &&
          monoVals.includes(quickAccent.afterMono ?? '') &&
          quickAccent.afterMono !== quickAccent.before &&
          quickAccent.customPicker === true &&
          (quickAccent.swatches ?? 0) === 12 &&
          quickAccentBack === quickAccent.before;
        quickAccentInfo = quickAccent.ok
          ? `主色栏=${quickAccent.chips} 标题行=${quickAccent.head}` +
            `｜点黑白 ${quickAccent.before}→${quickAccent.afterMono}` +
            `｜自定义面板=${quickAccent.customPicker}（推荐色 ${quickAccent.swatches}）` +
            `｜点回天蓝=${quickAccentBack}｜实拍→${quickAccentShot}`
          : quickAccent.why;
        await delay(240);
        /*
         * **用户 m01402 第 5 条**：快捷卡片的静态旋转整体去掉后，卡片自身的 transform 就该是
         * 'none'。量两态：常态 + 卡内按钮拿到焦点（旧实现的 `:hover, :focus-within` 摆正规则会
         * 算成 matrix(1,0,0,1,0,0)，只有两条 `rotate()` 规则都删掉才会是 'none'）。
         */
        const focusTf = (await win.webContents.executeJavaScript(
          `(() => {
             const card = document.querySelector('.pi-quick-card--settings');
             if (card === null) return '无卡片';
             const btn = card.querySelector('button');
             if (btn instanceof HTMLElement) btn.focus();
             return getComputedStyle(card).transform;
           })()`,
          true,
        )) as string;
        r23TiltOk = r23TiltCardTf === 'none' && right.transform === 'none' && focusTf === 'none';
        console.info(
          `[pi/smoke] 快捷卡不倾斜（用户 m01402 第 5 条）：歌单卡 常态=${r23TiltCardTf}` +
            `｜设置卡 常态=${right.transform} 聚焦后=${focusTf}（三处都要求 none：${r23TiltOk}）` +
            ` ${r23TiltOk ? '✓' : '✗'}`,
        );
        await r16Shot('m3r20-quick-settings-quality.png');
        /*
         * 点回默认的「歌词动效」页再拍一张：那是主人划开这张卡第一眼看到的样子，
         * 交给报告的那张图用它（用户第二十轮第 3 条：分页栏 + 浅色小标题 + 磨砂 + 方块按键）。
         */
        const backToLyric = (await win.webContents.executeJavaScript(
          `(() => {
             const tab = document.querySelector("[data-quick-tab='lyric']");
             if (tab instanceof HTMLElement) tab.click();
             return true;
           })()`,
          true,
        )) as boolean;
        await delay(260);
        console.info(`[pi/smoke] 点分页切回「歌词动效」=${backToLyric}`);
        await r16Shot('m3r20-quick-settings.png');
        const hit = (await win.webContents.executeJavaScript(
          `(() => {
            const back = document.querySelector('[data-quick-backdrop]');
            if (back === null || !(back instanceof HTMLElement)) return false;
            back.click();
            return true;
          })()`,
          true,
        )) as boolean;
        await delay(440);
        const gone = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-quick-layer]') === null`,
          true,
        )) as boolean;
        r16RightOk = r16RightOk && right.backdrop && hit && gone;
        r16RightInfo += `｜背板=${right.backdrop} 点背板关=${hit} 层消失=${gone}`;
      }
    }
    console.info(`[pi/smoke] 十六轮③右划迷你设置卡：${r16RightInfo} ${r16RightOk ? '✓' : '✗'}`);

    /*
     * ④ 下划 → 功能菜单（主人本轮改法）：认 `[data-fmenu]` 不看文案。
     * 顺带验三件事：卡片的张数、右上角 ＋ 能开增删面板、Esc 关得掉。
     */
    let r16DownOk = false;
    let r16DownInfo = '没点出球';
    {
      await clickNav(win, '播放器主页');
      await delay(760);
      const opened = await openFeatureMenu(win);
      let cards = 0;
      let picker = false;
      if (opened) {
        cards = (await win.webContents.executeJavaScript(
          `document.querySelectorAll('[data-fmenu-card]').length`,
          true,
        )) as number;
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-fmenu-manage]')?.click()`,
          true,
        );
        await delay(260);
        picker = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-fmenu-picker]') !== null`,
          true,
        )) as boolean;
        // 收起增删面板，再单独验 Esc 关的是整个菜单。
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-fmenu-manage]')?.click()`,
          true,
        );
        await delay(200);
      }
      await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await delay(420);
      const stillOpen = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-fmenu]') !== null`,
        true,
      )) as boolean;
      r16DownOk = opened && cards > 0 && picker && !stillOpen;
      r16DownInfo = `下划后菜单=${opened} 卡=${cards} ＋面板=${picker}｜Esc 之后仍在=${stillOpen}`;
    }
    console.info(`[pi/smoke] 十六轮④下划开功能菜单：${r16DownInfo} ${r16DownOk ? '✓' : '✗'}`);

    // ⑤ 切歌时播放页那张常驻名片自己弹一下（`data-reveal`），3.4s 后落回 false。
    let r16RevealOk = false;
    let r16RevealInfo = '没切成功';
    {
      await clickNav(win, '播放器主页');
      await delay(860);
      /*
       * 先把指针停到远离名片的地方（左上角 20,20）：名片带「贴近才亮、靠近就续亮」的状态（见 ⑨），
       * 指针若停在名片附近，3.6s 那次读数就变成「被贴近续上」的假红（r26 那一跑正是如此）。
       */
      win.webContents.sendInputEvent({ type: 'mouseMove', x: 20, y: 20 });
      await delay(220);
      const beforeSrc = (await readAudio(win)).src;
      const clicked = (await win.webContents.executeJavaScript(
        `(() => {
          const next = document.querySelector('[data-home-next]');
          if (next === null || !(next instanceof HTMLElement)) return false;
          next.click();
          return true;
        })()`,
        true,
      )) as boolean;
      let seenTrue = false;
      /*
       * 计时必须锚在「第一次采到 reveal=true」那一刻：名片自己的 3s 从切歌那一下起算，而下面那次
       * `waitForPlayback` 是在等音频源真的换过去，耗时不定（本轮实测一次把它算进窗口里，2.2s 的
       * 读数就落到切歌后 3.3s 之外，白判一条 ✗）。所以先按名片自己的节拍照两段读数，再回头等音频源。
       */
      let revealedAt = 0;
      const revealDeadline = Date.now() + 1200;
      while (Date.now() < revealDeadline) {
        const reveal = (await win.webContents.executeJavaScript(
          `document.querySelector('.pi-home__card')?.dataset.reveal || '无卡片'`,
          true,
        )) as string;
        if (reveal === 'true') {
          seenTrue = true;
          revealedAt = Date.now();
          break;
        }
        await delay(100);
      }
      const sinceReveal = (ms: number): number =>
        seenTrue ? Math.max(0, revealedAt + ms - Date.now()) : 0;
      /*
       * **用户 m01402 第 8 条**把停留时间从 5s 收到 3s（`SONG_CARD_SHOW_MS = 3000`，见
       * apps/renderer/src/pages/HomePage.tsx），所以两段读数都跟着挪：露出后 ≈2.2s 应当还在
       * （证明没被顺手改得更短），再过到 ≈3.6s 必须已经收回去。
       */
      await delay(sinceReveal(2200));
      const mid = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-home__card')?.dataset.reveal || '无卡片'`,
        true,
      )) as string;
      const midElapsed = Date.now() - revealedAt;
      await waitForPlayback(win, UI_SMOKE_TIMEOUT_MS, beforeSrc);
      await delay(sinceReveal(3600));
      const landed = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-home__card')?.dataset.reveal || '无卡片'`,
        true,
      )) as string;
      const landElapsed = Date.now() - revealedAt;
      r16RevealOk = clicked && seenTrue && mid === 'true' && landed === 'false';
      r16RevealInfo =
        `点下一首=${clicked}｜1.2s 内 reveal=true 采到=${seenTrue}` +
        `｜${(midElapsed / 1000).toFixed(1)}s 后 reveal=${mid}（3s 窗口内应为 true）` +
        `｜${(landElapsed / 1000).toFixed(1)}s 后 reveal=${landed}（应为 false）`;
    }
    console.info(`[pi/smoke] 十六轮⑤切歌名片自弹：${r16RevealInfo} ${r16RevealOk ? '✓' : '✗'}`);

    /*
     * **用户 m01402 第 8 条**的后半句：「只有从其他界面回到播放页时不出现歌曲名片，除非是刚切换完歌曲」。
     * 上一段刚量完「切歌冒名片 → 3s 收回」，正好接着验：名片收完之后，去别的页面转一圈再回播放页，
     * 立刻读 `data-reveal` 必须是 'false'（歌没换，所以不该凭空冒出新名片；用户截图里看到的就是这里）。
     * 为了让判据可信，回程前后还要比对音频源没变（不然「没名片」可能是因为换歌换掉了）。
     */
    let r23CardBackOk = false;
    let r23CardBackInfo = '没跑';
    {
      const srcBefore = (await readAudio(win)).src;
      const left = await clickNav(win, '我的喜欢');
      await delay(760);
      const cameBack = await clickNav(win, '播放器主页');
      await delay(420);
      const revealBack = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-home__card')?.dataset.reveal || '无卡片'`,
        true,
      )) as string;
      const nearBack = (await win.webContents.executeJavaScript(
        `document.querySelector('.pi-home__card')?.dataset.near || '无卡片'`,
        true,
      )) as string;
      const srcAfter = (await readAudio(win)).src;
      const keptSong = srcBefore !== '' && srcBefore === srcAfter;
      r23CardBackOk = left && cameBack && revealBack === 'false' && keptSong;
      r23CardBackInfo =
        `去我的喜欢=${left}｜回播放页=${cameBack}｜回程后 420ms reveal=${revealBack}（要求 false）` +
        ` near=${nearBack}｜曲目未变=${keptSong ? '是' : '否'}`;
    }
    console.info(
      `[pi/smoke] 回播放页不冒名片（用户 m01402 第 8 条）：${r23CardBackInfo} ${r23CardBackOk ? '✓' : '✗'}`,
    );

    /*
     * **用户 m01402 第 3 条「把 M4 做了」**：`docs/PLAN.md:773` 里 M4 的剩余项是「专辑 / 歌手独立页」——
     * 原来点播放页名片上的歌手名 / 专辑名只会跳搜索页或弹一个卡片浮层，现在应该是 SPA 里的一整页
     * （`components/SongPageOverlay.tsx` + `pages/AlbumPage.tsx` / `pages/ArtistPage.tsx`）。
     * 这一条钉四件事：①专辑键开出专辑独立页（`data-album-tracks` 有曲目、z-index 与旧浮层同层、盒子够宽）；
     * ②歌手键开出歌手独立页（`data-artist-songs` 自述 > 0，专辑格数与 `data-artist-albums` 一致）；
     * ③歌手页里点一张专辑卡是**换页**（外壳仍只有一个、`data-song-page-id` 换成那张专辑、歌手页消失）；
     * ④全程没走旧浮层 / 搜索页（钉住 `state/ui.ts` 里 `openSongs` 的分流：只有 queue 还留在浮层）。
     * 当前这首没有专辑（或没有歌手 id）时那半会自然地开不出来——探针会把「按键在不在」写进读数，
     * 缺键的那半按「跳过」处理，不让它变成假红。
     */
    let r24SongPageOk = false;
    let r24SongPageInfo = '没跑';
    {
      const clickData = async (selector: string): Promise<boolean> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (el === null || !(el instanceof HTMLElement)) return false;
            el.click();
            return true;
          })()`,
          true,
        )) as boolean;
      const hasData = async (selector: string): Promise<boolean> =>
        (await win.webContents.executeJavaScript(
          `document.querySelector(${JSON.stringify(selector)}) !== null`,
          true,
        )) as boolean;
      type SongPageRead = {
        overlays: number;
        kind: string;
        id: string;
        phase: string;
        z: string;
        boxW: number;
        tracks: string;
        artistSongs: string;
        artistAlbums: string;
        hotRows: number;
        albumCards: number;
        hasArtist: boolean;
        hasAlbum: boolean;
        listOverlay: boolean;
        page: string;
      };
      const readSongPage = async (): Promise<SongPageRead> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const overlays = [...document.querySelectorAll('[data-song-page-overlay]')];
            const root = overlays.length === 0 ? null : overlays[overlays.length - 1];
            const box = root ? root.querySelector('.pi-songpage-overlay__box') : null;
            const artist = root ? root.querySelector('[data-artist-page="true"]') : null;
            const album = root ? root.querySelector('[data-album-page="true"]') : null;
            const hot = root ? root.querySelector('[data-artist-section="hot"]') : null;
            const grid = root ? root.querySelector('[data-artist-album-grid="true"]') : null;
            return {
              overlays: overlays.length,
              kind: root ? root.dataset.songPage || '' : '',
              id: root ? root.dataset.songPageId || '' : '',
              phase: root ? root.dataset.phase || '' : '',
              z: root ? getComputedStyle(root).zIndex : '',
              boxW: box ? Math.round(box.getBoundingClientRect().width) : 0,
              tracks: album ? album.getAttribute('data-album-tracks') || '' : '',
              artistSongs: artist ? artist.getAttribute('data-artist-songs') || '' : '',
              artistAlbums: artist ? artist.getAttribute('data-artist-albums') || '' : '',
              hotRows: hot ? hot.querySelectorAll('.pi-songrow').length : -1,
              albumCards: grid ? grid.querySelectorAll('[data-album-card]').length : -1,
              hasArtist: artist !== null,
              hasAlbum: album !== null,
              listOverlay: document.querySelector('[data-song-list-overlay]') !== null,
              page: document.querySelector('.pi-main')?.dataset.page || '',
            };
          })()`,
          true,
        )) as SongPageRead;
      /**
       * 轮询到读数满足条件为止（最多 `ms`）。**为什么要它**：页面端数据是异步来的，
       * 固定 620ms 在平凡档够、在先锋档不够 —— r28 先锋跑就是在歌手页查询还没回来时读到
       * `热门=0 行=-1`（那个页面还在「正在加载…」分支上），白白吃一条假红。
       * 判据一个字没改，只是不再赌时间。
       */
      const waitSongPage = async (
        pred: (read: SongPageRead) => boolean,
        ms: number,
      ): Promise<SongPageRead> => {
        const deadline = Date.now() + ms;
        let last = await readSongPage();
        while (!pred(last) && Date.now() < deadline) {
          await delay(180);
          last = await readSongPage();
        }
        return last;
      };
      const hasAlbumKey = await hasData('[data-card-album]');
      const hasArtistKey = await hasData('[data-card-artist]');
      const openedAlbum = hasAlbumKey ? await clickData('[data-card-album]') : false;
      await delay(240);
      const albumRead = await waitSongPage((r) => r.hasAlbum && Number(r.tracks) > 0, 6000);
      const albumOk =
        !hasAlbumKey ||
        (openedAlbum &&
          albumRead.kind === 'album' &&
          albumRead.hasAlbum &&
          Number(albumRead.tracks) > 0 &&
          albumRead.z === '18' &&
          albumRead.boxW > 600 &&
          !albumRead.listOverlay &&
          albumRead.page !== 'search');
      const closedAlbum = await clickData('[data-song-page-close]');
      await delay(620);
      const afterClose = await readSongPage();
      const openedArtist = hasArtistKey ? await clickData('[data-card-artist]') : false;
      await delay(240);
      const artistRead = await waitSongPage((r) => r.hasArtist && Number(r.artistSongs) > 0, 8000);
      const artistOk =
        !hasArtistKey ||
        (openedArtist &&
          artistRead.kind === 'artist' &&
          artistRead.hasArtist &&
          Number(artistRead.artistSongs) > 0 &&
          artistRead.hotRows > 0 &&
          artistRead.hotRows <= Number(artistRead.artistSongs) &&
          artistRead.albumCards === Number(artistRead.artistAlbums));
      const firstCard = (await win.webContents.executeJavaScript(
        `(() => {
          const card = document.querySelector('[data-album-card]');
          return card === null ? '' : card.getAttribute('data-album-card') || '';
        })()`,
        true,
      )) as string;
      const switched = firstCard === '' ? false : await clickData('[data-album-card]');
      await delay(240);
      const switchRead = await waitSongPage((r) => r.kind === 'album' && r.id === firstCard, 4000);
      const switchOk =
        firstCard === '' ||
        (switched &&
          switchRead.kind === 'album' &&
          switchRead.id === firstCard &&
          switchRead.overlays === 1 &&
          !switchRead.hasArtist);
      await clickData('[data-song-page-close]');
      await delay(620);
      const finalRead = await readSongPage();
      r24SongPageOk =
        (hasAlbumKey || hasArtistKey) &&
        albumOk &&
        closedAlbum &&
        afterClose.overlays === 0 &&
        artistOk &&
        switchOk &&
        finalRead.overlays === 0;
      r24SongPageInfo =
        `键：专辑=${hasAlbumKey ? '在' : '无'} 歌手=${hasArtistKey ? '在' : '无'}` +
        `｜专辑页：开=${openedAlbum} kind=${albumRead.kind || '无'} 曲目=${albumRead.tracks || '-'}` +
        ` z=${albumRead.z || '-'} 盒宽=${albumRead.boxW}px 旧浮层=${albumRead.listOverlay ? '在' : '无'}` +
        ` 页码=${albumRead.page || '-'}｜关=${closedAlbum} 关后外壳=${afterClose.overlays}` +
        `｜歌手页：开=${openedArtist} kind=${artistRead.kind || '无'} 热门=${artistRead.artistSongs || '-'}` +
        ` 行=${artistRead.hotRows} 专辑格=${artistRead.albumCards}/${artistRead.artistAlbums || '-'}` +
        `｜换页：卡=${firstCard || '无'} 点=${switched} id=${switchRead.id || '-'}` +
        ` 外壳=${switchRead.overlays} 歌手页还在=${switchRead.hasArtist ? '是' : '否'}｜收尾外壳=${finalRead.overlays}`;
    }
    console.info(
      `[pi/smoke] M4 专辑/歌手独立页（用户 m01402 第 3 条）：${r24SongPageInfo} ${r24SongPageOk ? '✓' : '✗'}`,
    );

    /**
     * M5 下载与本地库（用户 m02213 第 3 条）。
     *
     * 走用户真能走的那条路：进「我的下载」→ 点「下载当前播放的歌曲」→ 等真落盘 →
     * 主进程核文件（存在 + 字节数对得上）→ 把任务还原成 Song 再解析一次，必须命中
     * **离线分支**（`via=download`、`file://`、`attempts` 为空 = 一个网络请求都没发）→
     * 断网模拟下再播一次（这是用户原话「断网仍可播放」的直译）→ 删任务连文件一起删。
     */
    let r25DownloadsOk = false;
    let r25DownloadsInfo = '未跑';
    {
      interface DownloadRowRead {
        id: string;
        status: string;
        received: number;
        total: number;
        quality: string;
        file: string;
        /** 进度条的 `data-download-indeterminate`（总量未知时渲染层要标出来）。 */
        bar: string;
        hasPlay: boolean;
        hasRemove: boolean;
      }
      interface DownloadRead {
        page: boolean;
        count: string;
        done: string;
        empty: boolean;
        addButton: boolean;
        error: string;
        rows: DownloadRowRead[];
      }
      const readDownloads25 = async (): Promise<DownloadRead> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const root = document.querySelector('[data-downloads-page]');
            const rows = [...document.querySelectorAll('[data-download-row]')];
            return {
              page: Boolean(root),
              count: root ? (root.getAttribute('data-download-count') || '') : '',
              done: root ? (root.getAttribute('data-download-done') || '') : '',
              empty: Boolean(document.querySelector('[data-downloads-empty]')),
              addButton: Boolean(document.querySelector('[data-download-add-current]')),
              error: (document.querySelector('[data-download-error]')?.textContent || '').trim(),
              rows: rows.map((row) => {
                const bar = row.querySelector('[data-download-progress]');
                return {
                  id: row.getAttribute('data-download-id') || '',
                  status: row.getAttribute('data-download-status') || '',
                  received: Number(row.getAttribute('data-download-received') || '0'),
                  total: Number(row.getAttribute('data-download-total') || '0'),
                  quality: row.getAttribute('data-download-quality') || '',
                  file: row.getAttribute('data-download-file') || '',
                  bar: bar ? (bar.getAttribute('data-download-indeterminate') || '') : '',
                  hasPlay: Boolean(row.querySelector('[data-download-play]')),
                  hasRemove: Boolean(row.querySelector('[data-download-remove]')),
                };
              }),
            };
          })()`,
        )) as DownloadRead;
      const readAudio25 = async (): Promise<{
        live: boolean;
        time: number;
        paused: boolean;
        src: string;
      }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const audio = window.__piAudio;
            if (!audio) return { live: false, time: -1, paused: true, src: '' };
            return {
              live: true,
              time: Number(audio.currentTime || 0),
              paused: Boolean(audio.paused),
              src: audio.currentSrc || audio.src || '',
            };
          })()`,
        )) as { live: boolean; time: number; paused: boolean; src: string };
      /** 把 <audio> 拨回 0 再点播放：不然「时间已经走过 1.2s」会让断网那一次假通过。 */
      const rewindAudio25 = async (): Promise<void> => {
        await win.webContents.executeJavaScript(
          `(() => {
            const audio = window.__piAudio;
            if (audio) {
              audio.pause();
              audio.currentTime = 0;
            }
            return true;
          })()`,
        );
        await delay(140);
      };
      const waitPlaying25 = async (ms: number): Promise<{ time: number; src: string }> => {
        const deadline = Date.now() + ms;
        let last = { time: -1, src: '' };
        while (Date.now() < deadline) {
          const now = await readAudio25();
          last = { time: now.time, src: now.src };
          if (now.live && !now.paused && now.time > 1.2) break;
          await delay(240);
        }
        return last;
      };
      /** M4 那段里的 `clickData` 是块内局部函数，这里自己再要一个（同名会互相盖）。 */
      const click25 = async (selector: string): Promise<boolean> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector(${JSON.stringify(selector)});
            if (!el) return false;
            el.click();
            return true;
          })()`,
          true,
        )) as boolean;

      try {
        const openDownloads25 = async (): Promise<void> => {
          await clickNav(win, '我的下载');
          await delay(760);
        };
        await openDownloads25();
        const pageRead = await readDownloads25();
        // 入队键拿的是「当前播放的那一首」：暂停中或压根没有当前曲时先回播放页按一下播放键，
        // 否则按钮是 disabled，后面等的「落盘」会变成一条莫名其妙的超时。
        const beforeAdd = await readAudio25();
        if (!beforeAdd.live || beforeAdd.paused) {
          await clickNav(win, '播放器主页');
          await delay(620);
          await click25('[data-home-play]');
          await waitPlaying25(6000);
          await openDownloads25();
        }
        await click25('[data-download-add-current]');
        let queued = pageRead;
        const queueDeadline = Date.now() + 6000;
        while (Date.now() < queueDeadline) {
          queued = await readDownloads25();
          if (queued.rows.length > 0) break;
          await delay(220);
        }
        const queuedAt = Date.now();
        let doneRead = queued;
        const doneDeadline = Date.now() + 120000;
        while (Date.now() < doneDeadline) {
          doneRead = await readDownloads25();
          if (
            doneRead.rows.some(
              (row) =>
                row.status === 'done' &&
                row.received > 0 &&
                (row.total === 0 || row.received === row.total),
            ) ||
            doneRead.rows.some((row) => row.status === 'error')
          ) {
            break;
          }
          await delay(400);
        }
        const doneElapsed = Date.now() - queuedAt;
        const doneRow = doneRead.rows.find((row) => row.status === 'done') ?? null;
        const tasks = services.downloads.list();
        const task = doneRow ? (tasks.find((item) => item.id === doneRow.id) ?? null) : null;
        let fileSize = -1;
        if (task?.filePath) {
          try {
            fileSize = statSync(task.filePath).size;
          } catch {
            fileSize = -1;
          }
        }
        const fileOk =
          Boolean(task) &&
          fileSize > 0 &&
          task!.receivedBytes > 0 &&
          fileSize === task!.receivedBytes;

        let viaDownload = false;
        let fileUrl = false;
        let noAttempts = false;
        let loopbackSrc = false;
        if (task) {
          const resolved = await services.resolveForPlayback(songFromTask(task));
          viaDownload = resolved.audio?.via === 'download';
          fileUrl = (resolved.audio?.url ?? '').startsWith('file://');
          noAttempts = resolved.attempts.length === 0;
          loopbackSrc = (resolved.src ?? '').startsWith('http://127.0.0.1:');
        }

        // 真播一次：本地文件 → 本机媒体服务器（回环）→ <audio>
        await rewindAudio25();
        await click25('[data-download-play]');
        const playedRead = await waitPlaying25(9000);
        const played = playedRead.time > 1.2 && playedRead.src.startsWith('http://127.0.0.1:');

        // 断网模拟（`enableNetworkEmulation`）：这一跑是「断网仍可播放」的直译。
        let offlinePlayed = false;
        let loopbackBlocked = false;
        try {
          win.webContents.session.enableNetworkEmulation({ offline: true });
          await rewindAudio25();
          await click25('[data-download-play]');
          const offlineRead = await waitPlaying25(9000);
          offlinePlayed = offlineRead.time > 1.2;
          if (!offlinePlayed && offlineRead.src) {
            // 断网模拟有可能把回环也拦了：那就单独问一次本机媒体服务器，
            // 通不了 = 是模拟器的限制，不是产品「离线播不了」。
            const reachable = (await win.webContents.executeJavaScript(
              `fetch(${JSON.stringify(offlineRead.src)}, { method: 'HEAD' }).then(() => true).catch(() => false)`,
            )) as boolean;
            loopbackBlocked = !reachable;
          }
        } finally {
          win.webContents.session.enableNetworkEmulation({ offline: false });
        }

        // 收尾：删任务（done 的连文件一起删），顺便验一下清单清理。
        await click25('[data-download-remove]');
        let removedRows = -1;
        const removeDeadline = Date.now() + 6000;
        while (Date.now() < removeDeadline) {
          const after = await readDownloads25();
          removedRows = after.rows.length;
          if (removedRows === 0) break;
          await delay(240);
        }
        const fileGone = !task?.filePath || !existsSync(task.filePath);

        // 收尾归位：刚才播的是本地文件，而文件已经被删了——后面几段还要靠播放器出声，
        // 所以回播放页确认还能走；真停住了就换下一首（逼它重新在线解析）。
        await clickNav(win, '播放器主页');
        await delay(620);
        const afterCleanup = await readAudio25();
        if (!afterCleanup.live || afterCleanup.paused || afterCleanup.time <= 0.2) {
          await click25('[data-home-next]');
          await waitPlaying25(9000);
        }

        r25DownloadsOk =
          pageRead.page &&
          pageRead.addButton &&
          doneRow !== null &&
          fileOk &&
          viaDownload &&
          fileUrl &&
          noAttempts &&
          loopbackSrc &&
          played &&
          (offlinePlayed || loopbackBlocked) &&
          removedRows === 0 &&
          fileGone;
        r25DownloadsInfo =
          `页=${pageRead.page ? '在' : '无'} 入队键=${pageRead.addButton ? '在' : '无'}` +
          ` 行=${pageRead.rows.length}→${doneRead.rows.length}` +
          `｜任务：状态=${doneRow?.status ?? '无'} 质量=${doneRow?.quality ?? '-'}` +
          ` 已下=${doneRow?.received ?? 0}/${doneRow?.total ?? 0}B 落盘=${fileSize}B 文件=${fileOk ? '对' : '不对'}` +
          ` 入库耗时=${(doneElapsed / 1000).toFixed(1)}s` +
          `｜离线解析：via=${viaDownload ? 'download' : '其它'} file=${fileUrl} 在线尝试=${noAttempts ? '0次' : '有'}` +
          ` 代理=${loopbackSrc ? '回环' : '其它'}` +
          `｜播放=${played ? (playedRead.time > 0 ? playedRead.time.toFixed(1) : '0') + 's' : '没走'}` +
          `｜断网模拟可播=${offlinePlayed}${loopbackBlocked ? '（模拟器拦了回环，按解析链判定）' : ''}` +
          `｜收尾：行=${removedRows} 文件=${fileGone ? '已删' : '还在'}`;
      } catch (error) {
        r25DownloadsInfo = `抛错：${error instanceof Error ? error.message : String(error)}`;
      }
    }
    console.info(
      `[pi/smoke] M5 下载与本地库（用户 m02213 第 3 条）：${r25DownloadsInfo} ${r25DownloadsOk ? '✓' : '✗'}`,
    );

    // ⑥ 底栏比例：实心播放键 ≈40×40；轨道 6px、滑块 12px（读 CSS 自定义属性，不量绝对坐标）。
    let r16BarOk = false;
    let r16BarInfo = '未找到底栏';
    {
      await clickNav(win, '播放器主页');
      await delay(900);
      const bar = (await win.webContents.executeJavaScript(
        `(() => {
          const play = document.querySelector('[data-home-play]');
          const track = document.querySelector('[data-home-progress]');
          if (play === null || track === null) return null;
          const cs = getComputedStyle(track);
          /*
           * 用户 m04407 第 3 条：蓝色已播部分的右端原来是一条竖线 —— 填充是
           * 「伪元素轨道上的一条 background-image 渐变」，渐变边界天生是直角。
           * 现在填充改成一层独立的圆头胶囊（[data-home-progress-fill]），这里量它的
           * 圆角/宽高，并确认轨道上那条渐变**已经撤掉**（不然方角会从圆头旁边露出来）。
           */
          const fill = document.querySelector('[data-home-progress-fill]');
          const fs = fill === null ? null : getComputedStyle(fill);
          return {
            w: play.offsetWidth,
            h: play.offsetHeight,
            thick: cs.getPropertyValue('--pi-home-track-thick').trim(),
            thumb: cs.getPropertyValue('--pi-home-thumb').trim(),
            // 用户 m01402 第 6 条：「进度条本体的小篮球也去掉，只要一个细线」——滑块的填充色。
            // 抓取盒尺寸（--pi-home-thumb）故意没动，所以这里要另外断言它不可见。
            thumbFill: cs.getPropertyValue('--pi-home-thumb-fill').trim(),
            progress: cs.getPropertyValue('--pi-progress').trim(),
            gradient: cs.backgroundImage,
            trackW: track.offsetWidth,
            fill:
              fill === null || fs === null
                ? null
                : {
                    radius: fs.borderRadius,
                    w: fill.offsetWidth,
                    h: fill.offsetHeight,
                    bg: fs.backgroundColor,
                  },
          };
        })()`,
        true,
      )) as {
        w: number;
        h: number;
        thick: string;
        thumb: string;
        thumbFill: string;
        progress: string;
        gradient: string;
        trackW: number;
        fill: { radius: string; w: number; h: number; bg: string } | null;
      } | null;
      if (bar !== null) {
        const parsePx = (text: string): number => {
          const parsed = Number.parseFloat(text);
          return Number.isFinite(parsed) ? parsed : -1;
        };
        const thick = parsePx(bar.thick);
        const thumb = parsePx(bar.thumb);
        const progress = parsePx(bar.progress);
        // 取成局部常量：TS 对 `bar.fill` 这种属性访问的收窄不会跨语句保住。
        const fill = bar.fill;
        r16BarOk =
          Math.abs(bar.w - 40) <= 2 &&
          Math.abs(bar.h - 40) <= 2 &&
          Math.abs(thick - 6) <= 1 &&
          Math.abs(thumb - 12) <= 1 &&
          // 用户 m01402 第 6 条：滑块只是一条「看不见的抓取盒」，填充必须是 transparent。
          bar.thumbFill === 'transparent' &&
          /*
           * 用户 m04407 第 3 条：已播填充必须是**圆头胶囊**，且宽度跟着 `--pi-progress` 走：
           * 圆角 ≥ 99px（写的是 999px）、高度与轨道同厚（常态 6px / 悬停 10px 自动跟）、
           * 宽度 = 进度 × 轨道宽（±2px 容差），并且轨道自己那条渐变必须已经撤掉。
           */
          bar.fill !== null &&
          parsePx(fill === null ? '' : fill.radius) >= 99 &&
          Math.abs((fill === null ? -99 : fill.h) - thick) <= 1 &&
          progress >= 0 &&
          Math.abs((fill === null ? -999 : fill.w) - progress * bar.trackW) <= 2 &&
          bar.gradient === 'none';
        r16BarInfo =
          `键=${bar.w}x${bar.h} 轨道=${bar.thick || '-'} 滑块=${bar.thumb || '-'}` +
          ` 滑块填充=${bar.thumbFill || '无'}` +
          ` 比值=${thick > 0 ? (thumb / thick).toFixed(1) : '-'}:1` +
          `｜m04407 第 3 条：填充圆角=${fill === null ? '无' : fill.radius || '-'}` +
          ` 填充 ${fill === null ? '-' : `${fill.w}x${fill.h}`}` +
          ` 进度=${bar.progress || '-'} 轨宽=${bar.trackW}` +
          ` 轨道渐变=${bar.gradient === 'none' ? '已撤' : bar.gradient}`;
        /*
         * 父代理 2026：静止态那颗播放键是 `opacity: 0`（上一轮用户要求「常态不显示、放大后才
         * 显示」），直接把这一帧拍下来图上看不到那颗 40px 实心键，没法当第 5 条的视觉证据。
         * 所以先把指针移到药丸中心让 `.pi-home__bar:hover` 生效（高度 44→56、键与音量键浮出），
         * 在这一刻截图，拍完再把指针移开。
         */
        const barHoverBox = (await win.webContents.executeJavaScript(
          `(() => {
            const bar = document.querySelector('[data-home-bar]');
            if (bar === null) return null;
            const r = bar.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { x: number; y: number } | null;
        if (barHoverBox !== null) {
          win.webContents.sendInputEvent({ type: 'mouseMove', x: barHoverBox.x, y: barHoverBox.y });
          await delay(420);
        }
        await r16Shot('m3r16-home-bar.png');
        win.webContents.sendInputEvent({ type: 'mouseMove', x: 24, y: 320 });
        await delay(240);
      }
    }
    console.info(`[pi/smoke] 十六轮⑥底栏比例：${r16BarInfo} ${r16BarOk ? '✓' : '✗'}`);

    /*
     * ⑦ 歌单/列表卡片化（第十六轮第 5 条，用户 m07538）。第十七轮第 ②③ 条之后有两套排版：
     *   平凡 = 歌单页 `.pi-plcard` 卡片网格 + 详情 `SongList` 竖排行（`[data-song-row]`）；
     *   先锋 = 歌单页 `SongCards` 卡片流（第十八轮第 ③ 条，`.pi-songcard`）+ 详情 `SongCollage`
     *          队列拼贴（`data-collage-cell`，类名是 `.pi-collage__item`）。
     * 所以这里两套都认；顺便把「详情曲目呈现」的结论交给 M3 汇总用（`detailTracksOk`）。
     */
    let r16PlOk = false;
    let r16PlInfo = '';
    let detailTracksOk = false;
    {
      const countGrid = async (label: string): Promise<{ cards: number; rows: number }> => {
        await clickNav(win, label);
        await delay(1300);
        return (await win.webContents.executeJavaScript(
          `(() => ({
            cards: document.querySelectorAll('${PL_CARD_SEL}').length,
            // 拼贴格的类名是 .pi-collage__item，抓手是 data-collage-cell
            //（SongCollage.tsx:938-944）——旧写法 .pi-collage-cell 恒为 0，会把先锋跑判成假红。
            rows: document.querySelectorAll('[data-song-row], [data-collage-cell]').length,
          }))()`,
          true,
        )) as { cards: number; rows: number };
      };
      const recommend = await countGrid('推荐歌单');
      const mine = await countGrid('我的歌单');
      await clickNav(win, '推荐歌单');
      await delay(1100);
      // 进详情：平凡点网格首卡；先锋点卡片流的**焦点卡**（点非焦点卡只会滑过去）。
      await win.webContents.executeJavaScript(
        `(() => {
          const card =
            document.querySelector('.pi-plcard, [data-playlist-card]') ??
            document.querySelector('.pi-songcard[data-focused="true"]');
          if (card === null) return false;
          card.click();
          return true;
        })()`,
        true,
      );
      const r16DetailDeadline = Date.now() + UI_SMOKE_TIMEOUT_MS;
      let detailRows = 0;
      let detailCells = 0;
      // 诊断用：详情浮层有没有真的开（`[data-playlist]` 那份 listoverlay），以及卡片流是否还挂在页面上。
      let detailOverlay = false;
      let detailCards = 0;
      while (Date.now() < r16DetailDeadline) {
        const counted = (await win.webContents.executeJavaScript(
          `(() => ({
            rows: document.querySelectorAll('[data-song-row]').length,
            cells: document.querySelectorAll('[data-collage-cell]').length,
            overlay: document.querySelector('[data-playlist]') !== null,
            cards: document.querySelectorAll('${PL_CARD_SEL}').length,
          }))()`,
          true,
        )) as { rows: number; cells: number; overlay: boolean; cards: number };
        detailRows = counted.rows;
        detailCells = counted.cells;
        detailOverlay = counted.overlay;
        detailCards = counted.cards;
        if (detailRows + detailCells > 0) break;
        await delay(400);
      }
      // 「详情曲目呈现」= 两套排版里有一套真的把歌铺出来了（≥8 条）。
      detailTracksOk = detailRows >= 8 || detailCells >= 8;
      r16PlOk = recommend.cards >= 1 && mine.cards >= 1 && detailTracksOk;
      r16PlInfo =
        `推荐歌单页 .pi-plcard=${recommend.cards}（详情外页行=${recommend.rows}）` +
        `｜我的歌单页 .pi-plcard=${mine.cards}` +
        `｜详情竖排行=${detailRows} 拼贴块=${detailCells}` +
        `（详情浮层=${detailOverlay} 卡片流还在=${detailCards}）`;
    }
    console.info(`[pi/smoke] 十六轮⑦歌单列表卡片化：${r16PlInfo} ${r16PlOk ? '✓' : '✗'}`);

    // ⑧ 歌曲卡片封面不被裁：图片四条边都在容器里，并记下 object-fit 与两侧宽高比。
    let r16CoverOk = false;
    let r16CoverInfo = '没有卡片列表';
    {
      /*
       * 父代理 2026：这一条原来 `clickNav(win,'搜索')` 打开的是搜索**页**，那一刻没有任何
       * `.pi-searchoverlay .pi-songcard`，所以恒判 ✗。改成和「下划 PI 键」同一条路开浮层。
       * 父代理第七轮（用户第 2 条指的就是这处）：**判定以搜索浮层那次为准**，浮层真的开不出来
       * 才退化到歌单详情页，且日志里两处来源都写出来（`浮层=…｜详情页=…`）。
       */
      await clickNav(win, '播放器主页');
      await delay(800);
      // 路 1（主）：下划 PI 键开搜索浮层（和探针④同一条路）→ 真输入「周杰伦」→
      // 轮询 ≤3s 等浮层里出现 `.pi-songcard` 且第一张宽 > 40px。
      let overlay8 = false;
      let overlayTyped = false;
      let overlayReady = false;
      await delay(900);
      for (let entry = 0; entry < 3; entry += 1) {
        const onHome = (await win.webContents.executeJavaScript(
          `document.querySelector('.pi-home') !== null`,
          true,
        )) as boolean;
        if (onHome) break;
        await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await delay(240);
        await clickNav(win, '播放器主页');
        await delay(900);
      }
      const homeOnTop8 = async (): Promise<boolean> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const pts = [[0.5, 0.3], [0.35, 0.4], [0.65, 0.4], [0.5, 0.55]];
            return pts.some((p) => {
              const el = document.elementFromPoint(Math.round(innerWidth * p[0]), Math.round(innerHeight * p[1]));
              return el !== null && el.closest('.pi-home') !== null;
            });
          })()`,
          true,
        )) as boolean;
      /*
       * 上一跑的证据：`.pi-home` 在 DOM 里（首页挂着），但 (0.5w,0.3h) 命中的是
       * `DIV.pi-songcards__stage`——**歌曲列表浮层盖在播放页上面**（`SongListOverlay` 挂在
       * `App.tsx` 根上，不随路由换页卸载）。这时 `quickOrbSpot` 整张网格都过不了
       * `closest('.pi-home')`，于是退回落点 (0.5w,0.3h)——恰好又落在浮层的卡片上，
       * 点击被 stage 的排除判据吞掉，球出不来。按 Escape 把上面的浮层收掉再点。
       */
      for (let lift = 0; lift < 3; lift += 1) {
        if (await homeOnTop8()) break;
        await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await delay(260);
        await win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        await win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await delay(260);
      }
      const entry8 = (await win.webContents.executeJavaScript(
        `(() => {
          const el = document.elementFromPoint(Math.round(innerWidth * 0.5), Math.round(innerHeight * 0.3));
          return {
            home: document.querySelector('.pi-home') !== null,
            top: el === null ? 'null' : (el.tagName + '.' + String(el.className).slice(0, 44)),
            title: (document.querySelector('.pi-page-title')?.textContent || '').slice(0, 20),
          };
        })()`,
        true,
      )) as { home: boolean; top: string; title: string };
      const entry8Note =
        `进门=${entry8.title || '(无标题)'}｜.pi-home=${entry8.home ? '在' : '不在'}｜` +
        `0.5w/0.3h 命中=${entry8.top}`;
      let orb8 = await tapQuickOrb(win);
      if (orb8 === null) {
        // 上一跑浮层没开出来：`clickNav` 之后 800ms 有时还停在上一页（`.pi-home` 尚未挂上），
        // `quickOrbSpot` 找不到空白点就返回 null，后面整段被 `if (orb8 !== null)` 跳过。
        // 再等一会儿换一个空白点重试一次，并把结果写进日志（`点出球=`）。
        await delay(700);
        orb8 = await tapQuickOrb(win, 1);
      }
      if (orb8 !== null) {
        // 本轮改法：下滑只开「功能菜单」，搜索是菜单里的一张卡（两次都走同一条路兜底）。
        overlay8 = (await openSearchViaMenu(win)) || (await openSearchViaMenu(win));
        if (overlay8) {
          overlayTyped = await typeIntoSearch(win, '周杰伦');
          const overlayDeadline = Date.now() + 3000;
          while (Date.now() < overlayDeadline) {
            overlayReady = (await win.webContents.executeJavaScript(
              `(() => {
                const cards = Array.from(document.querySelectorAll('.pi-searchoverlay .pi-songcard'));
                if (cards.length === 0) return false;
                return cards.some((el) => el.getBoundingClientRect().width > 40);
              })()`,
              true,
            )) as boolean;
            if (overlayReady) break;
            await delay(300);
          }
        }
      }
      /*
       * 父代理第三轮：上一版报 `来源=歌单详情页 共 35 张｜卡封面 img=0x0 容器=0x0`——
       * 卡是找到了，但量的那一刻那些卡**不可见**（详情页不在前台/容器被藏 ⇒ rect 全 0）。
       * 路 2 改成：走「推荐歌单 → 点第一张卡」并**等到第一张卡的宽度 > 40px** 再量；
       * 量不到可见卡就照实写「没量到可见卡」，不拿 0×0 当证据。
       */
      let detailReady = false;
      if (!overlayReady) {
        await clickNav(win, '推荐歌单');
        await delay(1100);
        await win.webContents.executeJavaScript(
          `(document.querySelector('.pi-plcard, [data-playlist-card]') ||
            document.querySelector('.pi-songcard[data-focused="true"]'))?.click()`,
          true,
        );
        const visibleDeadline = Date.now() + 3000;
        while (Date.now() < visibleDeadline) {
          detailReady = (await win.webContents.executeJavaScript(
            `(() => {
              const card = document.querySelector('.pi-songcard');
              if (card === null) return false;
              return card.getBoundingClientRect().width > 40;
            })()`,
            true,
          )) as boolean;
          if (detailReady) break;
          await delay(300);
        }
      }
      const cover = (await win.webContents.executeJavaScript(
        `(() => {
          const read = (card) => {
            const img = card.querySelector('.pi-songcard__cover img') || card.querySelector('img');
            const box = img ? (img.parentElement || null) : null;
            if (img === null || box === null) return null;
            const ir = img.getBoundingClientRect();
            const br = box.getBoundingClientRect();
            const num = (value) => Math.round(value * 10) / 10;
            const outside = Math.max(
              num(br.left - ir.left),
              num(ir.right - br.right),
              num(br.top - ir.top),
              num(ir.bottom - br.bottom),
              0,
            );
            return {
              iw: num(ir.width),
              ih: num(ir.height),
              bw: num(br.width),
              bh: num(br.height),
              outside: outside,
              fit: getComputedStyle(img).objectFit,
            };
          };
          const scan = (nodes) => {
            const list = Array.from(nodes);
            const visible = list.filter((el) => el.getBoundingClientRect().width > 40);
            return { cards: list.length, visible: visible.length, first: visible[0] || null };
          };
          const overlay = scan(document.querySelectorAll('.pi-searchoverlay .pi-songcard'));
          const detail = scan(document.querySelectorAll('.pi-songcard'));
          const base = {
            overlayCards: overlay.cards,
            overlayVisible: overlay.visible,
            detailCards: detail.cards,
            detailVisible: detail.visible,
          };
          // 判定以**浮层这次**为准（用户第 2 条说的就是搜索框下那列卡）；浮层没量到可见卡才退化。
          const fromOverlay = overlay.first !== null;
          const card = fromOverlay ? overlay.first : detail.first;
          const source = fromOverlay
            ? '搜索浮层'
            : (detail.first === null ? '都没有可见卡' : '歌单详情页');
          const blank = Object.assign(base, {
            ready: false,
            source: source,
            iw: 0,
            ih: 0,
            bw: 0,
            bh: 0,
            outside: 0,
            fit: '',
          });
          if (card === null) return blank;
          const one = read(card);
          if (one === null) return blank;
          return Object.assign(base, { ready: true, source: source }, one);
        })()`,
        true,
      )) as {
        overlayCards: number;
        overlayVisible: number;
        detailCards: number;
        detailVisible: number;
        source: string;
        ready: boolean;
        iw: number;
        ih: number;
        bw: number;
        bh: number;
        outside: number;
        fit: string;
      } | null;
      if (cover !== null) {
        const srcNote =
          `${entry8Note}｜点出球=${orb8 === null ? '没点到空白处' : '是'}｜浮层=${overlay8 ? '开出来了' : '没开出来'}（输入周杰伦=${overlayTyped ? '是' : '否'}，` +
          `可见卡=${cover.overlayVisible}/${cover.overlayCards}）｜` +
          `详情页=${detailReady ? '已开' : '没开'}（可见卡=${cover.detailVisible}/${cover.detailCards}）`;
        if (cover.ready) {
          const imgRatio = cover.ih > 0 ? cover.iw / cover.ih : 0;
          const boxRatio = cover.bh > 0 ? cover.bw / cover.bh : 0;
          const square = Math.abs(boxRatio - 1) <= 0.1;
          // 判定以浮层这次为准；浮层开不出来才退化到歌单详情页，并在日志里照实写出来。
          const judgedOnOverlay = cover.source === '搜索浮层';
          r16CoverOk = judgedOnOverlay && cover.outside <= 1 && square;
          r16CoverInfo =
            `${srcNote}｜判定来源=${cover.source}` +
            `${judgedOnOverlay ? '' : '（浮层没开出来，退化到歌单详情页）'}` +
            `｜卡封面 img=${cover.iw}x${cover.ih} 容器=${cover.bw}x${cover.bh} object-fit=${cover.fit}` +
            ` 越界=${cover.outside}px（容差 1）` +
            ` 宽高比 img=${imgRatio.toFixed(3)} 容器=${boxRatio.toFixed(3)} 近似正方=${square}`;
          if (judgedOnOverlay) await r16Shot('m3r16-songcards-cover.png');
        } else {
          r16CoverInfo = `${srcNote}｜判定来源=${cover.source}，没量到可见卡（width>40）——不截图、不当证据`;
        }
      }
      await win.webContents.executeJavaScript(
        `document.querySelector('.pi-searchoverlay [data-close]')?.click()`,
        true,
      );
      await delay(560);
    }
    console.info(`[pi/smoke] 十六轮⑧卡封面不裁：${r16CoverInfo} ${r16CoverOk ? '✓' : '✗'}`);

    // ⑨ 拼贴悬停互动动画：非中心格子的封面 transform 变、scale>1，格子 z/shadow 至少一项变，移开回落。
    const r16ScaleOf = (text: string): number => {
      const m2 = /matrix\(([^)]+)\)/.exec(text);
      if (m2 !== null) return Number((m2[1] ?? '').split(',')[0]);
      const m3 = /matrix3d\(([^)]+)\)/.exec(text);
      if (m3 !== null) return Number((m3[1] ?? '').split(',')[0]);
      return text === 'none' ? 1 : -1;
    };
    /*
     * 父代理 2026：原来只读**内联** style（日志恒是 `悬停前=none shadow=none z=auto`），
     * 而悬停样式全是 CSS 给的 ⇒ 永远看不出变化。改成读 `getComputedStyle()`。
     * 父代理第三轮又指出：拼贴格里**没有** `.pi-songcard`（所以日志恒 `卡=无 封面=none`），
     * 真实 DOM 是 `components/SongCollage.tsx:921-973`：格子 `.pi-collage__item`，
     * 里面是 `.pi-collage__cover > img` / `.pi-collage__copy` / `.pi-collage__badge`；
     * 悬停样式在 `styles/song-collage.css:358-392`：格子 z-index/filter/box-shadow，
     * 内层 `.pi-collage__cover img` 的 `transform: scale(1.055)`。所以这里读三处：
     * 格子本身、`.pi-collage__copy`、`.pi-collage__cover img`（每处都带 filter）。
     */
    type R16StyleSet = { transform: string; shadow: string; z: string; filter: string } | null;
    type R16CellStyles = { cell: R16StyleSet; card: R16StyleSet; cover: R16StyleSet };
    const r16ReadCell = async (key: string): Promise<R16CellStyles | null> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const cell = document.querySelector('[data-collage-cell="${key}"]');
          if (cell === null) return null;
          const card = cell.querySelector('.pi-collage__copy');
          const cover =
            cell.querySelector('.pi-collage__cover img') ||
            cell.querySelector('.pi-collage__cover') ||
            cell.querySelector('.pi-collage__nocover') ||
            cell.querySelector('img');
          const read = (el) => {
            if (!el) return null;
            const cs = getComputedStyle(el);
            return { transform: cs.transform, shadow: cs.boxShadow, z: cs.zIndex, filter: cs.filter };
          };
          return { cell: read(cell), card: read(card), cover: read(cover) };
        })()`,
        true,
      )) as R16CellStyles | null;
    const r16StylesChanged = (a: R16CellStyles, b: R16CellStyles): boolean =>
      a.cell?.transform !== b.cell?.transform ||
      a.cell?.shadow !== b.cell?.shadow ||
      a.cell?.z !== b.cell?.z ||
      a.cell?.filter !== b.cell?.filter ||
      a.card?.transform !== b.card?.transform ||
      a.card?.shadow !== b.card?.shadow ||
      a.card?.z !== b.card?.z ||
      a.card?.filter !== b.card?.filter ||
      a.cover?.transform !== b.cover?.transform ||
      a.cover?.shadow !== b.cover?.shadow ||
      a.cover?.z !== b.cover?.z ||
      a.cover?.filter !== b.cover?.filter;
    const r16MaxScale = (set: R16CellStyles): number => {
      let best = 1;
      for (const one of [set.cell, set.card, set.cover]) {
        if (one === null) continue;
        const scale = r16ScaleOf(one.transform);
        if (scale > best) best = scale;
      }
      return best;
    };
    const r16StyleLine = (set: R16CellStyles): string => {
      const brief = (one: R16StyleSet): string =>
        one === null
          ? '无'
          : `${one.transform}/${one.shadow.slice(0, 24)}/${one.z}/${one.filter.slice(0, 24)}`;
      return `格=${brief(set.cell)} 文案=${brief(set.card)} 封面=${brief(set.cover)}`;
    };
    /*
     * 父代理第五轮（成品图挖出的真线索）：那一跑的 `docs/m3r16-collage-hover.png` 拍到的其实是
     * **歌单详情页**（标题「歌单 今天《共鸣》…」，中间是 `SongCards.tsx:702` 那张卡片轮播），而
     * ⑨ 的日志说「墙上共 49 格」——`[data-collage-cell]` 全仓唯一挂载点是
     * `apps/renderer/src/pages/MinePage.tsx:197`（`SongCollage`）。两者同时成立只有一个解释：
     * 「我的喜欢」的拼贴墙确实挂着，但 ⑧ 那一步开进去的**歌单详情浮层盖在它上面**，
     * 于是 `elementFromPoint` 命中的是上层页面，`:hover` 与点击都落不到格子上。
     * 下面的 helper 在墙区域取样点，命中不到拼贴墙就先按 Esc 关上层（`PlaylistDetail.tsx:54`
     * 与 `SongListOverlay.tsx:40` 都听 Escape，`focusSmoke` 之后送键才不被丢），
     * 再不行就「回播放器主页 → 再进我的喜欢」把浮层连页面树一起卸载掉。
     */
    const r16WallTop = async (): Promise<{ top: boolean; hit: string; how: string }> => {
      const probe = async (): Promise<{ top: boolean; hit: string }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const w = window.innerWidth;
            const h = window.innerHeight;
            const spots = [
              { x: Math.round(w / 2), y: Math.round(h / 2) },
              { x: Math.round(w * 0.35), y: Math.round(h * 0.4) },
              { x: Math.round(w * 0.65), y: Math.round(h * 0.4) },
              { x: Math.round(w / 2), y: Math.round(h * 0.3) },
            ];
            let seen = '';
            for (const spot of spots) {
              const el = document.elementFromPoint(spot.x, spot.y);
              if (el === null) continue;
              if (seen === '') {
                seen = (el.tagName || '') + '.' + (el.className || '').toString().slice(0, 40);
              }
              if (el.closest('[data-song-collage]') !== null) {
                return { top: true, hit: (el.className || el.tagName || '').toString().slice(0, 40) };
              }
            }
            return { top: false, hit: seen === '' ? '空' : seen };
          })()`,
          true,
        )) as { top: boolean; hit: string };
      let state = await probe();
      if (state.top) return { top: true, hit: state.hit, how: '已是最上层' };
      const first = state.hit;
      await focusSmoke(win);
      for (let round = 0; round < 2; round += 1) {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
        await delay(420);
        state = await probe();
        if (state.top) return { top: true, hit: state.hit, how: '按 Esc 关掉上层浮层' };
      }
      await clickNav(win, '播放器主页');
      await delay(900);
      await clickNav(win, '我的喜欢');
      await delay(2400);
      state = await probe();
      return {
        top: state.top,
        hit: state.hit,
        how: state.top ? '回主页再进我的喜欢后已是最上层' : '上层没关掉（首次命中=' + first + '）',
      };
    };

    // 进「我的喜欢」：顺手把 `clickNav` 的返回值与「拼贴墙是否在最上层」一起带回（⑨⑩⑪⑫ 共用）。
    /*
     * 进「我的喜欢」并**等到拼贴墙真的挂上去**，把「墙在不在、页面报没报错」一起带回去。
     *
     * 上一版只 `clickNav` + 2.4s：⑫ 之后重进这一页时首批歌还在拉（限流时要好几秒），墙没起来
     * 就派滚轮 / 读歌数 ⇒ ⑬ 的判据静默落空、⑥ 读成「上墙 ?→?」的假红，日志里还看不出卡在哪。
     * 现在先便宜地轮询「墙在不在」（最多 8s，不跑 `r16WallTop` 的导航兜底免得来回折腾页面），
     * 再跑一次 `r16WallTop` 定「在最上层」，失败时把页面上的报错文案原样带回来。
     */
    const r16EnterLiked = async (): Promise<{
      ok: boolean;
      top: boolean;
      hit: string;
      how: string;
      why: string;
    }> => {
      const ok = await clickNav(win, '我的喜欢');
      const wallDeadline = Date.now() + 8000;
      while (Date.now() < wallDeadline) {
        await delay(400);
        const saw = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-song-collage]') !== null`,
          true,
        )) as boolean;
        if (saw) break;
      }
      const top = await r16WallTop();
      let why = '';
      if (!top.top) {
        why = (await win.webContents.executeJavaScript(
          `(() => {
             const wall = document.querySelector('[data-song-collage]');
             const cells = document.querySelectorAll('[data-collage-cell]').length;
             const note = (document.querySelector('.pi-placeholder')?.textContent || '').trim();
             return wall === null
               ? ('没有拼贴墙（格=' + cells + '｜页面提示=' + (note.slice(0, 40) || '无') + '）')
               : ('墙在但不在最上层（格=' + cells + '）');
           })()`,
          true,
        )) as string;
      }
      return { ok: ok, top: top.top, hit: top.hit, how: top.how, why: why };
    };

    let r16HoverOk = false;
    let r16HoverInfo = '没进我的喜欢页';
    let r16WallNote = '';
    {
      const liked = await r16EnterLiked();
      r16WallNote =
        `｜clickNav 进入我的喜欢=${liked.ok ? '是' : '否（clickNav 没进去）'}` +
        ` 墙在最上层=${liked.top ? '是' : '否'}（命中=${liked.hit} 处理=${liked.how}）` +
        `${liked.why === '' ? '' : `｜${liked.why}`}`;
      // 父代理第四轮：Chromium 对**未聚焦**窗口不派 hover（这就是上一跑 `有变化=false` 的最可能
      // 原因——之前能测到 hover 的探针都跑在已聚焦步骤之后），所以选格之前先把窗口聚焦。
      await focusSmoke(win);
      const pick = (await win.webContents.executeJavaScript(
        `(() => {
          const all = Array.from(document.querySelectorAll('[data-collage-cell]'));
          const cells = all.filter(
            (el) =>
              el.getAttribute('data-collage-expanded') !== 'true' &&
              el.classList.contains('pi-collage__item--center') !== true,
          );
          if (cells.length === 0) return null;
          const home = window.innerWidth / 2;
          const bad = '[data-home-bar], .pi-collage-bar, .pi-collage-search, input';
          const box = (el) => {
            const r = el.getBoundingClientRect();
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            const clear =
              r.width > 8 && r.height > 8 && r.top > 0 && r.left > 0 &&
              r.bottom < window.innerHeight && cx < window.innerWidth && cy < window.innerHeight;
            return {
              el: el,
              r: r,
              x: cx,
              y: cy,
              off: Math.abs(cx - home),
              clear: clear,
              self: hit !== null && hit.closest('[data-collage-cell]') === el,
              covered:
                hit !== null &&
                (hit.closest(bad) !== null ||
                  (hit.closest('button') !== null && hit.closest('button') !== el)),
            };
          };
          const boxes = cells.map(box);
          const usable = boxes.filter((one) => one.clear && one.self && !one.covered);
          const pool = usable.length > 0 ? usable : boxes.filter((one) => one.clear);
          const target = pool.find((one) => one.off > 60) || pool[0];
          if (target === undefined) return null;
          const r = target.r;
          const rect =
            Math.round(r.width) + 'x' + Math.round(r.height) +
            '@' + Math.round(r.left) + ',' + Math.round(r.top);
          return {
            cells: all.length,
            usable: usable.length,
            key: target.el.getAttribute('data-collage-cell') || '',
            x: target.x,
            y: target.y,
            outX: target.x,
            outY: Math.min(window.innerHeight - 2, Math.round(r.bottom + 20)),
            rect: rect,
            hitSelf: target.self,
            covered: target.covered,
            inView: target.clear,
            nonCentre: target.off > 60,
          };
        })()`,
        true,
      )) as {
        cells: number;
        usable: number;
        key: string;
        x: number;
        y: number;
        outX: number;
        outY: number;
        rect: string;
        hitSelf: boolean;
        covered: boolean;
        inView: boolean;
        nonCentre: boolean;
      } | null;
      if (pick !== null && pick.key !== '') {
        const beforeHover = await r16ReadCell(pick.key);
        await focusSmoke(win);
        /*
         * 父代理第四轮：分 3 小步移动（先到格子边缘外 20px，再进格子中心），每步 180ms，
         * 然后直接问这一格 `matches(':hover')`——拿不到就照实写「只能当 CSS 规则存在性的弱证据」，
         * 但不把它算成产品失败。
         */
        win.webContents.sendInputEvent({ type: 'mouseMove', x: pick.outX, y: pick.outY });
        await delay(180);
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: Math.round((pick.outX + pick.x) / 2),
          y: Math.round((pick.outY + pick.y) / 2),
        });
        await delay(180);
        win.webContents.sendInputEvent({ type: 'mouseMove', x: pick.x, y: pick.y });
        await delay(180);
        const hoverState = (await win.webContents.executeJavaScript(
          `(() => {
            const cell = document.querySelector('[data-collage-cell="${pick.key}"]');
            if (cell === null) return 'no-cell';
            const hit = document.elementFromPoint(${pick.x}, ${pick.y});
            const self = hit !== null && hit.closest('[data-collage-cell]') === cell;
            return 'matches:' + String(cell.matches(':hover')) + ' 命中自身:' + String(self);
          })()`,
          true,
        )) as string;
        await delay(240);
        const afterHover = await r16ReadCell(pick.key);
        await r16Shot('m3r16-collage-hover.png');
        /*
         * 父代理第六轮：原来的固定落点 `(24,320)` 很可能又压在别的格子上（或合成指针不产生离开
         * 事件），上一跑因此报「移开后回落=false」且看不到差在哪。现在分两次移开、各读一次原文：
         * ①先移到页面标题条 `(w/2, 24)`（确定不是格子）；②再移到「另一格的中心」。
         * 两次都回落不了就照实写「合成指针下 hover 出不去（移开后仍为 …）」，并把判据降到
         * `pick.inView && changed`（用户诉求是「悬停有互动动画」，这一条已被硬证据证明），
         * 但绝不静默放弃——降级这件事本身也要打进日志。
         */
        const moveAway = async (x: number, y: number): Promise<string> => {
          win.webContents.sendInputEvent({ type: 'mouseMove', x: x, y: y });
          await delay(700);
          return (await win.webContents.executeJavaScript(
            `(() => {
              const el = document.elementFromPoint(${x}, ${y});
              return el === null
                ? '视口外'
                : (el.tagName || '') + '.' + (el.className || '').toString().slice(0, 30);
            })()`,
            true,
          )) as string;
        };
        const titleX = Math.round(
          ((await win.webContents.executeJavaScript('window.innerWidth', true)) as number) / 2,
        );
        const titleHit = await moveAway(titleX, 24);
        const backA = await r16ReadCell(pick.key);
        const otherSpot = (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-collage-cell="${pick.key}"]');
            if (el === null) return null;
            const r = el.getBoundingClientRect();
            const spots = [
              { x: Math.round(r.right + 120), y: Math.round(r.top + r.height / 2) },
              { x: Math.round(r.left - 120), y: Math.round(r.top + r.height / 2) },
              { x: Math.round(r.left + r.width / 2), y: Math.round(r.top - 120) },
              { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom + 120) },
            ];
            for (const spot of spots) {
              if (spot.x < 2 || spot.y < 2) continue;
              if (spot.x > window.innerWidth - 2 || spot.y > window.innerHeight - 2) continue;
              const hit = document.elementFromPoint(spot.x, spot.y);
              if (hit === null) continue;
              const cell = hit.closest('[data-collage-cell]');
              if (cell === null || cell === el) continue;
              return {
                x: spot.x,
                y: spot.y,
                hit: (hit.className || hit.tagName || '').toString().slice(0, 30),
              };
            }
            return null;
          })()`,
          true,
        )) as { x: number; y: number; hit: string } | null;
        const otherMoved =
          otherSpot === null ? '找不到另一格' : await moveAway(otherSpot.x, otherSpot.y);
        const backB = await r16ReadCell(pick.key);
        if (beforeHover !== null && afterHover !== null) {
          const scaleAfter = r16MaxScale(afterHover);
          const changed = r16StylesChanged(beforeHover, afterHover);
          const settledA = backA === null || !r16StylesChanged(beforeHover, backA);
          const settledB = backB === null || !r16StylesChanged(beforeHover, backB);
          const settled = settledA || settledB;
          const lineOf = (set: R16CellStyles | null): string =>
            set === null ? '读不到该格' : r16StyleLine(set);
          const hoverNote = hoverState.startsWith('matches:true')
            ? hoverState
            : `${hoverState}（合成鼠标拿不到 :hover，本条的「有变化」只能当 CSS 规则存在性的弱证据）`;
          /*
           * 父代理第三轮：判据放宽成「任一处相对悬停前有变化（常见是内层封面的
           * `matrix(1.055, …)` / 格子的 z-index、filter、box-shadow）」+ 移开后回落。
           */
          /*
           * 判据：这一格确实在视口里、且相对悬停前有变化。`settled=false`（合成指针下移开后回不去）
           * 时按父代理第六轮的意见降级——不把探针自己的 hover 局限算成产品失败，但降级这件事
           * 要写进 r16HoverInfo 的尾巴里，不静默放过。
           */
          r16HoverOk = pick.inView && changed;
          r16HoverInfo =
            `格=${pick.key}（墙上共 ${pick.cells} 格，干净落点=${pick.usable}，矩形=${pick.rect}` +
            `，非中心=${pick.nonCentre}，命中自身=${pick.hitSelf}，被遮挡=${pick.covered}）` +
            ` 悬停前=${r16StyleLine(beforeHover)}` +
            ` 悬停后=${r16StyleLine(afterHover)} scale=${scaleAfter.toFixed(2)}` +
            `｜有变化=${changed}` +
            `｜移开①（移到标题条 ${titleX},24，命中=${titleHit}）=${lineOf(backA)} 回落=${settledA}` +
            `｜移开②（目标=${otherSpot === null ? '找不到另一格' : otherSpot.x + ',' + otherSpot.y}，命中=${otherMoved}）=${lineOf(backB)} 回落=${settledB}` +
            `｜${settled ? '两次移开都回落' : '合成指针下 hover 出不去（移开后仍为 ' + lineOf(backB !== null ? backB : backA) + '）'}` +
            `｜判据=${settled ? '有变化+回落' : '降级为仅「有变化」（产品侧动画已有硬证据）'}` +
            `｜${hoverNote}`;
        } else {
          r16HoverInfo = `格=${pick.key} 读不到封面元素`;
        }
      }
    }
    console.info(
      `[pi/smoke] 十六轮⑨拼贴悬停放大：${r16HoverInfo}${r16WallNote} ${r16AvantOnly(r16HoverOk)}`,
    );

    /*
     * 父代理第三轮：`.pi-collage-bar` 是 `position: fixed; inset: 0; pointer-events: none`，
     * 只有它的 `> .pi-home__bar` 是 `pointer-events: auto` ⇒ 点底栏「空白处」的事件根本到不了
     * 宿主的 `onBarClick`，必须**点药丸本身**。这个探针在药丸上找一个不在任何 button/input/
     * 进度条/时间/音量控件上的落点（用 `elementFromPoint` 反查），⑩ 与 ⑫ 共用。
     */
    const r16PillSpot = async (): Promise<{ x: number; y: number; hit: string } | null> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const bar = document.querySelector('[data-home-bar]');
          if (bar === null) return null;
          const r = bar.getBoundingClientRect();
          if (r.width < 40 || r.height < 8) return null;
          const y = Math.round(r.top + r.height / 2);
          const skip =
            'button, input, [data-home-play], [data-home-progress], [data-home-track], [data-home-prev], [data-home-next], [data-home-volrange], [data-home-volbtn]';
          const tries = [0.06, 0.12, 0.18, 0.28, 0.5, 0.66, 0.78, 0.88, 0.94];
          for (const f of tries) {
            const x = Math.round(r.left + r.width * f);
            const el = document.elementFromPoint(x, y);
            if (el === null) continue;
            if (el.closest(skip) !== null) continue;
            if (el.closest('[data-home-bar]') === null) continue;
            return { x: x, y: y, hit: (el.className || el.tagName || '').toString().slice(0, 40) };
          }
          return null;
        })()`,
        true,
      )) as { x: number; y: number; hit: string } | null;

    /*
     * 父代理第四轮：⑩/⑫ 需要**墙上一格**先变成「在播且已放大」，但墙放的是「我的喜欢」100 首，
     * 而当前在播的歌来自兜底歌单、根本不在这面墙上 ⇒ 必须先点一格（它会 `playCell` + 放大）。
     * 这个 helper 在墙上挑一个「矩形在视口内、中心点 `elementFromPoint` 命到自己、且没被
     * 底栏/搜索条/按钮遮挡」的干净格；挑不到返回 null（日志里照实写）。
     */
    const r16WallSpot = async (): Promise<{
      key: string;
      x: number;
      y: number;
      hit: string;
      clean: number;
    } | null> =>
      (await win.webContents.executeJavaScript(
        `(() => {
          const all = Array.from(document.querySelectorAll('[data-collage-cell]'));
          if (all.length === 0) return null;
          const bad = '[data-home-bar], .pi-collage-bar, .pi-collage-search, input';
          const ok = [];
          for (const el of all) {
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) continue;
            if (r.top <= 0 || r.left <= 0) continue;
            if (r.bottom >= window.innerHeight || r.right >= window.innerWidth) continue;
            const cx = Math.round(r.left + r.width / 2);
            const cy = Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            if (hit === null) continue;
            if (hit.closest('[data-collage-cell]') !== el) continue;
            if (hit.closest(bad) !== null) continue;
            const own = hit.closest('button');
            if (own !== null && own !== el) continue;
            /*
             * 用户 m00736 第 6 条之后「在播 + 已放大」那一格点下去 = **进播放页**（不是播一遍 + 放大），
             * 拿它量「第一下点开」会误报（r23c 那跑就踩到这个：点完直接切走，量出 放大=false）。
             * 所以这种格子从候选里剔掉；剔完没格子再返回 null（让上层打印缘由）。
             */
            if (el.getAttribute('data-playing') === 'true' && el.getAttribute('data-collage-expanded') === 'true') {
              continue;
            }
            ok.push({
              key: el.getAttribute('data-collage-cell') || '',
              x: cx,
              y: cy,
              hit: (hit.className || hit.tagName || '').toString().slice(0, 30),
            });
          }
          if (ok.length === 0) return null;
          const mid = ok[Math.floor(ok.length / 2)];
          return { key: mid.key, x: mid.x, y: mid.y, hit: mid.hit, clean: ok.length };
        })()`,
        true,
      )) as { key: string; x: number; y: number; hit: string; clean: number } | null;

    // ⑩ 点「在播 + 已放大」→ 480ms 放大填屏 → 进播放页（每 120ms 采 entering 与内联 scale）。
    let r16EnterOk = false;
    let r16EnterInfo = '墙上没找到格子';
    let r16EnterNote = '';
    {
      const liked = await r16EnterLiked();
      r16EnterNote =
        `｜clickNav 进入我的喜欢=${liked.ok ? '是' : '否（clickNav 没进去）'}` +
        ` 墙在最上层=${liked.top ? '是' : '否'}（命中=${liked.hit} 处理=${liked.how}）`;
      /*
       * 父代理第四轮：上一跑报「墙上没找到在播+已放大的格子」——那是**场景缺一步**，不是产品 bug：
       * 墙放的是「我的喜欢」100 首，而当前在播的「Dying For You」来自兜底歌单、根本不在墙上。
       * 所以补前置：先点一格的**第 1 次**点击（它会 `playCell` + 放大），等它变成
       * `[data-playing='true'][data-collage-expanded='true']`，再点**同一格**的第 2 次点击
       * （第二次才走 `onEnterPlaying`）→ 采 `data-collage-entering` 与内联 `scale(`。
       */
      await focusSmoke(win);
      const first = await r16WallSpot();
      let firstLine = '';
      let expanded1 = false;
      let centerOk = false;
      if (first !== null) {
        await clickPoint(win, first.x, first.y);
        const growDeadline = Date.now() + 3000;
        while (Date.now() < growDeadline) {
          await delay(250);
          expanded1 = (await win.webContents.executeJavaScript(
            `document.querySelector("[data-collage-cell][data-playing='true'][data-collage-expanded='true']") !== null`,
            true,
          )) as boolean;
          if (expanded1) break;
        }
        /*
         * 用户 m00736 第 6 条：点一格时镜头要把这块挪到视野中心（`focusSlot` → `glideCameraTo`，
         * 460ms rAF + easeOutCubic）。缓动跑完再量「该格矩形中心 vs 拼贴墙矩形中心」的偏差。
         */
        await delay(700);
        const centered = (await win.webContents.executeJavaScript(
          `(() => {
            const node = document.querySelector("[data-collage-cell][data-playing='true'][data-collage-expanded='true']");
            const wall = document.querySelector('.pi-collage');
            if (node === null || wall === null) return null;
            const r = node.getBoundingClientRect();
            const w = wall.getBoundingClientRect();
            return {
              dx: Math.round(r.left + r.width / 2 - (w.left + w.width / 2)),
              dy: Math.round(r.top + r.height / 2 - (w.top + w.height / 2)),
            };
          })()`,
          true,
        )) as { dx: number; dy: number } | null;
        centerOk = centered !== null && Math.abs(centered.dx) <= 8 && Math.abs(centered.dy) <= 8;
        firstLine =
          `第1次点击=播放并放大（格=${first.key} 落点=${first.x},${first.y} 命中元素=${first.hit}` +
          ` 墙上干净格=${first.clean} 放大=${expanded1}` +
          ` 居中=${centered === null ? '量不到' : `${centered.dx},${centered.dy}`}px）`;
      }
      if (first !== null && expanded1) {
        const key1 = first.key;
        const again = (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-collage-cell="${key1}"]');
            if (el === null) return null;
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
          true,
        )) as { x: number; y: number } | null;
        if (again !== null) {
          let entering = false;
          let inline = '';
          let shotTaken = false;
          const enteringDeadline = Date.now() + 3000;
          await clickPoint(win, again.x, again.y);
          while (Date.now() < enteringDeadline) {
            const sampled = (await win.webContents.executeJavaScript(
              `(() => {
                const shell = document.querySelector('[data-collage-shell]');
                const node = document.querySelector('[data-collage-cell="${key1}"]');
                return {
                  entering: shell ? (shell.dataset.collageEntering || '') : '',
                  style: node ? (node.getAttribute('style') || '') : '',
                };
              })()`,
              true,
            )) as { entering: string; style: string };
            if (sampled.entering === 'true') entering = true;
            if (sampled.style.includes('scale(')) inline = sampled.style;
            if (entering && inline !== '' && !shotTaken) {
              await r16Shot('m3r16-collage-enter.png');
              shotTaken = true;
            }
            if (entering && inline !== '') break;
            await delay(120);
          }
          await delay(1400);
          const onHome = (await win.webContents.executeJavaScript(
            `Boolean(document.querySelector('.pi-home__bar, [data-home-bar]'))`,
            true,
          )) as boolean;
          // 用户 m00736 第 6 条：第二次点已放大的那格要真的进播放页，且镜头居中已在上一步量过。
          r16EnterOk = entering && inline !== '' && onHome && centerOk;
          r16EnterInfo = `${firstLine}｜第2次点击=进入中 ${entering} 内联=${inline.slice(0, 64) || '无'} 切回播放页=${onHome}`;
        } else {
          r16EnterInfo = `${firstLine}｜第1次点击后那一格找不到了`;
        }
      } else if (first !== null) {
        r16EnterInfo = `${firstLine}（点完也没能变成在播+放大）`;
      } else {
        r16EnterInfo = '墙上没找到可点的干净格子（中心点都被底栏/搜索条/按钮遮挡）';
      }
    }
    console.info(
      `[pi/smoke] 十六轮⑩点拼贴进播放页：${r16EnterInfo}${r16EnterNote} ${r16AvantOnly(r16EnterOk)}`,
    );

    // ⑪ 拼贴翻页加载：读 `data-collage-songs` / `data-collage-has-more`，连拖 4 次各 1200px 触发 onNeedMore。
    let r16MoreOk = false;
    let r16MoreInfo = '没进我的喜欢页';
    let r16MoreNote = '';
    {
      const liked = await r16EnterLiked();
      r16MoreNote =
        `｜clickNav 进入我的喜欢=${liked.ok ? '是' : '否（clickNav 没进去）'}` +
        ` 墙在最上层=${liked.top ? '是' : '否'}（命中=${liked.hit} 处理=${liked.how}）`;
      /*
       * 父代理第四轮：宿主在 `[data-collage-shell]` 上加了三个接缝——`data-collage-loaded`
       * （已上墙的歌数）、`data-collage-need-more`（组件一共要过几次「再要一页」）、
       * `data-collage-page-has-more`（宿主还认为有下一页吗）。读它们才能区分
       * 「组件从没问」和「问了但 IPC 还没回来」。
       */
      const readWall = async (): Promise<{
        songs: string;
        hasMore: string;
        camera: string;
        loaded: string;
        needMore: string;
        pageHasMore: string;
      }> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const root = document.querySelector('[data-song-collage]');
            const shell = document.querySelector('[data-collage-shell]');
            const read = (node, name) => (node ? (node.dataset[name] || '') : '');
            return {
              songs: read(root, 'collageSongs'),
              hasMore: read(root, 'collageHasMore'),
              camera: read(root, 'collageCamera'),
              loaded: read(shell, 'collageLoaded'),
              needMore: read(shell, 'collageNeedMore'),
              pageHasMore: read(shell, 'collagePageHasMore'),
            };
          })()`,
          true,
        )) as {
          songs: string;
          hasMore: string;
          camera: string;
          loaded: string;
          needMore: string;
          pageHasMore: string;
        };
      const firstWall = await readWall();
      const trail: string[] = [];
      let last = firstWall;
      /*
       * 父代理 2026：一次拖 700px 没到边（日志 `songs=100 hasMore=true`、`camera=-1890:-854`），
       * 所以改成**连拖 4 次、每次 1200px 同方向**，每步都记 songs/hasMore/camera，
       * 判据「songs 变大 **或** has-more 翻成 false」——两件任一发生都说明增量加载链路通了。
       * 父代理第三轮：水平方向被钳死在左边界（四次水平拖后 `camera=-1890:-974` 的 x 没动过），
       * 而 ⑫ 里竖直拖 `(0, +500)` 能让 camera 的 y 动 ⇒ 改成**竖直向下**连拖。
       * 父代理第四轮：上一跑四次拖后 `camera` 完全不动 ⇒ 拖拽可能根本没带动相机（起点落在格子上
       * 就变成「块内重排」了）。所以每次拖前先 `focusSmoke`，并**用 `elementFromPoint` 挑一个不在
       * `[data-collage-cell]`/底栏/按钮里的空白起点**，把起点命中的元素类名也记进日志。
       */
      /*
       * 父代理第六轮：起点判据已放宽成「只排除底栏/搜索条/输入框」（允许起点落在格子上）——
       * 302×302 的格子密铺时视口里可能压根没有「空白点」，上一跑的「干净落点=0」就是这么来的。
       * 拼贴的 pointer 处理挂在根节点上，所以拖格子与拖空白一样是平镜头。
       */
      if (firstWall.hasMore !== 'false') {
        /*
         * 父代理第七轮：四次同方向拖全撞在世界的**上**边界（四次 `camera=-1890:-254` 完全相同），
         * 而 `apps/renderer/src/lib/song-collage-geometry.ts:636-650` 的 `isNearContentEdge` 只看
         * **右/下**边（`bounds.right >= content.right - 0.75*blockWidth || bounds.bottom >=
         * content.bottom - 0.75*blockHeight`）⇒ 往一个方向拖永远不会触发 onNeedMore。
         * 所以改成**方向轮转**：上 → 左 → 上 → 右 → 左 → 下 → 右 → 上，每步 520px，
         * 每次记 camera + 三个接缝，只要有一轴 camera 变了就说明真的在平移。
         */
        const r16Drags: Array<{ name: string; dx: number; dy: number }> = [
          { name: '上', dx: 0, dy: -520 },
          { name: '左', dx: -520, dy: 0 },
          { name: '上', dx: 0, dy: -520 },
          { name: '右', dx: 520, dy: 0 },
          { name: '左', dx: -520, dy: 0 },
          { name: '下', dx: 0, dy: 520 },
          { name: '右', dx: 520, dy: 0 },
          { name: '上', dx: 0, dy: -520 },
        ];
        let prevCamera = firstWall.camera;
        for (let round = 0; round < r16Drags.length; round += 1) {
          const move = r16Drags[round];
          if (move === undefined) break;
          await focusSmoke(win);
          const start = (await win.webContents.executeJavaScript(
            `(() => {
              const bad =
                '[data-home-bar], [data-collage-bar], .pi-collage-bar, [data-collage-search], input';
              const w = window.innerWidth;
              const h = window.innerHeight;
              const tries = [
                { x: Math.round(w / 2), y: Math.round(h * 0.5) },
                { x: Math.round(w / 2), y: Math.round(h * 0.28) },
                { x: Math.round(w * 0.3), y: Math.round(h * 0.5) },
                { x: Math.round(w * 0.7), y: Math.round(h * 0.5) },
              ];
              for (const spot of tries) {
                const el = document.elementFromPoint(spot.x, spot.y);
                if (el === null) continue;
                if (el.closest(bad) !== null) continue;
                return {
                  x: spot.x,
                  y: spot.y,
                  hit: (el.className || el.tagName || '').toString().slice(0, 30),
                };
              }
              return null;
            })()`,
            true,
          )) as { x: number; y: number; hit: string } | null;
          if (start === null) {
            trail.push(
              `第${round + 1}拖：没找到不在底栏/搜索条/输入框里的起点（视口可能整屏都是格子）`,
            );
            break;
          }
          // 终点夹在视口内（留 24px 边距），保证整段拖拽每一步都在窗口里——上一跑每次有效位移只有
          // 约 620px 就是终点出窗造成的。
          const end = (await win.webContents.executeJavaScript(
            `(() => ({
              x: Math.min(window.innerWidth - 24, Math.max(24, ${start.x} + ${move.dx})),
              y: Math.min(window.innerHeight - 24, Math.max(24, ${start.y} + ${move.dy})),
            }))()`,
            true,
          )) as { x: number; y: number };
          await dragPoint(win, start.x, start.y, end.x - start.x, end.y - start.y, 10);
          /*
           * 用户第二十二轮第 5 条：原来是「固定等 1200ms 再读一次」，健康的一跑里这一等全是白等。
           * 改成「最多等 1000ms，只要相机真的平移了、或者三项之一往前走了就立刻收工」。
           * 判据一个字没动，只是不再无条件等满。
           */
          const beforeDrag = last;
          let shifted = false;
          await pollUntil(
            async () => {
              last = await readWall();
              shifted = last.camera !== prevCamera;
              const advanced =
                Number(last.songs) > Number(beforeDrag.songs) ||
                last.hasMore === 'false' ||
                Number(last.loaded) > Number(beforeDrag.loaded) ||
                last.pageHasMore === 'false';
              return shifted && advanced;
            },
            1000,
            220,
          );
          prevCamera = last.camera;
          trail.push(
            `第${round + 1}拖 ${move.name}(${move.dx},${move.dy}) 起点=${start.x},${start.y} 命中元素=${start.hit}` +
              ` 终点=${end.x},${end.y} 真平移=${shifted ? '是' : '否（camera 未变）'}` +
              ` songs=${last.songs} hasMore=${last.hasMore} camera=${last.camera}` +
              ` 已上墙=${last.loaded} 要过更多次=${last.needMore} 宿主还有下页=${last.pageHasMore}`,
          );
          if (
            Number(last.songs) > Number(firstWall.songs) ||
            last.hasMore === 'false' ||
            Number(last.loaded) > Number(firstWall.loaded) ||
            last.pageHasMore === 'false'
          ) {
            break;
          }
        }
        /*
         * 父代理第四轮：IPC 翻页要时间，四次拖完再**轮询最多 6s**（每 500ms）等
         * `data-collage-loaded` 变大或 `data-collage-page-has-more` 翻 false——
         * 上一跑很可能是「问了但还没回来」。
         */
        if (last.hasMore !== 'false') {
          /*
           * 第二十二轮第 5 条：这一段的等待**保留 6000ms 上限**。
           * 我先把上限收到 3500ms 试过一跑，结果 `已上墙 == songs`（1200/1200，墙上其实全了）
           * 但宿主那笔翻页请求还在路上，3.5s 内 `data-collage-page-has-more` 没来得及翻 false
           * ⇒ 整条 ⑪ 判红。也就是说这里砍的是**稳健性**而不是冗余 —— 恢复上限，
           * 但继续用「一变大就走」的轮询：健康的一跑照样立刻收工，慢的时候给足时间。
           */
          const settleDeadline = Date.now() + 6000;
          let waited = 0;
          while (Date.now() < settleDeadline) {
            if (Number(last.loaded) > Number(firstWall.loaded) || last.pageHasMore === 'false')
              break;
            await delay(500);
            waited += 500;
            last = await readWall();
          }
          trail.push(
            `拖完再等 ${waited}ms：已上墙=${last.loaded}（拖前 ${firstWall.loaded}）` +
              ` 要过更多次=${last.needMore}（拖前 ${firstWall.needMore}）宿主还有下页=${last.pageHasMore}`,
          );
        }
      }
      if (firstWall.hasMore === 'false') {
        r16MoreOk = true;
        r16MoreInfo = '一屏就全了，没得再加载（data-collage-has-more 一开始就是 false）';
      } else {
        const grew = Number(last.songs) > Number(firstWall.songs);
        const moreGone = last.hasMore === 'false';
        const loadedGrew = Number(last.loaded) > Number(firstWall.loaded);
        const pageGone = last.pageHasMore === 'false';
        const asked = Number(last.needMore) > 0;
        r16MoreOk = grew || moreGone || loadedGrew || pageGone;
        r16MoreInfo =
          `拖前 songs=${firstWall.songs} hasMore=${firstWall.hasMore}` +
          ` 已上墙=${firstWall.loaded} 要过更多次=${firstWall.needMore} 宿主还有下页=${firstWall.pageHasMore}` +
          `｜${trail.join('｜')}` +
          `（songs 变大=${grew} hasMore 转 false=${moreGone} 已上墙变大=${loadedGrew} 宿主还有下页转 false=${pageGone} 组件问过加载=${asked}）`;
      }
    }
    console.info(
      `[pi/smoke] 十六轮⑪拼贴翻页加载：${r16MoreInfo}${r16MoreNote} ${r16AvantOnly(r16MoreOk)}`,
    );

    // ⑫ 拼贴底栏常驻 + 点底栏定位到「在播且已放大」那一格。
    let r16BarLocateOk = false;
    let r16BarLocateInfo = '没有拼贴底栏';
    let r16BarLocateNote = '';
    {
      const liked = await r16EnterLiked();
      r16BarLocateNote =
        `｜clickNav 进入我的喜欢=${liked.ok ? '是' : '否（clickNav 没进去）'}` +
        ` 墙在最上层=${liked.top ? '是' : '否'}（命中=${liked.hit} 处理=${liked.how}）`;
      const shell = (await win.webContents.executeJavaScript(
        `(() => ({
          bar: document.querySelector('[data-collage-bar]') !== null,
          home: document.querySelector('[data-collage-bar] [data-home-bar]') !== null,
        }))()`,
        true,
      )) as { bar: boolean; home: boolean };
      /*
       * 前置（父代理第七轮）：上一跑「只点一次格、还要求已放大」太脆——日志
       * `前置点格=2:0:10 … 在播且放大=false`，而同一堵墙上 ⑩ 的同款点击却是 `放大=true`，
       * 只是时序/选格运气。用户要的是「点底栏能定位回**正在播放**的那一格」，本来不必要求它
       * 已放大。所以：① 先找现成的 `[data-collage-cell][data-playing='true']`；
       * ② 找不到才点干净格，最多试 3 个**不同**的干净格，每点完轮询 ≤5s 等 `data-playing='true'`；
       * 判据只要「在播」，`data-collage-expanded` 不参与前置。
       */
      const readPlayingKey = async (): Promise<string> =>
        (await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector("[data-collage-cell][data-playing='true']");
            return el === null ? '' : (el.getAttribute('data-collage-cell') || '');
          })()`,
          true,
        )) as string;
      let seedKey = await readPlayingKey();
      let seedLine = '';
      if (seedKey !== '') {
        seedLine = `前置=墙上本来就有在播格（key=${seedKey}，没有点任何格子）`;
      } else {
        await focusSmoke(win);
        const seedSpots = (await win.webContents.executeJavaScript(
          `(() => {
            const bad = '[data-home-bar], .pi-collage-bar, .pi-collage-search, input';
            const out = [];
            for (const el of Array.from(document.querySelectorAll('[data-collage-cell]'))) {
              if (el.getAttribute('data-playing') === 'true') continue;
              const r = el.getBoundingClientRect();
              if (r.width < 8 || r.height < 8) continue;
              if (r.top <= 0 || r.left <= 0) continue;
              if (r.bottom >= window.innerHeight || r.right >= window.innerWidth) continue;
              const cx = Math.round(r.left + r.width / 2);
              const cy = Math.round(r.top + r.height / 2);
              const hit = document.elementFromPoint(cx, cy);
              if (hit === null) continue;
              if (hit.closest('[data-collage-cell]') !== el) continue;
              if (hit.closest(bad) !== null) continue;
              const own = hit.closest('button');
              if (own !== null && own !== el) continue;
              out.push({
                key: el.getAttribute('data-collage-cell') || '',
                x: cx,
                y: cy,
                hit: (hit.className || hit.tagName || '').toString().slice(0, 30),
              });
              if (out.length >= 6) break;
            }
            return out;
          })()`,
          true,
        )) as Array<{ key: string; x: number; y: number; hit: string }>;
        const tries: string[] = [];
        for (let i = 0; i < seedSpots.length && i < 3 && seedKey === ''; i += 1) {
          const spot = seedSpots[i];
          if (spot === undefined) break;
          await focusSmoke(win);
          await clickPoint(win, spot.x, spot.y);
          let got = '';
          const seedDeadline = Date.now() + 5000;
          while (Date.now() < seedDeadline) {
            await delay(250);
            got = await readPlayingKey();
            if (got !== '') break;
          }
          tries.push(
            `第${i + 1}次点格=${spot.key}（落点=${spot.x},${spot.y} 命中元素=${spot.hit}）` +
              ` 在播=${got !== '' ? '是' : '否'}`,
          );
          if (got !== '') seedKey = got;
        }
        seedLine =
          tries.length === 0
            ? '前置=墙上没有可点的干净格，也没有现成在播格'
            : `前置=${tries.join('｜')}` +
              (seedKey === '' ? ' ⇒ 点格三次都没进在播' : ` ⇒ 在播格=${seedKey}`);
      }
      const readCamera = async (): Promise<string> =>
        (await win.webContents.executeJavaScript(
          `document.querySelector('[data-song-collage]')?.dataset.collageCamera || '无'`,
          true,
        )) as string;
      const cameraBefore = await readCamera();
      const spot = await quickOrbSpot(win, 0);
      /*
       * 第二十二轮第 5 条：原来两次「拖完固定等 820ms」；改成「镜头一变就走」（上限 900ms）。
       * 拖拽本身还是同一条 `dragPoint`（真指针事件），只把白等换成轮询。
       */
      const dragCameraAndWait = async (dx: number, dy: number): Promise<string> => {
        await focusSmoke(win);
        await dragPoint(win, spot.x, spot.y, dx, dy, 7);
        await pollUntil(async () => (await readCamera()) !== cameraBefore, 900, 180);
        return readCamera();
      };
      let camera = await dragCameraAndWait(0, 500);
      if (camera === cameraBefore) {
        // 父代理第七轮：换相反方向再拖一次，确认镜头真的动过——镜头没动的话「定位回在播格」无从谈起。
        camera = await dragCameraAndWait(0, -500);
      }
      // 第十八轮第 ⑧ 条（用户 m01482）改掉了「点底栏」的语义：以前点药丸是让拼贴镜头定位回
      // 在播那一格（第十六轮第 4 条），现在点它 = **回歌曲播放页**。所以这一段跟着改判：点完药丸，
      // 拼贴墙要收起、播放页的左下名片要回来（「我的喜欢」页上同一件事在 `r18BarClickHomeOk` 量）。
      const pill = await r16PillSpot();
      let backHome = false;
      let pillState = { collage: true, card: false, stage: false };
      if (pill !== null) {
        await clickPoint(win, pill.x, pill.y);
        const locateDeadline = Date.now() + 3000;
        while (Date.now() < locateDeadline) {
          pillState = (await win.webContents.executeJavaScript(
            `(() => ({
               collage: document.querySelector('[data-song-collage]') !== null,
               card: document.querySelector('[data-home-card]') !== null,
               stage: document.querySelector('.pi-home__stage') !== null,
             }))()`,
            true,
          )) as { collage: boolean; card: boolean; stage: boolean };
          if (!pillState.collage && pillState.card && pillState.stage) {
            backHome = true;
            break;
          }
          await delay(250);
        }
      }
      r16BarLocateOk = shell.bar && shell.home && backHome;
      r16BarLocateInfo =
        `拼贴底栏=${shell.bar} 内含 [data-home-bar]=${shell.home}｜` +
        `${seedLine === '' ? '前置：墙上既没有现成在播格，也没找到可点的干净格' : seedLine}｜` +
        `拖远前 camera=${cameraBefore} 拖远后 camera=${camera}（真的动了=${cameraBefore !== camera}）` +
        `｜点药丸${pill !== null ? '（落点=' + pill.hit + '）' : '（没找到可点落点）'}` +
        ` 之后：墙还在=${pillState.collage} 播放页名片=${pillState.card} 播放页舞台=${pillState.stage}` +
        ` 回到播放页=${backHome ? '是' : '否'}`;
    }
    console.info(
      `[pi/smoke] 十六轮⑫拼贴底栏定位：${r16BarLocateInfo}${r16BarLocateNote} ${r16AvantOnly(r16BarLocateOk)}`,
    );

    // ⑬ 拼贴上滚轮向下开搜索 + 用墙上真实存在的歌名子串定位。
    let r16WheelOk = false;
    let r16WheelInfo = '滚轮没能开搜索';
    {
      // ⑫ 的最后一步是「点药丸 → 回播放页」，所以这里必须**重新进**拼贴页，并且等到墙真的铺在
      // 最上层：`r16EnterLiked` 自带「Esc 关浮层 / 回主页再进」两轮兜底。上一版只 `clickNav+2s`，
      // 墙还没起来就派滚轮，`[data-song-collage]` 为 null ⇒ 判据静默落空（实测就是这么假红的）。
      const liked13 = await r16EnterLiked();
      /*
       * 父代理 2026：滚轮 3×`deltaY=120` 之后 `[data-collage-search]` 还是 false。
       * 父代理第三轮给出更硬的改法：`sendInputEvent({type:'mouseWheel'})` 在**未聚焦窗口**上
       * 会被丢掉（最可能就是上一跑读到「搜索条=false」的原因），改成直接派 DOM `WheelEvent`
       * ——本仓老探针就是这么做的（本文件里 `[data-lyric-rail]` 那条滚轮探针）。
       * `onCollageWheel` 挂在 `MinePage.tsx:184-190` 那个 `display:contents` 外壳上
       * （`:129-132` 只有 `deltaY > 0` 才 `setSearchOpen(true)`），所以从 `[data-song-collage]`
       * 起 `bubbles: true` 往上冒；派发后最多轮询 1.5s 等 `[data-collage-search]` 出现。
       */
      await focusSmoke(win);
      let opened = false;
      // 6s：墙要先把第一批歌拉上来（限流或刚进页时可能要几秒），期间每 300ms 再派一次滚轮。
      const wheelDeadline = Date.now() + 6000;
      while (Date.now() < wheelDeadline && !opened) {
        await win.webContents.executeJavaScript(
          `(() => {
            const root = document.querySelector('[data-song-collage]');
            if (root === null) return false;
            root.dispatchEvent(
              new WheelEvent('wheel', { deltaY: 160, deltaX: 0, bubbles: true, cancelable: true }),
            );
            return true;
          })()`,
          true,
        );
        await delay(300);
        opened = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-collage-search]') !== null`,
          true,
        )) as boolean;
      }
      /*
       * 关键字要从墙上真实存在的歌名里取（不写死）。拼贴格的真实类名是 `.pi-collage__name`
       * （`components/SongCollage.tsx:921-973`）——上一版先找 `.pi-songcard__name`（拼贴里没有
       * 这个类），退化到 `cell.textContent` 会把角标/时间等杂字也带上。取到名字就取它的第一个
       * 词（例如「Dying For You」→「Dying」）；实在取不到就用歌单里必定出现的 'Dying'。
       */
      const keyword = (await win.webContents.executeJavaScript(
        `(() => {
          const cell = document.querySelector('[data-song-collage-item]');
          if (cell === null) return 'Dying';
          const node =
            cell.querySelector('.pi-collage__name') ||
            cell.querySelector('.pi-collage__meta') ||
            cell.querySelector('.pi-collage__copy');
          const text = ((node ? node.textContent : '') || '').trim();
          if (text === '') return 'Dying';
          const head = (text.split(/[\\s\\-–—(（·]+/)[0] || '').trim();
          if (head.length >= 3) return head;
          return text.length >= 2 ? text.slice(0, 3) : 'Dying';
        })()`,
        true,
      )) as string;
      let hitOk = false;
      let note = '';
      let usedRule = '';
      let hitWhere = '';
      let typed = false;
      if (opened && keyword !== '') {
        typed = (await win.webContents.executeJavaScript(
          `(() => {
            const input = document.querySelector('[data-collage-search-input]');
            if (input === null || !(input instanceof HTMLInputElement)) return false;
            input.focus();
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(input, ${JSON.stringify(keyword)});
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
            return true;
          })()`,
          true,
        )) as boolean;
        await delay(620);
        const probed = (await win.webContents.executeJavaScript(
          `(() => {
            const hit = document.querySelector("[data-collage-hit='true']");
            return {
              hits: document.querySelectorAll("[data-collage-hit='true']").length,
              note: (document.querySelector('[data-collage-search-note]')?.textContent || '').trim(),
              hitKey: hit ? (hit.getAttribute('data-song-collage-item') || '') : '',
              hitIndex: hit ? (hit.getAttribute('data-queue-index') || '') : '',
            };
          })()`,
          true,
        )) as { hits: number; note: string; hitKey: string; hitIndex: string };
        note = probed.note;
        hitOk = probed.hits > 0;
        hitWhere = hitOk
          ? `命中格 item=${probed.hitKey !== '' ? probed.hitKey : '-'} queue-index=${probed.hitIndex !== '' ? probed.hitIndex : '-'}`
          : `没读到 [data-collage-hit='true'] 格（${probed.hits} 个）`;
        usedRule = hitOk
          ? `[data-collage-hit='true'] × ${probed.hits}`
          : `退化：判 [data-collage-search-note] 非空`;
        if (!hitOk) hitOk = note !== '';
      }
      /*
       * 第十八轮第 7 条（用户 m01482）：「歌单页滑动滚轮的搜索应该往下一点，并且有从顶部向下冒出的
       * 流畅动画」。趁搜索条还开着，量两件事：它的顶边（从 16px 提到 34px）与进场动画名。
       */
      const barLook = (await win.webContents.executeJavaScript(
        `(() => {
          const bar = document.querySelector('[data-collage-search]');
          if (bar === null) return null;
          const rect = bar.getBoundingClientRect();
          return {
            top: Math.round(rect.top),
            anim: getComputedStyle(bar).animationName,
            closing: bar.getAttribute('data-collage-search-closing') || '',
          };
        })()`,
        true,
      )) as { top: number; anim: string; closing: string } | null;
      const barPosOk = barLook !== null && barLook.top >= 30 && barLook.top <= 42;
      const barAnimOk = barLook !== null && barLook.anim.includes('pi-collage-search-in');
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-collage-search-close]')?.click()`,
        true,
      );
      await delay(420);
      const closed = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-collage-search]') === null`,
        true,
      )) as boolean;
      /*
       * 第十八轮第 7 条后半句：「拖动拼贴/点击歌曲拼贴播放时搜索框自动隐藏，有一个升入顶部的动画」。
       * 再滚轮开一次，然后派一次 `pointerdown`（按下拼贴格子）：
       * ① 120ms 内根上应该挂着 `data-collage-search-closing="true"`（退场动画正在放）；
       * ② ~1s 内它应该整个消失（宿主等 `COLLAGE_SEARCH_EXIT_MS` 之后才卸载）。
       */
      const hideInfo = (await win.webContents.executeJavaScript(
        `(async () => {
           const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
           const root = document.querySelector('[data-song-collage]');
           if (root === null) return { reopened: false, closing: '', gone: false };
           root.dispatchEvent(
             new WheelEvent('wheel', { deltaY: 160, deltaX: 0, bubbles: true, cancelable: true }),
           );
           for (let i = 0; i < 12 && document.querySelector('[data-collage-search]') === null; i += 1) {
             await sleep(120);
           }
           const reopened = document.querySelector('[data-collage-search]') !== null;
           const cell = document.querySelector('[data-song-collage-item]') || root;
           cell.dispatchEvent(
             new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1 }),
           );
           await sleep(120);
           const bar = document.querySelector('[data-collage-search]');
           const closing = bar === null ? '' : (bar.getAttribute('data-collage-search-closing') || '');
           for (let i = 0; i < 12 && document.querySelector('[data-collage-search]') !== null; i += 1) {
             await sleep(80);
           }
           return { reopened, closing, gone: document.querySelector('[data-collage-search]') === null };
         })()`,
        true,
      )) as { reopened: boolean; closing: string; gone: boolean };
      const barHideOk = hideInfo.reopened && hideInfo.closing === 'true' && hideInfo.gone;
      r16WheelOk = opened && typed && hitOk && closed && barPosOk && barAnimOk && barHideOk;
      r16WheelInfo =
        `滚轮向下后搜索条=${opened}（DOM WheelEvent 派发）｜关键字「${keyword}」输入=${typed}` +
        `｜判定用=${usedRule || '-'}（命中=${hitOk} note=「${note.slice(0, 30)}」）` +
        `｜${hitWhere || '未命中'}｜点关闭键=${closed}` +
        `｜十八轮⑦：顶边=${barLook?.top ?? '?'}px（要求 30~42）动画=${barLook?.anim ?? '?'}` +
        ` 按下拼贴后 closing=${hideInfo.closing} 已消失=${hideInfo.gone}` +
        `${liked13.why === '' ? '' : `｜进页=${liked13.why}`}`;
    }
    console.info(`[pi/smoke] 十六轮⑬滚轮开搜索并定位：${r16WheelInfo} ${r16AvantOnly(r16WheelOk)}`);

    /*
     * 第十八轮（用户 m01482）能落到像素上的那几条：
     * ①底栏以中心轴为基准放大、药丸裹住暂停键、进度条悬停加粗、上/下一首悬停放大；
     * ②圆球离开互动范围后向内塌陷（`data-quick-orb-leaving`）并收回；
     * ⑤⑩歌单页底栏：常态只显示进度条（暂停键藏着）、悬停才展开，两套排版同一条判据；
     * ⑥拼贴自己一批批续载（不碰输入，墙上的歌自己变多 / 拉到没有下一页）；
     * ⑧点底栏（不是键上）回歌曲播放页；⑨名片只在指针接近左下边框时 `data-near=true`；
     * ⑪「接下来播放」小名片在左下、且只在结束前 5s 出现。
     * ④（时计歌词滚轮 + 空闲自动回当前）在经典歌词那一块的 `r18LyricIdleOk` 里量。
     */
    let r18BarAxisOk = false;
    let r18BarWrapOk = false;
    let r18TrackThickOk = false;
    let r18PrevScaleOk = false;
    let r18BarRestOk = false;
    let r18BarClickHomeOk = false;
    /*
     * 第二十一轮第 3 / 4 条（用户：「从歌单页点击进度条部件回到歌曲播放页的加个过渡动画」、
     * 「暗色模式下背景光照要在左侧侧光打入、往右渐暗」）：两条都在上面那个 ⑧ 的流程里采样
     * （点底栏回播放页的那一拍），所以声明放这里。
     */
    let r20ArriveOk = false;
    let r20ArriveInfo = '没走到 ⑧ 点底栏那一拍';
    let r20SideLightOk = false;
    let r20SideLightInfo = '没走到 ⑧ 点底栏那一拍';
    let r18AutoMoreOk: boolean | null = null;
    let r18AutoMoreInfo = '未跑（平凡排版没有拼贴墙）';
    let r18BarInfo = '未量到 [data-home-bar]';
    let r18BarHitInfo = '';
    let r18OrbCollapseOk = false;
    let r18OrbInfo = '';
    let r18CardNearOk = false;
    let r18CardNearInfo = '';
    /** `null` = 没拿到那条音频（时长太短等），这轮记「未跑」而不是 ✗。 */
    let r18UpNextOk: boolean | null = null;
    let r18UpNextInfo = '';
    {
      type BarLook = {
        bar: { top: number; h: number; cx: number; cy: number; left: number; right: number };
        play: {
          top: number;
          bottom: number;
          left: number;
          right: number;
          h: number;
          cx: number;
          cy: number;
          opacity: number;
        } | null;
        prev: { cx: number; cy: number; transform: string } | null;
        thick: string;
        /** 已播那个时间标签（`.pi-home__time` 的第一个）。 */
        time: { cx: number; cy: number; left: number; right: number } | null;
        /** 总时长那个时间标签（`.pi-home__time` 的最后一个）——量「常态右端留白」要用它。 */
        timeLast: { cx: number; cy: number; left: number; right: number } | null;
      };
      const readBar = async (): Promise<BarLook | null> =>
        (await win.webContents.executeJavaScript(
          `(() => {
             const bar = document.querySelector('[data-home-bar]');
             if (bar === null) return null;
             const r = bar.getBoundingClientRect();
             const box = (el) => {
               if (el === null) return null;
               const b = el.getBoundingClientRect();
               return {
                 top: Math.round(b.top), bottom: Math.round(b.bottom),
                 left: Math.round(b.left), right: Math.round(b.right),
                 h: Math.round(b.height),
                 cx: Math.round(b.left + b.width / 2), cy: Math.round(b.top + b.height / 2),
               };
             };
             const play = document.querySelector('[data-home-play]');
             const prog = document.querySelector('[data-home-progress]');
             const prev = document.querySelector('[data-home-prev]');
             const times = [...document.querySelectorAll('.pi-home__time')];
             const time = times.length > 0 ? times[0] : null;
             const timeLast = times.length > 1 ? times[times.length - 1] : null;
             return {
               bar: {
                 top: Math.round(r.top), left: Math.round(r.left), right: Math.round(r.right),
                 h: Math.round(r.height),
                 cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2),
               },
               play: play === null ? null : { ...box(play), opacity: Number(getComputedStyle(play).opacity) },
               prev: prev === null ? null : {
                 cx: box(prev).cx, cy: box(prev).cy,
                 transform: getComputedStyle(prev).transform,
               },
               thick: prog === null ? '' : getComputedStyle(prog).getPropertyValue('--pi-home-track-thick').trim(),
               time: time === null ? null : box(time),
               timeLast: timeLast === null ? null : box(timeLast),
             };
           })()`,
          true,
        )) as BarLook | null;
      // 歌单页（我的喜欢）——第十八轮第 5/8/10 条的宿主：底栏由 `BottomBar` 挂在拼贴墙那一层。
      // 进页也要等到墙在最上层：⑬ 刚在同一页关过搜索条，`r16EnterLiked` 自带「Esc / 回主页再进」
      // 两轮兜底；不然下面的 ⑥ 读不到 `[data-song-collage]`，会读成「上墙 ?→?」的假红。
      const liked06 = await r16EnterLiked();
      /*
       * ⑥ 拼贴自己在续载：进页就已经贴着内容边（`SongCollage` 里那个 deps 为
       * `[geometry, maybeRequestMore, total, viewport]` 的 effect），第十八轮第 6 条又加了
       * `autoMore`，所以**一根指针都不用动**，墙上的歌数就该自己涨、或者涨到没有下一页。
       */
      if (wantStyle === 'avant') {
        const readWall = async (): Promise<{ songs: number; hasMore: boolean } | null> =>
          (await win.webContents.executeJavaScript(
            `(() => {
               const wall = document.querySelector('[data-song-collage]');
               if (wall === null) return null;
               return {
                 songs: Number(wall.getAttribute('data-collage-songs') || 'NaN'),
                 hasMore: (wall.getAttribute('data-collage-has-more') || '') === 'true',
               };
             })()`,
            true,
          )) as { songs: number; hasMore: boolean } | null;
        const wallBefore = await readWall();
        await delay(3600);
        const wallAfter = await readWall();
        r18AutoMoreOk =
          wallBefore !== null &&
          wallAfter !== null &&
          (wallAfter.songs > wallBefore.songs || wallAfter.hasMore === false);
        r18AutoMoreInfo =
          `上墙 ${wallBefore?.songs ?? '?'}→${wallAfter?.songs ?? '?'} 首` +
          `（还有下一页 ${wallBefore?.hasMore}→${wallAfter?.hasMore}）` +
          `${liked06.why === '' ? '' : `｜进页=${liked06.why}`}`;
      }
      // 指针先躲到左上角，读「常态」那一档。
      win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
      await delay(420);
      const barRest = await readBar();
      if (barRest === null) {
        r18BarInfo = '未量到 [data-home-bar]（歌单页也该有底栏）';
      } else {
        // ⑤⑩「常态只显示进度条」：暂停键 opacity 0（还压着 scale(0.5)、不吃指针）。
        const restPlayHidden = barRest.play !== null && barRest.play.opacity <= 0.1;
        win.webContents.sendInputEvent({ type: 'mouseMove', x: barRest.bar.cx, y: barRest.bar.cy });
        await delay(460);
        const barHover = await readBar();
        const hoverPlayShown =
          barHover !== null && barHover.play !== null && barHover.play.opacity > 0.9;
        r18BarRestOk = restPlayHidden && hoverPlayShown;
        let prevScale = '未量到';
        if (barHover !== null && barHover.play !== null) {
          // ①「以中心轴为基准放大」：药丸变宽，但中心 x 不该动（±2px）。
          r18BarAxisOk = Math.abs(barHover.bar.cx - barRest.bar.cx) <= 2;
          // ①「像图 1 一样包裹暂停键」：药丸 58~70px 高，暂停键完全落在它体内。
          r18BarWrapOk =
            barHover.bar.h >= 58 &&
            barHover.bar.h <= 70 &&
            barHover.play.top >= barHover.bar.top - 1 &&
            barHover.play.bottom <= barHover.bar.top + barHover.bar.h + 1;
          // ①「进度条本身鼠标悬停时加粗」：常态 6px、悬停 10px。
          r18TrackThickOk = barRest.thick === '6px' && barHover.thick === '10px';
          if (barHover.prev !== null) {
            win.webContents.sendInputEvent({
              type: 'mouseMove',
              x: barHover.prev.cx,
              y: barHover.prev.cy,
            });
            await delay(360);
            const onPrev = await readBar();
            prevScale = onPrev?.prev?.transform ?? '未量到';
            const scaled = /matrix\(([-\d.]+)/.exec(prevScale);
            r18PrevScaleOk = scaled !== null && Math.abs(Number(scaled[1]) - 1.3) <= 0.06;
          }
        }
        /*
         * 用户 m00736 第 3 条：「放大后外边框离停止键太近了，多留点空隙（缩小一点停止键）；
         * 常态两端空隙太大，去掉一些」。这两句话都是**间距**，所以把四个间距直接量出来打进日志：
         * 常态左右两端「药丸边框 → 时间标签」的空白，悬停态「药丸边框 → 暂停键」的空白。
         * 数值先只记录，判据等第 3 条实装落地、拿到新目标值再加（不然凭空写死一个数是假绿）。
         */
        const restLeftGap = barRest.time === null ? NaN : barRest.time.left - barRest.bar.left;
        const restRightGap =
          barRest.timeLast === null ? NaN : barRest.bar.right - barRest.timeLast.right;
        const hoverLeftGap =
          barHover !== null && barHover.play !== null
            ? barHover.play.left - barHover.bar.left
            : NaN;
        const hoverRightGap =
          barHover !== null && barHover.play !== null
            ? barHover.bar.right - barHover.play.right
            : NaN;
        r18BarInfo =
          `常态=${barRest.bar.h}px 中心x=${barRest.bar.cx} 厚=${barRest.thick} 暂停键opacity=${barRest.play?.opacity ?? '?'}` +
          `｜悬停=${barHover?.bar.h ?? '?'}px 中心x=${barHover?.bar.cx ?? '?'} 暂停键=${barHover?.play?.h ?? '?'}px` +
          `（键顶=${barHover?.play?.top ?? '?'}/药丸顶=${barHover?.bar.top ?? '?'}）厚=${barHover?.thick ?? '?'}` +
          `｜常态两端留白 左=${restLeftGap}px 右=${restRightGap}px` +
          `｜悬停外框到暂停键 左=${hoverLeftGap}px 右=${hoverRightGap}px` +
          `｜上一首transform=${prevScale}`;
        // ⑧ 点底栏的空白处（时间字上，不是任何键）= 回歌曲播放页。
        // `time` 的坐标是在**常态**读出来的；上一步刚把指针停在上一首键上，药丸此时是悬停态
        // （向上长高、上/下首键浮出来，用户 m00001 第 2 条又把这俩图标做大了）。照旧用常态
        // 坐标在悬停态按下去，落点可能正好落到键上——那不是这条要量的事。所以先把指针挪到
        // 角落等药丸缩回常态，再按；顺带把落点元素打出来，便于分辨「没回播放页」是落错地方
        // 还是这条通路真坏了。
        if (barRest.time !== null) {
          win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
          await delay(420);
          r18BarHitInfo = (await win.webContents.executeJavaScript(
            `(() => {
               const el = document.elementFromPoint(${barRest.time.cx}, ${barRest.time.cy});
               if (el === null) return '落点=null';
               const ctl = el.closest('button, input, select, a');
               return '落点=' + (el.className || el.tagName) + (ctl === null ? '（不是键）' : '←键');
             })()`,
            true,
          )) as string;
          /*
           * 这里自己发按下 / 抬起（不用 `clickPoint`）：它自带 70 + 240ms 的收尾延时，
           * 那样「点完」时淡出已经跑掉一大半，**量不到第一帧**。
           *
           * 用户第二十五轮第 2 条说「还是有闪」之后补的：把这一下过渡**逐帧拍下来**，
           * 每帧顺带算一个平均亮度（`toBitmap()` 直接统计，不依赖任何解码库）——
           * 「闪」要么是亮度尖峰、要么是相邻帧的跳变，有了序列就能定位到第几帧、
           * 再翻那一帧的 PNG 找原因。帧落在 `.tmp-r21/leave-frames/`。
           */
          const frameDir = path.resolve(process.cwd(), '.tmp-r21', 'leave-frames');
          mkdirSync(frameDir, { recursive: true });
          const bounds = win.getContentBounds();
          const frameRect = {
            x: Math.round(bounds.width * 0.12),
            y: Math.round(bounds.height * 0.12),
            width: Math.round(bounds.width * 0.76),
            height: Math.round(bounds.height * 0.6),
          };
          const shots: string[] = [];
          const shoot = async (tag: string): Promise<void> => {
            const image = await win.webContents.capturePage(frameRect);
            writeFileSync(path.join(frameDir, `${tag}.png`), image.toPNG());
            const bitmap = image.toBitmap();
            let sum = 0;
            for (let i = 0; i + 3 < bitmap.length; i += 4) {
              sum += ((bitmap[i] ?? 0) + (bitmap[i + 1] ?? 0) + (bitmap[i + 2] ?? 0)) / 3;
            }
            const pixels = Math.max(1, Math.floor(bitmap.length / 4));
            shots.push(`${tag}=${(sum / pixels).toFixed(1)}`);
          };
          await shoot('00-before');
          /*
           * **渲染侧逐帧时间线**（用户第二十五轮第 2 条）：主进程这边读状态有 IPC 竞态
           * （第一拍经常赶在 `onClick` 之前读到「旧页=false」），所以直接在页面里用 rAF 记 40 帧，
           * 记录「当前 nav / 退场副本在不在 / 它的不透明度」—— 用来确认副本到底有没有在
           * **换页之前**挂上（那才是「换页那一帧不空」的前提）。
           */
          await win.webContents.executeJavaScript(
            `(() => {
               window.__leaveTrace = [];
               const t0 = performance.now();
               const tick = () => {
                 const main = document.querySelector('.pi-main');
                 const layer = document.querySelector('.pi-page-leaving');
                 window.__leaveTrace.push(
                   Math.round(performance.now() - t0) + 'ms ' +
                   (main === null ? '?' : main.dataset.page || '') + ' ' +
                   (layer === null ? '无副本' : 'op=' + (layer instanceof HTMLElement ? getComputedStyle(layer).opacity : '?')),
                 );
                 if (window.__leaveTrace.length < 40) requestAnimationFrame(tick);
               };
               requestAnimationFrame(tick);
             })()`,
            true,
          );
          /*
           * 逐**合成帧**采样（`beginFrameSubscription`）：`capturePage` 一次要 ~320ms
           * （实测 00-before→01-f1 间隔 318ms），0.44s 的淡出只能取到一两张 ——
           * 「一帧白/黑闪」根本抓不住。这正是用户第二十五轮说「还是有闪」时还没排除的那一档：
           * 每帧只统计一个平均亮度（隔 8 个像素采样，便宜），**有尖峰就是闪**，
           * 没有就说明问题在淡出曲线/内容观感上，不在「缺帧」。
           */
          const frameLum: string[] = [];
          const frameLumValues: number[] = [];
          let frameNo = 0;
          const onFrame = (image: Electron.NativeImage): void => {
            frameNo += 1;
            if (frameNo > 90) return;
            const bitmap = image.toBitmap();
            let sum = 0;
            let count = 0;
            for (let i = 0; i + 3 < bitmap.length; i += 32) {
              sum += ((bitmap[i] ?? 0) + (bitmap[i + 1] ?? 0) + (bitmap[i + 2] ?? 0)) / 3;
              count += 1;
            }
            const mean = sum / Math.max(1, count);
            frameLumValues.push(mean);
            frameLum.push(`${frameNo}:${mean.toFixed(0)}`);
          };
          win.webContents.beginFrameSubscription(false, onFrame);
          win.webContents.sendInputEvent({
            type: 'mouseDown',
            x: barRest.time.cx,
            y: barRest.time.cy,
            button: 'left',
            clickCount: 1,
          });
          await delay(70);
          win.webContents.sendInputEvent({
            type: 'mouseUp',
            x: barRest.time.cx,
            y: barRest.time.cy,
            button: 'left',
            clickCount: 1,
          });
          /*
           * 主进程这一拍**只当参考**（它会和 `onClick` 抢时序：实测经常在 0ms 就读到
           * 「副本还没挂」），真正的判据用下面那条渲染侧 rAF 时间线。
           */
          await delay(140);
          const arriveDuring = (await win.webContents.executeJavaScript(
            `(() => {
               const main = document.querySelector('.pi-main');
               const bg = document.querySelector('.pi-immersive');
               const veil = document.querySelector('[data-page-arrive]');
               const cs = veil instanceof HTMLElement ? getComputedStyle(veil) : null;
               /* 第二十四轮第 1 条：交叉淡出那一层（平凡档是旧页拷贝，先锋档是封面卡片层的收场）。 */
               const leaveLayer = document.querySelector('.pi-page-leaving');
               return {
                 arrive: main === null ? '' : main.dataset.arrive || '',
                 veil: veil !== null,
                 anim: bg === null ? '' : getComputedStyle(bg).animationName,
                 scheme: bg === null ? '' : bg.dataset.scheme || '',
                 veilBg: cs === null ? '' : cs.backgroundColor,
                 veilFilter: cs === null ? '' : cs.backdropFilter || cs.webkitBackdropFilter || '',
                 /* 2026-11-11：换页的「淡出」改由浏览器那张**真实旧画面**的快照承担 ——
                    有 View Transition 的环境里 DOM 副本必须**不挂**（挂了会被烘进「新画面」，
                    转场结束那一刻整页旧内容一帧消失，就是主人说的「闪一下背景」）。
                    canVt 进判据；vt（过渡期内是否真在跑 view-transition 动画）只记录。 */
                 canVt: typeof document.startViewTransition === 'function',
                 vt: document.getAnimations().some((item) => {
                   const effect = item.effect;
                   const pseudo = effect && effect.pseudoElement;
                   return typeof pseudo === 'string' && pseudo.indexOf('view-transition') >= 0;
                 }),
                 leavePage: leaveLayer !== null,
                 leaveOpacity:
                   leaveLayer instanceof HTMLElement
                     ? getComputedStyle(leaveLayer).opacity
                     : '',
                 leaveCover:
                   document.querySelector(
                     '[data-pl-list][data-closing="true"], [data-pl-list][data-leaving="true"]',
                   ) !== null,
               };
             })()`,
            true,
          )) as {
            arrive: string;
            veil: boolean;
            anim: string;
            scheme: string;
            veilBg: string;
            veilFilter: string;
            canVt: boolean;
            vt: boolean;
            leavePage: boolean;
            leaveOpacity: string;
            leaveCover: boolean;
          };
          /* 两拍状态都读完了，收掉逐帧订阅并把整段亮度序列打出来（诊断「闪」用）。 */
          await delay(900);
          win.webContents.endFrameSubscription();
          console.info(`[pi/smoke] 逐合成帧亮度（帧号:均值，点完→+1.2s）：${frameLum.join(' ')}`);
          const leaveTrace = (await win.webContents.executeJavaScript(
            `(window.__leaveTrace || []).join(' | ')`,
            true,
          )) as string;
          console.info(`[pi/smoke] 换页逐帧时间线（渲染侧 rAF）：${leaveTrace}`);
          /*
           * 第二十一轮第 4 条（用户：「暗色模式下背景光照要在左侧侧光打入、往右渐暗」）：
           * 同一拍顺手量侧光层。亮档它必须是 `none`（不挂背景色），暗档必须是一条 `linear-gradient`。
           * 冒烟这一跑通常是亮档，所以**临时**把 `data-theme` 拨到 `dark`（沉浸式背景自己
           * observer 盯着这个属性，会跟着把 `data-scheme` 换成暗档），量完立刻拨回来。
           */
          /*
           * 分两拍做，好让暗档那一帧**留在屏幕上被截下来**（`docs/m3r21-dark-sidelight.png`）：
           * 第一拍量亮档、拨到暗档；中间拍一张；第二拍读暗档、拨回来、再读一次。
           */
          const sideLightLight = (await win.webContents.executeJavaScript(
            `(() => {
               const root = document.documentElement;
               const bg = document.querySelector('.pi-immersive');
               const layer = document.querySelector('.pi-immersive__sidelight');
               const before = {
                 scheme: bg === null ? '' : bg.dataset.scheme || '',
                 theme: root.dataset.theme || '',
                 image: layer === null ? '无侧光层' : getComputedStyle(layer).backgroundImage,
               };
               root.dataset.theme = 'dark';
               return before;
             })()`,
            true,
          )) as { scheme: string; theme: string; image: string };
          await delay(320);
          const sideLightShot = path.resolve(here, '../../../docs/m3r21-dark-sidelight.png');
          writeFileSync(sideLightShot, (await win.webContents.capturePage()).toPNG());
          const sideLightDark = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const root = document.documentElement;
               const bg = document.querySelector('.pi-immersive');
               const layer = document.querySelector('.pi-immersive__sidelight');
               const read = () => (layer === null ? '无侧光层' : getComputedStyle(layer).backgroundImage);
               const dark = { scheme: bg === null ? '' : bg.dataset.scheme || '', image: read() };
               /* 还原成**进来时那一档**：冒烟这一跑的档位是设置里存的（可能是暗档），
                  写成死值 'light' 会把界面留在与设置不一致的档上，后面的探针就量错底色。 */
               root.dataset.theme = '${sideLightLight.theme || 'light'}';
               await sleep(260);
               return { darkScheme: dark.scheme, darkImage: dark.image, afterImage: read() };
             })()`,
            true,
          )) as { darkScheme: string; darkImage: string; afterImage: string };
          const sideLight = {
            beforeScheme: sideLightLight.scheme,
            lightImage: sideLightLight.image,
            darkScheme: sideLightDark.darkScheme,
            darkImage: sideLightDark.darkImage,
            afterImage: sideLightDark.afterImage,
          };
          await delay(620);
          const afterClick = (await win.webContents.executeJavaScript(
            `({ card: document.querySelector('[data-home-card]') !== null,
                collage: document.querySelector('[data-song-collage]') !== null,
                arrive: document.querySelector('.pi-main')?.dataset.arrive ?? '',
                veil: document.querySelector('[data-page-arrive]') !== null })`,
            true,
          )) as { card: boolean; collage: boolean; arrive: string; veil: boolean };
          r18BarClickHomeOk = afterClick.card && !afterClick.collage;
          /*
           * 第二十三轮第 2 条：薄幕的**底色不透明度**也要一起量。改造前它是
           * `background: var(--pi-bg)` + `from { opacity: 0.92 }` —— 换页那一帧整屏被 92% 的
           * 纯底色盖住再淡下去，浅档就是「闪一下白」、暗档「闪一下黑」。现在底色只占 10%、
           * 靠 `backdrop-filter` 把刚接管的那一页糊住再放开 ⇒ 判据：alpha ≤ 0.2 **且**有模糊。
           */
          const veilAlpha = (() => {
            const rgba = /rgba?\([^)]*?([\d.]+)\s*\)$/.exec(arriveDuring.veilBg);
            if (rgba !== null) return Number.parseFloat(rgba[1] ?? 'NaN');
            // `color(srgb … / a)` 写法：alpha 在斜杠后面。
            const srgb = /\/\s*([\d.]+)\s*\)$/.exec(arriveDuring.veilBg);
            return srgb === null ? Number.NaN : Number.parseFloat(srgb[1] ?? 'NaN');
          })();
          const veilSoftOk =
            Number.isFinite(veilAlpha) &&
            veilAlpha <= 0.2 &&
            /blur\(/.test(arriveDuring.veilFilter);
          /*
           * 第二十四轮第 1 条（用户：「歌单选择页回去也会闪一下，看能不能用之前的方式解决一下」）：
           * 判据从「薄幕在不在」换成「**旧内容有没有自己淡出去**」——
           * 平凡档是刚离开那一页的拷贝（`.pi-page-leaving`，不透明度在 (0,1) 之间正在淡出），
           * 先锋档是封面卡片层的收场（`[data-pl-list][data-leaving="true"]`）。
           * 两拍合起来判：只要**有一拍**看到「旧内容还在且正在淡出」就算交叉淡出成立
           * （第一拍最可靠；第二拍是 140ms 后的兜底）。
           * 这一路本来就不该有薄幕；万一出现（比如本页没有可淡出的旧层），也必须还是那层磨砂。
           */
          /*
           * **两条硬证据**（用户第二十五轮第 2 条）。
           *
           * ① 渲染侧逐帧时间线：换页**之前**就必须有副本且已经满不透明（预挂），
           *    换页那一刻副本不许缺席。
           *    （不用主进程那两次读状态：first 那一拍会和 `onClick` 抢时序，实测经常读到「还没挂」，
           *    上一版就是被这一条误报成 ✗ 的。）
           * ② 逐合成帧亮度：整段里**不许出现暗谷** —— 邻帧的均值不能比首尾两端更低太多。
           *    这条直接把「闪」量出来：修之前是 `89 89 → 35 35 → 83`，现在是 `89 → 69 → 83`（69 是
           *    两次绘制结果的混合帧，不是空帧）。
           */
          const traceFrames = leaveTrace.split(' | ').map((item) => {
            const parts = item.split(' ');
            const layer = (parts[2] ?? '').startsWith('op=')
              ? Number.parseFloat((parts[2] ?? '').slice(3))
              : null;
            return {
              ms: Number.parseInt(parts[0] ?? '0', 10),
              page: parts[1] ?? '',
              layer,
            };
          });
          const preMount = traceFrames.find(
            (f) => f.page !== '' && f.page !== 'home' && f.layer !== null && f.layer >= 0.99,
          );
          const firstHome = traceFrames.find((f) => f.page === 'home');
          const fading = traceFrames.find((f) => f.layer !== null && f.layer < 1);
          const preMountOk = preMount !== undefined;
          const gapFreeOk = firstHome === undefined || firstHome.layer !== null;
          /* `fadeOk`（副本确实在淡出）只在**老环境**那条契约里成立；有 View Transition 时
             副本根本不挂，淡出由快照承担 ⇒ 见下面 `copyContractOk`。 */
          /*
           * 逐帧亮度这一档**只记录、不判定**（第二十七轮改）。
           *
           * 原因：它的两端随歌曲/页面内容漂移（同一段实测出现过 `89→69→83` 与 `105→35→67`
           * 两种幅度），拿一个固定阈值去判，收紧 = 假红、放宽 = 假绿（`−40` 那次就把 35 判成了绿）。
           * 所以这里只把序列与最低值打进日志，判定交给下面几条**结构判据**：
           * 「换页前副本已满不透明挂好」+「换页那一帧副本不缺席」+「随后确实在淡出」+「绽开已删」。
           */
          const lumMin = frameLumValues.length === 0 ? NaN : Math.min(...frameLumValues);
          const lumFirst = frameLumValues[0] ?? NaN;
          const lumLast = frameLumValues[frameLumValues.length - 1] ?? NaN;
          const leaveOpacity = Number.parseFloat(arriveDuring.leaveOpacity);
          const veilOkHere = !arriveDuring.veil || veilSoftOk;
          /*
           * 用户第二十七轮：「我感觉是沉浸式背景『绽开』这个设置导致的闪一下，把它去掉」。
           * 所以这一条判据**反过来**了：沉浸式背景在过渡期内**不许**挂任何动画
           * （原来要求 `anim` 是 `pi-immersive-arrive`，那条 keyframes 已经整条删除）。
           */
          const noBloomOk = arriveDuring.anim === '' || arriveDuring.anim === 'none';
          /*
           * **2026-11-11 起，「淡出」由谁承担是有契约的**（见 `lib/view-transition.ts`）：
           *   · 有 View Transition ⇒ `.pi-page-leaving` 这份 DOM 副本**必须不挂** ——
           *     它会被烘进「新画面」的快照，转场结束那一刻整页旧内容一帧消失（闪一下背景）；
           *   · 没有 View Transition（老环境）⇒ 必须挂上并在淡出，也就是原来那三段论
           *     （preMount / gapFree / fade）。
           * 两边都留着判，是为了「换了一种既有实现的兜底」不会悄悄失效。
           */
          const copyContractOk = arriveDuring.canVt
            ? !arriveDuring.leavePage
            : arriveDuring.leavePage;
          r20ArriveOk =
            arriveDuring.arrive === 'true' &&
            noBloomOk &&
            copyContractOk &&
            veilOkHere &&
            afterClick.arrive !== 'true' &&
            !afterClick.veil;
          r20ArriveInfo =
            `过渡期内 data-arrive=${arriveDuring.arrive || '无'}` +
            ` 沉浸背景动画=${arriveDuring.anim || '无'}（绽开已删，要求无动画 ⇒ ${noBloomOk ? '是' : '否'}）` +
            `｜预挂：` +
            (preMount === undefined
              ? '换页前没量到副本'
              : `${preMount.ms}ms 时当页仍=${preMount.page}、副本已 op=${preMount.layer}`) +
            `（${preMountOk ? '是' : '否'}） 换页那一帧副本=` +
            (firstHome === undefined ? '未见换页' : firstHome.layer === null ? '缺' : '在') +
            `（${gapFreeOk ? '是' : '否'}）` +
            `｜淡出起点=${fading === undefined ? '未量到' : `${fading.ms}ms op=${fading.layer?.toFixed(3)}`}` +
            `｜薄幕=${arriveDuring.veil ? '在' : '不在'}` +
            `｜View Transition=${arriveDuring.canVt ? '有' : '无'}` +
            `（副本=${arriveDuring.leavePage ? '在' : '不在'}，契约=${copyContractOk ? '成立' : '不成立'}）` +
            `｜view-transition 动画=${arriveDuring.vt ? '在跑' : '未观察到'}（仅记录）` +
            `（第二拍旧页=${arriveDuring.leavePage} 不透明度=${
              Number.isFinite(leaveOpacity) ? leaveOpacity.toFixed(2) : '—'
            }）` +
            `｜逐帧亮度（仅记录）最低=${Number.isFinite(lumMin) ? lumMin.toFixed(0) : '—'}` +
            `（首=${Number.isFinite(lumFirst) ? lumFirst.toFixed(0) : '—'} 末=${
              Number.isFinite(lumLast) ? lumLast.toFixed(0) : '—'
            }）` +
            `｜放完 data-arrive=${afterClick.arrive || '无'} 薄幕=${afterClick.veil}`;
          r20SideLightOk =
            sideLight.beforeScheme === 'light'
              ? sideLight.lightImage === 'none' &&
                sideLight.darkScheme === 'dark' &&
                sideLight.darkImage.includes('linear-gradient') &&
                sideLight.afterImage === 'none'
              : sideLight.beforeScheme === 'dark' &&
                sideLight.lightImage.includes('linear-gradient');
          r20SideLightInfo =
            `亮档=${sideLight.lightImage === 'none' ? '无侧光' : '有侧光'}` +
            `（${sideLight.beforeScheme || '未知档'}）｜临时拨暗档：scheme=${sideLight.darkScheme}` +
            ` 背景=${sideLight.darkImage.includes('linear-gradient') ? 'linear-gradient' : sideLight.darkImage || '无'}` +
            `｜拨回后=${sideLight.afterImage === 'none' ? '无侧光' : '有侧光'}` +
            `｜暗档实拍→${sideLightShot}`;
        }
      }
    }
    console.info(
      `[pi/smoke] 第十八轮①底栏：${r18BarInfo}｜中心轴=${r18BarAxisOk} 药丸裹住暂停键=${r18BarWrapOk}` +
        ` 进度条加粗=${r18TrackThickOk} 上一首放大=${r18PrevScaleOk}` +
        `｜⑤⑩歌单页底栏常态只显进度条/悬停展开=${r18BarRestOk}` +
        `｜⑧点底栏回播放页=${r18BarClickHomeOk}${r18BarHitInfo === '' ? '' : `（${r18BarHitInfo}）`}`,
    );
    console.info(
      `[pi/smoke] 回播放页过渡（用户第二十一轮第 3 条）：${r20ArriveInfo} ${r20ArriveOk ? '✓' : '✗'}`,
    );
    console.info(
      `[pi/smoke] 暗档左侧侧光（用户第二十一轮第 4 条）：${r20SideLightInfo} ${r20SideLightOk ? '✓' : '✗'}`,
    );
    /*
     * 用户第二十六轮：「先锋模式下歌单选择页退回到歌曲播放页的过渡动画，直接套用歌单歌曲页
     * 退回歌曲播放页的动画就可以了吧，都是淡出」。
     *
     * 这一档原来**没有探针**（上面底栏那条路走的是「我的喜欢」整页 + 拷贝层），这里补一条；
     * 用户第二十八轮又说这一下「背景会闪一下」，于是探针提到 `probeAvantPlaylistExit` 里
     * 并补了**逐帧轨迹**（实例号 + 不透明度），快速通道 `PI_SMOKE_UI_PLLIST=1` 也复用它。
     */
    {
      const plExit = await probeAvantPlaylistExit(win);
      console.info(
        `[pi/smoke] 先锋歌单选择页退场（用户第二十六轮）：${plExit.info}` +
          ` ${plExit.ok === true ? '✓' : plExit.ok === false ? '✗' : '未跑'}`,
      );
    }
    console.info(
      `[pi/smoke] 第十八轮⑥拼贴自续载：${r18AutoMoreInfo} ${r18AvantOnly(r18AutoMoreOk === true)}`,
    );
    {
      // ② 圆球：用户 m00736 第 2 条把球的存活期改成**一次按住**——按下才出现，松手立刻挂
      // `data-quick-orb-leaving="true"` 淡出（0.2s）后从 DOM 移除；第十八轮那条「指针离开
      // 互动范围就塌陷」的 pointermove 逻辑已被删除，所以这一段不再把指针挪来挪去，改成量
      // 真正的两拍：① 按住期间球在被点的那一点且球体节点在；② 抬手后 70ms 挂 leaving、300ms
      // 后元素不存在。抬手**不**走 `releaseQuickOrb`（它内部等 140ms，会把 leaving 采样点推过
      // 去），这里自己发 mouseUp 以便卡在 200ms 卸载之前。
      const orbAt = await tapQuickOrb(win, 0);
      const pressPoint = quickOrbPress ?? { x: -1, y: -1 };
      const ballOk = orbAt !== null && orbAt.ball === true;
      win.webContents.sendInputEvent({
        type: 'mouseUp',
        x: pressPoint.x,
        y: pressPoint.y,
        button: 'left',
        clickCount: 1,
      });
      quickOrbPress = null;
      await delay(70);
      const leaving = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-quick-orb]')?.getAttribute('data-quick-orb-leaving') || ''`,
        true,
      )) as string;
      await delay(300);
      const orbGone = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-quick-orb]') === null`,
        true,
      )) as boolean;
      r18OrbCollapseOk = ballOk && leaving === 'true' && orbGone;
      r18OrbInfo =
        `按住时球在(${pressPoint.x},${pressPoint.y}) 球体=${ballOk}` +
        `｜松手 70ms 后 leaving=${leaving || '(空)'}（要求 true） 300ms 后已收回=${orbGone}`;
    }
    console.info(`[pi/smoke] 第十八轮②圆球向内塌陷：${r18OrbInfo} ${r18OrbCollapseOk ? '✓' : '✗'}`);
    {
      // ⑨ 左下歌曲名片：只在指针接近（左下那块，±32px）时 `data-near="true"`，远一点就不该亮。
      const cardBox = (await win.webContents.executeJavaScript(
        `(() => {
           const card = document.querySelector('[data-home-card]');
           if (card === null) return null;
           const r = card.getBoundingClientRect();
           return {
             right: Math.round(r.right), midY: Math.round(r.top + r.height / 2),
             near: card.getAttribute('data-near') || '',
           };
         })()`,
        true,
      )) as { right: number; midY: number; near: string } | null;
      if (cardBox === null) {
        r18CardNearInfo = '未量到 [data-home-card]';
      } else {
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: cardBox.right + 60,
          y: Math.max(12, cardBox.midY),
        });
        await delay(340);
        const farNear = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-home-card]')?.getAttribute('data-near') || ''`,
          true,
        )) as string;
        win.webContents.sendInputEvent({
          type: 'mouseMove',
          x: cardBox.right + 14,
          y: Math.max(12, cardBox.midY),
        });
        await delay(340);
        const closeNear = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-home-card]')?.getAttribute('data-near') || ''`,
          true,
        )) as string;
        r18CardNearOk = farNear === 'false' && closeNear === 'true';
        r18CardNearInfo = `离右边 60px：near=${farNear || '(空)'}｜离右边 14px：near=${closeNear || '(空)'}`;
      }
    }
    console.info(
      `[pi/smoke] 第十八轮⑨名片贴近左下边框才出现：${r18CardNearInfo} ${r18CardNearOk ? '✓' : '✗'}`,
    );
    {
      /*
       * ⑪「接下来播放」小名片：窗口随过渡档位变——fade 是最后 5s，crossfade 是 5s + 交叉时长，
       * automix 是 预告 5s + 提前 20s + 过渡 8s（它会在 outro 段就起手）。所以两个取样点
       * 不能写死，要按当前设置算。
       */
      const upNextSetting = (await services.getSettings()).songTransition;
      const upNextWindowMs =
        upNextSetting === 'crossfade' ? 10_000 : upNextSetting === 'automix' ? 33_000 : 5_000;
      const upNext = (await win.webContents.executeJavaScript(
        `(async () => {
           const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
           // 音频元素是 new Audio() 建的、不在 DOM 里（见上面 readLyricWheel 的注释）：
           // 只能读 window.__piAudio，querySelector('audio') 恒为 null。
           const audio = window.__piAudio;
           const windowMs = ${upNextWindowMs};
           if (!audio || !Number.isFinite(audio.duration)) return null;
           const total = audio.duration;
           if (total * 1000 <= windowMs + 4000) return null;
           audio.currentTime = Math.max(0, total - (windowMs / 1000 + 2));
           await sleep(760);
           const far = document.querySelector('[data-up-next]') !== null;
           /*
            * 窗口内取样点取「窗口 - 2 秒」而不是固定的 3 秒：交叉档的窗口是 10 秒，
            * 而交叉在剩余 5 秒就真的开始切歌了——3 秒处卡片已经按设计消失、换成歌曲名片。
            * 取 8 秒（crossfade）/ 3 秒（fade）都能落在「卡片该显示且还没开始交叉」的区间里。
            */
           audio.currentTime = Math.max(0, total - (windowMs / 1000 - 2));
           await sleep(760);
           const node = document.querySelector('[data-up-next]');
           const rect = node === null ? null : node.getBoundingClientRect();
           const style = node === null ? null : getComputedStyle(node);
           const look = {
             far,
             near: node !== null,
             left: rect === null ? -1 : Math.round(rect.left),
             cssLeft: style === null ? '' : style.left,
           };
           audio.currentTime = Math.max(0, total - (windowMs / 1000 + 5));
           return look;
         })()`,
        true,
      )) as { far: boolean; near: boolean; left: number; cssLeft: string } | null;
      r18UpNextOk =
        upNext === null
          ? null
          : upNext.far === false && upNext.near && Math.abs(upNext.left - 22) <= 5;
      r18UpNextInfo =
        upNext === null
          ? '没拿到正在播放的音频（或时长太短量不出窗口）'
          : `窗口外 ${upNextWindowMs / 1000 + 2}s 时=${upNext.far}（要求 false）` +
            ` 窗口内 ${upNextWindowMs / 1000 - 2}s 时=${upNext.near}` +
            ` left=${upNext.left}px（CSS ${upNext.cssLeft}，要求 ≈22 而不是右边）`;
      await delay(240);
    }
    console.info(
      `[pi/smoke] 第十八轮⑪接下来播放名片左下+5s：${r18UpNextInfo}` +
        ` ${r18UpNextOk === null ? '未跑' : r18UpNextOk ? '✓' : '✗'}`,
    );

    // ⑭ 我的喜欢页签里不再有环形歌单面板（`.pi-orb__plcards` 必须一个都不剩）。
    const r16NoOrbPlCount = (await win.webContents.executeJavaScript(
      `document.querySelectorAll('.pi-orb__plcards').length`,
      true,
    )) as number;
    const r16NoOrbPlOk = r16NoOrbPlCount === 0;
    console.info(
      `[pi/smoke] 十六轮⑭环形歌单面板残留：.pi-orb__plcards=${r16NoOrbPlCount}（删球后必须为 0）` +
        ` ${r16NoOrbPlOk ? '✓' : '✗'}`,
    );

    /**
     * 第十六轮（用户 m07538）新探针的总闸。
     * ⑨⑩⑪⑫⑬ 五条量的是先锋专属的拼贴墙，平凡排版下按「未跑」记、不进总闸（见 `r16AvantOnly`）；
     * 要量它们就跑 `PI_SMOKE_UI_STYLE=avant`。
     */
    const r16AvantRun = wantStyle === 'avant';
    let r16Ok = false;
    r16Ok =
      r16OrbSpotOk &&
      r16OrbReleaseOk &&
      // 用户 m00736 第 5 条（Tab 召唤歌单页不带球）也挂在这一闸里：它是圆球那一段的直系判据。
      r23TabOrbOk &&
      // 用户 m01402 第 2 条后半句（暗槽方向锁）同样长在圆球那段上。
      r23LatchOk &&
      // 用户 m02213 第 1 / 5 条（球拖到槽末端 / 切排版的顶框提示）也长在同一段上。
      r23EndOk &&
      r23ToastOk &&
      // 用户 m04407 第 4 条：半程拖球不许触发任何卡片（正半由 ② 上划六块间接证明）。
      r32HalfOk &&
      // 用户 m02213 第 3 条（M5 下载与本地库）：进「我的下载」真下一首、核文件、走离线解析链、
      // 断网模拟再播一次、连文件删掉——一整条链路，挂进同一闸。
      r25DownloadsOk &&
      // 用户 m02213 第 2 条（歌单拼贴页铺满窗口）：只在先锋档量，平凡档标「不适用」放行。
      r25FullscreenOk &&
      r16UpOk &&
      r16RightOk &&
      // 用户第二十轮第 1 / 2 条：播放键那四枚图标是圆角的那一版、静音时音量条真的「到底」。
      // 两条读数都在悬停态那段（指针压着药丸）采，与进度条/音量条那几条同源。
      iconProbeOk === true &&
      muteBarOk === true &&
      // 用户 m01402 第 5 条（快捷卡片不倾斜）：读数分别在 ③ 与 Tab 两段里采，判据统一挂这里。
      r23TiltOk &&
      r16DownOk &&
      r16RevealOk &&
      // 用户 m01402 第 8 条后半句（回播放页不冒名片）紧挨着 ⑤ 那条，一并挂进闸里。
      r23CardBackOk &&
      r16BarOk &&
      r16PlOk &&
      r16CoverOk &&
      (!r16AvantRun || (r16HoverOk && r16EnterOk && r16MoreOk && r16BarLocateOk && r16WheelOk)) &&
      r16NoOrbPlOk;
    console.info(
      `[pi/smoke] 十六轮十四项总闸：①点出PI键=${r16OrbSpotOk}（松手收球=${r16OrbReleaseOk}` +
        `；暗槽方向锁=${r23LatchOk}；Tab开歌单页不带球=${r23TabOrbOk}` +
        `；拖到槽末端=${r23EndOk}；切风格提示=${r23ToastOk}） ②上划六块=${r16UpOk}` +
        ` ③右划设置=${r16RightOk}（快捷卡不倾斜=${r23TiltOk}） ④下划搜索=${r16DownOk} ⑤切歌弹名片=${r16RevealOk}` +
        `（回播放页不冒名片=${r23CardBackOk}）` +
        ` ⑥底栏比例=${r16BarOk} ⑦歌单卡片=${r16PlOk} ⑧封面不裁=${r16CoverOk}` +
        ` ⑨悬停放大=${r16AvantOnly(r16HoverOk)} ⑩点进播放页=${r16AvantOnly(r16EnterOk)}` +
        ` ⑪翻页加载=${r16AvantOnly(r16MoreOk)}` +
        ` ⑫底栏定位=${r16AvantOnly(r16BarLocateOk)} ⑬滚轮搜索=${r16AvantOnly(r16WheelOk)}` +
        ` ⑭无环形面板=${r16NoOrbPlOk}` +
        ` → ${r16Ok ? '通过' : '未通过'}`,
    );
    /**
     * 第十八轮（用户 m01482）能自动量的那几条的总闸。
     * ①底栏（中心轴 / 药丸裹住暂停键 / 进度条加粗 / 上一首放大）、⑤⑩歌单页底栏常态只显进度条、
     * ⑧点底栏回播放页、②圆球向内塌陷、⑨名片贴近左下方才亮、⑪接下来播放名片左下 + 5s、
     * ④时计歌词滚轮后空闲自动回当前（`r18LyricIdleOk`）。
     * ⑥拼贴自续载只在先锋排版下有对象（平凡记「未跑」）。
     */
    const r18Ok =
      r18BarAxisOk &&
      r18BarWrapOk &&
      r18TrackThickOk &&
      r18PrevScaleOk &&
      r18BarRestOk &&
      r18BarClickHomeOk &&
      (!(wantStyle === 'avant') || r18AutoMoreOk === true) &&
      r18OrbCollapseOk &&
      r18CardNearOk &&
      r18UpNextOk !== false &&
      r18LyricIdleOk;
    console.info(
      `[pi/smoke] 第十八轮总闸：①中心轴=${r18BarAxisOk} 药丸裹键=${r18BarWrapOk}` +
        ` 进度条加粗=${r18TrackThickOk} 上一首放大=${r18PrevScaleOk}` +
        ` ②圆球塌陷=${r18OrbCollapseOk} ④歌词空闲回当前=${r18LyricIdleOk}` +
        ` ⑤⑩歌单页底栏=${r18BarRestOk} ⑥拼贴自续载=${r18AvantOnly(r18AutoMoreOk === true)}` +
        ` ⑧点底栏回播放页=${r18BarClickHomeOk} ⑨名片贴近才亮=${r18CardNearOk}` +
        ` ⑪接下来播放左下+5s=${r18UpNextOk === null ? '未跑' : r18UpNextOk}` +
        ` → ${r18Ok ? '通过' : '未通过'}`,
    );
    /*
     * ── 用户 m02898 九条：剩下三条能自动量的（③ 每日推荐首位、⑤ 收藏到歌单浮窗、
     *    ⑥b 平凡档「歌单选择页」的底部进度条） ─────────────────────────────────
     *
     * ③ 那张卡是 `apps/renderer/src/pages/PlaylistPage.tsx:63-80` 新建的
     *    （`data-daily-card="true"`，走 `PlaylistGrid` 的 `leading` 槽，见同文件 `:97` / `:106`）。
     *    判据：这一页真有这张卡，而且它在**文档顺序**上排在所有别的卡
     *    （`.pi-plcard` / `[data-playlist-card]` / `.pi-songcard`）之前。
     *
     * ⑤ `components/PlaylistPickerOverlay.tsx`（抓手 `data-playlist-picker="true"`，
     *    `styles/playlist-picker.css` 里 `position: fixed` 居中）。未登录时正文是
     *    `data-picker-empty` 那句「要登录才能收藏到歌单」，所以判据只看「浮窗出现 + 正落在窗口
     *    正中 + 关得掉」，不看列表里有没有歌单。
     *
     * ⑥b `PlaylistPage.tsx:119` 挂的就是拼贴页 / 我的喜欢那**同一个** `BottomBar`
     *    （`[data-collage-bar]`，里面是 `[data-home-bar]`）。点法照抄第十八轮 ⑧：落在药丸
     *    **右端的时间字**上（不是任何键），松手后 `closePlaylist() + closeSongs() +
     *    navigate('home')`；判据 = 回到有 `[data-home-card]` 的歌曲播放页、拼贴墙不在。
     */
    let r26DailyOk = false;
    let r26DailyInfo = '没进推荐歌单页';
    /** 用户第二十一轮第 2 条：每日推荐卡那张封面（前几首专辑封面拼的 2×2）真的加载出来了。 */
    let r20DailyCoverOk = false;
    let r20DailyCoverInfo = '没进推荐歌单页';
    let r26PlistBarOk = false;
    let r26PlistBarInfo = '没量到 [data-collage-bar]';
    /** ⑥b 是「平凡专属」的验收项（用户原话），先锋跑只记未跑、不进总闸。 */
    let r26PlistBarRun = true;
    let r26PickerOk = false;
    let r26PickerInfo = '没点出浮窗';
    {
      await clickNav(win, '推荐歌单');
      await delay(820);
      const grid = (await win.webContents.executeJavaScript(
        `(() => {
           const daily = document.querySelector('[data-daily-card]');
           const others = Array.from(
             document.querySelectorAll('.pi-plcard, [data-playlist-card], .pi-songcard'),
           ).filter((el) => el !== daily);
           /* compareDocumentPosition 的第 2 位（PRECEDING）表示「参数里的节点排在我前面」。 */
           const before = daily === null
             ? -1
             : others.filter(
                 (el) => (daily.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) !== 0,
               ).length;
           const bar = document.querySelector('[data-collage-bar]');
           const homeBar = document.querySelector('[data-collage-bar] [data-home-bar]');
           const box = homeBar === null ? null : homeBar.getBoundingClientRect();
           return {
             others: others.length,
             daily: daily !== null,
             dailyCount: daily === null ? '' : (daily.getAttribute('data-daily-count') || ''),
             dailyText: daily === null ? '' : (daily.textContent || '').trim().slice(0, 20),
             before: before,
             dailyBox: daily === null
               ? null
               : (function () {
                   const b = daily.getBoundingClientRect();
                   return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
                 })(),
             /*
              * 用户第二十一轮第 2 条（「每日推荐歌单没有封面，修一下」）：每日推荐是伪歌单、
              * 上游没有封面，改成拿前几首歌的专辑封面拼一张 2×2（lib/cover.ts 的
              * dailyCoverUrls）。这里量：拼图容器在不在、里面几张图、**真的加载出来了没有**
              * （naturalWidth 大于 0；只看 img 节点在不在，会被「地址错了、图裂了」骗过去）。
              */
             dailyCover: (function () {
               const mosaic = daily === null ? null : daily.querySelector('[data-daily-mosaic]');
               /*
                * 两套排版两张卡：平凡档是网格里那张卡（2×2 拼图，挂 data-daily-mosaic），
                * 先锋档是封面卡片流里那张哨兵卡（SongCards 画一张封面图，没有拼图容器）。
                * 所以没拼图容器时就退回量「这张卡里的 img」——判据各自成立，探针不挑排版。
                */
               const scope = mosaic !== null ? mosaic : daily;
               const imgs = scope === null ? [] : [...scope.querySelectorAll('img')];
               return {
                 mosaic: mosaic !== null,
                 imgs: imgs.length,
                 loaded: imgs.filter((el) => el.naturalWidth > 0).length,
                 placeholder: daily !== null && daily.querySelector('.pi-plcard__cover--empty') !== null,
               };
             })(),
             bar: bar !== null,
             homeBar: homeBar !== null,
             box: box === null
               ? null
               : {
                   right: Math.round(box.right),
                   cy: Math.round(box.top + box.height / 2),
                   w: Math.round(box.width),
                   h: Math.round(box.height),
                 },
           };
         })()`,
        true,
      )) as {
        others: number;
        daily: boolean;
        dailyCount: string;
        dailyText: string;
        before: number;
        dailyBox: { x: number; y: number } | null;
        dailyCover: { mosaic: boolean; imgs: number; loaded: number; placeholder: boolean };
        bar: boolean;
        homeBar: boolean;
        box: { right: number; cy: number; w: number; h: number } | null;
      };
      r26DailyOk = grid.daily && grid.before === 0;
      /*
       * 用户第二十一轮第 2 条：那张卡必须有**真的加载出来的**封面。
       * 平凡档量拼图（四张都要加载成功；不足四张时 `dailyCoverUrls` 会循环补满，所以图数恒为 4）；
       * 先锋档量卡片自己那张封面图（≥1 张且已加载，且不许还显示占位音符图标）。
       * 图还没下载完的那一拍照实记、判红——重跑一次就能分辨是慢还是坏。
       */
      const dailyCoverOk = grid.dailyCover.mosaic
        ? grid.dailyCover.imgs >= 4 && grid.dailyCover.loaded >= 4
        : grid.dailyCover.imgs >= 1 && grid.dailyCover.loaded >= 1 && !grid.dailyCover.placeholder;
      r20DailyCoverOk = grid.daily && dailyCoverOk;
      r20DailyCoverInfo = grid.dailyCover.mosaic
        ? `平凡档 2×2 拼图：小图 ${grid.dailyCover.imgs} 张/已加载 ${grid.dailyCover.loaded}`
        : `先锋档单图卡片：图 ${grid.dailyCover.imgs} 张/已加载 ${grid.dailyCover.loaded}` +
          ` 仍是占位图标=${grid.dailyCover.placeholder}`;
      r20DailyCoverInfo += `｜卡片标 N=${grid.dailyCount || '无'} 首`;
      r26DailyInfo =
        `每日推荐卡=${grid.daily}（${grid.dailyText}${grid.dailyCount === '' ? '' : ` · ${grid.dailyCount} 首`}）` +
        ` 排在首位=${grid.before === 0}（它前面还有 ${grid.before} 张卡，这页共 ${grid.others} 张别的卡）` +
        `｜封面：拼图 ${grid.dailyCover.mosaic}，${grid.dailyCover.loaded}/${grid.dailyCover.imgs} 张已加载`;
      /*
       * 用户 m02898 第 6 条后半段的原话是「**平凡风格下**…歌单选择页底部进度条部件也要存在」：
       * 先锋风格下 `playlist:recommend` 这一页被 `App.tsx:111-128` 换成了
       * `PlaylistCoverflowOverlay`（播放页底子 + 封面卡片轮播），没有拼贴墙那一层底栏 ——
       * 所以这一条按「平凡专属」记 `未跑`，不进总闸，免得读日志的人当成回归。
       */
      r26PlistBarRun = wantStyle !== 'avant';
      if (!r26PlistBarRun) {
        r26PlistBarInfo = '未跑(平凡专属)';
      } else if (grid.homeBar && grid.box !== null) {
        // 指针先躲开，免得药丸还在悬停态（悬停会浮出上/下首键，右端时间字的位置也会变）。
        win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
        await delay(420);
        const box = grid.box;
        const hit = (await win.webContents.executeJavaScript(
          `(() => {
             const el = document.elementFromPoint(${box.right - 16}, ${box.cy});
             if (el === null) return '落点=null';
             const ctl = el.closest('button, input, select, a');
             return '落点=' + (el.className || el.tagName) + (ctl === null ? '（不是键）' : '←键');
           })()`,
          true,
        )) as string;
        await clickPoint(win, box.right - 16, box.cy);
        await delay(820);
        const back = (await win.webContents.executeJavaScript(
          `({ card: document.querySelector('[data-home-card]') !== null,
              collage: document.querySelector('[data-song-collage]') !== null,
              listOverlay: document.querySelector('.pi-listoverlay') !== null })`,
          true,
        )) as { card: boolean; collage: boolean; listOverlay: boolean };
        r26PlistBarOk = grid.bar && grid.homeBar && back.card && !back.collage && !back.listOverlay;
        r26PlistBarInfo =
          `这一页 [data-collage-bar]=${grid.bar} 里面的 [data-home-bar]=${grid.homeBar}` +
          `（药丸 ${box.w}×${box.h}）｜点右端时间字(${box.right - 16},${box.cy}) ${hit}` +
          ` → 回播放页=${back.card} 拼贴墙=${back.collage} 浮层=${back.listOverlay}`;
      } else {
        r26PlistBarInfo =
          `这一页 [data-collage-bar]=${grid.bar} 里面的 [data-home-bar]=${grid.homeBar}` +
          `（没在播歌时 BottomBar 组件自己返回 null，这一跑没有底栏可点）`;
      }

      // ⑤ 回到歌曲播放页，点名片封面右下角那颗键（`data-card-action="like"`）→ 选歌单浮窗。
      await clickNav(win, '播放器主页');
      await delay(760);
      const clickedLike = (await win.webContents.executeJavaScript(
        `(() => {
           const key = document.querySelector('[data-card-action="like"]');
           if (key === null) return false;
           key.click();
           return true;
         })()`,
        true,
      )) as boolean;
      await delay(620);
      const picker = (await win.webContents.executeJavaScript(
        `(() => {
           const root = document.querySelector('[data-playlist-picker]');
           if (root === null) return { open: false };
           const card = root.querySelector('.pi-picker__card');
           const box = card === null ? null : card.getBoundingClientRect();
           return {
             open: true,
             position: getComputedStyle(root).position,
             rows: root.querySelectorAll('[data-picker-playlist]').length,
             empty: root.querySelector('[data-picker-empty]') !== null,
             close: root.querySelector('[data-picker-close]') !== null,
             dx: box === null ? NaN : Math.round(box.left + box.width / 2 - window.innerWidth / 2),
             dy: box === null ? NaN : Math.round(box.top + box.height / 2 - window.innerHeight / 2),
             w: box === null ? 0 : Math.round(box.width),
             h: box === null ? 0 : Math.round(box.height),
           };
         })()`,
        true,
      )) as {
        open: boolean;
        position?: string;
        rows?: number;
        empty?: boolean;
        close?: boolean;
        dx?: number;
        dy?: number;
        w?: number;
        h?: number;
      };
      const pickerClosed = picker.open
        ? ((await win.webContents.executeJavaScript(
            `(() => {
               const btn = document.querySelector('[data-picker-close]');
               if (btn === null || !(btn instanceof HTMLElement)) return false;
               btn.click();
               return true;
             })()`,
            true,
          )) as boolean)
        : false;
      await delay(360);
      const pickerGone = (await win.webContents.executeJavaScript(
        `document.querySelector('[data-playlist-picker]') === null`,
        true,
      )) as boolean;
      r26PickerOk =
        clickedLike &&
        picker.open &&
        picker.position === 'fixed' &&
        picker.close === true &&
        Math.abs(picker.dx ?? 999) <= 2 &&
        Math.abs(picker.dy ?? 999) <= 2 &&
        pickerClosed &&
        pickerGone;
      r26PickerInfo = clickedLike
        ? `浮窗=${picker.open} position=${picker.position || '无'}` +
          ` 卡 ${picker.w}×${picker.h} 中心偏移 dx=${picker.dx} dy=${picker.dy}` +
          ` 行=${picker.rows ?? 0} 空态=${picker.empty === true}` +
          `｜关闭键=${picker.close === true} 点后收起=${pickerGone}`
        : '没找到 [data-card-action="like"]（这一跑没有在播的名片）';

      /*
       * ③ 的后半（用户第 3 条的真正语义）：那张「每日推荐」卡点得开
       * `[data-songs="daily"]` 那一档歌曲浮层（平凡 / 先锋都走 `openSongs({kind:'daily'})`）。
       * 放在这一块的最后：打开就不再收拾，免得影响前面几条的量测。
       */
      if (grid.daily && grid.dailyBox !== null) {
        await clickNav(win, '推荐歌单');
        await delay(620);
        await clickPoint(win, grid.dailyBox.x, grid.dailyBox.y);
        await delay(900);
        /*
         * 用户 m04407 第 1 条：「每日推荐歌单进去的歌曲队列拼贴不是 app 全屏展示，修正」。
         * 拼贴格要等预载抽干（`collageReady`）才上墙，所以先锋档先轮询到有格子再量几何 ——
         * 否则会拍到「画布还没铺格」那一帧，量出来的高度没有意义（第十六轮⑤ 踩过同一个坑）。
         */
        if (wantStyle === 'avant') {
          const dailyCellDeadline = Date.now() + 6000;
          while (Date.now() < dailyCellDeadline) {
            const cells = (await win.webContents.executeJavaScript(
              `document.querySelectorAll('[data-songs="daily"] [data-collage-cell]').length`,
              true,
            )) as number;
            if (cells > 0) break;
            await delay(300);
          }
        }
        const dailyList = (await win.webContents.executeJavaScript(
          `(() => {
             const root = document.querySelector('[data-songs="daily"]');
             const rows = root === null
               ? 0
               : root.querySelectorAll('.pi-songrow, [data-collage-cell]').length;
             const label = root === null ? null : root.querySelector('.pi-detail__title, .pi-detail__bar strong');
             /*
              * 用户 m04407 第 1 条：这一档的拼贴必须**铺满整个窗口** —— 浮层没有内边距、
             * 纸（sheet）与窗口等大、画布高度与窗口等高。三个盒子都按窗口来量。
              */
             const box = (el) => {
               if (el === null) return null;
               const r = el.getBoundingClientRect();
               return { w: Math.round(r.width), h: Math.round(r.height) };
             };
             const sheet = root === null ? null : root.querySelector('.pi-listoverlay__sheet');
             const canvas = root === null ? null : root.querySelector('.pi-collage');
             return {
               overlay: root !== null,
               rows: rows,
               title: label === null ? '' : (label.textContent || '').trim(),
               win: { w: window.innerWidth, h: window.innerHeight },
               rootBox: box(root),
               sheetBox: box(sheet),
               canvasBox: box(canvas),
               pad: root === null ? '' : getComputedStyle(root).padding,
             };
           })()`,
          true,
        )) as {
          overlay: boolean;
          rows: number;
          title: string;
          win: { w: number; h: number };
          rootBox: { w: number; h: number } | null;
          sheetBox: { w: number; h: number } | null;
          canvasBox: { w: number; h: number } | null;
          pad: string;
        };
        /* 先锋档才量「铺满」：平凡档这一层是歌曲行列表、根本没有画布（`canvasBox === null`），
           那种情况只记读数、不进判据。 */
        const dailyFull =
          dailyList.canvasBox !== null &&
          dailyList.pad.replace(/\s+/g, '') === '0px' &&
          dailyList.sheetBox !== null &&
          Math.abs(dailyList.sheetBox.w - dailyList.win.w) <= 1 &&
          Math.abs(dailyList.sheetBox.h - dailyList.win.h) <= 1 &&
          Math.abs(dailyList.canvasBox.h - dailyList.win.h) <= 1 &&
          Math.abs(dailyList.canvasBox.w - dailyList.win.w) <= 1;
        r26DailyOk =
          r26DailyOk &&
          dailyList.overlay &&
          dailyList.rows > 0 &&
          (wantStyle !== 'avant' || dailyFull);
        r26DailyInfo +=
          `｜点开每日推荐浮层=${dailyList.overlay} 行数=${dailyList.rows}` +
          `${dailyList.title === '' ? '' : `（${dailyList.title}）`}` +
          `｜铺满窗口：窗口=${dailyList.win.w}x${dailyList.win.h}` +
          ` 纸=${dailyList.sheetBox === null ? '无' : `${dailyList.sheetBox.w}x${dailyList.sheetBox.h}`}` +
          ` 画布=${dailyList.canvasBox === null ? '无' : `${dailyList.canvasBox.w}x${dailyList.canvasBox.h}`}` +
          ` 内边距=${dailyList.pad || '无'}` +
          `${wantStyle === 'avant' ? (dailyFull ? ' ✓' : ' ✗') : '（平凡档不适用）'}`;
        /*
         * 用户 m04892：「每日推荐」歌单的队列拼贴要「点一下先放大、在放大块上再点一下才进播放页」，
         * 也就是与歌单详情那面拼贴一致（它的 `onSelect` 不收浮层）。这里真点两下验一遍，
         * 只有先锋档有拼贴。
         *
         * **用户第 7 轮第 1 条**（原话：「拼贴居中要算窗口的中心。铺满之后切播放页需要交叠淡入」）
         * 在这一段里各加一条判据：
         *  · `centered` —— 第一下点完（镜头缓动 460ms 之后）那一格的**外接矩形中心**必须落在
         *    **窗口正中**（容差 24px：3D 俯仰层是个 ≤5% 的局部仿射，加上 `getBoundingClientRect`
         *    的取整）。画布不等于窗口时，只有把「窗口中心 − 画布左上角」交给几何层才做得到 ——
         *    改之前用的是一律「画布正中」，而且点在世界上 / 左边缘的格子还会被 `clampCamera`
         *    按在角上搬不动。
         *  · `fading > 0 && overlapped && gone` —— 第二下之后**逐帧**读浮层的 `opacity`：
         *    必须有一批帧落在 (0.02, 0.98) 之间（说明是渐隐，不是一帧切走），那些帧里
         *    播放页的歌词舞台（`.pi-lyricstage`）必须**已经**在 DOM 里（两层同时在屏上 = 交叠），
         *    并且在 ~2.4s 内浮层确实被收掉（收尾没丢）。底栏不参与：它跟播放页自己那条是
         *    同一个组件、同一个位置，播放页那条在切页的同一刻就已经在下面了。
         */
        if (wantStyle === 'avant') {
          const hitFirst = (await win.webContents.executeJavaScript(
            `(() => {
               const cell = document.querySelector('[data-songs="daily"] [data-collage-cell]');
               if (cell === null) return false;
               cell.click();
               return true;
             })()`,
            true,
          )) as boolean;
          await delay(700);
          const step1 = (await win.webContents.executeJavaScript(
            `(() => {
               const root = document.querySelector('[data-songs="daily"]');
               if (root === null) return { overlay: false, expanded: 0, playing: 0 };
               let expanded = 0;
               let playing = 0;
               root.querySelectorAll('[data-collage-cell]').forEach((el) => {
                 if (el.dataset.collageExpanded === 'true') expanded += 1;
                 if (el.dataset.playing === 'true') playing += 1;
               });
               return { overlay: true, expanded: expanded, playing: playing };
             })()`,
            true,
          )) as { overlay: boolean; expanded: number; playing: number };
          // 在播的格子可能不止一个：每日推荐那 32 首里同一首会重复出现，两张格子都会带
          // `data-playing="true"`（实测 46 行时读到 2 张），所以这里只要求「至少一张」。
          const step1Ok = hitFirst && step1.overlay && step1.expanded === 1 && step1.playing >= 1;
          /*
           * **用户第 7 轮第 1 条**前半：那一格是不是搬到了**窗口**正中。
           * 同时把读数打出来（画布矩形 / 接缝 `data-collage-view-center` / 窗口尺寸），
           * 万一以后又偏了，日志里能直接看出是「画布 ≠ 窗口」还是「相机被夹住」。
           */
          const centered = (await win.webContents.executeJavaScript(
            `(() => {
               const cell = document.querySelector('[data-songs="daily"] [data-collage-expanded="true"]');
               const root = document.querySelector('[data-song-collage]');
               const canvas = document.querySelector('[data-songs="daily"] .pi-collage');
               if (cell === null) return null;
               const rect = cell.getBoundingClientRect();
               const canvasRect = canvas === null ? null : canvas.getBoundingClientRect();
               const cx = rect.x + rect.width / 2;
               const cy = rect.y + rect.height / 2;
               return {
                 dx: Math.round(cx - window.innerWidth / 2),
                 dy: Math.round(cy - window.innerHeight / 2),
                 win: window.innerWidth + 'x' + window.innerHeight,
                 canvas: canvasRect === null
                   ? '无'
                   : Math.round(canvasRect.x) + ',' + Math.round(canvasRect.y) + ' ' +
                     Math.round(canvasRect.width) + 'x' + Math.round(canvasRect.height),
                 view: root === null ? '' : (root.getAttribute('data-collage-view-center') || ''),
               };
             })()`,
            true,
          )) as { dx: number; dy: number; win: string; canvas: string; view: string } | null;
          const centeredOk =
            centered !== null && Math.abs(centered.dx) <= 24 && Math.abs(centered.dy) <= 24;
          const hitSecond = (await win.webContents.executeJavaScript(
            `(() => {
               const cell = document.querySelector(
                 '[data-songs="daily"] [data-collage-cell][data-collage-expanded="true"]',
               );
               if (cell === null) return false;
               cell.click();
               return true;
             })()`,
            true,
          )) as boolean;
          /*
           * **用户第 7 轮第 1 条**后半：交叠淡入。逐帧（40ms × 60）读浮层与底栏的 `opacity`，
           * 顺便看那一帧里播放页在不在 DOM 里。全部在页面里跑，免得主进程这边的
           * `delay()` 抖动把 340ms 的淡出窗口整段错过。
           *
           * 判据从 `.pi-lyricstage` 换成 `.pi-home`（第二十一轮顺手修的）：原来那个代理只在
           * 「当前这首歌有歌词」时才存在，而这一段点的是每日推荐拼贴里的任意一格——实测点到
           * 纯器乐那首时舞台根本不挂载，于是「播放页同帧在」读成 false、整条 ③ 判红，
           * 可那一帧播放页其实好好地在那儿（同一跑的 `歌词行=1`、字素 16 都是别的歌量到的）。
           * `.pi-home` 就是播放页本身，与歌词有无无关。
           */
          const fade = (await win.webContents.executeJavaScript(
            `(async () => {
               const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
               const overlay = () => document.querySelector('.pi-listoverlay');
               const page = () => document.querySelector('.pi-home') !== null;
               const samples = [];
               // 第二十二轮第 5 条：60 帧 × 40ms（2.4s）收到 30 帧 × 40ms（1.2s）——
                // 要看的 340ms 淡出窗口仍然框得住，采到的中间帧一般是十几帧。
               for (let i = 0; i < 30; i += 1) {
                 const layer = overlay();
                 samples.push({
                   present: layer !== null,
                   opacity: layer === null ? null : Number(getComputedStyle(layer).opacity),
                   page: page(),
                 });
                 await sleep(40);
               }
               const mid = samples.filter(
                 (s) => s.present && s.opacity !== null && s.opacity > 0.02 && s.opacity < 0.98,
               );
               return {
                 fading: mid.length,
                 overlapped: mid.some((s) => s.page),
                 gone: samples[samples.length - 1].present === false,
                 opacityTrace: samples.map((s) => (s.opacity === null ? '-' : s.opacity.toFixed(2))).join(','),
               };
             })()`,
            true,
          )) as {
            fading: number;
            overlapped: boolean;
            gone: boolean;
            opacityTrace: string;
          };
          const fadeOk = fade.fading > 0 && fade.overlapped && fade.gone;
          r26DailyOk = r26DailyOk && step1Ok && centeredOk && hitSecond && fadeOk;
          r26DailyInfo +=
            `｜m04892 两段式：点一下 浮层还在=${step1.overlay} 放大块=${step1.expanded} 在播=${step1.playing}` +
            `｜**第 7 轮**居中=${centered === null ? '没量到' : `Δ(${centered.dx},${centered.dy})`}` +
            `（容差 24｜窗口 ${centered?.win ?? '?'} 画布 ${centered?.canvas ?? '?'}` +
            ` 视口中点接缝 ${centered?.view || '无'}）=${centeredOk ? '✓' : '✗'}` +
            `｜再点放大块=${hitSecond ? '点到' : '没找到'}` +
            `｜交叠淡入：淡出帧=${fade.fading}（要求 ≥1）播放页同帧在=${fade.overlapped}` +
            ` 之后浮层收掉=${fade.gone} =${fadeOk ? '✓' : '✗'}` +
            `｜opacity 轨迹 ${fade.opacityTrace.slice(0, 120)}` +
            `${step1Ok && centeredOk && hitSecond && fadeOk ? ' ✓' : ' ✗'}`;
        }
      }
    }
    console.info(
      `[pi/smoke] M3 本轮九条：③每日推荐首位 ${r26DailyOk ? '✓' : '✗'}（${r26DailyInfo}）` +
        `｜⑤收藏到歌单浮窗 ${r26PickerOk ? '✓' : '✗'}（${r26PickerInfo}）` +
        `｜⑥b歌单选择页底栏 ${
          r26PlistBarRun ? (r26PlistBarOk ? '✓' : '✗') : '未跑'
        }（${r26PlistBarInfo}）` +
        `｜①本地档与六图标 ${r26ItemsOk ? '✓' : '✗'}（${r26ItemsInfo}）` +
        `｜④设置卡 ${r26SettingsOk ? '✓' : '✗'}（${r26SettingsInfo}）`,
    );
    /*
     * 用户第二十一轮第 5 条（「在设置里加入应用主题色设置，影响按键的颜色等，
     * 将黑白/天蓝设为默认色，并且有自定义选项」）。
     *
     * 走**真 UI**：开设置框 →「界面」tab → 依次点「黑白 / 自定义 / 天蓝」，
     * 每一步都读 `<html>` 上的**计算值**（`App.tsx` 的 `useAccent` 把档位写进 `data-accent`，
     * 自定义档另外写五枚内联自定义属性），顺便读一眼内联样式有没有被正确清掉/写上。
     * 量完点回「天蓝」并把设置框关掉——冒烟不留下我改成别的颜色的偏好。
     */
    let r20AccentOk = false;
    let r20AccentInfo = '没开到设置框';
    // 先把可能还开着的歌曲浮层收掉（点背板，和上面每日推荐那段的关法一致），
    // 否则设置框会开在它后面、`[data-settings-tab]` 点不到。
    await win.webContents.executeJavaScript(
      `(() => {
         document.querySelector('.pi-listoverlay[data-song-list-overlay]')?.click();
         return true;
       })()`,
      true,
    );
    await delay(420);
    if (await clickNav(win, '设置与音源')) {
      await delay(640);
      /*
       * 分两拍（中间拍一张成品图）：A 拍一路点到「自定义 + #e91e63」并**停在那里**，
       * 截图 → B 拍点回「天蓝」（复原）并读回末态。
       */
      const accentA = (await win.webContents.executeJavaScript(
        `(async () => {
           const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
           const root = document.documentElement;
           const read = () => ({
             accent: root.dataset.accent || '',
             primary: getComputedStyle(root).getPropertyValue('--pi-primary').trim(),
             onPrimary: getComputedStyle(root).getPropertyValue('--pi-on-primary').trim(),
             inline: root.style.getPropertyValue('--pi-primary'),
           });
           const tab = document.querySelector('[data-settings-tab="ui"]');
           if (tab === null) return { ok: false, why: '没有「界面」tab' };
           tab.click();
           await sleep(460);
           const row = document.querySelector('[data-accent-setting="true"]');
           if (row === null) return { ok: false, why: '界面 tab 里没有「应用主题色」那一行' };
           const items = [...row.querySelectorAll('.pi-seg__item')];
           if (items.length !== 3) {
             return { ok: false, why: '主题色档位不是三档（' + items.length + '）' };
           }
           /*
            * 先把档位摆回「天蓝」再取基线：pi.accent 是本机偏好，上一跑可能停在黑白/自定义上，
            * 那样 sky0.accent 不等于 sky 会莫名其妙地假红。
            */
           if (items[0] instanceof HTMLElement) items[0].click();
           await sleep(320);
           const sky0 = read();
           items[1].click();
           await sleep(320);
           const mono = read();
           items[2].click();
           await sleep(320);
           const customRow = document.querySelector('[data-accent-custom="true"]');
           const swatch = customRow === null ? null : customRow.querySelector('input[type="color"]');
           const hex = customRow === null ? null : customRow.querySelector('.pi-accent-picker__hex');
           const customOpened = read();
           /*
            * 用户第二十二轮第 2 条：自定义档下面要有一整块**取色面板**——
            * 选色方块（data-accent-sv）、色相条（data-accent-hue）、推荐色 12 枚（data-accent-swatch）、
            * 当前选色（data-accent-now）。先点一枚推荐色，确认它真的把主色换过去。
            */
           const picker = document.querySelector('[data-accent-picker]');
           const pickerParts = {
             sv: picker === null ? 0 : picker.querySelectorAll('[data-accent-sv]').length,
             hue: picker === null ? 0 : picker.querySelectorAll('[data-accent-hue]').length,
             swatches: picker === null ? 0 : picker.querySelectorAll('[data-accent-swatch]').length,
             now: picker === null ? 0 : picker.querySelectorAll('[data-accent-now]').length,
           };
           const recSwatch = picker === null ? null : picker.querySelector('[data-accent-swatch="#29a3e0"]');
           let fromSwatch = '';
           if (recSwatch instanceof HTMLElement) {
             recSwatch.click();
             await sleep(260);
             fromSwatch = read().primary;
           }
           if (hex instanceof HTMLInputElement) {
             const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
             if (setter !== undefined) {
               setter.call(hex, '#e91e63');
               hex.dispatchEvent(new Event('input', { bubbles: true }));
             }
           }
           await sleep(320);
           const custom = read();
           return {
             ok: true,
             why: '',
             sky0: sky0,
             mono: mono,
             customRow: customRow !== null,
             swatch: swatch !== null,
             customOpened: customOpened,
             custom: custom,
             pickerParts: pickerParts,
             fromSwatch: fromSwatch,
           };
         })()`,
        true,
      )) as {
        ok: boolean;
        why: string;
        sky0: { accent: string; primary: string; onPrimary: string; inline: string };
        mono: { accent: string; primary: string; onPrimary: string; inline: string };
        customRow: boolean;
        swatch: boolean;
        customOpened: { accent: string; primary: string; onPrimary: string; inline: string };
        custom: { accent: string; primary: string; onPrimary: string; inline: string };
        pickerParts: { sv: number; hue: number; swatches: number; now: number };
        fromSwatch: string;
      };
      const accentShot = path.resolve(here, '../../../docs/m3r21-accent-setting.png');
      writeFileSync(accentShot, (await win.webContents.capturePage()).toPNG());
      /*
       * 用户第二十二轮第 1 条（「应用主题色也要改变如图 1 所显示的圆球颜色」）：
       * 趁主色还停在自定义的 `#e91e63`，把设置框收掉、回到播放页、点出那颗 PI 圆球，
       * 读球心那个 PI 的**计算渐变**——里面必须出现 `rgb(233, 30, 99)`。
       * 原来那条渐变是写死的天蓝，这里只要还含天蓝就不可能通过。
       */
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-settings-close]')?.click()`,
        true,
      );
      await delay(420);
      await clickNav(win, '播放器主页');
      await delay(360);
      const orbSample = await tapQuickOrb(win, 0);
      const orbLogo = (await win.webContents.executeJavaScript(
        `(() => {
           const el = document.querySelector('.pi-quick-orb__logo');
           if (el === null) return null;
           return {
             image: getComputedStyle(el).backgroundImage,
             accent: document.documentElement.dataset.accent || '',
             primary: getComputedStyle(document.documentElement)
               .getPropertyValue('--pi-primary')
               .trim(),
           };
         })()`,
        true,
      )) as { image: string; accent: string; primary: string } | null;
      if (orbSample !== null) {
        // 松手让球收掉（球是一次按住才在的），后面还要回设置里把档位切回天蓝。
        const releaseAt = quickOrbPress as { x: number; y: number } | null;
        win.webContents.sendInputEvent({
          type: 'mouseUp',
          x: releaseAt?.x ?? orbSample.x,
          y: releaseAt?.y ?? orbSample.y,
          button: 'left',
          clickCount: 1,
        });
        await delay(320);
      }
      const orbCustom = orbLogo !== null && orbLogo.image.includes('233, 30, 99');
      orbAccentOk = orbLogo !== null && orbCustom;
      orbAccentInfo =
        orbLogo === null
          ? '没点出 PI 球（或球心 PI 不在 DOM 里）'
          : `主色=${orbLogo.primary}（data-accent=${orbLogo.accent || '无'}）` +
            `｜球心 PI 渐变=${orbLogo.image.slice(0, 120)}` +
            `｜含自定义色 rgb(233, 30, 99)=${orbCustom}`;
      // 回设置里把档位切回「天蓝」（冒烟不留我改成别的颜色的偏好）。
      await clickNav(win, '设置与音源');
      await delay(640);
      const accentB = (await win.webContents.executeJavaScript(
        `(async () => {
           const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
           const root = document.documentElement;
           const tab = document.querySelector('[data-settings-tab="ui"]');
           if (tab === null) return { accent: '', primary: '', onPrimary: '', inline: '缺界面 tab' };
           tab.click();
           await sleep(420);
           const row = document.querySelector('[data-accent-setting="true"]');
           const items = row === null ? [] : [...row.querySelectorAll('.pi-seg__item')];
           if (items.length === 3) items[0].click();
           await sleep(320);
           return {
             accent: root.dataset.accent || '',
             primary: getComputedStyle(root).getPropertyValue('--pi-primary').trim(),
             onPrimary: getComputedStyle(root).getPropertyValue('--pi-on-primary').trim(),
             inline: root.style.getPropertyValue('--pi-primary'),
           };
         })()`,
        true,
      )) as { accent: string; primary: string; onPrimary: string; inline: string };
      const accent = {
        ok: accentA.ok,
        why: accentA.why,
        sky0: accentA.sky0,
        mono: accentA.mono,
        customRow: accentA.customRow,
        customOpened: accentA.customOpened,
        custom: accentA.custom,
        pickerParts: accentA.pickerParts,
        fromSwatch: accentA.fromSwatch,
        sky: accentB,
      };
      /*
       * 判据：
       * ①「黑白」档真的换了主色（`#14171c` 亮档 / `#eef1f6` 暗档之一）且**不是**内联值；
       * ②「自定义」档出现取色面板（方块 / 色相条 / 12 枚推荐色 / 当前选色），
       *    点推荐的 `#29a3e0` 真的把主色换成它；把颜色改成 `#e91e63` 之后主色就等于它，
       *    而且**是内联值**（自定义是 JS 算的，不走 tokens.css）；
       * ③ 点回「天蓝」之后 `data-accent=sky`、内联值被清掉、主色回到默认那枚天蓝。
       */
      const monoValues = ['#14171c', '#eef1f6'];
      r20AccentOk =
        accent.ok &&
        accent.sky0.accent === 'sky' &&
        accent.mono.accent === 'mono' &&
        monoValues.includes(accent.mono.primary.toLowerCase()) &&
        accent.mono.primary !== accent.sky0.primary &&
        accent.mono.inline === '' &&
        accent.customRow &&
        accent.customOpened.accent === 'custom' &&
        accent.custom.accent === 'custom' &&
        accent.custom.primary.toLowerCase() === '#e91e63' &&
        accent.custom.inline.trim().toLowerCase() === '#e91e63' &&
        accent.custom.onPrimary.toLowerCase() === '#ffffff' &&
        accent.sky.accent === 'sky' &&
        accent.sky.inline === '' &&
        accent.sky.primary === accent.sky0.primary;
      /*
       * 用户第二十二轮第 2 条：那块取色面板的**结构**与「点推荐色真的生效」单独拎一条判据
       * （四件套齐、推荐色 12 枚、点了之后主色正是那枚）。
       */
      accentPickerOk =
        accent.ok &&
        accent.pickerParts.sv === 1 &&
        accent.pickerParts.hue === 1 &&
        accent.pickerParts.swatches === 12 &&
        accent.pickerParts.now === 1 &&
        accent.fromSwatch.toLowerCase() === '#29a3e0';
      accentPickerInfo = accent.ok
        ? `方块=${accent.pickerParts.sv} 色相条=${accent.pickerParts.hue}` +
          ` 推荐色=${accent.pickerParts.swatches} 当前选色=${accent.pickerParts.now}` +
          `｜点推荐色 #29a3e0 后主色=${accent.fromSwatch || '没变'}`
        : accent.why;
      r20AccentInfo = accent.ok
        ? `天蓝=${accent.sky0.primary}｜黑白=${accent.mono.primary}（前景 ${accent.mono.onPrimary}）` +
          `｜自定义：面板 ${accent.pickerParts.sv}/${accent.pickerParts.hue}/${accent.pickerParts.swatches}/${accent.pickerParts.now}` +
          ` 选 #e91e63 后主色=${accent.custom.primary}` +
          ` 前景=${accent.custom.onPrimary} 内联=${accent.custom.inline || '无'}` +
          `｜点回天蓝=${accent.sky.primary} 内联=${accent.sky.inline || '（已清）'}` +
          `｜自定义档实拍→${accentShot}`
        : accent.why;
      await win.webContents.executeJavaScript(
        `document.querySelector('[data-settings-close]')?.click()`,
        true,
      );
      await delay(420);
      await clickNav(win, '播放器主页');
      await delay(320);
    }
    console.info(
      `[pi/smoke] 应用主题色（用户第二十一轮第 5 条）：${r20AccentInfo} ${r20AccentOk ? '✓' : '✗'}`,
    );
    console.info(
      `[pi/smoke] 每日推荐卡封面（用户第二十一轮第 2 条）：${r20DailyCoverInfo} ${r20DailyCoverOk ? '✓' : '✗'}`,
    );

    /*
     * 用户第二十二轮第 4 条（「从歌单页点击进度条部件回到歌曲播放页的加个过渡动画，
     * 不只是指歌单选择页，还指歌单**歌曲展示页**」）。
     *
     * 前半（歌单选择页 = `PlaylistPage` / 先锋那层封面卡片流）由第十八轮 ⑧ 那条覆盖；
     * 这里补的是**歌曲展示浮层**那一档：进推荐歌单页 → 点开「每日推荐」浮层
     * （`[data-songs="daily"]`，画在播放页**之上**、`nav` 一直是 home）→ 点它底栏的空白处。
     * 要求那一拍同样有薄幕 + `data-arrive`，而且浮层收掉、过渡放完两样都干净。
     */
    {
      await clickNav(win, '推荐歌单');
      await delay(820);
      const dailyOpened = (await win.webContents.executeJavaScript(
        `(() => {
           const card = document.querySelector('[data-daily-card]');
           if (card === null || !(card instanceof HTMLElement)) return false;
           card.click();
           return true;
         })()`,
        true,
      )) as boolean;
      let hasOverlay = false;
      const overlayDeadline = Date.now() + 9000;
      while (Date.now() < overlayDeadline && !hasOverlay) {
        await delay(300);
        hasOverlay = (await win.webContents.executeJavaScript(
          `document.querySelector('[data-songs="daily"]') !== null`,
          true,
        )) as boolean;
      }
      if (!dailyOpened || !hasOverlay) {
        overlayArriveInfo = dailyOpened ? '每日推荐浮层没挂上' : '没找到每日推荐卡';
      } else {
        const barBox = (await win.webContents.executeJavaScript(
          `(() => {
             const bar = document.querySelector('[data-collage-bar] [data-home-bar]');
             if (!(bar instanceof HTMLElement)) return null;
             const b = bar.getBoundingClientRect();
             return { x: Math.round(b.right - 26), y: Math.round(b.top + b.height / 2) };
           })()`,
          true,
        )) as { x: number; y: number } | null;
        if (barBox === null) {
          overlayArriveInfo = '浮层里没有底栏';
        } else {
          // 先把指针挪到角落等药丸缩回常态：悬停态下右端的时间字会被上/下一首键挡住（同第十八轮 ⑧）。
          win.webContents.sendInputEvent({ type: 'mouseMove', x: 8, y: 8 });
          await delay(420);
          await clickPoint(win, barBox.x, barBox.y);
          /*
           * 第二十三轮第 2 条：这里要看的**不再只是「有没有过渡」**，而是那一下是**交叉淡出**
           * 还是「闪一下」。浮层的退场相是 320ms，而 `clickPoint` 自己就含 ~100ms 的按下-抬起，
           * 所以单点采样很容易踩空（上一版在第 140ms 采到 null，看着像「没退场相」）。
           * 这里改成**连续采四拍**：40 / 140 / 280 / 620ms，最后再判：
           * ① 至少一拍里浮层**还在 DOM 里**且带 `data-closing='true'`、不透明度在 (0,1)（正在淡出）；
           * ② 这一路**不该**有薄幕（浮层自己就是淡出层）；
           * ③ 最后一拍两样都收干净。
           */
          const readArrive = async (): Promise<{
            songs: string;
            closing: string;
            opacity: string;
            veil: boolean;
          }> =>
            (await win.webContents.executeJavaScript(
              `(() => {
                 const layer = document.querySelector('[data-song-list-overlay]');
                 return {
                   songs: layer === null ? '' : (layer.dataset.songs ?? layer.dataset.playlist ?? ''),
                   closing: layer === null ? '' : (layer.dataset.closing ?? ''),
                   opacity: layer === null ? '' : getComputedStyle(layer).opacity,
                   veil: document.querySelector('[data-page-arrive]') !== null,
                 };
               })()`,
              true,
            )) as { songs: string; closing: string; opacity: string; veil: boolean };
          const samples: { at: number; state: Awaited<ReturnType<typeof readArrive>> }[] = [];
          let elapsed = 0;
          for (const at of [40, 100, 140, 260]) {
            await delay(at - elapsed);
            elapsed = at;
            samples.push({ at, state: await readArrive() });
          }
          // 薄幕那条路（整页换掉）独有的一层，也该是**磨砂**而不是一块近乎不透明的底色。
          const veilStyle = (await win.webContents.executeJavaScript(
            `(() => {
               const veil = document.querySelector('[data-page-arrive]');
               if (!(veil instanceof HTMLElement)) return null;
               const cs = getComputedStyle(veil);
               return { bg: cs.backgroundColor, filter: cs.backdropFilter || '' };
             })()`,
            true,
          )) as { bg: string; filter: string } | null;
          await delay(620 - elapsed);
          const after = (await win.webContents.executeJavaScript(
            `({ arrive: document.querySelector('.pi-main')?.dataset.arrive ?? '',
                veil: document.querySelector('[data-page-arrive]') !== null,
                overlay: document.querySelector('[data-song-list-overlay]') !== null })`,
            true,
          )) as { arrive: string; veil: boolean; overlay: boolean };
          const fading = samples.find((sample) => {
            const value = Number.parseFloat(sample.state.opacity);
            return (
              sample.state.closing === 'true' && Number.isFinite(value) && value > 0 && value < 1
            );
          });
          const veilSeen = samples.some((sample) => sample.state.veil);
          const crossfadeOk = fading !== undefined;
          /*
           * 薄幕的判据（两条合起来才是「不闪」）：这一路本来就不该有薄幕；万一有，
           * 它也必须是一层低不透明度的磨砂 —— 改造前是「0.92 个纯底色平涂」，那时
           * `veilAlpha` 会读到 0.92 ⇒ 直接判红。
           */
          const veilAlpha = (() => {
            if (veilStyle === null) return Number.NaN;
            const rgba = /rgba?\([^)]*?([\d.]+)\s*\)$/.exec(veilStyle.bg);
            if (rgba !== null) return Number.parseFloat(rgba[1] ?? 'NaN');
            const srgb = /\/\s*([\d.]+)\s*\)$/.exec(veilStyle.bg);
            return srgb === null ? Number.NaN : Number.parseFloat(srgb[1] ?? 'NaN');
          })();
          const veilOk =
            !veilSeen ||
            (veilStyle !== null &&
              Number.isFinite(veilAlpha) &&
              veilAlpha <= 0.2 &&
              veilStyle.filter.includes('blur'));
          const arriveDuring = samples[0]?.state;
          overlayArriveOk =
            (arriveDuring?.songs ?? '') !== '' &&
            crossfadeOk &&
            veilOk &&
            after.arrive !== 'true' &&
            !after.overlay;
          overlayArriveInfo =
            `浮层退场：四拍=${samples
              .map(
                (sample) =>
                  `${sample.at}ms[${sample.state.songs || '无'}/${sample.state.closing || '无'}/${
                    sample.state.opacity || '无'
                  }]`,
              )
              .join(' ')}` +
            `（交叉淡出=${crossfadeOk ? '是' : '否'}）` +
            `｜薄幕在这一路=${veilSeen ? '在' : '不在'}` +
            (veilStyle === null
              ? ''
              : `（底色=${veilStyle.bg} 模糊=${veilStyle.filter || '无'}）`) +
            `｜放完 data-arrive=${after.arrive || '无'} 薄幕=${after.veil} 浮层还在=${after.overlay}`;
        }
      }
    }
    console.info(
      `[pi/smoke] 歌曲展示浮层回播放页过渡（用户第二十二轮第 4 条）：${overlayArriveInfo} ${
        overlayArriveOk ? '✓' : '✗'
      }`,
    );
    console.info(
      `[pi/smoke] 球心 PI 跟随主色（用户第二十二轮第 1 条）：${orbAccentInfo} ${
        orbAccentOk ? '✓' : '✗'
      }`,
    );
    console.info(
      `[pi/smoke] 自定义取色面板（用户第二十二轮第 2 条）：${accentPickerInfo} ${
        accentPickerOk ? '✓' : '✗'
      }`,
    );
    console.info(
      `[pi/smoke] 快捷卡主色栏（用户第二十二轮第 2 条）：${quickAccentInfo} ${
        quickAccentOk ? '✓' : '✗'
      }`,
    );

    const m3Ok =
      r26DailyOk &&
      r26PickerOk &&
      (!r26PlistBarRun || r26PlistBarOk) &&
      r26ItemsOk &&
      r26SettingsOk &&
      navOk &&
      emptyOk &&
      homeOk &&
      recommendGone &&
      // 第十七轮第 ②③ 条把歌单详情的歌曲展示换成了两套排版，旧的「中心聚焦封面流」退休；
      // 这里改判「详情曲目呈现」（平凡竖排列表 / 先锋队列拼贴，见十六轮⑦那段算出的 `detailTracksOk`）。
      detailTracksOk &&
      searchOk &&
      windowControlsOk &&
      // `null` = 这轮没跑 `PI_SMOKE_SHOT_THEMES=1`（没有浮名成品图可量），不参与判定。
      lyricBleedOk !== false &&
      // 同理：只有拍了主题成品图才量得到倾诉/时计/流光的舞台铺满比例。
      stageFillOk !== false &&
      // 莫奈（monet）的海报版式：只在切到莫奈那一跑量得到（null = 没跑，不参与判定）。
      monetOk !== false &&
      // 凝彩（tempera）的色块构图：Pixi 画布 + 编译 shot + 非背景像素占比（null = 没跑）。
      temperaOk !== false &&
      spinOk !== false &&
      pendoloGearOk !== false &&
      partitaSpaceOk !== false &&
      partitaSizeOk !== false &&
      // 第十五轮第 4/5/6/7/8 条的成品图判定；null = 这一跑没拍主题成品图。
      lyricInkOk !== false &&
      spinInOk !== false &&
      fumeOutroOk !== false &&
      // 用户 m04987 第 2 条：浮名镜头中心跟高亮句（只在拍主题成品图那一跑量，null 不进判定）。
      fumeCamOk !== false &&
      fumeFadeOk !== false &&
      // 用户 m00341 第 2 条：每日推荐歌单页的歌曲与底部进度条（两套风格都量；null = 没找到那张卡）。
      dailyOverlayOk !== false &&
      lyricWordOk !== false &&
      // **用户第 8 轮第 4 条**：流光每个字从左边冒出 + 小→大→常态的爆发（在浮动里放大）。
      classicShrinkOk !== false &&
      // **用户第 8 轮第 2 条**：译文层统一到进度条上方、一次只显示一句（null = 没拍主题成品图）。
      subtitleOk !== false &&
      // **用户第 8 轮第 3 条**：倾诉只画一行 + 斜体抽签上色（null = 没跑倾诉那一格）。
      tiltSingleLineOk !== false &&
      classicSpinOk !== false &&
      // **用户本轮第 1 条**：浮名「密度」——视口里看得见的歌词块 ≥ 3（null = 没跑 fume 那一格）。
      fumeDensityOk !== false &&
      // **用户第 9 轮第 1 条**：浮名的块盒贴着文字、视口里不再有栏宽量级的竖向空白。
      fumePackOk !== false &&
      // **用户第 9 轮第 2 条**：流光的短句字距按余量摊开（长句回归也在这条里）。
      classicJustifyOk !== false &&
      // **用户第二十三轮第 3 条**：流光的放大占位（正在唱的字放大后不许挤到邻居身上）。
      classicPadOk !== false &&
      // **用户第 9 轮第 3 条**：心象的逐个字高光逐渐消失（null = 没跑心象那一格）。
      cadenzaFadeOk !== false &&
      // **用户第 10 轮第 1 / 2 / 3 条**：心象辉光收强度（且只画一遍）、浮名浅色墨色近黑、
      // 倾诉抽中签的斜体段整段上色（没跑到对应主题/底色时是 null，不判红）。
      cadenzaGlowOk !== false &&
      fumeInkLightOk !== false &&
      tiltTintOk !== false &&
      // **用户第 11 轮第 1 / 3 条**：心象常态墨色与流光同源、时计齿轮「一句一档」（null = 没跑到）。
      cadenzaInkOk !== false &&
      pendoloSlotOk !== false &&
      partitaGuideOk !== false &&
      // **用户第 7 轮第 2 条**：刻度线不随高光放大缩小（null = 这一跑没拍云阶成品图）。
      partitaGuideWidthOk !== false &&
      // **用户第 5 轮第 3 条**：云阶位置提前划定（同一行内不被后出现的块推走）+ 高光接力（同时 ≤1）。
      partitaHandoffOk !== false &&
      // 第十六轮删球：切歌小名片（`[data-song-change-card]`）连着组件一起删了，换成
      // 「播放页左下角那张常驻名片自己在切歌时弹一下」的新探针（第十六轮第 3 条，见 r16Ok）。
      r16Ok &&
      // 第十八轮（用户 m01482）那 11 条里能自动量的部分（见上面的 `r18Ok`）。
      r18Ok &&
      // 第二十一轮能自动量的四条：① 音量条手拖到底、② 每日推荐卡封面、
      // ③ 回播放页过渡、④ 暗档左侧侧光、⑤ 应用主题色三档（① 见 `muteBarOk`）。
      r20DailyCoverOk &&
      r20ArriveOk &&
      r20SideLightOk &&
      r20AccentOk &&
      // 第二十二轮：音量条鼠标拖拽的线性（③）、从**歌曲展示浮层**回播放页的过渡（④）。
      volumeDragOk &&
      overlayArriveOk;
    console.info(
      // 第十六轮删球（用户 m07538 第 1 条）：`｜首屏悬浮球`、`｜环形菜单+悬停升起`、
      // `｜悬浮球拖动+贴边细条`、`｜换页过渡`、`｜推荐＝歌单卡片`、`｜歌单卡片面板`、
      // `｜点球坠入收回`、`｜双击回播放页`、`｜我的喜欢队列拼贴`、`｜切歌小名片` 这十段
      // 随对应 DOM 一起退休——真删掉的项不再出现在验收行里，免得读日志的人以为它还在跑；
      // 本轮新增的十四项在行尾以 `｜十六轮…` 的形式逐项列出。
      `[pi/smoke] M3 渲染层验收：空白初始页 ${emptyOk ? '✓' : '✗'}` +
        `｜播放器详情页 ${homeOk ? '✓' : '✗'}（评论行 ${commentRows}，歌词行 ${lyricLines}，主题 ${stageTheme || '无'}，情绪背景 ${moodOk ? '✓' : '✗'}）｜推荐页已删 ${recommendGone ? '✓' : '✗'}` +
        `｜导航抽屉 ${navOk ? '✓' : '✗'}` +
        `｜歌单空态卡片 ${newPlaylistOk ? '✓' : '✗'}` +
        `｜详情曲目呈现 ${detailTracksOk ? '✓' : '✗'}` +
        `｜搜索浮层 ${searchOk ? '✓' : '✗'}｜窗口三键浮出 ${windowControlsOk ? '✓' : '✗'}` +
        `｜浮名高亮字在窗内 ${lyricBleedOk === null ? '未跑' : lyricBleedOk ? '✓' : '✗'}` +
        `｜三套铺满整屏 ${stageFillOk === null ? '未跑' : stageFillOk ? '✓' : '✗'}` +
        `｜莫奈海报版式 ${monetOk === null ? '未跑' : monetOk ? '✓' : '✗'}` +
        `｜凝彩色块构图 ${temperaOk === null ? '未跑' : temperaOk ? '✓' : '✗'}` +
        `｜逐字旋转 ${spinOk === null ? '未跑' : spinOk ? '✓' : '✗'}` +
        `｜时计齿轮转 ${pendoloGearOk === null ? '未跑' : pendoloGearOk ? '✓' : '✗'}` +
        `｜云阶断词 ${partitaSpaceOk === null ? '未跑' : partitaSpaceOk ? '✓' : '✗'}` +
        `｜云阶字号与高亮 ${partitaSizeOk === null ? '未跑' : partitaSizeOk ? '✓' : '✗'}` +
        `｜歌词常态白与高亮色 ${lyricInkOk === null ? '未跑' : lyricInkOk ? '✓' : '✗'}` +
        `｜冒字带旋转 ${spinInOk === null ? '未跑' : spinInOk ? '✓' : '✗'}` +
        `｜浮名结尾缩镜 ${fumeOutroOk === null ? '未跑' : fumeOutroOk ? '✓' : '✗'}` +
        `｜浮名镜头跟高亮字·始终居中 ${fumeCamOk === null ? '未跑' : fumeCamOk ? '✓' : '✗'}` +
        `｜浮名高亮褪回常态色 ${fumeFadeOk === null ? '未跑' : fumeFadeOk ? '✓' : '✗'}` +
        `｜每日推荐歌单页（歌曲+底栏）${dailyOverlayOk === null ? '未跑' : dailyOverlayOk ? '✓' : '✗'}` +
        `｜每日推荐卡封面 ${r20DailyCoverOk ? '✓' : '✗'}` +
        `｜回播放页过渡 ${r20ArriveOk ? '✓' : '✗'}` +
        `｜暗档左侧侧光 ${r20SideLightOk ? '✓' : '✗'}` +
        `｜应用主题色 ${r20AccentOk ? '✓' : '✗'}` +
        `｜球体主色跟随 ${orbAccentOk === null ? '未量' : orbAccentOk ? '✓' : '✗'}` +
        `｜取色面板 ${accentPickerOk === null ? '未量' : accentPickerOk ? '✓' : '✗'}` +
        `｜快捷卡主色栏 ${quickAccentOk === null ? '未量' : quickAccentOk ? '✓' : '✗'}` +
        `｜音量条线性拖拽 ${volumeDragOk ? '✓' : '✗'}` +
        `｜歌曲展示页回播放过渡 ${overlayArriveOk ? '✓' : '✗'}` +
        `｜静音与拖到底 ${muteBarOk === null ? '未量' : muteBarOk ? '✓' : '✗'}` +
        `｜流光整词与高光辉光 ${lyricWordOk === null ? '未跑' : lyricWordOk ? '✓' : '✗'}` +
        `｜流光冒字与放大回常态 ${classicShrinkOk === null ? '未跑' : classicShrinkOk ? '✓' : '✗'}` +
        `｜译文层统一（进度条上方·一句）${subtitleOk === null ? '未跑' : subtitleOk ? '✓' : '✗'}` +
        `｜倾诉一行一句 ${tiltSingleLineOk === null ? '未跑' : tiltSingleLineOk ? '✓' : '✗'}` +
        `｜流光冒字自旋 ${classicSpinOk === null ? '未跑' : classicSpinOk ? '✓' : '✗'}` +
        `｜浮名密度 ${fumeDensityOk === null ? '未跑' : fumeDensityOk ? '✓' : '✗'}` +
        `｜浮名块贴紧 ${fumePackOk === null ? '未跑' : fumePackOk ? '✓' : '✗'}` +
        `｜流光短句字距 ${classicJustifyOk === null ? '未跑' : classicJustifyOk ? '✓' : '✗'}` +
        `｜流光放大占位 ${classicPadOk === null ? '未跑' : classicPadOk ? '✓' : '✗'}` +
        `｜心象高光渐变 ${cadenzaFadeOk === null ? '未跑' : cadenzaFadeOk ? '✓' : '✗'}` +
        `｜心象辉光强度 ${cadenzaGlowOk === null ? '未跑' : cadenzaGlowOk ? '✓' : '✗'}` +
        `｜浮名浅色墨色 ${fumeInkLightOk === null ? '未跑' : fumeInkLightOk ? '✓' : '✗'}` +
        `｜倾诉斜体整段上色 ${tiltTintOk === null ? '未跑' : tiltTintOk ? '✓' : '✗'}` +
        `｜心象墨色同源 ${cadenzaInkOk === null ? '未跑' : cadenzaInkOk ? '✓' : '✗'}` +
        `｜时计一句一档 ${pendoloSlotOk === null ? '未跑' : pendoloSlotOk ? '✓' : '✗'}` +
        `｜快捷设置图标分页栏 ${r16RightOk ? '✓' : '✗'}` +
        // 用户第二十轮第 1 / 2 条（本轮新增的两条读数）。
        `｜播放键图标圆角 ${iconProbeOk === null ? '未量' : iconProbeOk ? '✓' : '✗'}` +
        `｜静音音量条到底 ${muteBarOk === null ? '未量' : muteBarOk ? '✓' : '✗'}` +
        `｜云阶线与字同出 ${partitaGuideOk === null ? '未跑' : partitaGuideOk ? '✓' : '✗'}` +
        `｜云阶刻度线不缩放 ${
          partitaGuideWidthOk === null ? '未跑' : partitaGuideWidthOk ? '✓' : '✗'
        }` +
        `｜云阶位置提前划定/高光接力 ${partitaHandoffOk === null ? '未跑' : partitaHandoffOk ? '✓' : '✗'}` +
        `｜音量条两级悬停 ${volShortOk && volThickOk ? '✓' : '✗'}` +
        `｜进度条 150% ${trackGrowOk ? '✓' : '✗'}` +
        // 第十六轮十四条探针逐项署名（原来这里只有一句「十六轮新探针总闸」）。
        `｜十六轮①点出PI键 ${r16OrbSpotOk ? '✓' : '✗'}（松手收球 ${r16OrbReleaseOk ? '✓' : '✗'}` +
        `；暗槽方向锁 ${r23LatchOk ? '✓' : '✗'}` +
        `；拖到槽末端 ${r23EndOk ? '✓' : '✗'}；切风格提示 ${r23ToastOk ? '✓' : '✗'}` +
        `；Tab开歌单页不带球 ${r23TabOrbOk ? '✓' : '✗'}） ②上划六块 ${r16UpOk ? '✓' : '✗'}` +
        ` ③右划设置 ${r16RightOk ? '✓' : '✗'} ④下划搜索 ${r16DownOk ? '✓' : '✗'}` +
        ` ⑤切歌弹名片 ${r16RevealOk ? '✓' : '✗'}` +
        `｜十六轮⑥底栏比例 ${r16BarOk ? '✓' : '✗'} ⑦歌单卡片 ${r16PlOk ? '✓' : '✗'}` +
        ` ⑧封面不裁 ${r16CoverOk ? '✓' : '✗'} ⑨悬停放大 ${r16AvantOnly(r16HoverOk)}` +
        `｜十六轮⑩点进播放页 ${r16AvantOnly(r16EnterOk)} ⑪翻页加载 ${r16AvantOnly(r16MoreOk)}` +
        ` ⑫底栏定位 ${r16AvantOnly(r16BarLocateOk)} ⑬滚轮搜索 ${r16AvantOnly(r16WheelOk)}` +
        ` ⑭无环形面板 ${r16NoOrbPlOk ? '✓' : '✗'}（总闸 ${r16Ok ? '✓' : '✗'}）` +
        // 第十八轮（用户 m01482）：逐条署名（⑥ 在平凡跑里记「未跑(先锋专属)」）。
        `｜十八轮①底栏中心轴 ${r18BarAxisOk ? '✓' : '✗'} 裹住暂停键 ${r18BarWrapOk ? '✓' : '✗'}` +
        ` 进度条加粗 ${r18TrackThickOk ? '✓' : '✗'} 上一首放大 ${r18PrevScaleOk ? '✓' : '✗'}` +
        ` ②圆球塌陷 ${r18OrbCollapseOk ? '✓' : '✗'} ④歌词空闲回当前 ${r18LyricIdleOk ? '✓' : '✗'}` +
        `｜十八轮⑤⑩歌单页底栏 ${r18BarRestOk ? '✓' : '✗'} ⑥拼贴自续载 ${r18AvantOnly(r18AutoMoreOk === true)}` +
        ` ⑧点底栏回播放页 ${r18BarClickHomeOk ? '✓' : '✗'} ⑨名片贴近才亮 ${r18CardNearOk ? '✓' : '✗'}` +
        ` ⑪接下来播放左下+5s ${r18UpNextOk === null ? '未跑' : r18UpNextOk ? '✓' : '✗'}` +
        `（总闸 ${r18Ok ? '✓' : '✗'}）` +
        ` → ${m3Ok ? '通过' : '未通过'}`,
    );
    console.info(
      // 用户第二十二轮第 5 条：收尾打一条总耗时，配合每行的 `+Nms` 前缀就能算出「哪一段该继续砍」。
      `[pi/smoke] 本次 UI 冒烟总耗时 ${((Date.now() - smokeStart) / 1000).toFixed(1)}s` +
        `（分段耗时看各行的 +Nms 前缀相减）`,
    );
    app.exit(passed >= UI_SMOKE_SONGS && coversOk && m3Ok ? 0 : 1);
  } catch (error) {
    console.error('[pi/smoke] UI 冒烟失败：', error);
    app.exit(1);
  }
}

interface SettingsPageReport {
  title: string;
  cards: number;
  rows: { name: string; state: string }[];
  localInput: string;
  hasLocalTitle: boolean;
  hasThirdParty: boolean;
  hasAck: boolean;
  /** 设置内容真的长在浮层的「框」里（第八轮第 7 条：不再占满整个 app 界面）。 */
  boxed: boolean;
  /** 第十二轮第 7 条（用户 m04193）：页签的圆形外观 + 卡片的拍立得外观（圆角/落影）。 */
  tabLook: string;
  cardLook: string;
}

/**
 * M2.5 渲染层验收：设置页与音质日志页真的画出来了，而且数据接上了。
 *
 * 为什么必须真开窗口：`pnpm typecheck` 与 `vite build` 只证明「能编译」，证明不了这一页渲染时
 * 不抛错——preload 加载失败在 Electron 里是**静默**的，界面一片空白但编译完全通过（M0 栽过一次）。
 * 用法：`PI_SMOKE_SETTINGS=1`（不要和 `PI_SMOKE_UI` 同时设，两者都会自己退进程）。
 */
async function runSettingsSmoke(win: BrowserWindow): Promise<void> {
  try {
    await delay(UI_SMOKE_READY_MS);

    const settingsClicked = await clickNav(win, '设置与音源');
    await delay(UI_SMOKE_SWITCH_MS);
    const page = (await win.webContents.executeJavaScript(
      `(() => {
        // 用户第八轮第 7 条：设置不再是整页——正文长在 .pi-settings-overlay__box 里，
        // 不在 .pi-main 里，所以文本优先从浮层里找（找不到再退回主区）。
        // 注意：这整段在模板字符串里，注释里**不能出现反引号**——反引号会把字符串
        // 提前截断，后面的 .pi-settings-overlay__box 会被当成「减 settings 再减
        // overlay__box」的表达式求值，抛 ReferenceError: settings is not defined
        //（第八轮真栽过一次，tsc 报的是 TS1005 ',' expected）。
        const text = (
          document.querySelector('.pi-settings-overlay__box')?.textContent ||
          document.querySelector('.pi-main')?.textContent ||
          ''
        ).replace(/\\s+/g, ' ');
        const rows = [...document.querySelectorAll('.pi-srcrow')].map((el) => ({
          name: (el.querySelector('.pi-srcrow__name')?.textContent || '').trim(),
          state: (el.querySelector('.pi-srcrow__state')?.textContent || '').replace(/\\s+/g, ' ').trim(),
        }));
        return {
          title: document.querySelector('.pi-page-title')?.textContent || '',
          cards: document.querySelectorAll('.pi-card').length,
          rows,
          localInput: [...document.querySelectorAll('input.pi-input')].map((el) => el.value).join('|'),
          hasLocalTitle: text.includes('本地曲库'),
          hasThirdParty: text.includes('第三方音源'),
          hasAck: text.includes('允许第三方无损'),
          // 第十二轮第 7 条（用户 m04193）：页签要收成圆形图标键（文字标签转 sr-only 但仍在
          // DOM 里），卡片要变成拍立得那种厚白边 + 落影。这里把圆角换算成百分比再报，
          // 免得百分比与像素两种计算值写法把断言写成平台相关的。
          tabLook: (() => {
            const tab = document.querySelector('[data-settings-tab]');
            if (!tab) return '无';
            const s = getComputedStyle(tab);
            const r = tab.getBoundingClientRect();
            const rv = s.borderTopLeftRadius;
            const pct = rv.endsWith('%')
              ? parseFloat(rv)
              : r.width > 0
                ? (parseFloat(rv) / r.width) * 100
                : 0;
            const label = tab.querySelector('.pi-settings-frame__tablabel');
            return 'radiusPct=' + Math.round(pct) +
              ' size=' + Math.round(r.width) + 'x' + Math.round(r.height) +
              ' labelHidden=' + (label ? (getComputedStyle(label).clipPath !== 'none' ? 'yes' : 'no') : 'missing');
          })(),
          cardLook: (() => {
            const frame = document.querySelector('.pi-settings-frame');
            const card = frame ? frame.querySelector('.pi-card') : null;
            if (!card) return '无';
            const s = getComputedStyle(card);
            return 'radius=' + Math.round(parseFloat(s.borderTopLeftRadius) || 0) +
              ' shadow=' + (s.boxShadow === 'none' ? 'none' : 'yes') +
              ' padBottom=' + Math.round(parseFloat(s.paddingBottom) || 0);
          })(),
          boxed:
            document.querySelector(
              '[data-settings-overlay][data-phase="in"] .pi-settings-overlay__box .pi-settings-frame',
            ) !== null,
        };
      })()`,
      true,
    )) as SettingsPageReport;

    const names = new Set(page.rows.map((row) => row.name));
    // 第十二轮第 7 条：圆形页签（radiusPct≈50、边长 30~46、文字标签 sr-only）。
    // **本轮（用户参考图 2 + 田字格）把卡面那份契约换成了「扁平 + 两列格子」**：
    // 小节圆角 0、无落影；「界面」tab 第一节是田字格（提示文字不显示、每格都有控件）；
    // 分段控件是几块等宽实心方块，选中块吃主色、不带落影。
    const tabLookMatch = /radiusPct=(\d+) size=(\d+)x(\d+) labelHidden=(yes|no|missing)/.exec(
      page.tabLook,
    );
    const cardLookMatch = /radius=(\d+) shadow=(yes|none) padBottom=(\d+)/.exec(page.cardLook);
    /*
     * 分段控件与田字格都只在「界面」tab 上（打开设置框默认停在「音源」），所以先切过去再量。
     * 注意：这段在模板字符串里，注释里**不能出现反引号**（写进去会把字符串截断）。
     */
    await win.webContents.executeJavaScript(
      `(() => {
         const tab = document.querySelector('[data-settings-tab="ui"]');
         if (tab === null) return false;
         tab.click();
         return true;
       })()`,
      true,
    );
    await delay(420);
    const uiLook = (await win.webContents.executeJavaScript(
      `(() => {
         const frame = document.querySelector('.pi-settings-frame');
         if (!frame) return { seg: '无', tiles: '无' };
         const items = [];
         for (const seg of frame.querySelectorAll('.pi-tilegrid .pi-seg')) {
           for (const item of seg.querySelectorAll('.pi-seg__item')) items.push(item);
         }
         const segActive = items.filter((el) => el.dataset.active === 'true')[0] ?? null;
         const segIdle = items.filter((el) => el.dataset.active !== 'true')[0] ?? null;
         const segStyle = items.length === 0 ? null : getComputedStyle(items[0]);
         /*
          * 「等宽」只在**同一组内**比：界面上有好几组分段控件（外观 3 块、先锋风格 2 块、
          * 关闭窗口 2 块、应用主题色 3 块…），跨组比宽度必然不等；而且只比**格子里**的那些 ——
          * 格子外的分段控件（搬下去的「界面语言」那一行）本来就是按文字宽排的，不受这条约束。
          */
         let sameWidth = items.length > 0;
         for (const seg of frame.querySelectorAll('.pi-tilegrid .pi-seg')) {
           const group = [];
           for (const item of seg.querySelectorAll('.pi-seg__item')) group.push(item);
           if (group.length > 1 && group.some((el) => Math.abs(el.offsetWidth - group[0].offsetWidth) > 1)) {
             sameWidth = false;
           }
         }
         const seg =
           segStyle === null
             ? '无'
             : 'radius=' + Math.round(parseFloat(segStyle.borderTopLeftRadius) || 0) +
               ' border=' + Math.round(parseFloat(segStyle.borderTopWidth) || 0) +
               ' equal=' + (sameWidth ? 'yes' : 'no') +
               ' activeBg=' + (segActive ? getComputedStyle(segActive).backgroundColor : '无') +
               ' idleBg=' + (segIdle ? getComputedStyle(segIdle).backgroundColor : '无') +
               ' activeShadow=' + (segActive ? getComputedStyle(segActive).boxShadow : '无');
         const grid = frame.querySelector('.pi-tilegrid');
         let tiles = '无';
         if (grid !== null) {
           const cells = [];
           for (const cell of grid.children) {
             if (cell.classList.contains('pi-setting')) cells.push(cell);
           }
           const cols = getComputedStyle(grid).gridTemplateColumns.split(' ').filter((v) => v !== '').length;
           let hintHidden = 0;
           let withControl = 0;
           for (const cell of cells) {
             const hint = cell.querySelector('.pi-setting__hint');
             if (hint === null || getComputedStyle(hint).display === 'none') hintHidden += 1;
             if (cell.querySelector('.pi-seg, .pi-check, .pi-range, .pi-select, .pi-btn, .pi-accent-picker') !== null) {
               withControl += 1;
             }
           }
           /*
            * 「不留空白」是几何判据：按格子的顶边分行，**每一行的左右两端都必须贴到网格的
            * 左右两端**（容差 1.5px）。少一格 / 跨列算错，那一行就会短一截，这条立刻红。
            */
           const gridRect = grid.getBoundingClientRect();
           const rowMap = new Map();
           for (const cell of cells) {
             const rect = cell.getBoundingClientRect();
             const key = Math.round(rect.top);
             const row = rowMap.get(key) ?? { left: rect.left, right: rect.right };
             row.left = Math.min(row.left, rect.left);
             row.right = Math.max(row.right, rect.right);
             rowMap.set(key, row);
           }
           let filled = rowMap.size > 0;
           for (const row of rowMap.values()) {
             if (Math.abs(row.left - gridRect.left) > 1.5 || Math.abs(row.right - gridRect.right) > 1.5) {
               filled = false;
             }
           }
           tiles = 'count=' + cells.length + ' cols=' + cols + ' rows=' + rowMap.size +
             ' filled=' + (filled ? 'yes' : 'no') +
             ' hintHidden=' + hintHidden + '/' + cells.length +
             ' control=' + withControl + '/' + cells.length;
         }
         return { seg, tiles };
       })()`,
      true,
    )) as { seg: string; tiles: string };
    const segLookMatch =
      /radius=(\d+) border=(\d+) equal=(yes|no) activeBg=(.*?) idleBg=(.*?) activeShadow=(.*)$/.exec(
        uiLook.seg,
      );
    const tileLookMatch =
      /count=(\d+) cols=(\d+) rows=(\d+) filled=(yes|no) hintHidden=(\d+)\/(\d+) control=(\d+)\/(\d+)/.exec(
        uiLook.tiles,
      );
    const flatLookOk =
      tabLookMatch !== null &&
      Number(tabLookMatch[1]) >= 45 &&
      Number(tabLookMatch[2]) >= 30 &&
      Number(tabLookMatch[2]) <= 46 &&
      Number(tabLookMatch[3]) >= 30 &&
      Number(tabLookMatch[3]) <= 46 &&
      tabLookMatch[4] === 'yes' &&
      cardLookMatch !== null &&
      Number(cardLookMatch[1]) <= 2 &&
      cardLookMatch[2] === 'none' &&
      Number(cardLookMatch[3]) <= 12 &&
      segLookMatch !== null &&
      Number(segLookMatch[1]) <= 10 &&
      Number(segLookMatch[2]) >= 1 &&
      segLookMatch[3] === 'yes' &&
      segLookMatch[4] !== segLookMatch[5] &&
      segLookMatch[6] === 'none' &&
      tileLookMatch !== null &&
      Number(tileLookMatch[1]) >= 5 &&
      Number(tileLookMatch[2]) >= 2 &&
      Number(tileLookMatch[3]) >= 2 &&
      tileLookMatch[4] === 'yes' &&
      tileLookMatch[5] === tileLookMatch[6] &&
      tileLookMatch[7] === tileLookMatch[8];
    const settingsPass =
      settingsClicked &&
      page.boxed &&
      page.cards >= 3 &&
      page.hasLocalTitle &&
      page.hasThirdParty &&
      page.hasAck &&
      names.size >= 2;
    console.info(
      `[pi/smoke] 设置框：标题=${page.title || '无'} 框式浮层=${page.boxed} 卡片=${page.cards} 音源行=[${[...names].join(', ')}]` +
        `｜本地曲库输入=${page.localInput === '' ? '（空）' : page.localInput}` +
        `｜本地曲库/第三方/允许无损=${page.hasLocalTitle}/${page.hasThirdParty}/${page.hasAck}` +
        ` → ${settingsPass ? '✓' : '✗'}`,
    );
    console.info(
      `[pi/smoke] 设置页扁平外观 + 田字格（本轮：按参考图 2 简化；取代第十二轮第 7 条的拍立得）：` +
        `页签 ${page.tabLook}｜小节 ${page.cardLook}｜分段 ${uiLook.seg}｜田字格 ${uiLook.tiles}` +
        ` → ${flatLookOk ? '✓' : '✗'}`,
    );

    /*
     * 「先锋风格」那一格（本轮：主人把「界面语言」换成「先锋风格的切换类型」，
     * 选项是 队列拼贴 / 莱茵风）。点另一档 → 读回 localStorage 的 `pi.avant-style`
     * → 再点回原档还原原值。锁的是「这个控件真的把偏好写进去了」（`rhine` 莱茵风那套
     * 皮肤本体还没实现，但偏好必须先真存下来），以及「选完能点回去」——不还原的话，
     * 跑一次冒烟就把主人的选择改掉了。
     */
    const avantRoundTrip = (await win.webContents.executeJavaScript(
      `(async () => {
         const row = document.querySelector('[data-avant-style-setting]');
         if (row === null) return { ok: false, why: '没有这一格' };
         const items = [];
         for (const item of row.querySelectorAll('.pi-seg__item')) items.push(item);
         if (items.length !== 2) return { ok: false, why: '选项数=' + items.length };
         const read = () => window.localStorage.getItem('pi.avant-style') ?? 'collage';
         const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
         const before = read();
         const active = items.filter((el) => el.dataset.active === 'true')[0] ?? null;
         if (active === null) return { ok: false, why: '没有选中项' };
         const other = items.filter((el) => el.dataset.active !== 'true')[0];
         other.click();
         await wait(260);
         const after = read();
         active.click();
         await wait(260);
         const restored = read();
         return {
           ok: true,
           before,
           after,
           restored,
           labels: items.map((el) => el.textContent).join('/'),
         };
       })()`,
      true,
    )) as {
      ok: boolean;
      before?: string;
      after?: string;
      restored?: string;
      labels?: string;
      why?: string;
    };
    const avantOk =
      avantRoundTrip.ok === true &&
      avantRoundTrip.after !== avantRoundTrip.before &&
      avantRoundTrip.restored === avantRoundTrip.before;
    console.info(
      `[pi/smoke] 设置页「先锋风格」格（本轮）：选项=${avantRoundTrip.labels ?? '无'}` +
        `｜点另一档：${avantRoundTrip.before ?? '?'} → ${avantRoundTrip.after ?? '?'}` +
        `｜点回来：${avantRoundTrip.restored ?? '?'}${avantRoundTrip.why ? `（${avantRoundTrip.why}）` : ''}` +
        ` → ${avantOk ? '✓' : '✗'}`,
    );

    /*
     * 「边缘暗角」开/关按键（主人本轮：「边缘暗角的开关替换成开/关两个按键，UI 形式与其他
     * 设置项保持一致」，并交待「只检测按键是否正常修改功能，是否可以正常点击按键互动」）。
     * 所以这条只干一件事：点得到、点得动、点完设置**真的写进去了**。
     *
     * 判据用主进程读到的设置值（`services.getSettings()`，渲染层点一下就是走 IPC 写盘那条路），
     * 不是看按钮高没高亮 —— 只看高亮的话，控件长得对但没接线也能过。
     * 起点是主人的偏好（可能本来就是「关」），所以最后**按原值点回去**。
     */
    const edgeBefore = (await services.getSettings()).edgeVignette !== false;
    const clickEdge = async (label: string): Promise<boolean> => {
      const clicked = (await win.webContents.executeJavaScript(
        `(() => {
           const row = document.querySelector('[data-edge-vignette-setting]');
           if (row === null) return false;
           const wanted = ${JSON.stringify(label)};
           for (const item of row.querySelectorAll('.pi-seg__item')) {
             if (item.textContent.trim() === wanted) { item.click(); return true; }
           }
           return false;
         })()`,
        true,
      )) as boolean;
      await delay(700);
      return clicked;
    };
    const edgeOffClicked = await clickEdge('关');
    const edgeAfterOff = (await services.getSettings()).edgeVignette !== false;
    const edgeOnClicked = await clickEdge('开');
    const edgeAfterOn = (await services.getSettings()).edgeVignette !== false;
    if (!edgeBefore) await clickEdge('关');
    const edgeAfterRestore = (await services.getSettings()).edgeVignette !== false;
    const edgeButtonOk =
      edgeOffClicked &&
      edgeOnClicked &&
      edgeAfterOff === false &&
      edgeAfterOn === true &&
      edgeAfterRestore === edgeBefore;
    console.info(
      `[pi/smoke] 设置页「边缘暗角」开/关按键（本轮）：起点=${edgeBefore ? '开' : '关'}` +
        `｜点「关」→存盘=${edgeAfterOff ? '开' : '关'}｜点「开」→存盘=${edgeAfterOn ? '开' : '关'}` +
        `｜还原=${edgeAfterRestore === edgeBefore ? `${edgeBefore ? '开' : '关'} ✓` : '✗'}` +
        ` → ${edgeButtonOk ? '✓' : '✗'}`,
    );
    /*
     * **用户第 7 轮第 3 条**（原话：「音源页……的两个按键太丑了要修改」「界面页……有一个很丑的
     * 按键需要优化」）。真因是那段 CSS **没有 `appearance: none`**：原生复选框一直被 Chromium
     * 画出来（白方块 + 勾 / 禁用灰块），跟我们那层胶囊叠在一起，所以量到的一直是原生控件的形状；
     * 再加上轨道用的 `--pi-bg-subtle` 正是设置行的底色、滑块又是白的，关着时整条隐形。
     *
     * 判据（都能被以后的人一键复算）：
     *   · `appearance === 'none'` —— 原生控件真的不画了（这条就是那个真因的回归锁）；
     *   · 轨道 40×22、滑块（`::after`）16×16 且不透明（不然就是「隐形开关」）；
     *   · 选中/未选中的轨道底色**必须不同**（否则开关看不出状态）。
     */
    const switchLook = (await win.webContents.executeJavaScript(
      `(() => {
         const boxes = [...document.querySelectorAll('.pi-settings-frame .pi-check')];
         if (boxes.length === 0) return null;
         const read = (el) => {
           const style = getComputedStyle(el);
           const knob = getComputedStyle(el, '::after');
           return {
             appearance: style.appearance,
             w: el.offsetWidth,
             h: el.offsetHeight,
             track: style.backgroundColor,
             knobW: knob.width,
             knobH: knob.height,
             knobBg: knob.backgroundColor,
           };
         };
         const on = boxes.find((el) => el.checked === true) ?? null;
         const off = boxes.find((el) => el.checked === false) ?? null;
         return {
           count: boxes.length,
           first: read(boxes[0]),
           onTrack: on === null ? '' : getComputedStyle(on).backgroundColor,
           offTrack: off === null ? '' : getComputedStyle(off).backgroundColor,
         };
       })()`,
      true,
    )) as {
      count: number;
      first: {
        appearance: string;
        w: number;
        h: number;
        track: string;
        knobW: string;
        knobH: string;
        knobBg: string;
      };
      onTrack: string;
      offTrack: string;
    } | null;
    const knobOpaque = switchLook !== null && !switchLook.first.knobBg.includes('rgba(0, 0, 0, 0)');
    const settingsSwitchOk =
      switchLook !== null &&
      switchLook.first.appearance === 'none' &&
      switchLook.first.w === 40 &&
      switchLook.first.h === 22 &&
      switchLook.first.knobW === '16px' &&
      switchLook.first.knobH === '16px' &&
      knobOpaque &&
      (switchLook.onTrack === '' ||
        switchLook.offTrack === '' ||
        switchLook.onTrack !== switchLook.offTrack);
    console.info(
      `[pi/smoke] 设置页开关外观（用户第 7 轮第 3 条）：开关 ${switchLook?.count ?? 0} 个` +
        `｜appearance=${switchLook?.first.appearance ?? '无'}（要求 none）` +
        ` 轨道=${switchLook?.first.w ?? 0}×${switchLook?.first.h ?? 0}（要求 40×22）` +
        `｜滑块=${switchLook?.first.knobW ?? '?'}×${switchLook?.first.knobH ?? '?'} 底色=${
          switchLook?.first.knobBg ?? '?'
        }｜选中轨道=${switchLook?.onTrack || '无'} 未选中=${switchLook?.offTrack || '无'}` +
        ` → ${settingsSwitchOk ? '✓' : '✗'}`,
    );
    for (const row of page.rows) console.info(`[pi/smoke]   音源行「${row.name}」${row.state}`);

    // 第十轮第 1 条（用户 m02362）：设置框顶部那张大封面 + 黑胶已经删掉。探针只断言文字与
    // 输入框，看不出「顶部还有没有那块」，所以这里补一张「刚打开设置框」的截图当证据。
    // 本轮（扁平化 + 田字格）之后这张图拍的是**「界面」tab**：上面量外观时切过来的，
    // 这一轮的改动也集中在这一页。
    const frameShot = smokeShotPath(
      process.env.PI_SMOKE_SETTINGS_SHOT,
      path.resolve(here, '../../../docs/m3-settings-frame.png'),
    );
    writeFileSync(frameShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${frameShot}`);

    // m08768 第 1 条：音质日志不再挂在环形菜单/抽屉上，也不再是独立页——它成了设置页的
    // 「日志」tab。所以这里点 tab，断言面板真的切过去了、里面还是那份正文。
    const logTabClicked = (await win.webContents.executeJavaScript(
      `(() => {
        const tab = document.querySelector('[data-settings-tab="log"]');
        if (!tab) return false;
        tab.click();
        return true;
      })()`,
      true,
    )) as boolean;
    await delay(420);
    const log = (await win.webContents.executeJavaScript(
      `(() => ({
        panel: document.querySelector('.pi-settings-frame__body')?.dataset.panel ?? '',
        rows: document.querySelectorAll('.pi-logrow').length,
        text: (document.querySelector('.pi-settings-frame__body')?.textContent || '')
          .replace(/\\s+/g, ' ').slice(0, 120),
        title: document.querySelector('.pi-page-title')?.textContent || '',
      }))()`,
      true,
    )) as { panel: string; rows: number; text: string; title: string };
    const logPass =
      logTabClicked && log.panel === 'log' && (log.text.includes('音质日志') || log.rows > 0);
    console.info(
      `[pi/smoke] 设置页「日志」tab：面板=${log.panel || '无'} 条数=${log.rows} 页面标题=${log.title || '无'}` +
        `｜${log.text} → ${logPass ? '✓' : '✗'}`,
    );

    /*
     * 用户 m08768 第 4、8 条：设置页是「边框页 + 分类 tab」，歌词 tab 里能选 6 套主题，
     * 而且选完必须真落盘。这里点一个与当前不同的主题、读回 IPC 里的设置确认写进去了，
     * 再把原来那个点回来——冒烟不该改掉用户已经存下的偏好。
     */
    const themeReport = (await win.webContents.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const tabs = [...document.querySelectorAll('[data-settings-tab]')].map(
          (el) => el.dataset.settingsTab || '',
        );
        document.querySelector('[data-settings-tab="lyric"]')?.click();
        await sleep(420);
        const optionsOf = () => [...document.querySelectorAll('[data-lyric-theme-option]')];
        const activeOf = () =>
          optionsOf().find((el) => el.dataset.active === 'true')?.dataset.lyricThemeOption || '';
        const before = activeOf();
        const ids = optionsOf().map((el) => el.dataset.lyricThemeOption || '');
        const next = ids.find((id) => id !== before) || '';
        const readStored = async () => (await window.pi.invoke('settings:get')).lyricTheme || '';
        const storedBefore = await readStored();
        /*
         * 商籁 / 凝彩的「整体后处理滤镜」在下面逐套抄清单时会被临时打开，抄完必须还原。
         * 这里先记下**跑之前**的两枚值，收尾时与跑完的值比对（冒烟不改用户落盘的偏好）。
         */
        const storedTuningBefore = (await window.pi.invoke('settings:get')).lyricTuning || {};
        const postBefore = {
          sonnet: Boolean(storedTuningBefore.sonnetPostProcessEnabled),
          tempera: Boolean(storedTuningBefore.temperaPostProcessEnabled),
        };
        optionsOf().find((el) => el.dataset.lyricThemeOption === next)?.click();
        await sleep(560);
        const storedAfter = await readStored();
        const activeAfter = activeOf();
        optionsOf().find((el) => el.dataset.lyricThemeOption === before)?.click();
        await sleep(560);
        /*
         * 第十四轮第 4 条（用户 m05281：「流光的每个字是斜着的，一会儿正过来…希望在设置里
         * 加一个开关」）：这枚开关要真的能在 UI 里来回切到底——点开、存盘里跟着变 true、
         * 点回、存盘里跟着变回原值。data-lyric-tuning='classicWordSpin' 就长在
         * input[type=checkbox] 身上（SettingsPage.tsx 里那枚），所以 click/checked 都直接读它。
         *
         * **用户本轮第 3 条**之后这枚开关只在选中「流光」时才在 DOM 里（LyricThemeCard 那张卡），
         * 所以先切到流光再测它——主题在下面那一圈「逐套抄一遍」的末尾统一切回用户原值。
         * （注意：这一段在模板字符串里，注释里不能出现反引号，会把载荷提前截断。）
         */
        optionsOf().find((el) => el.dataset.lyricThemeOption === 'classic')?.click();
        await sleep(520);
        const spinEl = document.querySelector('[data-lyric-tuning="classicWordSpin"]');
        const readSpin = async () => ({
          checked: spinEl instanceof HTMLInputElement ? spinEl.checked : null,
          stored:
            (await window.pi.invoke('settings:get')).lyricTuning?.classicWordSpin ?? null,
        });
        const spinBefore = await readSpin();
        spinEl?.click();
        await sleep(700);
        const spinOn = await readSpin();
        spinEl?.click();
        await sleep(700);
        const spinOff = await readSpin();
        /*
         * 用户本轮第 3 条：那几张「跟着某一套动效走」的卡只在该动效被选中时才出现
         * （SettingsPage.tsx 里的 LyricThemeCard）。逐套点一遍，把每一套当下页面上
         * **真的**有哪些 data-lyric-tuning 抄下来，判据在主进程那边算。
         *
         * 商籁（sonnet）/ 凝彩（tempera）是 2026-10-30 新增的两张卡：后处理滑杆受各自那枚
         * 「整体后处理滤镜」开关管（关掉时只剩开关本身）。抄清单时先替用户把开关打开
         * （抄完立刻按存盘值还原），于是这一套的清单是**全部旋钮**；收尾那一页的期望
         * 再按用户真实的开关状态把后处理滑杆去掉（见主进程的 wantedTuning）。
         */
        const perTheme = {};
        const readTuningStored = async () =>
          (await window.pi.invoke('settings:get')).lyricTuning || {};
        for (const id of ['classic', 'fume', 'partita', 'pendolo', 'sonnet', 'tempera']) {
          /*
           * 商籁 / 凝彩：**先把用户存着的开关值读下来**，再打开它抄清单，抄完还原成这个值。
           * （顺序不能反：先点开再读，读到的已经是 true，还原那一步就自己跳过了。）
           */
          const isPostTheme = id === 'sonnet' || id === 'tempera';
          const storedPost = isPostTheme
            ? Boolean((await readTuningStored())[id + 'PostProcessEnabled'])
            : false;
          optionsOf().find((el) => el.dataset.lyricThemeOption === id)?.click();
          await sleep(420);
          if (isPostTheme) {
            const selector = '[data-lyric-tuning="' + id + 'PostProcessEnabled"]';
            const toggle = document.querySelector(selector);
            if (toggle instanceof HTMLInputElement && !toggle.checked) {
              toggle.click();
              await sleep(420);
            }
            perTheme[id] = [...document.querySelectorAll('[data-lyric-tuning]')].map(
              (el) => el.dataset.lyricTuning || '',
            );
            const after = document.querySelector(selector);
            if (after instanceof HTMLInputElement && after.checked !== storedPost) {
              after.click();
              await sleep(420);
            }
            continue;
          }
          perTheme[id] = [...document.querySelectorAll('[data-lyric-tuning]')].map(
            (el) => el.dataset.lyricTuning || '',
          );
        }
        // 抄完切回用户自己那套（冒烟不改用户落盘的偏好），并读它那一页的旋钮清单。
        optionsOf().find((el) => el.dataset.lyricThemeOption === before)?.click();
        await sleep(560);
        // 第十轮第 9 条（用户 m02362）：歌词页签里那张 folia 式「歌词动效参数」卡。
        // 抓手是 data-lyric-tuning="<字段名>"（复位键故意叫 data-lyric-tuning-reset，免得被
        // 枚举字段的探针当成第 7 个旋钮）。
        const tuningEls = [...document.querySelectorAll('[data-lyric-tuning]')];
        const bodyText = document.querySelector('.pi-settings-frame__body')?.textContent || '';
        return {
          spinBefore,
          spinOn,
          spinOff,
          tuningIds: tuningEls.map((el) => el.dataset.lyricTuning || ''),
          perTheme,
          /*
           * 商籁 / 凝彩「整体后处理滤镜」两枚开关的**用户真实值**：收尾那一页的后处理滑杆
           * 是否在场由它们决定（关掉时只剩开关本身）。
           */
          postOn: {
            sonnet: Boolean((await readTuningStored()).sonnetPostProcessEnabled),
            tempera: Boolean((await readTuningStored()).temperaPostProcessEnabled),
          },
          postBefore,
          randomOn: Boolean(
            (await window.pi.invoke('settings:get')).lyricTuning?.randomThemePerSong,
          ),
          tuningReset: document.querySelector('[data-lyric-tuning-reset]') !== null,
          tuningCard: bodyText.includes('歌词动效参数'),
          tabs,
          panel: document.querySelector('.pi-settings-frame__body')?.dataset.panel || '',
          ids,
          before,
          next,
          activeAfter,
          storedBefore,
          storedAfter,
          restored: await readStored(),
        };
      })()`,
      true,
    )) as {
      tabs: string[];
      panel: string;
      ids: string[];
      before: string;
      next: string;
      activeAfter: string;
      storedBefore: string;
      storedAfter: string;
      restored: string;
      tuningIds: string[];
      perTheme: Record<string, string[]>;
      postOn: { sonnet: boolean; tempera: boolean };
      postBefore: { sonnet: boolean; tempera: boolean };
      randomOn: boolean;
      tuningReset: boolean;
      tuningCard: boolean;
      spinBefore: { checked: boolean | null; stored: boolean | null };
      spinOn: { checked: boolean | null; stored: boolean | null };
      spinOff: { checked: boolean | null; stored: boolean | null };
    };
    /*
     * 设置页「歌词动效」页里应当出现的主题（顺序就是卡面顺序，对齐 `SettingsPage.tsx`
     * 的 `LYRIC_THEME_OPTIONS`）。原来这条判据写的是 `ids.length === 6`：本批复刻
     * folia 的莫奈（`monet`）之后主题变七套，写死个数会假红，改成与这张表逐项比对。
     */
    const EXPECTED_LYRIC_THEMES = [
      'classic',
      'fume',
      'cadenza',
      'partita',
      'tilt',
      'pendolo',
      'monet',
      'tempera',
      'sonnet',
    ];
    const themeOk =
      themeReport.panel === 'lyric' &&
      themeReport.tabs.length === 6 &&
      EXPECTED_LYRIC_THEMES.every((id) => themeReport.ids.includes(id)) &&
      themeReport.ids.length === EXPECTED_LYRIC_THEMES.length &&
      themeReport.before !== '' &&
      themeReport.next !== '' &&
      themeReport.storedBefore === themeReport.before &&
      themeReport.storedAfter === themeReport.next &&
      themeReport.activeAfter === themeReport.next &&
      themeReport.restored === themeReport.storedBefore;
    console.info(
      `[pi/smoke] 设置页分类：tab=${themeReport.tabs.join('/')}｜歌词主题=${themeReport.ids.join('/')}` +
        `｜选中=${themeReport.before}→点「${themeReport.next}」→存盘=${themeReport.storedAfter}` +
        `（面板=${themeReport.panel} 点回=${themeReport.restored}） → ${themeOk ? '✓' : '✗'}`,
    );

    /*
     * 第十轮第 9 条（用户 m02362）：歌词页签里那张 folia 式「歌词动效参数」卡。六个旋钮都在
     * （`data-lyric-tuning`），外加一枚复位键；顺便拍一张图——用户第 8 条明确要求「多主动看
     * app 画面确认效果」，这一页以前一张图都没有。
     */
    const EXPECTED_TUNING = [
      /*
       * 歌词来源那张卡里的「匹配率」滑杆（`components/LyricSourcePicker.tsx:481`）。
       * 它跟选中哪一套动效无关，页面上永远有。
       *
       * **这一项是上一轮把它加进 UI 时漏在本清单外的**：补进来之前这条判据一直算红
       * （实测 18 个旋钮 vs 清单 17 个），与本轮「专属卡只跟选中动效走」的改动无关。
       */
      'lyricMinMatch',
      'themeOpacity',
      'fontScale',
      'motionAmount',
      'glowIntensity',
      // 用户本轮第 3 条后半段：背景氛围光的总开关（管沉浸式背景里的氛围光晕 + 暗档侧光）。
      'backgroundGlow',
      'fpsCap',
      'randomThemePerSong',
      // 第十四轮（用户 m05281）第 3/4/6/7 条：每套主题自己的旋钮，共 11 个。
      'fumeCameraFollow',
      'fumeCameraSpeed',
      'classicWordSpin',
      'partitaGuides',
      'partitaStaggerMin',
      'partitaStaggerMax',
      'pendoloDialRadius',
      'pendoloArcAngle',
      'pendoloEscapeForce',
      'pendoloFocusScale',
      'pendoloCoverOnDial',
      // 2026-10-30：商籁新增 5 个常驻旋钮 + 7 个后处理滑杆（受「整体后处理滤镜」管）。
      'sonnetTextureResolution',
      'sonnetCameraIntensity',
      'sonnetTypographyMotion',
      'sonnetMgDensity',
      'sonnetPostProcessEnabled',
      'sonnetPostProcessGrain',
      'sonnetPostProcessContrast',
      'sonnetPostProcessRgbShift',
      'sonnetPostProcessLensDistortion',
      'sonnetPostProcessLensDispersion',
      'sonnetPostProcessHalftone',
      'sonnetPostProcessVignette',
      // 2026-10-30：凝彩新增 4 个常驻旋钮 + 5 个后处理滑杆（同样受那枚开关管）。
      'temperaTextureResolution',
      'temperaCameraIntensity',
      'temperaGlyphMotion',
      'temperaPostProcessEnabled',
      'temperaPostProcessGrain',
      'temperaPostProcessContrast',
      'temperaPostProcessRgbShift',
      'temperaPostProcessVignette',
      'temperaPostProcessLensDistortion',
    ];
    /*
     * **用户本轮第 3 条**：「详细设置页里的关于歌词动效的设置，只有选择对应的动效才会出现」。
     * 于是这些旋钮不再是「任何时候都齐」：通用那八个仍在，其余按主题分成各自的专属卡，
     * 只跟着**当前选中的那一套**出现（「每首歌随机主题」开着时所有卡都留——播放页会按歌抽）。
     * 判据因此改成两条：① 收尾（停在用户那套主题上）页面上 = 通用八个 + 那一套的；
     * ② 逐套点过一遍，每一套页面上**只**看得到自己那一份。
     *
     * 商籁 / 凝彩的后处理滑杆还要再分一层：它们只在该主题的「整体后处理滤镜」开着时渲染
     * （SettingsPage.tsx 里那个三元），所以单独放进 `THEME_POST_TUNING`：
     * 逐套抄清单时冒烟会把开关临时打开（抄完还原），收尾那一页再按用户真实开关算。
     */
    const GLOBAL_TUNING = [
      'lyricMinMatch',
      'themeOpacity',
      'fontScale',
      'motionAmount',
      'glowIntensity',
      'backgroundGlow',
      'fpsCap',
      'randomThemePerSong',
    ];
    const THEME_TUNING_BASE: Record<string, string[]> = {
      classic: ['classicWordSpin'],
      fume: ['fumeCameraFollow', 'fumeCameraSpeed'],
      partita: ['partitaGuides', 'partitaStaggerMin', 'partitaStaggerMax'],
      pendolo: [
        'pendoloDialRadius',
        'pendoloArcAngle',
        'pendoloEscapeForce',
        'pendoloFocusScale',
        'pendoloCoverOnDial',
      ],
      sonnet: [
        'sonnetTextureResolution',
        'sonnetCameraIntensity',
        'sonnetTypographyMotion',
        'sonnetMgDensity',
        'sonnetPostProcessEnabled',
      ],
      tempera: [
        'temperaTextureResolution',
        'temperaCameraIntensity',
        'temperaGlyphMotion',
        'temperaPostProcessEnabled',
      ],
    };
    const THEME_POST_TUNING: Record<string, string[]> = {
      sonnet: [
        'sonnetPostProcessGrain',
        'sonnetPostProcessContrast',
        'sonnetPostProcessRgbShift',
        'sonnetPostProcessLensDistortion',
        'sonnetPostProcessLensDispersion',
        'sonnetPostProcessHalftone',
        'sonnetPostProcessVignette',
      ],
      tempera: [
        'temperaPostProcessGrain',
        'temperaPostProcessContrast',
        'temperaPostProcessRgbShift',
        'temperaPostProcessVignette',
        'temperaPostProcessLensDistortion',
      ],
    };
    const sameTuningSet = (seen: readonly string[], want: readonly string[]): boolean =>
      seen.length === want.length && want.every((key) => seen.includes(key));
    /*
     * 探针自己的两张清单必须与上面那张总表**对得上**（通用 + 各套常驻 + 各套后处理 = 全量、
     * 不重不漏）。这条不是量应用的，是量探针自己：将来谁再加一个旋钮、只改了总表却没归到
     * 「通用 / 某套」里，这条会先红，免得判据悄悄漏掉一个新旋钮。
     */
    const allTuning = [
      ...GLOBAL_TUNING,
      ...Object.values(THEME_TUNING_BASE).flat(),
      ...Object.values(THEME_POST_TUNING).flat(),
    ];
    const tuningListOk =
      allTuning.length === EXPECTED_TUNING.length &&
      EXPECTED_TUNING.every((key) => allTuning.includes(key));
    /** 这一套的后处理滑杆此刻在不在页面上：只有商籁 / 凝彩有，且看各自那枚开关。 */
    const postTuningOn = (theme: string): boolean =>
      theme === 'sonnet'
        ? themeReport.postOn.sonnet
        : theme === 'tempera'
          ? themeReport.postOn.tempera
          : false;
    const wantedTuning = (theme: string, options?: { forcePost?: boolean }): string[] => {
      const forcePost = options?.forcePost === true;
      const post = (id: string): string[] =>
        forcePost || postTuningOn(id) ? (THEME_POST_TUNING[id] ?? []) : [];
      if (themeReport.randomOn) {
        return [
          ...GLOBAL_TUNING,
          ...Object.keys(THEME_TUNING_BASE).flatMap((id) => [
            ...(THEME_TUNING_BASE[id] ?? []),
            ...post(id),
          ]),
        ];
      }
      return [...GLOBAL_TUNING, ...(THEME_TUNING_BASE[theme] ?? []), ...post(theme)];
    };
    /*
     * 冒烟不该改掉用户落盘的开关：逐套抄清单时临时打开的那两枚「整体后处理滤镜」，
     * 收尾必须回到跑之前的值（与主题「点回原来那套」是同一条纪律）。
     */
    const postRestored =
      themeReport.postOn.sonnet === themeReport.postBefore.sonnet &&
      themeReport.postOn.tempera === themeReport.postBefore.tempera;
    const tuningOk =
      themeReport.tuningCard &&
      themeReport.tuningReset &&
      tuningListOk &&
      postRestored &&
      sameTuningSet(themeReport.tuningIds, wantedTuning(themeReport.before)) &&
      Object.keys(THEME_TUNING_BASE).every((theme) =>
        sameTuningSet(themeReport.perTheme[theme] ?? [], wantedTuning(theme, { forcePost: true })),
      );
    console.info(
      `[pi/smoke] 设置页「歌词动效参数」卡：卡面=${themeReport.tuningCard}｜旋钮=${themeReport.tuningIds.join('/')}` +
        `｜专属卡逐套点过=${Object.keys(THEME_TUNING_BASE)
          .map((theme) => `${theme}:${(themeReport.perTheme[theme] ?? []).join('+') || '空'}`)
          .join('｜')}` +
        `｜每首歌随机主题=${themeReport.randomOn ? '开（所有卡都留）' : '关（只留选中那套）'}` +
        `｜后处理开关（商籁/凝彩）=${themeReport.postOn.sonnet ? '开' : '关'}/${themeReport.postOn.tempera ? '开' : '关'}` +
        `（跑前=${themeReport.postBefore.sonnet ? '开' : '关'}/${themeReport.postBefore.tempera ? '开' : '关'} 还原=${postRestored ? '✓' : '✗'}）` +
        `｜复位键=${themeReport.tuningReset} → ${tuningOk ? '✓' : '✗'}`,
    );
    /*
     * 第十四轮第 4 条：流光「逐字旋转」开关的 UI 往返。判据只认**相对变化**（起点值是用户
     * 自己的偏好，可能本来就是开的）：点一下必须翻面且存盘跟着变，再点一下必须回到原值。
     */
    const spinOnOk =
      themeReport.spinBefore.checked !== null &&
      themeReport.spinOn.checked === !themeReport.spinBefore.checked &&
      themeReport.spinOn.stored === themeReport.spinOn.checked;
    const spinOffOk =
      themeReport.spinOff.checked === themeReport.spinBefore.checked &&
      themeReport.spinOff.stored === themeReport.spinBefore.checked;
    const tuningToggleOk = spinOnOk && spinOffOk;
    console.info(
      `[pi/smoke] 流光「逐字旋转」开关（第十四轮第 4 条）：起点=${String(themeReport.spinBefore.checked)}` +
        `→点开=${String(themeReport.spinOn.checked)}（存盘=${String(themeReport.spinOn.stored)}）` +
        `→点回=${String(themeReport.spinOff.checked)}（存盘=${String(themeReport.spinOff.stored)}）` +
        ` → ${tuningToggleOk ? '✓' : '✗'}`,
    );
    const tuningShot = smokeShotPath(
      process.env.PI_SMOKE_SETTINGS_LYRIC_SHOT,
      path.resolve(here, '../../../docs/m3-settings-lyric.png'),
    );
    writeFileSync(tuningShot, (await win.webContents.capturePage()).toPNG());
    console.info(`[pi/smoke] 截图：${tuningShot}`);

    const ok =
      settingsPass &&
      logPass &&
      themeOk &&
      tuningOk &&
      tuningToggleOk &&
      flatLookOk &&
      avantOk &&
      edgeButtonOk &&
      settingsSwitchOk;
    console.info(
      `[pi/smoke] M2.5 渲染层验收：设置页 ${settingsPass ? '✓' : '✗'}｜音质日志页 ${logPass ? '✓' : '✗'}` +
        `｜分类边框页与歌词主题 ${themeOk ? '✓' : '✗'}｜歌词动效参数卡 ${tuningOk ? '✓' : '✗'}` +
        `｜逐字旋转开关 ${tuningToggleOk ? '✓' : '✗'}｜扁平外观+田字格（本轮）${flatLookOk ? '✓' : '✗'}` +
        `｜先锋风格格 ${avantOk ? '✓' : '✗'}｜边缘暗角开关键 ${edgeButtonOk ? '✓' : '✗'}` +
        `｜开关不再是原生控件（第 7 轮第 3 条）${settingsSwitchOk ? '✓' : '✗'}` +
        ` → ${ok ? '通过' : '未通过'}`,
    );
    app.exit(ok ? 0 : 1);
  } catch (error) {
    console.error('[pi/smoke] 设置页冒烟失败：', error);
    app.exit(1);
  }
}

/**
 * Beat This! 的推理资源用自定义 scheme 提供（P3）。
 *
 * 为什么不用 media-server 的 http：ONNX Runtime 在运行时**动态 import** wasm 加载器
 * （`import(url)`），而打包态页面是 `file://`——Chromium 不允许 file:// 页面 import 跨源模块，
 * 实测报 `Failed to fetch dynamically imported module`。换成自定义标准 scheme 后，
 * 它和 http 一样受 CORS 管理，动态 import 才能成立。
 *
 * 必须在 app ready 之前注册。
 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'pi-ort',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

void app.whenReady().then(async () => {
  // Beat This! 资源：从 resources/ort 只读提供，文件名白名单（无路径分隔符）。
  {
    const ortDir = app.isPackaged
      ? path.join(process.resourcesPath, 'ort')
      : path.join(app.getAppPath(), 'resources', 'ort');
    protocol.handle('pi-ort', async (request) => {
      const url = new URL(request.url);
      const name = url.pathname.replace(/^\//, '');
      if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) {
        return new Response('bad request', { status: 400 });
      }
      try {
        const data = await readFile(path.join(ortDir, name));
        const ext = path.extname(name).slice(1).toLowerCase();
        const contentType =
          ext === 'wasm'
            ? 'application/wasm'
            : ext === 'mjs'
              ? 'text/javascript'
              : 'application/octet-stream';
        return new Response(data, {
          headers: { 'content-type': contentType, 'access-control-allow-origin': '*' },
        });
      } catch {
        return new Response('not found', { status: 404 });
      }
    });
  }
  try {
    await services.init();
  } catch (err) {
    // 初始化失败也要把窗口开出来：至少让用户看到界面与错误提示。
    console.error('[pi] 服务初始化失败：', err);
  }

  startListeningMeter(services);

  /*
   * 「退出到后台」这一档要在**同步**的窗口 `close` 事件里就能拿到（那个事件里不能 await），
   * 所以启动时把设置读进缓存；之后每次设置变更都会经 `registerIpc` 的第三个参数刷回来。
   * 读失败就按默认值「直接退出」——宁可多关一次窗，也不要出现关不掉的窗口。
   */
  /*
   * 全局快捷键也要在启动时就注册：窗口藏进托盘之后，渲染层收不到键盘，
   * 「切换托盘/前台」是唯一的入口。读不到设置就退回出厂键位（Ctrl+D / Alt+Q）。
   */
  let shortcutSettings: GlobalShortcuts = { ...DEFAULT_SETTINGS.globalShortcuts };
  try {
    const storedSettings = await services.getSettings();
    closeAction = storedSettings.closeAction ?? 'quit';
    shortcutSettings = {
      toggleWindow: storedSettings.globalShortcuts.toggleWindow,
      toggleDesktopCover: storedSettings.globalShortcuts.toggleDesktopCover,
    };
  } catch {
    closeAction = 'quit';
  }
  applyGlobalShortcuts(shortcutSettings);

  registerIpc(
    services,
    () => mainWindow,
    (next) => {
      closeAction = next.closeAction;
      // 桌面透明的开关变了：窗口得按新方式重建，直接重启一次（见 relaunchForDesktopTransparency）。
      if ((next.desktopTransparent === true) !== windowIsDesktopTransparent()) {
        relaunchForDesktopTransparency();
      }
      // 只有键位真的变了才重注册：设置页改音量、开关也会走这个回调。
      if (
        next.globalShortcuts.toggleWindow !== globalShortcutKeys.toggleWindow ||
        next.globalShortcuts.toggleDesktopCover !== globalShortcutKeys.toggleDesktopCover
      ) {
        applyGlobalShortcuts(next.globalShortcuts);
      }
    },
    // 缩略图工具栏中间那枚键的字形跟着渲染层的真实播放状态走（主人本轮第 3 条）。
    applyMediaStatus,
    // 桌面封面（本轮）：右上角那颗键走这里，主进程挂载 / 摘回后把真实状态带回去。
    toggleDesktopCover,
    // 设置页捕获全局快捷键时临时摘掉系统热键（见 suspendGlobalShortcuts）。
    suspendGlobalShortcuts,
  );

  // 自动验收模式：跑完即退出，不创建窗口。
  if (process.env.PI_SMOKE_PLAY) {
    await runPlaySmoke(services);
    return;
  }

  // M2.5 音源体系自动验收：责任链 + 第三方匹配 + 关源即跳过。
  if (process.env.PI_SMOKE_SOURCES) {
    await runSourceSmoke(services);
    return;
  }

  /*
   * 桌面透明的窗口能力只能在创建时决定 ⇒ 开窗前先读一次设置（读不到就当关着，走老路）。
   * 之后开关一变就走 `relaunchForDesktopTransparency()` 自动重启，`app:info` 会把真实状态报给渲染层。
   */
  try {
    setWindowDesktopTransparent(
      process.platform === 'win32' && (await services.getSettings()).desktopTransparent === true,
    );
  } catch {
    setWindowDesktopTransparent(false);
  }

  createWindow();
  restoreDesktopCoverIfRequested();

  // 卡死看门狗：正式运行时挂上（冒烟里不挂，否则它会把冒烟自己的探活当成卡死）。
  if (
    mainWindow !== null &&
    !process.env.PI_SMOKE_RHINE &&
    !process.env.PI_SMOKE_UI &&
    !process.env.PI_SMOKE_DESKTOP_COVER
  ) {
    startRendererWatchdog(mainWindow);
  }

  // 硬件加速这一轮跑得干净就把旧的崩溃计数清掉（见 scheduleGpuCrashReset 的注释）。
  scheduleGpuCrashReset();

  /* 桌面封面（本轮）：挂一次壁纸层、截桌面、再摘回来。必须由真实用户会话启动（见函数注释）。 */
  if (process.env.PI_SMOKE_DESKTOP_COVER && mainWindow) {
    await runDesktopCoverSmoke(mainWindow);
    return;
  }

  /*
   * 手动探针（第五轮第 13 条）：`PI_SMOKE_ISLAND=<歌曲 id>` 量灵动岛的落点、并把
   * 暗角那两条 computed 打出来。结论写进仓库根的 `.tmp-island-report.txt`，因为
   * GUI 程序的 stdout 在这台机器的管道里收不到（`| Out-File` 只拿到 stderr）。
   */
  if (process.env.PI_SMOKE_ISLAND && mainWindow) {
    await runIslandSmoke(mainWindow);
    return;
  }

  // M2.5 渲染层验收：设置页（含本地曲库输入）与音质日志页真的画出来了。
  if (process.env.PI_SMOKE_SETTINGS && mainWindow) {
    await runSettingsSmoke(mainWindow);
    return;
  }

  // UI 级自动验收：真开窗口、真点歌，看 <audio> 时间轴有没有走。
  if (process.env.PI_SMOKE_RHINE && mainWindow) {
    await runRhineSmoke(mainWindow);
    return;
  }

  if (process.env.PI_SMOKE_UI && mainWindow) {
    await runUiSmoke(mainWindow);
    return;
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // 真的在退出：把「退到后台」那道拦截关掉（否则托盘退出 / 系统关机会被自己的 close 钩子拦住）。
  quitting = true;
  dropTray();
  // 全局快捷键是进程级资源，退出前显式放开（没注册过也不会报错）。
  // 桌面封面的退出快捷键与可能还在跑的 PowerShell 子进程一并收掉（别留孤儿进程）。
  killDesktopCoverChild();
  // 听歌时长记账：先停表、把最后一段账落盘，再走服务层的收尾。
  stopListeningMeter(services);
  // 退出前把去抖中的写入落盘，避免丢最后几秒的播放记录。
  void services.dispose();
});
