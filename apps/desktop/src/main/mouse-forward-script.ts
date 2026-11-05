/**
 * 鼠标转发的 **PowerShell 脚本**（不 import Electron，单测可以直接跑）。
 *
 * 为什么需要它：桌面封面把窗口放进图标层**下面**（照 folia 的 `attach.rs`），桌面图标因此
 * 是系统原生的、照旧可点；代价是页面自己收不到任何真实鼠标 —— 光标物理上停在图标层上。
 * folia 的解法是一个 Rust 常驻进程用 Raw Input 抓鼠标、再报给主进程注入页面；这里换成
 * 系统自带的 Windows PowerShell + 内嵌 C#（仓库没有 Rust 工具链，也不该为这一件事引入）。
 *
 * 脚本的纪律（和 `desktop-cover-script.ts` 一样）：
 * - **纯 ASCII**：经 `-EncodedCommand`（UTF-16LE base64）传入，本身不怕编码，但保持 ASCII
 *   让「用记事本打开看一眼」也可读；
 * - 只接收**一个数字**参数（宿主窗口句柄），没有可注入的字符串；
 * - 输出一行一条 JSON（`stdout`），主进程按行读；出错也走 JSON，不靠退出码。
 *
 * 事件过滤（照 folia 的 `mouse_forward.rs`）：
 * - move：只有**前台是桌面**（Progman / 承载图标的 WorkerW / 壁纸 WorkerW）才上报，
 *   否则在别的应用里动鼠标也会让壁纸页跟着 hover；
 * - 左键按下 / 滚轮：另要求**光标下面那扇窗口的根是桌面**（`WindowFromPoint` + `GA_ROOT`）。
 *   按下不看前台：Raw Input 比激活先到，从别的窗口点到桌面那一下前台还是旧窗口；
 * - 松开：一律上报，避免渲染端卡在「按下」状态；
 * - 坐标一律**当场用 `GetCursorPos` 取**（进程已设成 per-monitor v2 DPI 感知，拿到的是物理像素），
 *   不用 Raw Input 里的相对位移 —— 那套在绝对坐标设备 / 多屏混合缩放下换算很麻烦。
 */
export function mouseForwardScript(targetHwnd: string): string {
  return `$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
${CSHARP}
'@
} catch {
  Write-Output ('{"e":"error","msg":"add-type"}')
  exit 10
}
[PiMouse]::Target = [int64]${targetHwnd}
[PiMouse]::Run()
`;
}

/** 内嵌 C#：Raw Input 监听 + 前台/命中过滤 + 一行一条 JSON。 */
const CSHARP = `
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class PiMouse {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RAWINPUTDEVICE { public ushort usUsagePage; public ushort usUsage; public uint dwFlags; public IntPtr hwndTarget; }

  [StructLayout(LayoutKind.Sequential)]
  public struct RAWINPUTHEADER { public uint dwType; public uint dwSize; public IntPtr hDevice; public IntPtr wParam; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WNDCLASSEX {
    public uint cbSize;
    public uint style;
    public WndProc lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  public delegate IntPtr WndProc(IntPtr h, uint m, IntPtr w, IntPtr l);

  [DllImport("user32.dll")] public static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandleW(string name);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern ushort RegisterClassExW(ref WNDCLASSEX wc);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowExW(uint exStyle, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] public static extern IntPtr DefWindowProc(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] public static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] public static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] public static extern void PostQuitMessage(int code);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devs, uint count, uint size);
  [DllImport("user32.dll")] public static extern uint GetRawInputData(IntPtr raw, uint cmd, IntPtr data, ref uint size, uint headerSize);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);

  /** The wallpaper window parent (WorkerW). Written by PowerShell before Run(). */
  public static long Target;

  static IntPtr shell;
  static IntPtr hostRoot;
  static WndProc proc;
  static int lastX = int.MinValue;
  static int lastY = int.MinValue;
  static int lastTick = 0;

  static void Emit(string line) {
    Console.Out.WriteLine(line);
    Console.Out.Flush();
  }

  static string ClassOf(IntPtr h) {
    var sb = new StringBuilder(256);
    GetClassNameW(h, sb, 256);
    return sb.ToString();
  }

  static bool IsDesktopForeground() {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return false;
    if (fg == shell) return true;
    if (GetAncestor(fg, 2) == shell) return true;
    if (hostRoot != IntPtr.Zero && (fg == hostRoot || GetAncestor(fg, 2) == hostRoot)) return true;
    string c = ClassOf(fg);
    return c == "WorkerW" || c == "Progman";
  }

  static bool PointOnDesktop(POINT pt) {
    IntPtr h = WindowFromPoint(pt);
    if (h == IntPtr.Zero) return false;
    if (h == shell || h == hostRoot) return true;
    IntPtr r = GetAncestor(h, 2);
    return r == shell || (hostRoot != IntPtr.Zero && r == hostRoot);
  }

  static IntPtr Proc(IntPtr h, uint m, IntPtr w, IntPtr l) {
    if (m == 0x00FF) { HandleInput(l); return IntPtr.Zero; }
    if (m == 0x0010) { PostQuitMessage(0); return IntPtr.Zero; }
    return DefWindowProc(h, m, w, l);
  }

  static void HandleInput(IntPtr raw) {
    uint size = 0;
    uint hdr = (uint)Marshal.SizeOf(typeof(RAWINPUTHEADER));
    GetRawInputData(raw, 0x10000003, IntPtr.Zero, ref size, hdr);
    if (size == 0) return;
    IntPtr p = Marshal.AllocHGlobal((int)size);
    try {
      uint got = GetRawInputData(raw, 0x10000003, p, ref size, hdr);
      if (got != size) return;
      uint type = (uint)Marshal.ReadInt32(p, 0);
      if (type != 0) return;
      int off = (int)hdr;
      // RAWMOUSE layout: USHORT usFlags; then union { ULONG ulButtons; struct { USHORT
      // usButtonFlags; USHORT usButtonData; } }. The union holds a ULONG, so it is 4-byte
      // aligned and starts at offset 4 (2..3 is padding): low 16 bits = button flags,
      // high 16 bits = wheel delta. Reading at offset 2 turns every click into a plain move.
      uint buttons = (uint)Marshal.ReadInt32(p, off + 4);
      ushort btn = (ushort)(buttons & 0xFFFF);
      short data = (short)((buttons >> 16) & 0xFFFF);
      POINT pt;
      if (!GetCursorPos(out pt)) return;

      if ((btn & 0x0400) != 0) {
        if (IsDesktopForeground() && PointOnDesktop(pt)) {
          Emit("{\\"e\\":\\"wheel\\",\\"x\\":" + pt.X + ",\\"y\\":" + pt.Y + ",\\"dy\\":" + data + "}");
        }
        return;
      }
      if ((btn & 0x0001) != 0) {
        if (PointOnDesktop(pt)) {
          lastX = pt.X;
          lastY = pt.Y;
          Emit("{\\"e\\":\\"down\\",\\"x\\":" + pt.X + ",\\"y\\":" + pt.Y + "}");
        } else {
          IntPtr hit = WindowFromPoint(pt);
          Emit("{\\"e\\":\\"down-rejected\\",\\"x\\":" + pt.X + ",\\"y\\":" + pt.Y +
               ",\\"hit\\":\\"" + ClassOf(hit) + "\\",\\"root\\":\\"" + ClassOf(GetAncestor(hit, 2)) + "\\"}");
        }
        return;
      }
      if ((btn & 0x0002) != 0) {
        lastX = pt.X;
        lastY = pt.Y;
        Emit("{\\"e\\":\\"up\\",\\"x\\":" + pt.X + ",\\"y\\":" + pt.Y + "}");
        return;
      }
      if (!IsDesktopForeground()) return;
      if (pt.X == lastX && pt.Y == lastY) return;
      int now = Environment.TickCount;
      if ((now - lastTick) < 4) return;
      lastTick = now;
      lastX = pt.X;
      lastY = pt.Y;
      Emit("{\\"e\\":\\"move\\",\\"x\\":" + pt.X + ",\\"y\\":" + pt.Y + "}");
    } finally {
      Marshal.FreeHGlobal(p);
    }
  }

  public static void Run() {
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
      shell = GetShellWindow();
      hostRoot = GetAncestor(new IntPtr(Target), 2);
      Emit("{\\"e\\":\\"info\\",\\"shell\\":" + shell.ToInt64() + ",\\"hostRoot\\":" + hostRoot.ToInt64() + "}");
      proc = new WndProc(Proc);
      var wc = new WNDCLASSEX();
      wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
      wc.lpfnWndProc = proc;
      wc.hInstance = GetModuleHandleW(null);
      wc.lpszClassName = "PiMouseForward";
      if (RegisterClassExW(ref wc) == 0) {
        Emit("{\\"e\\":\\"error\\",\\"msg\\":\\"register-class\\"}");
        return;
      }
      IntPtr wnd = CreateWindowExW(0, "PiMouseForward", "PiMouseForward", 0, 0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
      if (wnd == IntPtr.Zero) {
        Emit("{\\"e\\":\\"error\\",\\"msg\\":\\"create-window\\"}");
        return;
      }
      var devs = new RAWINPUTDEVICE[1];
      devs[0].usUsagePage = 1;
      devs[0].usUsage = 2;
      devs[0].dwFlags = 0x00000100;
      devs[0].hwndTarget = wnd;
      if (!RegisterRawInputDevices(devs, 1, (uint)Marshal.SizeOf(typeof(RAWINPUTDEVICE)))) {
        Emit("{\\"e\\":\\"error\\",\\"msg\\":\\"register-rawinput\\"}");
        return;
      }
      Emit("{\\"e\\":\\"hello\\"}");
      MSG msg;
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
        TranslateMessage(ref msg);
        DispatchMessage(ref msg);
      }
    } catch (Exception ex) {
      Emit("{\\"e\\":\\"error\\",\\"msg\\":\\"exception\\"}");
      Console.Error.WriteLine(ex.ToString());
    }
  }
}
`;
