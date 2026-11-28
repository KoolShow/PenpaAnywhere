import { nextTick, watch, type Ref, type WatchSource } from 'vue';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]):not([tabindex="-1"]), ' +
  'a[href]:not([tabindex="-1"]), ' +
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"]), ' +
  'select:not([disabled]):not([tabindex="-1"]), ' +
  'textarea:not([disabled]):not([tabindex="-1"]), ' +
  '[tabindex]:not([tabindex="-1"])';

function isElementVisible(el: HTMLElement): boolean {
  if (el.closest('[inert]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  return el.getClientRects().length > 0;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const list = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return list.filter(isElementVisible);
}

/** Keep keyboard Tab cycling inside an active modal dialog. */
export function trapModalTabKey(e: KeyboardEvent, container: HTMLElement | null): void {
  if (e.key !== 'Tab' || !container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    e.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !container.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Move focus into a modal dialog on open and return it to the opener when closed.
 */
export function useModalFocus(
  isOpen: WatchSource<boolean>,
  containerRef: Ref<HTMLElement | null>,
  preferFirst = true,
): void {
  let previousFocus: HTMLElement | null = null;

  watch(isOpen, (open) => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      void nextTick(() => {
        const container = containerRef.value;
        if (!container) return;
        const focusables = getFocusableElements(container);
        if (focusables.length > 0) {
          (preferFirst ? focusables[0] : focusables[focusables.length - 1]).focus();
        } else {
          container.focus();
        }
      });
    } else if (previousFocus) {
      const target = previousFocus;
      previousFocus = null;
      void nextTick(() => {
        if (target.isConnected && !target.closest('[inert]')) {
          target.focus();
        }
      });
    }
  });
}
