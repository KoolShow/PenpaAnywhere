import type { Point2D } from './homography';
import type { BlendRenderMode } from './webglOverlay';
import type { AppLocale } from './i18n';
import type { WorldViewportTransform } from './world';
import type { CanvasImageItemMeta, MediaCrop } from './canvasItems';
import type { HotkeyBinding } from './hotkey';
import { getOpenerSharedHost } from './sharedHost';

export interface PersistedHotkeyWindowState {
  xRatio: number;
  yRatio: number;
  collapsed: boolean;
}

export interface PersistedBarState {
  xRatio: number;
  yRatio: number;
  compact: boolean;
}

export interface PersistedDockState {
  xRatio: number;
  yRatio: number;
  w: number;
  h: number;
  scale: number;
  opacity: number;
  collapsed: boolean;
}

export interface PersistedLayersWindowState {
  xRatio: number;
  yRatio: number;
  open: boolean;
}

export type ThemeMode = 'auto' | 'light' | 'dark';
export type ButtonDisplayMode = 'icon-only' | 'icon-text' | 'text-only';
export type ElementToolbarItemId =
  | 'quadMode'
  | 'group'
  | 'resetSize'
  | 'crop'
  | 'bringFront'
  | 'sendBack'
  | 'passThrough'
  | 'visible'
  | 'dock'
  | 'attach'
  | 'lock'
  | 'remove'
  | 'more';
export const DEFAULT_ELEMENT_TOOLBAR_ORDER: ReadonlyArray<ElementToolbarItemId> = [
  'quadMode',
  'group',
  'resetSize',
  'crop',
  'bringFront',
  'sendBack',
  'passThrough',
  'visible',
  'dock',
  'attach',
  'lock',
  'remove',
  'more',
];
export type ControlSurfaceMode = 'bar-only' | 'tray-only' | 'both';

export interface PersistedElementGroup {
  id: string;
  label: string;
  memberIds: string[];
  visible: boolean;
  locked: boolean;
  passThrough: boolean;
}

export interface PersistedGridElement {
  id: string;
  worldId: string;
  label: string;
  corners: [Point2D, Point2D, Point2D, Point2D];
  quadMode: 'rect' | 'free';
  crop: MediaCrop;
  blendMode: BlendRenderMode;
  opacity: number;
  enhanceOpacity: boolean;
  dockVisible: boolean;
  visible: boolean;
  locked: boolean;
  passThrough: boolean;
  zIndex: number;
}

export interface PersistedAppState {
  /** Persisted Penpa+ Grid elements (multi-grid). Migrated from legacy top-level fields on first load. */
  gridItems?: PersistedGridElement[];
  /** Per-grid floating Penpa+ tool window geometry (keyed by grid.id). */
  gridDocks?: Record<string, PersistedDockState>;
  blendMode?: BlendRenderMode;
  alignTarget?: 'grid' | 'canvas';
  quadMode?: 'rect' | 'free';
  opacity?: number;
  gridEnhanceOpacity?: boolean;
  /** Legacy flag migrated to gridLocked = !calibrating on first load. */
  calibrating?: boolean;
  gridLocked?: boolean;
  gridPassThrough?: boolean;
  gridCrop?: MediaCrop;
  gridZIndex?: number;
  gridLabel?: string;
  dockVisible?: boolean;
  canvasVisible?: boolean;
  /** Absolute Root-World grid corners (CSS px). Preferred over legacy cornersNorm. */
  worldCorners?: [Point2D, Point2D, Point2D, Point2D];
  /** Legacy viewport-normalized corners kept for one-time migration. */
  cornersNorm?: [Point2D, Point2D, Point2D, Point2D];
  /** Persisted pan/zoom viewport transform for Canvas mode. */
  canvasViewport?: WorldViewportTransform;
  /** Persisted Canvas-mode image item metadata (binary blobs live in IndexedDB). */
  canvasItems?: CanvasImageItemMeta[];
  /** Persisted element groups (atomic selection & drag units). */
  elementGroups?: PersistedElementGroup[];
  bar?: PersistedBarState;
  barByMonitor?: Record<string, PersistedBarState>;
  dock?: PersistedDockState;
  layersWindow?: PersistedLayersWindowState;
  customCssEnabled?: boolean;
  customCss?: string;
  locale?: AppLocale;
  themeMode?: ThemeMode;
  dynamicColor?: boolean;
  customHue?: number;
  buttonDisplayMode?: ButtonDisplayMode;
  elementToolbarOrder?: ElementToolbarItemId[];
  elementToolbarCollapsedItems?: ElementToolbarItemId[];
  controlSurfaceMode?: ControlSurfaceMode;
  globalScale?: number;
  penpaScale?: number;
  penpaBlurOpacity?: number;
  overlayFullCanvas?: boolean;
  multiMonitorEnabled?: boolean;
  showUnavailableOptions?: boolean;
  simpleOverlayResetHotkey?: HotkeyBinding | null;
  hotkeyWindow?: PersistedHotkeyWindowState;
}

const STORAGE_KEY = 'penpaanywhere:ui_state_v1';
const CORRUPT_BACKUP_KEY = 'penpaanywhere:ui_state_v1:corrupted_backup';
export const PRIMARY_GRID_ID = 'grid_primary';
const LEGACY_PENPA_DRAFT_KEY = 'penpaanywhere:penpa_draft_v1';

export type StorageErrorKind = 'corrupt' | 'quota';
export const STORAGE_ERROR_EVENT = 'penpaanywhere-storage-error';

let pendingStorageError: StorageErrorKind | null = null;

function notifyStorageError(kind: StorageErrorKind): void {
  pendingStorageError = kind;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<StorageErrorKind>(STORAGE_ERROR_EVENT, { detail: kind }));
  }
}

export function consumePendingStorageError(): StorageErrorKind | null {
  const err = pendingStorageError;
  pendingStorageError = null;
  return err;
}

export function safeLocalStorageSet(key: string, value: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (err) {
    console.warn(`[PenpaAnywhere] localStorage write failed for "${key}":`, err);
    notifyStorageError('quota');
    return false;
  }
}

export function getPenpaDraftStorageKey(gridId: string): string {
  return gridId === PRIMARY_GRID_ID
    ? LEGACY_PENPA_DRAFT_KEY
    : `${LEGACY_PENPA_DRAFT_KEY}:${gridId}`;
}

export function deletePenpaDraftStorage(gridId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(getPenpaDraftStorageKey(gridId));
  } catch {
    // ignore storage errors
  }
}

let cachedState: PersistedAppState | null = null;
let saveTimer = 0;

function sanitizePlainObjectDeep<T>(val: T): T {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => sanitizePlainObjectDeep(item)) as unknown as T;
  }
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    clean[key] = sanitizePlainObjectDeep((val as Record<string, unknown>)[key]);
  }
  return clean as T;
}

export function loadPersistedState(): PersistedAppState {
  if (cachedState) return cachedState;
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedState = {};
      return cachedState;
    }
    const parsed = JSON.parse(raw) as PersistedAppState;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      cachedState = sanitizePlainObjectDeep(parsed);
    } else {
      throw new Error('Persisted UI state is not a plain object');
    }
    return cachedState;
  } catch (err) {
    console.error('[PenpaAnywhere] Failed to parse persisted UI state; backing up raw value:', err);
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        window.localStorage.setItem(CORRUPT_BACKUP_KEY, raw);
      }
    } catch {
      // ignore backup errors if storage is full/disabled
    }
    notifyStorageError('corrupt');
    cachedState = {};
    return cachedState;
  }
}

export function flushPersistedStateNow(): void {
  if (getOpenerSharedHost()) return;
  if (saveTimer) {
    window.clearTimeout(saveTimer);
    saveTimer = 0;
  }
  if (!cachedState || typeof window === 'undefined') return;
  safeLocalStorageSet(STORAGE_KEY, JSON.stringify(cachedState));
}

const LEGACY_TOP_LEVEL_GRID_KEYS: ReadonlyArray<keyof PersistedAppState> = [
  'blendMode',
  'alignTarget',
  'quadMode',
  'opacity',
  'gridEnhanceOpacity',
  'calibrating',
  'gridLocked',
  'gridPassThrough',
  'gridCrop',
  'gridZIndex',
  'gridLabel',
  'dockVisible',
  'canvasVisible',
  'worldCorners',
  'cornersNorm',
  'dock',
];

export function patchPersistedState(partial: Partial<PersistedAppState>): void {
  // Linked child windows (`overlay-*` / `dock-*`) must never write directly to localStorage
  // because their module-local `cachedState` would clobber `main`'s authoritative state.
  if (getOpenerSharedHost()) return;
  const current = loadPersistedState();
  const next: PersistedAppState = { ...current, ...partial };
  // Once gridItems/gridDocks are persisted, stop keeping redundant legacy single-grid top-level keys
  if (partial.gridItems !== undefined && partial.gridDocks !== undefined) {
    for (const k of LEGACY_TOP_LEVEL_GRID_KEYS) {
      delete next[k];
    }
  }
  cachedState = next;
  if (typeof window === 'undefined') return;
  if (saveTimer) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    saveTimer = 0;
    flushPersistedStateNow();
  }, 200);
}
