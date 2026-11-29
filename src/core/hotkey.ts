export interface HotkeyBinding {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  /** Standard KeyboardEvent.code, e.g. 'F8', 'KeyR', 'Backquote' */
  code: string;
  /** Display label, e.g. 'F8', 'Alt + Shift + R' */
  label: string;
}

export const DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY: HotkeyBinding = {
  ctrl: false,
  shift: false,
  alt: false,
  meta: false,
  code: 'F8',
  label: 'F8',
};

const MODIFIER_CODES = new Set([
  'ControlLeft',
  'ControlRight',
  'ShiftLeft',
  'ShiftRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]);

const SPECIAL_CODE_LABELS: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Pause: 'Pause',
  ScrollLock: 'ScrollLock',
};

export function isSupportedHotkeyCode(code: string): boolean {
  if (!code || MODIFIER_CODES.has(code)) return false;
  if (/^Key[A-Z]$/.test(code)) return true;
  if (/^Digit[0-9]$/.test(code)) return true;
  if (/^F([1-9]|1[0-2])$/.test(code)) return true;
  if (/^Numpad[0-9]$/.test(code)) return true;
  return code in SPECIAL_CODE_LABELS;
}

export function formatCodeName(code: string): string {
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit([0-9])$/.test(code)) return code.slice(5);
  if (/^Numpad([0-9])$/.test(code)) return `Num${code.slice(6)}`;
  return SPECIAL_CODE_LABELS[code] || code;
}

export function formatHotkeyLabel(
  hk: Omit<HotkeyBinding, 'label'> | null | undefined,
  unboundLabel = 'Unbound',
): string {
  if (!hk || !hk.code) return unboundLabel;
  const parts: string[] = [];
  if (hk.ctrl) parts.push('Ctrl');
  if (hk.alt) parts.push('Alt');
  if (hk.shift) parts.push('Shift');
  if (hk.meta) parts.push('Meta');
  parts.push(formatCodeName(hk.code));
  return parts.join(' + ');
}

export function sanitizeHotkeyBinding(
  raw: Partial<HotkeyBinding> | null | undefined,
): HotkeyBinding | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY };
  if (typeof raw.code !== 'string' || !isSupportedHotkeyCode(raw.code)) {
    return { ...DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY };
  }
  const normalized = {
    ctrl: !!raw.ctrl,
    shift: !!raw.shift,
    alt: !!raw.alt,
    meta: !!raw.meta,
    code: raw.code,
  };
  return {
    ...normalized,
    label: formatHotkeyLabel(normalized),
  };
}

export function keyboardEventToHotkey(e: KeyboardEvent): HotkeyBinding | null {
  if (!isSupportedHotkeyCode(e.code)) return null;
  const base = {
    ctrl: e.ctrlKey,
    shift: e.shiftKey,
    alt: e.altKey,
    meta: e.metaKey,
    code: e.code,
  };
  const hasModifier = base.ctrl || base.shift || base.alt || base.meta;
  const allowBare =
    /^F([1-9]|1[0-2])$/.test(e.code) ||
    e.code === 'Pause' ||
    e.code === 'ScrollLock' ||
    e.code === 'Insert' ||
    e.code === 'Backquote';
  if (!hasModifier && !allowBare) {
    return null;
  }
  return {
    ...base,
    label: formatHotkeyLabel(base),
  };
}

export type HotkeyEventLike = Pick<
  KeyboardEvent,
  'code' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'
>;

export function matchesHotkey(e: HotkeyEventLike, hk: HotkeyBinding | null | undefined): boolean {
  if (!hk || !hk.code) return false;
  return (
    e.code === hk.code &&
    e.ctrlKey === hk.ctrl &&
    e.shiftKey === hk.shift &&
    e.altKey === hk.alt &&
    e.metaKey === hk.meta
  );
}
