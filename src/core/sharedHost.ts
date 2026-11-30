import type { PenpaIframeBridge } from './penpaBridge';
import type { SafeAreaInsets } from './safeArea';
import type { WorldCommand, WorldGeometryDelta, WorldStateSnapshot } from './worldSync';

/**
 * Small typed subscriber registry that safely notifies listeners and returns an unsubscribe handle.
 */
export class SubscriberRegistry<TArgs extends unknown[]> {
  private readonly listeners = new Set<(...args: TArgs) => void>();

  subscribe(fn: (...args: TArgs) => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  emit(...args: TArgs): void {
    for (const fn of this.listeners) {
      try {
        fn(...args);
      } catch (err) {
        console.warn('[PenpaAnywhere] SharedHost subscriber error:', err);
      }
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}

/**
 * Same-renderer host hub exposed on `main`'s `window.__PENPA_SHARED_HOST__`.
 * Linked child windows (`overlay-*` and `dock-*`) opened via `window.open()` + Tauri's
 * `on_new_window(NewWindowResponse::Create)` share the exact same JS/GPU renderer process,
 * enabling zero-copy `gl.texImage2D(livePenpaCanvas)` and synchronous in-memory state sync,
 * while routing all Tauri IPC through `main` (required on macOS WKWebView).
 */
export interface SharedMultiMonitorHost {
  getWorldState(): WorldStateSnapshot | null;
  subscribeWorldState(fn: (snapshot: WorldStateSnapshot) => void): () => void;
  subscribeGeometryDelta(fn: (delta: WorldGeometryDelta) => void): () => void;
  dispatchWorldCommand(cmd: WorldCommand): void;
  registerDockBridge(gridId: string, bridge: PenpaIframeBridge | null): void;
  getDockBridge(gridId: string): PenpaIframeBridge | null;
  subscribeDockBridge(fn: (gridId: string, bridge: PenpaIframeBridge | null) => void): () => void;
  getMd3Tokens(): Record<string, string>;
  subscribeThemeTokens(fn: (tokens: Record<string, string>) => void): () => void;
  invokeCommand<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  subscribeOverlayCursor(label: string, fn: (x: number, y: number) => void): () => void;
  subscribeSafeArea(label: string, fn: (insets: SafeAreaInsets) => void): () => void;
  subscribeSurfaceDragEnded(label: string, fn: () => void): () => void;
  notifyChildFocus(label: string): void;
  notifyChildBlur(label: string): void;
  forwardDrop(dt: DataTransfer | null, monitorId?: string): boolean;
  importImageFiles(files: File[], monitorId?: string): void;
  addScreenStream(stream: MediaStream, monitorId?: string): Promise<void>;
  getScreenStream(streamId: string): MediaStream | null;
  recordInteractionAnchor(x: number, y: number, monitorId?: string | null): void;
  dispatchKeyToActiveBridge(
    type: 'keydown' | 'keyup',
    init: {
      key: string;
      code: string;
      keyCode: number;
      ctrlKey: boolean;
      shiftKey: boolean;
      altKey: boolean;
      metaKey: boolean;
      repeat: boolean;
    },
  ): void;
}

declare global {
  interface Window {
    __PENPA_SHARED_HOST__?: SharedMultiMonitorHost;
  }
}

/**
 * Return `main`'s SharedMultiMonitorHost if running inside a same-renderer linked child window.
 */
export function getOpenerSharedHost(): SharedMultiMonitorHost | null {
  if (typeof window === 'undefined') return null;
  try {
    const op = window.opener as Window | null;
    if (op && op !== window && !op.closed && op.__PENPA_SHARED_HOST__) {
      return op.__PENPA_SHARED_HOST__;
    }
  } catch {
    // External browser boundary: opener may be cross-origin on Web.
  }
  return null;
}

/**
 * Return the active SharedMultiMonitorHost (either `main`'s own hub or `window.opener`'s hub).
 */
export function getSharedMultiMonitorHost(): SharedMultiMonitorHost | null {
  if (typeof window === 'undefined') return null;
  if (window.__PENPA_SHARED_HOST__) return window.__PENPA_SHARED_HOST__;
  return getOpenerSharedHost();
}

/**
 * Unified Tauri IPC invocation helper.
 * Automatically proxies through `main`'s SharedMultiMonitorHost when called from a linked
 * child window (essential on macOS WKWebView where child webviews share `main`'s IPC handler).
 */
export async function invokeTauri<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const opener = getOpenerSharedHost();
  if (opener) {
    return opener.invokeCommand<T>(cmd, args);
  }
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/**
 * Open a same-renderer linked child window from `main` via `window.open()`.
 * Intercepted by Rust `on_new_window(NewWindowResponse::Create)` so all viewports and docks
 * share one renderer process and GPU context.
 */
export function openLinkedWindow(query: string, name: string): Window | null {
  if (typeof window === 'undefined') return null;
  const baseUrl = new URL(window.location.href);
  baseUrl.search = query.startsWith('?') ? query : `?${query}`;
  baseUrl.hash = '';
  try {
    return window.open(baseUrl.toString(), name);
  } catch (err) {
    console.warn(`[PenpaAnywhere] Failed to open linked window (${name}):`, err);
    return null;
  }
}
