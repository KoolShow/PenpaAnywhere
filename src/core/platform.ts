import { getOpenerSharedHost, invokeTauri } from './sharedHost';

export type RuntimePlatform = 'tauri' | 'android-overlay' | 'android-app' | 'web';

export interface SystemGestureExclusionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface AndroidOverlayInterface {
  isOverlayMode?: () => boolean;
  isDebugBuild?: () => boolean;
  setClickThrough?: (enabled: boolean) => void;
  setFocusable?: (focusable: boolean) => void;
  updateHitRegions?: (payloadJson: string) => void;
  getDynamicColorTokens?: () => string;
  getDynamicColorBundle?: () => string;
  getSafeAreaInsets?: () => string;
  switchToImageActivity?: () => void;
  switchToOverlayService?: () => void;
  openExternalUrl?: (url: string) => void;
  saveDownloadFile?: (filename: string, mimeType: string, base64Data: string) => string;
  copyText?: (text: string) => boolean;
  closeOverlay?: () => void;
  pickImage?: () => void;
  notifyFlushComplete?: (token: string) => void;
  requestNotificationPermission?: () => void;
  getUserscriptServerUrl?: () => string;
  startUserscriptServer?: () => string;
  stopUserscriptServer?: () => void;
}

export interface AndroidThemeBundle {
  dark: Record<string, string>;
  light: Record<string, string>;
  systemDark?: boolean;
  available?: boolean;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    AndroidOverlay?: AndroidOverlayInterface;
    __PENPAANYWHERE_ON_ANDROID_IMAGE__?: (dataUrl: string) => void;
    __PENPAANYWHERE_ON_CLICK_THROUGH__?: (enabled: boolean) => void;
    __PENPAANYWHERE_APPLY_MD3_TOKENS__?: (tokens: Record<string, string> | string) => void;
    __PENPAANYWHERE_APPLY_ANDROID_THEME_BUNDLE__?: (bundle: AndroidThemeBundle | string) => void;
    __PENPAANYWHERE_APPLY_SAFE_INSETS__?: (
      insets: { top: number; right: number; bottom: number; left: number } | string,
    ) => void;
    __PENPAANYWHERE_FLUSH_STORAGE__?: () => void;
    __PENPAANYWHERE_FLUSH_ALL_ASYNC__?: (token?: string) => Promise<void>;
    __PENPAANYWHERE_ON_UNAVAILABLE__?: (key: string) => void;
    __PENPAANYWHERE_OPEN_EXTERNAL__?: (url: string) => void;
    __PENPAANYWHERE_DOWNLOAD__?: (filename: string, mimeType: string, base64Data: string) => void;
    __PENPAANYWHERE_PREVIEW_IMAGE__?: (dataUrl: string, filename: string, mimeType: string) => void;
    __PENPAANYWHERE_IS_DEBUG__?: boolean;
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
    __PENPAANYWHERE_ON_IFRAME_INTERACT__?: (gridId?: string) => void;
    __PENPAANYWHERE_CLONE_GRID__?: (sourceGridId: string, penpaParam: string) => void;
    __PENPAANYWHERE_HANDLE_DROP__?: (dt: DataTransfer | null) => boolean;
    __PENPAANYWHERE_TOGGLE_TRAY_MENU__?: () => void;
    __PENPAANYWHERE_OPEN_LINK__?: (rawUrl: string) => void;
    __PENPAANYWHERE_PENDING_LINKS__?: string[];
  }
}

export function detectPlatform(): RuntimePlatform {
  if (typeof window === 'undefined') return 'web';
  if (window.__TAURI_INTERNALS__) return 'tauri';
  if (window.AndroidOverlay) {
    try {
      return window.AndroidOverlay.isOverlayMode?.() ? 'android-overlay' : 'android-app';
    } catch {
      return 'android-app';
    }
  }
  return 'web';
}

export function supportsNativeTransparentOverlay(platform: RuntimePlatform): boolean {
  return platform === 'tauri' || platform === 'android-overlay';
}

export function supportsOverlaySwitch(platform: RuntimePlatform): boolean {
  return platform === 'tauri' || platform === 'android-overlay' || platform === 'android-app';
}

export function supportsOsDynamicColor(platform: RuntimePlatform): boolean {
  return platform === 'tauri' || platform === 'android-overlay' || platform === 'android-app';
}

export async function setOsWindowTheme(
  mode: 'auto' | 'dark' | 'light',
  dark: boolean,
): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  // Linked child windows (`overlay-*` / `dock-*`) are always transparent; only `main` updates OS window theme.
  if (getOpenerSharedHost()) return;
  try {
    await invokeTauri('set_window_theme', { mode, dark });
  } catch {
    // non-fatal
  }
}

export function switchAndroidToImageActivity(): boolean {
  if (detectPlatform() !== 'android-overlay') return false;
  try {
    if (window.AndroidOverlay?.switchToImageActivity) {
      window.AndroidOverlay.switchToImageActivity();
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function switchAndroidToOverlayService(): boolean {
  if (detectPlatform() !== 'android-app') return false;
  try {
    if (window.AndroidOverlay?.switchToOverlayService) {
      window.AndroidOverlay.switchToOverlayService();
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function isAllowedExternalHttpUrl(rawUrl: string): boolean {
  const url = (rawUrl || '').trim();
  if (!url || url.length > 32768 || /[\s\u0000-\u001F\u007F]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      return false;
    }
    const hostLower = parsed.hostname.toLowerCase();
    if (
      hostLower === 'tauri.localhost' ||
      hostLower.endsWith('.tauri.localhost') ||
      hostLower === 'appassets.androidplatform.net'
    ) {
      return false;
    }
    if (typeof window !== 'undefined' && window.location?.origin && parsed.origin === window.location.origin) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const USERSCRIPT_PAGES_URL =
  'https://koolshow.github.io/PenpaAnywhere/penpaanywhere.user.js';
export const TAMPERMONKEY_GUIDE_URL = 'https://www.tampermonkey.net/';

export async function getUserscriptServerUrl(): Promise<string | null> {
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      return (await invokeTauri<string | null>('get_userscript_server_url')) ?? null;
    } catch {
      return null;
    }
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      const url = window.AndroidOverlay?.getUserscriptServerUrl?.();
      return url && url.trim() ? url.trim() : null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function startUserscriptServer(): Promise<string | null> {
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      return (await invokeTauri<string>('start_userscript_server')) ?? null;
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to start local userscript server:', err);
      return null;
    }
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      const url = window.AndroidOverlay?.startUserscriptServer?.();
      return url && url.trim() ? url.trim() : null;
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to start Android userscript server:', err);
      return null;
    }
  }
  await openExternalLink(USERSCRIPT_PAGES_URL);
  return null;
}

export async function stopUserscriptServer(): Promise<void> {
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      await invokeTauri('stop_userscript_server');
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to stop local userscript server:', err);
    }
    return;
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      window.AndroidOverlay?.stopUserscriptServer?.();
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to stop Android userscript server:', err);
    }
  }
}

export async function openExternalLink(url: string): Promise<void> {
  const trimmed = (url || '').trim();
  if (!isAllowedExternalHttpUrl(trimmed)) return;
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      await invokeTauri('open_external_url', { url: trimmed });
      return;
    } catch (err) {
      console.warn('[PenpaAnywhere] open_external_url failed:', err);
      return;
    }
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      if (window.AndroidOverlay?.openExternalUrl) {
        window.AndroidOverlay.openExternalUrl(trimmed);
        return;
      }
    } catch (err) {
      console.warn('[PenpaAnywhere] Android openExternalUrl failed:', err);
      return;
    }
  }
  window.open(trimmed, '_blank', 'noopener,noreferrer');
}

export async function saveDownloadedFile(
  filename: string,
  mimeType: string,
  base64Data: string,
): Promise<string | null> {
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      const savedName = await invokeTauri<string>('save_download_file', {
        filename,
        base64Data,
      });
      return savedName || filename;
    } catch (err) {
      console.warn('[PenpaAnywhere] Tauri save_download_file failed:', err);
      return null;
    }
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      const savedName = window.AndroidOverlay?.saveDownloadFile?.(
        filename,
        mimeType || 'application/octet-stream',
        base64Data,
      );
      return savedName || null;
    } catch (err) {
      console.warn('[PenpaAnywhere] Android saveDownloadFile failed:', err);
      return null;
    }
  }
  return null;
}

export function supportsScreenCapture(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getDisplayMedia === 'function'
  );
}

let lastIgnoreCursorState: boolean | null = null;

/**
 * Enable or disable OS-level click-through on Windows (Tauri 2) and Android (Overlay WebView).
 */
export async function setOsClickThrough(ignore: boolean): Promise<void> {
  if (lastIgnoreCursorState === ignore) return;
  lastIgnoreCursorState = ignore;

  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      await invokeTauri('set_click_through', { ignore });
    } catch (err) {
      console.warn('[PenpaAnywhere] Tauri set_click_through failed:', err);
    }
  } else if (platform === 'android-overlay') {
    try {
      window.AndroidOverlay?.setClickThrough?.(ignore);
    } catch (err) {
      console.warn('[PenpaAnywhere] Android setClickThrough failed:', err);
    }
  }
}

export async function setOsAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_always_on_top', { alwaysOnTop });
  } catch (err) {
    console.warn('[PenpaAnywhere] Tauri set_always_on_top failed:', err);
  }
}

export async function setOsFullscreenOverlay(overlay: boolean): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_overlay_window_mode', { overlay });
  } catch (err) {
    console.warn('[PenpaAnywhere] Tauri set_overlay_window_mode failed:', err);
  }
}

export async function setAndroidKeyboardFocusable(focusable: boolean): Promise<void> {
  if (detectPlatform() !== 'android-overlay') return;
  try {
    window.AndroidOverlay?.setFocusable?.(focusable);
  } catch (err) {
    console.warn('[PenpaAnywhere] Android setFocusable failed:', err);
  }
}

export async function closeOverlayApp(): Promise<void> {
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      await invokeTauri('close_app');
    } catch (err) {
      console.warn('[PenpaAnywhere] Tauri close_app failed:', err);
    }
  } else if (platform === 'android-overlay' || platform === 'android-app') {
    window.AndroidOverlay?.closeOverlay?.();
  }
}

export function notifyAndroidFlushComplete(token: string): void {
  if (!token) return;
  try {
    window.AndroidOverlay?.notifyFlushComplete?.(token);
  } catch (err) {
    console.warn('[PenpaAnywhere] Android notifyFlushComplete failed:', err);
  }
}

let cachedDebugBuild: boolean | null = null;

export function getInitialIsDebugBuild(): boolean {
  if (cachedDebugBuild !== null) return cachedDebugBuild;
  const platform = detectPlatform();
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      if (typeof window.AndroidOverlay?.isDebugBuild === 'function') {
        cachedDebugBuild = Boolean(window.AndroidOverlay.isDebugBuild());
        return cachedDebugBuild;
      }
    } catch {
      // fall through
    }
    return false;
  }
  if (platform === 'web') {
    cachedDebugBuild = Boolean(import.meta.env.DEV);
    return cachedDebugBuild;
  }
  return Boolean(import.meta.env.DEV);
}

export async function getIsDebugBuild(): Promise<boolean> {
  if (cachedDebugBuild !== null) return cachedDebugBuild;
  const platform = detectPlatform();
  if (platform === 'tauri') {
    try {
      cachedDebugBuild = Boolean(await invokeTauri<boolean>('is_debug_build'));
      return cachedDebugBuild;
    } catch {
      cachedDebugBuild = false;
      return false;
    }
  }
  if (platform === 'android-overlay' || platform === 'android-app') {
    try {
      cachedDebugBuild = Boolean(window.AndroidOverlay?.isDebugBuild?.());
      return cachedDebugBuild;
    } catch {
      cachedDebugBuild = false;
      return false;
    }
  }
  cachedDebugBuild = Boolean(import.meta.env.DEV);
  return cachedDebugBuild;
}

export async function toggleOsDevtools(targetLabel?: string): Promise<boolean> {
  if (detectPlatform() !== 'tauri') return false;
  try {
    return Boolean(
      await invokeTauri<boolean>('toggle_devtools', {
        targetLabel: targetLabel ?? null,
      }),
    );
  } catch {
    return false;
  }
}

export async function setOsTrayVisible(visible: boolean): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_tray_visible', { visible });
  } catch (err) {
    console.warn('[PenpaAnywhere] Failed to toggle tray visibility:', err);
  }
}

export function requestAndroidNotificationPermission(): void {
  const platform = detectPlatform();
  if (platform !== 'android-overlay' && platform !== 'android-app') return;
  try {
    window.AndroidOverlay?.requestNotificationPermission?.();
  } catch (err) {
    console.warn('[PenpaAnywhere] Failed to request Android notification permission:', err);
  }
}
