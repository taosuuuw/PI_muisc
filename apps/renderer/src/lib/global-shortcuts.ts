/**
 * 全局快捷键的纯逻辑（不依赖 DOM / store，单测直接跑）。
 *
 * 两条全局快捷键（切换托盘/前台、切换背景播放页模式）存的是 **Electron 加速键字符串**
 * （`'Ctrl+D'` / `'Alt+Q'`）：主进程拿它注册 `globalShortcut`，设置页拿它显示。
 * 本文件只负责「按下的一次按键 → 加速键字符串」和「这个字符串合不合法」这两件纯事。
 */

/** 一次按键事件里我们关心的字段（便于单测直接造假事件）。 */
export interface KeyEventLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}

/** 修饰键在 Electron 加速键里的名字（顺序固定：Ctrl → Alt → Shift → Super）。 */
const MODIFIER_NAMES = ['Ctrl', 'Alt', 'Shift', 'Super'] as const;

/** 允许出现在加速键里的修饰键（含 Electron 的别名）。 */
const KNOWN_MODIFIERS = new Set([
  'ctrl',
  'control',
  'alt',
  'altgr',
  'shift',
  'super',
  'meta',
  'cmd',
  'command',
  'commandorcontrol',
  'cmdorctrl',
]);

/** 真正能“按住生效”的修饰键：全局热键必须至少带这些之一，否则等于占掉一个普通按键。 */
const STRONG_MODIFIERS = new Set([
  'ctrl',
  'control',
  'alt',
  'altgr',
  'super',
  'meta',
  'commandorcontrol',
  'cmdorctrl',
]);

/** 命名键：`KeyboardEvent.key` → Electron 加速键里那个名字。 */
const NAMED_KEYS: Readonly<Record<string, string>> = {
  ' ': 'Space',
  Spacebar: 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Escape: 'Esc',
  Esc: 'Esc',
  Enter: 'Return',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  PrintScreen: 'PrintScreen',
};

/** 单字符键：字母/数字统一大写，标点原样（Electron 接受 `,` `;` `=` 这类单字符）。 */
function singleCharKey(key: string): string | null {
  if (/^[a-z]$/i.test(key)) return key.toUpperCase();
  if (/^[0-9]$/.test(key)) return key;
  if (/^[!-/:-@[-`{-~]$/.test(key)) return key;
  // F1~F24：多字符但 Electron 认原样。
  if (/^F([1-9]|1\d|2[0-4])$/.test(key)) return key;
  return null;
}

/**
 * 按下的一次按键 → Electron 加速键字符串。
 *
 * 返回 `null` 表示「这一下不能当全局快捷键」：
 * - 只有修饰键（Ctrl / Alt / Shift / Win 自己）——继续等真正的键；
 * - 没有任何 Ctrl / Alt / Win（只有 Shift 或什么都没有）——全局热键会占掉普通按键，
 *   输入法、打字都会受影响，所以不允许；
 * - 认不出来的键（输入法组合键、Unidentified 等）。
 */
export function acceleratorFromKeyEvent(event: KeyEventLike): string | null {
  const modifiers: string[] = [];
  if (event.ctrlKey) modifiers.push(MODIFIER_NAMES[0]);
  if (event.altKey) modifiers.push(MODIFIER_NAMES[1]);
  if (event.shiftKey) modifiers.push(MODIFIER_NAMES[2]);
  if (event.metaKey) modifiers.push(MODIFIER_NAMES[3]);

  const strong = event.ctrlKey || event.altKey || event.metaKey;
  if (!strong) return null;

  const raw = event.key;
  const key = NAMED_KEYS[raw] ?? singleCharKey(raw);
  if (key === null) return null;

  return [...modifiers, key].join('+');
}

/**
 * 存盘的字符串还能不能用。
 *
 * 主进程注册时会再校验一次（Electron 自己也会拒绝非法组合），但设置页得先说得清：
 * 比如用户手改设置文件写成 `'D'` 或 `'Ctrl+'`，界面要能提示而不是静默失效。
 */
export function isValidGlobalAccelerator(text: string): boolean {
  const parts = text
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length < 2) return false;
  const key = parts[parts.length - 1];
  const modifiers = parts.slice(0, -1).map((part) => part.toLowerCase());
  const unique = new Set(modifiers);
  if (unique.size !== modifiers.length) return false;
  if (!modifiers.every((modifier) => KNOWN_MODIFIERS.has(modifier))) return false;
  if (!modifiers.some((modifier) => STRONG_MODIFIERS.has(modifier))) return false;
  return key !== undefined && key !== '';
}

/** 设置页与托盘菜单里显示的文字：空字符串 = 没配。 */
export function acceleratorLabel(text: string): string {
  const trimmed = text.trim();
  return trimmed === '' ? '未设置' : trimmed;
}
