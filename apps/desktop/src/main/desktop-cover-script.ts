/**
 * 桌面封面的 **PowerShell 脚本与纯换算**（不 import Electron，单测可以直接跑）。
 *
 * 拆出来的原因：`desktop-cover.ts` 要 `import { screen } from 'electron'`，在纯 Node / vitest
 * 里加载不了；而「生成的脚本能不能被 PowerShell 解析、`KEY=VALUE` 能不能解析、DIP→物理像素
 * 换得对不对」全是不依赖 Electron 的纯逻辑，值得用单测钉住（脚本语法写错一次就是
 * 「点了按钮什么都不发生」，在真机上很难看出是哪一层坏的）。
 *
 * 脚本正文的纪律：
 * - **纯 ASCII**：脚本经 `-EncodedCommand`（UTF-16LE base64）传给 PowerShell，本身不怕编码，
 *   但保持 ASCII 让「用记事本打开看一眼」也可读；
 * - 只接收**数字**参数（HWND、矩形、样式），没有可注入的字符串；
 * - 任何一步失败都要么回滚、要么留下 `ERR=...`，由调用方翻成中文。
 */

/** 物理像素矩形（`SetWindowPos` 要的是物理像素，Electron 的 bounds 是 DIP）。 */
export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** `physicalRectOf()` 只要这几个字段，好让单测传一个假 display 进来。 */
export interface DisplayLike {
  scaleFactor: number;
  bounds: { x: number; y: number; width: number; height: number };
}

/**
 * 纯函数：把 PowerShell 的 `KEY=VALUE` 输出解析成对象。
 *
 * 只按**第一处** `=` 切：错误值里可能带 `=`（脚本里写成 `ERR=set-parent err=5`，
 * 整段消息要原样带回界面）。
 */
export function parsePsFields(stdout: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    fields[line.slice(0, at)] = line.slice(at + 1);
  }
  return fields;
}

/**
 * 纯函数：DIP 的显示区域 → PowerShell 要的物理像素矩形。
 *
 * 为什么乘 `scaleFactor`：`SetWindowPos` 的坐标是**物理像素**，Electron 的
 * `bounds` / `screen` 全是 DIP。125% 缩放下不换算就会铺成一块 76% 大小的壁纸。
 * 只取主显示器：见 `desktop-cover.ts` 文件头「已知边界」。
 */
export function physicalRectOf(display: DisplayLike): PhysicalRect {
  const scale = display.scaleFactor > 0 ? display.scaleFactor : 1;
  const { x, y, width, height } = display.bounds;
  return {
    x: Math.round(x * scale),
    y: Math.round(y * scale),
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * P/Invoke 外壳。只声明用得到的函数；`GetWindowLongPtr` 在 64 位才存在，
 * 32 位系统上退回 `GetWindowLong`（本项目只发 x64，留着是为了不在 32 位机器上炸）。
 */
const CSHARP = `
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public static class PiDesk {
  [StructLayout(LayoutKind.Sequential)]
  public struct PiPoint { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct PiRect { public int L; public int T; public int R; public int B; }

  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, IntPtr title);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetParent(IntPtr h, IntPtr parent);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll", SetLastError = true)] static extern bool ClientToScreen(IntPtr h, ref PiPoint p);
  [DllImport("user32.dll", SetLastError = true)] public static extern int GetWindowLongW(IntPtr h, int idx);
  [DllImport("user32.dll", SetLastError = true)] public static extern int SetWindowLongW(IntPtr h, int idx, int val);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW", SetLastError = true)] static extern IntPtr GetWindowLongPtr64(IntPtr h, int idx);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)] static extern IntPtr SetWindowLongPtr64(IntPtr h, int idx, IntPtr val);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out PiRect r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out PiRect r);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(PiPoint p);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);

  public delegate bool EnumProc(IntPtr h, IntPtr lp);

  public static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); GetClassNameW(h, sb, 256); return sb.ToString(); }
  public static long GetStyle(IntPtr h) { return IntPtr.Size == 8 ? GetWindowLongPtr64(h, -16).ToInt64() : (long)GetWindowLongW(h, -16); }
  public static long SetStyle(IntPtr h, long v) { return IntPtr.Size == 8 ? SetWindowLongPtr64(h, -16, new IntPtr(v)).ToInt64() : (long)SetWindowLongW(h, -16, (int)v); }
  /** Children of a window in z-order (top -> bottom), as "class#hwnd:v|class#hwnd:h". */
  public static string DescribeChildren(IntPtr parent) {
    var parts = new List<string>();
    IntPtr c = FindWindowExW(parent, IntPtr.Zero, null, IntPtr.Zero);
    while (c != IntPtr.Zero) {
      parts.Add(ClassOf(c) + "#" + c.ToInt64() + (IsWindowVisible(c) ? ":v" : ":h"));
      c = FindWindowExW(parent, c, null, IntPtr.Zero);
    }
    return string.Join("|", parts);
  }
  /** Which window would receive a click at this screen point (diagnostics only). */
  public static string HitTest(int x, int y) {
    var p = new PiPoint(); p.X = x; p.Y = y;
    IntPtr h = WindowFromPoint(p);
    return h == IntPtr.Zero ? "none" : ClassOf(h) + "#" + h.ToInt64();
  }
  public static IntPtr[] TopLevel() {
    var list = new List<IntPtr>();
    EnumWindows((h, lp) => { list.Add(h); return true; }, IntPtr.Zero);
    return list.ToArray();
  }
  // Client origin is resolved in C#: a PowerShell [ref] to a struct does not give the
  // mutated value back.
  public static int ClientOriginX(IntPtr h) { var p = new PiPoint(); ClientToScreen(h, ref p); return p.X; }
  public static int ClientOriginY(IntPtr h) { var p = new PiPoint(); ClientToScreen(h, ref p); return p.Y; }
  /**
   * Grow/shrink the WINDOW so its CLIENT area is exactly the target rect; returns the
   * measured non-client insets (left,top,right,bottom).
   *
   * Why: even as a WS_CHILD without WS_THICKFRAME, a Chromium window still keeps a
   * non-client ring (8px left/right/bottom, 0 top at 125% DPI on this machine), so the
   * page would stop 8px short of the screen edge and the desktop would show a seam.
   * Measure the ring, then offset/grow the window by it -- the overhang lands off-screen.
   */
  public static string FillClient(IntPtr h, int x, int y, int w, int hh) {
    PiRect wr; GetWindowRect(h, out wr);
    PiRect cr; GetClientRect(h, out cr);
    int cx = ClientOriginX(h);
    int cy = ClientOriginY(h);
    int cw = cr.R - cr.L;
    int ch = cr.B - cr.T;
    int left = cx - wr.L;
    int top = cy - wr.T;
    int right = wr.R - (cx + cw);
    int bottom = wr.B - (cy + ch);
    string insets = left + "," + top + "," + right + "," + bottom;
    if (left == 0 && top == 0 && right == 0 && bottom == 0) return insets;
    bool ok = SetWindowPos(h, IntPtr.Zero, x - left, y - top, w + left + right, hh + top + bottom,
      (uint)0x0070); // SWP_FRAMECHANGED|SWP_SHOWWINDOW|SWP_NOACTIVATE
    if (!ok) return "ERR=fill-client err=" + Marshal.GetLastWin32Error();
    return insets;
  }

  public static bool MakeDpiAware() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return true; } catch (Exception) { }
    try { return SetProcessDPIAware(); } catch (Exception) { return false; }
  }
}
`;

/** PS 里用到的窗口样式位（都在这里写清名字，脚本正文里不再出现裸魔数）。 */
const PS_CONSTANTS = `
$WS_CHILD = [int64]0x40000000
$WS_POPUP = [int64]0x80000000
$WS_VISIBLE = [int64]0x10000000
$WS_CAPTION = [int64]0x00C00000
$WS_THICKFRAME = [int64]0x00040000
$WS_SYSMENU = [int64]0x00080000
$WS_MINIMIZEBOX = [int64]0x00020000
$WS_MAXIMIZEBOX = [int64]0x00010000
$SWP_FRAMECHANGED = [uint32]0x0020
$SWP_SHOWWINDOW = [uint32]0x0040
$SWP_NOACTIVATE = [uint32]0x0010
`;

/**
 * 找壁纸宿主（照 folia 的 `attach.rs` 走）：
 *
 * **目标是图标层下面的 WorkerW**，不是图标层上面。桌面图标因此是系统原生的、照旧可点；
 * 页面自己收不到真实鼠标，改由「鼠标转发器」把事件喂进去（见 `mouse-forward.ts`）。
 * 三条路按「实测能用 → 更老的结构」排：
 * ① `Progman\WorkerW`（Win11 24H2+，含 `WPEDesktopDX11Window` 那套新桌面）——
 *    2026-11-05 在 Windows 11 26200 上实测：整块桌面变成 PI 的播放页，图标浮在上面；
 * ② `Progman` 下、插在图标层下面（新结构但细节有出入的版本，留作后备）；
 * ③ Win10 经典结构：顶层某个 `WorkerW` 底下有 `SHELLDLL_DefView`，它后面那枚才是壁纸宿主。
 */
const PS_FIND_HOST = `
$shell = [PiDesk]::GetShellWindow()
if ($shell -eq [IntPtr]::Zero) { Write-Output 'ERR=no-shell-window'; exit 3 }
$iconView = [PiDesk]::FindWindowExW($shell, [IntPtr]::Zero, 'SHELLDLL_DefView', [IntPtr]::Zero)
$hostWnd = [IntPtr]::Zero
$afterWnd = [IntPtr]::Zero
$mode = 'none'
$wallpaperHost = [PiDesk]::FindWindowExW($shell, [IntPtr]::Zero, 'WorkerW', [IntPtr]::Zero)
if ($wallpaperHost -ne [IntPtr]::Zero -and [PiDesk]::IsWindowVisible($wallpaperHost)) {
  $hostWnd = $wallpaperHost
  $afterWnd = [IntPtr]::Zero
  $mode = 'progman-workerw'
} elseif ($iconView -ne [IntPtr]::Zero -and [PiDesk]::GetParent($iconView) -eq $shell) {
  $hostWnd = $shell
  $afterWnd = $iconView
  $mode = 'progman-below-icons'
} else {
  foreach ($w in [PiDesk]::TopLevel()) {
    if ([PiDesk]::ClassOf($w) -ne 'WorkerW') { continue }
    $def = [PiDesk]::FindWindowExW($w, [IntPtr]::Zero, 'SHELLDLL_DefView', [IntPtr]::Zero)
    if ($def -ne [IntPtr]::Zero) {
      $next = [PiDesk]::FindWindowExW([IntPtr]::Zero, $w, 'WorkerW', [IntPtr]::Zero)
      if ($next -ne [IntPtr]::Zero) { $hostWnd = $next; $afterWnd = [IntPtr]::Zero; $mode = 'workerw-sibling'; break }
    }
  }
}
if ($hostWnd -eq [IntPtr]::Zero) { Write-Output 'ERR=no-wallpaper-host'; exit 4 }
# Report the host even when the next step fails: "which tree did we find?" is the first
# question when SetParent is denied, and it is unavailable after a rollback.
Write-Output ('MODE=' + $mode)
Write-Output ('HOST=' + $hostWnd.ToInt64().ToString())
`;

const PS_PRELUDE = `
$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
${CSHARP}
'@
} catch {
  Write-Output ('ERR=add-type ' + $_.Exception.Message)
  exit 10
}
[void][PiDesk]::MakeDpiAware()
${PS_CONSTANTS}
`;

/**
 * 「挂上去」脚本。
 *
 * 顺序很重要：先 `SetParent` 再改样式 —— 反过来窗口会有一瞬间是「没有父窗口的
 * `WS_CHILD`」，Windows 会把它挂到桌面窗口下面（真踩过：`GetParent` 读出来既不是
 * 我们的宿主、也不是 0）。
 */
export function attachScript(hwnd: string, rect: PhysicalRect): string {
  return `${PS_PRELUDE}
$hwnd = [IntPtr]${hwnd}
if (-not [PiDesk]::IsWindow($hwnd)) { Write-Output 'ERR=target-window-missing'; exit 2 }
${PS_FIND_HOST}

$before = [PiDesk]::GetStyle($hwnd)

# Host client origin: screen coords minus it = child coords (primary is usually 0,0, but do not assume).
$childX = ${rect.x} - ([PiDesk]::ClientOriginX($hostWnd))
$childY = ${rect.y} - ([PiDesk]::ClientOriginY($hostWnd))

[void][PiDesk]::SetParent($hwnd, $hostWnd)
$parentErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
# Verify with GetAncestor(GA_PARENT), NOT GetParent: the window is still WS_POPUP at this
# instant (the style change comes next), and GetParent on a top-level window returns its
# OWNER, not the parent -- that read back as 0 even when SetParent had already worked.
$ancestor = [PiDesk]::GetAncestor($hwnd, 1)
if ($ancestor -ne $hostWnd) {
  [void][PiDesk]::SetParent($hwnd, [IntPtr]::Zero)
  Write-Output ('ERR=set-parent err=' + $parentErr + ' anc=' + $ancestor.ToInt64().ToString() + ' host=' + $hostWnd.ToInt64().ToString())
  exit 5
}

# Make it a real child window: add WS_CHILD / WS_VISIBLE, drop every top-level shell bit.
$childStyle = [int64]($before -bor $WS_CHILD -bor $WS_VISIBLE)
$childStyle = $childStyle -band (-bnot $WS_POPUP)
$childStyle = $childStyle -band (-bnot $WS_CAPTION)
$childStyle = $childStyle -band (-bnot $WS_THICKFRAME)
$childStyle = $childStyle -band (-bnot $WS_SYSMENU)
$childStyle = $childStyle -band (-bnot $WS_MINIMIZEBOX)
$childStyle = $childStyle -band (-bnot $WS_MAXIMIZEBOX)
[void][PiDesk]::SetStyle($hwnd, $childStyle)
# Cross-process SetWindowLongPtr can be refused (UIPI / integrity mismatch). If WS_CHILD did
# not stick, roll back instead of leaving a WS_POPUP window hanging off the wallpaper host.
$styleNow = [PiDesk]::GetStyle($hwnd)
if (($styleNow -band $WS_CHILD) -eq 0) {
  [void][PiDesk]::SetParent($hwnd, [IntPtr]::Zero)
  [void][PiDesk]::SetStyle($hwnd, $before)
  Write-Output ('ERR=set-style style=' + $styleNow.ToString())
  exit 7
}

$flags = $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW -bor $SWP_NOACTIVATE
$ok = [PiDesk]::SetWindowPos($hwnd, $afterWnd, $childX, $childY, ${rect.width}, ${rect.height}, $flags)
$posErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
if (-not $ok) {
  # Half-done state must roll back: never leave a window that is already someone's child
  # but still at the wrong size, parent or style.
  [void][PiDesk]::SetParent($hwnd, [IntPtr]::Zero)
  [void][PiDesk]::SetStyle($hwnd, $before)
  Write-Output ('ERR=set-window-pos err=' + $posErr)
  exit 6
}

# Chromium keeps a non-client ring inside the window (8px on left/right/bottom at 125%),
# so the page would stop 8px short of the screen edge. Measure that ring and grow the window
# by it until the CLIENT area is exactly the display rect.
$fill = [PiDesk]::FillClient($hwnd, $childX, $childY, ${rect.width}, ${rect.height})
if ($fill.StartsWith('ERR=')) {
  [void][PiDesk]::SetParent($hwnd, [IntPtr]::Zero)
  [void][PiDesk]::SetStyle($hwnd, $before)
  Write-Output ($fill)
  exit 8
}

# No click-through and no z-order tricks: the window sits BELOW the icon layer (inside the
# wallpaper WorkerW), so the desktop keeps every native behaviour. The page gets its mouse
# from the forwarder process instead (see mouse-forward-script.ts).

Write-Output ('OK=1')
Write-Output ('CLIENT=' + $fill)
# Z-order dump of both trees + hit tests. This answers "who takes the click?" without having to
# guess, and it is the only way to read that back from outside the process.
Write-Output ('KIDS=' + [PiDesk]::DescribeChildren($hostWnd))
Write-Output ('TREE=' + [PiDesk]::DescribeChildren($shell))
Write-Output ('HIT=' + [PiDesk]::HitTest(600, 400) + ';' + [PiDesk]::HitTest(40, 300))
Write-Output ('STYLE_BEFORE=' + $before.ToString())
Write-Output ('STYLE_AFTER=' + ([PiDesk]::GetStyle($hwnd)).ToString())
Write-Output ('PARENT=' + ([PiDesk]::GetParent($hwnd)).ToInt64().ToString())
`;
}

/**
 * 「摘下来」脚本：还原父窗口与样式，位置按传进来的矩形先摆一次
 * （Electron 随后会用 DIP 再 `setBounds` 一次，两边一致）。
 */
export function detachScript(hwnd: string, styleBefore: number, rect: PhysicalRect): string {
  return `${PS_PRELUDE}
$hwnd = [IntPtr]${hwnd}
if (-not [PiDesk]::IsWindow($hwnd)) { Write-Output 'ERR=target-window-missing'; exit 2 }

[void][PiDesk]::SetParent($hwnd, [IntPtr]::Zero)
$parentErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
[void][PiDesk]::SetStyle($hwnd, [int64]${styleBefore})
$flags = $SWP_FRAMECHANGED -bor $SWP_SHOWWINDOW -bor $SWP_NOACTIVATE
$ok = [PiDesk]::SetWindowPos($hwnd, [IntPtr]::Zero, ${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}, $flags)
$posErr = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
if ([PiDesk]::GetParent($hwnd) -ne [IntPtr]::Zero) {
  Write-Output ('ERR=detach-parent err=' + $parentErr)
  exit 5
}
if (-not $ok) {
  Write-Output ('ERR=detach-pos err=' + $posErr)
  exit 6
}
Write-Output 'OK=1'
Write-Output ('STYLE_AFTER=' + ([PiDesk]::GetStyle($hwnd)).ToString())
Write-Output 'PARENT=0'
`;
}
