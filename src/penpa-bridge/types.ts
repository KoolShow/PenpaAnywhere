export interface PenpaGridBounds {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  canvasCssW: number;
  canvasCssH: number;
}

export interface PenpaPointerOpts {
  button?: number;
  buttons?: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export interface PenpaKeyOpts {
  key?: string;
  code?: string;
  keyCode?: number;
  which?: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
}

export interface PenpaPointLike {
  x: number;
  y: number;
  surround?: number[];
}

export interface PenpaPuzzleLike {
  canvasx: number;
  canvasy: number;
  gridtype?: string;
  nx?: number;
  ny?: number;
  mmode?: string;
  ondown_key?: string;
  centerlist?: number[];
  point?: Record<number, PenpaPointLike | undefined>;
  mode?: {
    qa?: string;
    [qa: string]: unknown;
  };
  redraw?: () => void;
  canvasxy_update?: () => void;
  maketext_duplicate?: () => string;
  maketext_baseurl?: (() => string) & { __acOfficialBaseUrl?: boolean };
}

export interface PenpaUserSettingsLike {
  color_theme?: string | number;
  app_language?: string;
}

export interface HostParentWindow extends Window {
  __TAURI_INTERNALS__?: unknown;
  AndroidOverlay?: {
    isOverlayMode?: () => boolean;
    isDebugBuild?: () => boolean;
    copyText?: (text: string) => boolean;
    setFocusable?: (focusable: boolean) => void;
  };
  __PENPAANYWHERE_IS_DEBUG__?: boolean;
  __PENPAANYWHERE_OPEN_EXTERNAL__?: (url: string) => void;
  __PENPAANYWHERE_PREVIEW_IMAGE__?: (dataUrl: string, filename: string, mimeType: string) => void;
  __PENPAANYWHERE_DOWNLOAD__?: (filename: string, mimeType: string, base64Data: string) => void;
  __PENPAANYWHERE_CLONE_GRID__?: (sourceGridId: string, penpaParam: string) => void;
  __PENPAANYWHERE_ON_IFRAME_INTERACT__?: (gridId?: string) => void;
  __PENPAANYWHERE_TOGGLE_DEVTOOLS__?: (shouldToggle?: boolean) => boolean;
  __PENPAANYWHERE_HANDLE_HOTKEY__?: (ev: {
    key: string;
    code: string;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    repeat: boolean;
  }) => boolean;
  __PENPAANYWHERE_HANDLE_DROP__?: (dt: DataTransfer | null) => boolean;
}

export interface PenpaBridgeWindow extends Window {
  pu?: PenpaPuzzleLike;
  Puzzle?: (new (...args: unknown[]) => PenpaPuzzleLike) & { prototype: PenpaPuzzleLike };
  load?: (saved: string, source: string) => unknown;
  duplicate?: ((inPlace?: boolean) => void) & { __acPatched?: boolean };
  ondown_key?: string;
  __PENPAANYWHERE_BRIDGE__?: unknown;
}

export function resolveGridId(): string {
  try {
    const fe = window.frameElement;
    const attrId = fe && typeof fe.getAttribute === 'function' ? fe.getAttribute('data-grid-id') : '';
    if (attrId && typeof attrId === 'string' && attrId.trim()) {
      return attrId.trim();
    }
  } catch {
    // ignore cross-frame read failures
  }
  return 'grid_primary';
}

export function getHostParent(): HostParentWindow | null {
  try {
    if (window.parent && window.parent !== window) {
      return window.parent as HostParentWindow;
    }
  } catch {
    // ignore
  }
  return null;
}

export function notifyQuotaFailure(context: string, err: unknown): void {
  try {
    console.warn(`[PenpaAnywhere] localStorage write failed (${context}):`, err);
  } catch {
    // ignore
  }
  try {
    const parentWin = getHostParent();
    if (parentWin) {
      parentWin.dispatchEvent(
        new CustomEvent('penpaanywhere-storage-error', { detail: 'quota' }),
      );
    }
  } catch {
    // ignore
  }
}

export function isDebugBuildEnv(): boolean {
  try {
    const p = getHostParent();
    if (p && typeof p.__PENPAANYWHERE_IS_DEBUG__ === 'boolean') {
      return p.__PENPAANYWHERE_IS_DEBUG__;
    }
    if (p?.AndroidOverlay && typeof p.AndroidOverlay.isDebugBuild === 'function') {
      return !!p.AndroidOverlay.isDebugBuild();
    }
  } catch {
    // ignore
  }
  return false;
}

export function isNativeHostEnv(): boolean {
  const p = getHostParent();
  return !!(p && (p.__TAURI_INTERNALS__ || p.AndroidOverlay));
}

export function isTextInputElement(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement) || !el.tagName) return false;
  const tag = el.tagName.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const t = (input.type || 'text').toLowerCase();
    return t === 'text' || t === 'number' || t === 'search' || t === 'url' || t === 'password';
  }
  return el.isContentEditable;
}
