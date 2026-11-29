import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY,
  formatHotkeyLabel,
  keyboardEventToHotkey,
  matchesHotkey,
  sanitizeHotkeyBinding,
} from '../hotkey';

function fakeKey(opts: {
  code: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}): KeyboardEvent {
  return {
    code: opts.code,
    ctrlKey: !!opts.ctrlKey,
    shiftKey: !!opts.shiftKey,
    altKey: !!opts.altKey,
    metaKey: !!opts.metaKey,
  } as unknown as KeyboardEvent;
}

describe('hotkey parsing, formatting & matching', () => {
  it('defaults to F8 and preserves null (unbound)', () => {
    expect(DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY.code).toBe('F8');
    expect(sanitizeHotkeyBinding(null)).toBeNull();
    expect(sanitizeHotkeyBinding({ code: 'KeyR', ctrl: true, shift: true })?.label).toBe('Ctrl + Shift + R');
    expect(sanitizeHotkeyBinding({ code: 'ControlLeft' })?.code).toBe('F8');
  });

  it('rejects bare letter/digit keys without modifiers while accepting F-keys', () => {
    expect(keyboardEventToHotkey(fakeKey({ code: 'KeyA' }))).toBeNull();
    expect(keyboardEventToHotkey(fakeKey({ code: 'ShiftLeft', shiftKey: true }))).toBeNull();
    expect(keyboardEventToHotkey(fakeKey({ code: 'F8' }))?.code).toBe('F8');
    const combo = keyboardEventToHotkey(fakeKey({ code: 'KeyR', altKey: true, shiftKey: true }));
    expect(combo?.label).toBe('Alt + Shift + R');
    expect(matchesHotkey(fakeKey({ code: 'KeyR', altKey: true, shiftKey: true }), combo)).toBe(true);
    expect(matchesHotkey(fakeKey({ code: 'KeyR', altKey: true }), combo)).toBe(false);
  });

  it('formats labels consistently', () => {
    expect(formatHotkeyLabel(null, 'Unbound')).toBe('Unbound');
    expect(
      formatHotkeyLabel({ ctrl: true, alt: false, shift: true, meta: false, code: 'Digit5' }),
    ).toBe('Ctrl + Shift + 5');
  });
});
