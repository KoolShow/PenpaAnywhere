import { getHostParent, isTextInputElement } from './types';

function isAndroidOverlayEnv(): boolean {
  try {
    const p = getHostParent();
    return !!p?.AndroidOverlay?.isOverlayMode?.();
  } catch {
    return false;
  }
}

function copyViaAndroidClipboard(text: string): boolean {
  try {
    const p = getHostParent();
    if (p?.AndroidOverlay && typeof p.AndroidOverlay.copyText === 'function') {
      return !!p.AndroidOverlay.copyText(String(text == null ? '' : text));
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Installs Android TYPE_APPLICATION_OVERLAY WebView compatibility layers:
 * - Clipboard writes routed via native Android ClipboardManager
 * - Pure-DOM accessible <select> popup replacing native AlertDialog
 * - Dynamic FLAG_NOT_FOCUSABLE toggling only when text inputs are focused
 */
export function installAndroidOverlayCompat(
  origAddEventListener: Document['addEventListener'],
): void {
  if (!isAndroidOverlayEnv()) return;

  try {
    const writeTextNative = (text: string) => {
      if (copyViaAndroidClipboard(text)) {
        return Promise.resolve();
      }
      return Promise.reject(new Error('Clipboard copy failed'));
    };
    const nativeClipboardProxy = { writeText: writeTextNative };
    if (navigator.clipboard) {
      try {
        Object.defineProperty(navigator.clipboard, 'writeText', {
          configurable: true,
          value: writeTextNative,
        });
      } catch {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          get: () => nativeClipboardProxy,
        });
      }
    } else {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        get: () => nativeClipboardProxy,
      });
    }
  } catch {
    // ignore
  }

  if (typeof document.execCommand === 'function') {
    const origExecCommand = document.execCommand.bind(document);
    document.execCommand = function (commandId: string, showUI?: boolean, value?: string) {
      if (typeof commandId === 'string' && commandId.toLowerCase() === 'copy') {
        let copiedText = '';
        try {
          const activeEl = document.activeElement;
          if (
            activeEl &&
            (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) &&
            typeof activeEl.value === 'string'
          ) {
            const selStart = typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : 0;
            const selEnd =
              typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : activeEl.value.length;
            copiedText = selEnd > selStart ? activeEl.value.slice(selStart, selEnd) : activeEl.value;
          }
          if (!copiedText && window.getSelection) {
            copiedText = String(window.getSelection() || '');
          }
        } catch {
          // ignore
        }
        return copyViaAndroidClipboard(copiedText);
      }
      return origExecCommand(commandId, showUI, value);
    };
  }

  let activeSelectMenu: HTMLDivElement | null = null;
  let activeSelectOwner: HTMLSelectElement | null = null;

  function closeSelectMenu(restoreFocus: boolean) {
    if (activeSelectMenu?.parentNode) {
      activeSelectMenu.parentNode.removeChild(activeSelectMenu);
    }
    const owner = activeSelectOwner;
    activeSelectMenu = null;
    activeSelectOwner = null;
    if (restoreFocus && owner && typeof owner.focus === 'function') {
      try {
        owner.focus();
      } catch {
        // ignore
      }
    }
  }

  function openCustomSelectMenu(selectEl: HTMLSelectElement, focusKeyboard: boolean) {
    closeSelectMenu(false);
    const rect = selectEl.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.setAttribute('role', 'listbox');
    menu.style.cssText =
      'position:fixed;z-index:2147483647;max-height:min(240px, calc(100vh - 16px));overflow-y:auto;' +
      'background:var(--md-sys-color-surface-container-high, #1d2024);' +
      'color:var(--md-sys-color-on-surface, #e2e2e9);' +
      'border:1px solid var(--md-sys-color-outline-variant, #8e9099);border-radius:10px;' +
      'box-shadow:0 8px 24px rgba(0,0,0,0.45);padding:4px;font-size:13px;min-width:120px;' +
      'max-width:calc(100vw - 16px);visibility:hidden;';

    const optionBtns: HTMLButtonElement[] = [];
    let selectedBtn: HTMLButtonElement | null = null;
    for (let i = 0; i < selectEl.options.length; i++) {
      const opt = selectEl.options[i];
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      item.textContent = opt.textContent || opt.label || opt.value;
      const selected = opt.selected;
      item.style.cssText =
        'display:block;width:100%;text-align:left;border:none;font:inherit;' +
        'padding:7px 10px;border-radius:6px;cursor:pointer;white-space:nowrap;' +
        (selected
          ? 'background:var(--md-sys-color-primary-container, #0842a0);' +
            'color:var(--md-sys-color-on-primary-container, #d3e3fd);font-weight:600;'
          : 'background:transparent;color:inherit;');
      if (selected) selectedBtn = item;
      item.addEventListener('focus', () => {
        if (!opt.selected) {
          item.style.background = 'var(--md-sys-color-surface-container-highest, rgba(128,128,128,0.18))';
        }
        item.style.outline = '2px solid var(--md-sys-color-primary, #a8c7fa)';
        item.style.outlineOffset = '-2px';
      });
      item.addEventListener('blur', () => {
        if (!opt.selected) {
          item.style.background = 'transparent';
        }
        item.style.outline = '';
      });
      item.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        selectEl.value = opt.value;
        selectEl.dispatchEvent(new Event('input', { bubbles: true }));
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        closeSelectMenu(true);
      });
      optionBtns.push(item);
      menu.appendChild(item);
    }

    menu.addEventListener('keydown', (ev) => {
      const idx = optionBtns.indexOf(document.activeElement as HTMLButtonElement);
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        closeSelectMenu(true);
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        ev.stopPropagation();
        optionBtns[Math.min(optionBtns.length - 1, Math.max(0, idx + 1))]?.focus();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        ev.stopPropagation();
        optionBtns[Math.max(0, idx <= 0 ? 0 : idx - 1)]?.focus();
      } else if (ev.key === 'Home' && optionBtns[0]) {
        ev.preventDefault();
        optionBtns[0].focus();
      } else if (ev.key === 'End' && optionBtns[optionBtns.length - 1]) {
        ev.preventDefault();
        optionBtns[optionBtns.length - 1].focus();
      } else if (ev.key === 'Tab') {
        closeSelectMenu(false);
      }
    });

    document.body.appendChild(menu);
    const mRect = menu.getBoundingClientRect();
    const vw = window.innerWidth || 320;
    const vh = window.innerHeight || 480;
    const left = Math.max(8, Math.min(vw - mRect.width - 8, rect.left));
    let topPos = rect.bottom + 2;
    if (topPos + mRect.height > vh - 8) {
      const abovePos = rect.top - mRect.height - 2;
      topPos = abovePos >= 8 ? abovePos : Math.max(8, vh - mRect.height - 8);
    }
    menu.style.left = `${left}px`;
    menu.style.top = `${topPos}px`;
    menu.style.visibility = 'visible';

    activeSelectMenu = menu;
    activeSelectOwner = selectEl;
    if (focusKeyboard) {
      const initialFocus = selectedBtn || optionBtns[0];
      initialFocus?.focus();
    }
  }

  function interceptNativeSelect(e: Event) {
    const target = e.target;
    if (!(target instanceof HTMLSelectElement)) {
      if (activeSelectMenu && target instanceof Node && !activeSelectMenu.contains(target)) {
        closeSelectMenu(false);
      }
      return;
    }
    if (target.multiple || target.disabled) return;
    if (e instanceof KeyboardEvent && e.type === 'keydown') {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        openCustomSelectMenu(target, true);
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    try {
      target.blur();
    } catch {
      // ignore
    }
    if (e.type === 'pointerdown' || e.type === 'touchstart' || e.type === 'mousedown') {
      openCustomSelectMenu(target, false);
    }
  }

  origAddEventListener('pointerdown', interceptNativeSelect, true);
  origAddEventListener('mousedown', interceptNativeSelect, true);
  origAddEventListener('touchstart', interceptNativeSelect, true);
  origAddEventListener('click', interceptNativeSelect, true);
  origAddEventListener('keydown', interceptNativeSelect, true);

  origAddEventListener(
    'focusin',
    (e: Event) => {
      if (isTextInputElement(e.target)) {
        try {
          getHostParent()?.AndroidOverlay?.setFocusable?.(true);
        } catch {
          // ignore
        }
      }
    },
    true,
  );
  origAddEventListener(
    'focusout',
    (e: Event) => {
      if (isTextInputElement(e.target)) {
        try {
          getHostParent()?.AndroidOverlay?.setFocusable?.(false);
        } catch {
          // ignore
        }
      }
    },
    true,
  );
}
