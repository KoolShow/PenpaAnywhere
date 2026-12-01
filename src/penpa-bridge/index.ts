import { installAndroidOverlayCompat } from './androidCompat';
import { installPersistentCookieStore } from './cookieStore';
import { createDraftAndCanvasBridge } from './draftSync';
import { applyCustomCss, applyMd3Tokens, applyPenpaLanguage, syncParentThemeTokensSync } from './themeSync';
import {
  getHostParent,
  isDebugBuildEnv,
  isTextInputElement,
  resolveGridId,
  type PenpaBridgeWindow,
} from './types';
import {
  extractPenpaParamString,
  installHostNavigationAndExportHooks,
  OFFICIAL_PENPA_BASE_URL,
  toOfficialPenpaUrl,
} from './urlExport';

(function bootPenpaBridge() {
  const gridId = resolveGridId();
  syncParentThemeTokensSync();

  const cookieStore = installPersistentCookieStore();

  const origAddEventListener = document.addEventListener.bind(document) as (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  const origWinAddEventListener = window.addEventListener.bind(window) as (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => void;
  document.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === 'beforeunload' || !listener) return;
    return origAddEventListener(type, listener, options);
  } as Document['addEventListener'];
  window.addEventListener = function (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === 'beforeunload' || !listener) return;
    return origWinAddEventListener(type, listener, options);
  } as Window['addEventListener'];

  origWinAddEventListener('contextmenu', ((e: Event) => {
    if (!isDebugBuildEnv()) {
      e.preventDefault();
    }
  }) as EventListener);

  installHostNavigationAndExportHooks(origAddEventListener);
  installAndroidOverlayCompat(origAddEventListener);

  const bridgeCore = createDraftAndCanvasBridge(
    gridId,
    cookieStore,
    origAddEventListener,
    origWinAddEventListener,
  );

  origWinAddEventListener(
    'wheel',
    ((e: Event) => {
      const we = e as WheelEvent;
      if (we && (we.ctrlKey || we.metaKey)) {
        we.preventDefault();
      }
    }) as EventListener,
    { passive: false },
  );

  origWinAddEventListener(
    'keydown',
    ((rawEvent: Event) => {
      const e = rawEvent as KeyboardEvent;
      if (!e) return;
      const parentWin = getHostParent();
      if (
        e.code === 'F12' &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        !e.metaKey &&
        typeof parentWin?.__PENPAANYWHERE_TOGGLE_DEVTOOLS__ === 'function'
      ) {
        if (parentWin.__PENPAANYWHERE_TOGGLE_DEVTOOLS__(!e.repeat)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if (
        !isTextInputElement(document.activeElement) &&
        typeof parentWin?.__PENPAANYWHERE_HANDLE_HOTKEY__ === 'function'
      ) {
        if (
          parentWin.__PENPAANYWHERE_HANDLE_HOTKEY__({
            key: e.key,
            code: e.code,
            ctrlKey: e.ctrlKey,
            altKey: e.altKey,
            shiftKey: e.shiftKey,
            metaKey: e.metaKey,
            repeat: e.repeat,
          })
        ) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    }) as EventListener,
    true,
  );

  origWinAddEventListener(
    'dragenter',
    ((rawEvent: Event) => {
      const e = rawEvent as DragEvent;
      if (e?.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    }) as EventListener,
    true,
  );

  origWinAddEventListener(
    'dragover',
    ((rawEvent: Event) => {
      const e = rawEvent as DragEvent;
      if (e?.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }
    }) as EventListener,
    true,
  );

  origWinAddEventListener(
    'drop',
    ((rawEvent: Event) => {
      const e = rawEvent as DragEvent;
      const hasFiles = e?.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files');
      if (!hasFiles && (!e?.dataTransfer?.files || e.dataTransfer.files.length === 0)) return;
      e.preventDefault();
      e.stopPropagation();
      const parentWin = getHostParent();
      parentWin?.__PENPAANYWHERE_HANDLE_DROP__?.(e.dataTransfer);
    }) as EventListener,
    true,
  );

  (window as PenpaBridgeWindow).__PENPAANYWHERE_BRIDGE__ = {
    isReady: bridgeCore.isReady,
    getCanvas: bridgeCore.getCanvas,
    getFrameVersion: bridgeCore.getFrameVersion,
    getGridBoundsNormalized: bridgeCore.getGridBoundsNormalized,
    getStatus: bridgeCore.getStatus,
    dispatchPointer: bridgeCore.dispatchPointer,
    dispatchKey: bridgeCore.dispatchKey,
    forceRedraw: bridgeCore.forceRedraw,
    officialBaseUrl: OFFICIAL_PENPA_BASE_URL,
    extractPenpaParamString,
    toOfficialPenpaUrl,
    saveDraftNow: bridgeCore.saveDraftNow,
    suppressDraftSave: bridgeCore.suppressDraftSave,
    setMd3Tokens: applyMd3Tokens,
    setCustomCss: applyCustomCss,
    setLanguage: (lang: 'ZH' | 'EN' | 'JP') =>
      applyPenpaLanguage(
        lang,
        bridgeCore.setHostLanguageOverride,
        bridgeCore.patchDuplicateControl,
      ),
    importUrl: async (url: string): Promise<boolean> => {
      const w = window as PenpaBridgeWindow & { import_url?: (u: string) => Promise<void> | void };
      if (typeof w.import_url !== 'function') return false;
      try {
        await w.import_url(url);
        bridgeCore.forceRedraw();
        bridgeCore.saveDraftNow?.();
        return true;
      } catch (err) {
        console.warn('[PenpaBridge] import_url failed:', err);
        return false;
      }
    },
    subscribe: bridgeCore.subscribe,
  };
})();
