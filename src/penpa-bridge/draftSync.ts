import type { CookieMap } from './cookieStore';
import {
  getHostParent,
  notifyQuotaFailure,
  type PenpaBridgeWindow,
  type PenpaGridBounds,
  type PenpaKeyOpts,
  type PenpaPointerOpts,
  type PenpaPuzzleLike,
  type PenpaUserSettingsLike,
} from './types';
import { cloneGridViaHost, extractPenpaParamString, OFFICIAL_PENPA_BASE_URL } from './urlExport';

declare const UserSettings: PenpaUserSettingsLike | undefined;

export function relocateHeaderIntoSettingsModal(): void {
  const header = document.getElementById('header');
  const modalContent = document.getElementById('modal-settings-content');
  if (!header || !modalContent) return;
  if (header.parentNode !== modalContent) {
    modalContent.insertBefore(header, modalContent.firstChild);
  }
}

export function createDraftAndCanvasBridge(
  gridId: string,
  cookieStore: CookieMap,
  origAddEventListener: Document['addEventListener'],
  origWinAddEventListener: Window['addEventListener'],
) {
  const win = window as PenpaBridgeWindow;
  let frameVersion = 1;
  const listeners = new Set<(ver: number) => void>();
  const patchedProtos = new WeakSet<object>();
  const draftKey =
    gridId === 'grid_primary'
      ? 'penpaanywhere:penpa_draft_v1'
      : `penpaanywhere:penpa_draft_v1:${gridId}`;
  let draftSaveTimer = 0;
  let isRestoringDraft = false;
  let draftRestoreAttempted = false;
  let draftSuppressed = false;
  let hostLanguageOverride = '';

  function patchDuplicateControl(): void {
    if (typeof win.duplicate === 'function' && !win.duplicate.__acPatched) {
      const wrappedDup = function (inPlace?: boolean) {
        if (!win.pu || typeof win.pu.maketext_duplicate !== 'function') return;
        let rawAddr = '';
        try {
          rawAddr = win.pu.maketext_duplicate();
          if (win.pu.mmode === 'solve') {
            rawAddr = `${rawAddr}&l=solvedup`;
          }
        } catch {
          return;
        }
        const param = extractPenpaParamString(rawAddr);
        if (inPlace) {
          if (param) {
            try {
              window.history.pushState('', '', `#${param}`);
            } catch {
              // ignore
            }
          }
          return;
        }
        if (param) {
          cloneGridViaHost(gridId, param);
        }
      };
      (wrappedDup as { __acPatched?: boolean }).__acPatched = true;
      win.duplicate = wrappedDup;
    }
  }

  function suppressDraftSave(): void {
    draftSuppressed = true;
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = 0;
    }
    try {
      window.localStorage.removeItem(draftKey);
    } catch {
      // ignore
    }
  }

  function saveDraftNow(): void {
    if (draftSaveTimer) {
      clearTimeout(draftSaveTimer);
      draftSaveTimer = 0;
    }
    if (draftSuppressed || isRestoringDraft || !draftRestoreAttempted) return;
    if (!win.pu || typeof win.pu.maketext_duplicate !== 'function') return;
    try {
      const param = extractPenpaParamString(win.pu.maketext_duplicate());
      if (param && param.includes('p=')) {
        window.localStorage.setItem(draftKey, param);
      }
    } catch (err) {
      notifyQuotaFailure(`draft:${gridId}`, err);
    }
  }

  function scheduleDraftSave(): void {
    if (draftSuppressed || isRestoringDraft || !draftRestoreAttempted) return;
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = window.setTimeout(() => {
      draftSaveTimer = 0;
      saveDraftNow();
    }, 350);
  }

  function notifyRedraw(): void {
    frameVersion++;
    scheduleDraftSave();
    listeners.forEach((fn) => {
      try {
        fn(frameVersion);
      } catch {
        // ignore
      }
    });
  }

  function patchPuzzlePrototype(proto: PenpaPuzzleLike | null | undefined): void {
    if (!proto || proto === Object.prototype) return;
    if (
      Object.prototype.hasOwnProperty.call(proto, 'maketext_baseurl') &&
      typeof proto.maketext_baseurl === 'function' &&
      !proto.maketext_baseurl.__acOfficialBaseUrl
    ) {
      const officialBaseUrlFn = (() => OFFICIAL_PENPA_BASE_URL) as (() => string) & {
        __acOfficialBaseUrl?: boolean;
      };
      officialBaseUrlFn.__acOfficialBaseUrl = true;
      proto.maketext_baseurl = officialBaseUrlFn;
    }
    if (!patchedProtos.has(proto)) {
      patchedProtos.add(proto);
      if (Object.prototype.hasOwnProperty.call(proto, 'redraw') && typeof proto.redraw === 'function') {
        const origRedraw = proto.redraw;
        proto.redraw = function (this: unknown, ...args: unknown[]) {
          const res = origRedraw.apply(this, args as []);
          notifyRedraw();
          return res;
        };
      }
      if (
        Object.prototype.hasOwnProperty.call(proto, 'canvasxy_update') &&
        typeof proto.canvasxy_update === 'function'
      ) {
        const origCanvasUpdate = proto.canvasxy_update;
        proto.canvasxy_update = function (this: unknown, ...args: unknown[]) {
          const res = origCanvasUpdate.apply(this, args as []);
          notifyRedraw();
          return res;
        };
      }
    }
  }

  function tryPatchPuzzleProto(): void {
    relocateHeaderIntoSettingsModal();
    patchDuplicateControl();
    const puzzleCtor = (win as PenpaBridgeWindow).Puzzle;
    if (typeof puzzleCtor === 'function' && puzzleCtor.prototype) {
      patchPuzzlePrototype(puzzleCtor.prototype);
    }
    if (win.pu) {
      let proto = Object.getPrototypeOf(win.pu) as PenpaPuzzleLike | null;
      while (proto && proto !== Object.prototype) {
        patchPuzzlePrototype(proto);
        proto = Object.getPrototypeOf(proto) as PenpaPuzzleLike | null;
      }
    }
  }

  function restoreDraftOnce(): void {
    if (draftRestoreAttempted) return;
    draftRestoreAttempted = true;
    try {
      const saved = window.localStorage.getItem(draftKey);
      if (!saved || !saved.includes('p=') || typeof win.load !== 'function') {
        return;
      }
      const preferredTheme = cookieStore.color_theme;
      const preferredLang = cookieStore.app_language;
      isRestoringDraft = true;
      Promise.resolve(win.load(saved, 'localstorage'))
        .catch((err) => {
          console.warn('[PenpaAnywhere] Failed to restore Penpa+ draft:', err);
        })
        .finally(() => {
          try {
            if (typeof UserSettings !== 'undefined') {
              if (preferredTheme && String(UserSettings.color_theme) !== String(preferredTheme)) {
                UserSettings.color_theme = preferredTheme;
              }
              const targetLang = hostLanguageOverride || preferredLang;
              if (targetLang && String(UserSettings.app_language) !== String(targetLang)) {
                UserSettings.app_language = targetLang;
              }
            }
          } catch {
            // ignore
          }
          isRestoringDraft = false;
          tryPatchPuzzleProto();
          notifyRedraw();
        });
    } catch (err) {
      console.warn('[PenpaAnywhere] Error initiating Penpa+ draft restore:', err);
      isRestoringDraft = false;
    }
  }

  function getCanvas(): HTMLCanvasElement | null {
    return document.getElementById('canvas') as HTMLCanvasElement | null;
  }

  function isReady(): boolean {
    const c = getCanvas();
    return !!(c && c.width > 0 && c.height > 0 && win.pu && win.pu.canvasx > 0);
  }

  function getGridBoundsNormalized(): PenpaGridBounds {
    const pu = win.pu;
    const canvas = getCanvas();
    if (!pu || !canvas || !pu.canvasx || !pu.canvasy) {
      return { u0: 0, v0: 0, u1: 1, v1: 1, canvasCssW: 1, canvasCssH: 1 };
    }

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    if (Array.isArray(pu.centerlist) && pu.centerlist.length > 0 && pu.point) {
      for (const cIdx of pu.centerlist) {
        const cell = pu.point[cIdx];
        if (!cell) continue;
        if (Array.isArray(cell.surround) && cell.surround.length > 0) {
          for (const vIdx of cell.surround) {
            const vPt = pu.point[vIdx];
            if (!vPt) continue;
            if (vPt.x < minX) minX = vPt.x;
            if (vPt.y < minY) minY = vPt.y;
            if (vPt.x > maxX) maxX = vPt.x;
            if (vPt.y > maxY) maxY = vPt.y;
          }
        } else {
          if (cell.x < minX) minX = cell.x;
          if (cell.y < minY) minY = cell.y;
          if (cell.x > maxX) maxX = cell.x;
          if (cell.y > maxY) maxY = cell.y;
        }
      }
    }

    if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) {
      return {
        u0: 0,
        v0: 0,
        u1: 1,
        v1: 1,
        canvasCssW: pu.canvasx,
        canvasCssH: pu.canvasy,
      };
    }

    return {
      u0: Math.max(0, Math.min(1, minX / pu.canvasx)),
      v0: Math.max(0, Math.min(1, minY / pu.canvasy)),
      u1: Math.max(0, Math.min(1, maxX / pu.canvasx)),
      v1: Math.max(0, Math.min(1, maxY / pu.canvasy)),
      canvasCssW: pu.canvasx,
      canvasCssH: pu.canvasy,
    };
  }

  function isTouchMode(): boolean {
    if (win.pu?.ondown_key) {
      return win.pu.ondown_key === 'touchstart';
    }
    return win.ondown_key === 'touchstart';
  }

  function dispatchPointer(
    phase: 'down' | 'move' | 'up' | 'out' | 'contextmenu',
    u: number,
    v: number,
    opts?: PenpaPointerOpts,
  ): void {
    const canvas = getCanvas();
    const pu = win.pu;
    if (!canvas || !pu) return;

    const options = opts || {};
    const cssX = u * pu.canvasx;
    const cssY = v * pu.canvasy;
    const pageX = cssX + (canvas.offsetLeft || 0);
    const pageY = cssY + (canvas.offsetTop || 0);
    const button = typeof options.button === 'number' ? options.button : 0;
    const buttons = typeof options.buttons === 'number' ? options.buttons : phase === 'up' ? 0 : 1;
    const useTouch = isTouchMode() && phase !== 'contextmenu' && button !== 2;

    if (useTouch) {
      const touchMap: Record<string, string | undefined> = {
        down: 'touchstart',
        move: 'touchmove',
        up: 'touchend',
        out: 'touchend',
      };
      const tType = touchMap[phase];
      if (!tType) return;

      const touchObj = {
        identifier: 1,
        target: canvas,
        pageX,
        pageY,
        clientX: pageX - window.scrollX,
        clientY: pageY - window.scrollY,
        screenX: pageX,
        screenY: pageY,
      };
      const evt = new Event(tType, { bubbles: true, cancelable: true });
      const list = phase === 'up' || phase === 'out' ? [] : [touchObj];
      Object.defineProperties(evt, {
        touches: { value: list },
        targetTouches: { value: list },
        changedTouches: { value: [touchObj] },
        ctrlKey: { value: !!options.ctrlKey },
        shiftKey: { value: !!options.shiftKey },
        altKey: { value: !!options.altKey },
        metaKey: { value: !!options.metaKey },
      });
      canvas.dispatchEvent(evt);
    } else {
      const mouseMap: Record<string, string | undefined> = {
        down: 'mousedown',
        move: 'mousemove',
        up: 'mouseup',
        out: 'mouseout',
        contextmenu: 'contextmenu',
      };
      const mType = mouseMap[phase];
      if (!mType) return;

      const mEvt = new MouseEvent(mType, {
        bubbles: true,
        cancelable: true,
        view: window,
        button,
        buttons,
        ctrlKey: !!options.ctrlKey,
        shiftKey: !!options.shiftKey,
        altKey: !!options.altKey,
        metaKey: !!options.metaKey,
        clientX: pageX - window.scrollX,
        clientY: pageY - window.scrollY,
      });
      Object.defineProperties(mEvt, {
        pageX: { value: pageX },
        pageY: { value: pageY },
      });
      canvas.dispatchEvent(mEvt);
    }
  }

  function dispatchKey(type: 'keydown' | 'keyup', opts: PenpaKeyOpts): void {
    const kEvt = new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      key: opts.key || '',
      code: opts.code || '',
      ctrlKey: !!opts.ctrlKey,
      shiftKey: !!opts.shiftKey,
      altKey: !!opts.altKey,
      metaKey: !!opts.metaKey,
      repeat: !!opts.repeat,
    });
    if (opts.keyCode) {
      try {
        Object.defineProperty(kEvt, 'keyCode', { value: opts.keyCode });
        Object.defineProperty(kEvt, 'which', { value: opts.keyCode });
      } catch {
        // ignore
      }
    }
    document.dispatchEvent(kEvt);
  }

  function getStatus() {
    const pu = win.pu;
    if (!pu) return { ready: false };
    const qa = pu.mode?.qa ?? 'pu_q';
    const modeObj = pu.mode?.[qa] as { edit_mode?: string } | undefined;
    return {
      ready: isReady(),
      gridtype: pu.gridtype || 'square',
      nx: pu.nx || 0,
      ny: pu.ny || 0,
      qa,
      editMode: modeObj?.edit_mode || '',
      frameVersion,
    };
  }

  origWinAddEventListener('pagehide', saveDraftNow);
  origWinAddEventListener('beforeunload', saveDraftNow);
  origAddEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      saveDraftNow();
    }
  });

  if (document.readyState === 'loading') {
    origAddEventListener('DOMContentLoaded', relocateHeaderIntoSettingsModal);
  } else {
    relocateHeaderIntoSettingsModal();
  }

  const bootTimer = window.setInterval(() => {
    tryPatchPuzzleProto();
    if (isReady()) {
      clearInterval(bootTimer);
      restoreDraftOnce();
      notifyRedraw();
    }
  }, 80);

  origAddEventListener(
    'pointerdown',
    () => {
      try {
        getHostParent()?.__PENPAANYWHERE_ON_IFRAME_INTERACT__?.(gridId);
      } catch {
        // ignore
      }
    },
    true,
  );

  origAddEventListener(
    'click',
    () => {
      window.setTimeout(() => {
        tryPatchPuzzleProto();
        notifyRedraw();
      }, 60);
    },
    true,
  );

  return {
    isReady,
    getCanvas,
    getFrameVersion: () => frameVersion,
    getGridBoundsNormalized,
    getStatus,
    dispatchPointer,
    dispatchKey,
    forceRedraw: () => {
      if (win.pu && typeof win.pu.redraw === 'function') {
        win.pu.redraw();
      }
      notifyRedraw();
    },
    saveDraftNow,
    suppressDraftSave,
    setHostLanguageOverride: (lang: string) => {
      hostLanguageOverride = lang;
    },
    patchDuplicateControl,
    subscribe: (fn: (ver: number) => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
  };
}
