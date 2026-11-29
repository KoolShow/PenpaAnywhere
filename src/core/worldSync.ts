import type { Point2D } from './homography';
import type {
  ElementGroup,
  GridElement,
  ImageElement,
  MediaCrop,
} from './canvasItems';
import type { BlendRenderMode } from './webglOverlay';
import type { ButtonDisplayMode, PersistedBarState, ThemeMode } from './storage';
import type { AppLocale } from './i18n';
import type { MonitorDescriptor } from './world';
import type { UnavailableReasonKey } from './unavailable';
import type { HotkeyBinding } from './hotkey';

export type SerializedGridElement = Omit<GridElement, 'corners'> & {
  corners: [Point2D, Point2D, Point2D, Point2D];
};

export type SerializedImageElement = Omit<ImageElement, 'corners'> & {
  corners: [Point2D, Point2D, Point2D, Point2D];
};

export type SerializedWorldElement = SerializedGridElement | SerializedImageElement;

export interface HostToastState {
  message: string;
  key: number;
}

/**
 * In-memory snapshot of world state shared by reference across same-renderer linked windows
 * (`main` -> `overlay-*` viewports) via `SharedMultiMonitorHost`.
 * Never JSON-serialized over IPC.
 */
export interface WorldStateSnapshot {
  version: number;
  coordMode: 'desktop' | 'dip';
  monitors: MonitorDescriptor[];
  mainMonitorId: string | null;
  activeControlBarMonitorId: string | null;
  modalMonitorId: string | null;
  multiMonitorEnabled: boolean;
  workspaceMode: 'overlay' | 'canvas';
  overlayFullCanvas: boolean;
  alwaysOnTop: boolean;
  elements: SerializedWorldElement[];
  groups: ElementGroup[];
  selectedTargetIds: string[];
  focusedDockId: string | null;
  activeCropTargetId: string | null;
  hoveredLockedId: string | null;
  activeDraggingElementIds: string[];
  globalScale: number;
  buttonDisplayMode: ButtonDisplayMode;
  locale: AppLocale;
  themeMode: ThemeMode;
  dynamicColor: boolean;
  dynamicColorSupported: boolean;
  customHue: number;
  settingsOpen: boolean;
  scaleWindowOpen: boolean;
  hotkeyWindowOpen: boolean;
  simpleOverlayResetHotkey: HotkeyBinding | null;
  highlightSettingTick: number;
  unavailableReasonKey: UnavailableReasonKey | null;
  barByMonitor: Record<string, PersistedBarState>;
  attachedTargets: Record<string, string>;
  hiddenAttachedTargetIds: string[];
  hostToast: HostToastState | null;
}

/**
 * High-frequency geometry delta broadcast during drag/resize/attached-window moves.
 */
export interface WorldGeometryDelta {
  elements: Array<{
    id: string;
    corners: [Point2D, Point2D, Point2D, Point2D];
  }>;
}

/**
 * Authoritative command dispatched synchronously from a linked child window (`overlay-*` / `dock-*`)
 * into `main`'s `SharedMultiMonitorHost`.
 */
export type WorldCommand =
  | { type: 'select-target'; targetId: string | null; additive?: boolean }
  | { type: 'clear-selection' }
  | { type: 'drag-move-start'; targetId: string; startDesktop: Point2D; sourceMonitorId: string }
  | { type: 'drag-move-end' }
  | {
      type: 'update-corners';
      targetId: string;
      corners: [Point2D, Point2D, Point2D, Point2D];
      commit?: boolean;
    }
  | { type: 'commit-corners'; targetId: string }
  | { type: 'start-crop'; targetId: string }
  | { type: 'finish-crop' }
  | { type: 'update-crop'; targetId: string; crop: MediaCrop }
  | { type: 'reset-crop'; targetId: string }
  | { type: 'lock-targets'; targetIds: string[] }
  | { type: 'unlock-targets'; targetIds: string[] }
  | { type: 'toggle-visible'; targetIds: string[] }
  | { type: 'toggle-passthrough'; targetIds: string[] }
  | { type: 'toggle-quad-mode'; targetIds: string[] }
  | { type: 'set-opacity'; targetIds: string[]; opacity: number }
  | { type: 'set-blend-mode'; targetIds: string[]; mode: BlendRenderMode }
  | { type: 'toggle-enhance-opacity'; targetIds: string[] }
  | { type: 'toggle-dock'; targetIds: string[] }
  | { type: 'dock-visible'; gridId: string; visible: boolean }
  | { type: 'dock-focus'; gridId: string }
  | { type: 'rename-target'; targetId: string; label: string }
  | { type: 'move-up'; targetId: string }
  | { type: 'move-down'; targetId: string }
  | { type: 'reorder-element'; id: string; targetDisplayIndex: number }
  | { type: 'group-targets'; targetIds: string[] }
  | { type: 'ungroup-target'; groupId: string }
  | { type: 'remove-targets'; targetIds: string[] }
  | { type: 'reset-size'; targetIds: string[] }
  | { type: 'add-grid'; monitorId?: string }
  | { type: 'add-image'; monitorId?: string }
  | { type: 'set-workspace-mode'; mode: 'overlay' | 'canvas' }
  | { type: 'toggle-always-on-top' }
  | { type: 'open-settings'; monitorId?: string }
  | { type: 'close-settings' }
  | { type: 'open-global-scale'; monitorId?: string }
  | { type: 'close-global-scale' }
  | { type: 'open-hotkeys'; monitorId?: string }
  | { type: 'close-hotkeys' }
  | { type: 'set-reset-hotkey'; binding: HotkeyBinding | null }
  | { type: 'reset-simple-overlay-workspace' }
  | { type: 'set-multi-monitor-enabled'; enabled: boolean }
  | { type: 'set-overlay-full-canvas'; enabled: boolean }
  | { type: 'set-global-scale'; scale: number }
  | { type: 'set-button-display-mode'; mode: ButtonDisplayMode }
  | { type: 'set-locale'; locale: AppLocale }
  | { type: 'set-theme-mode'; mode: ThemeMode }
  | { type: 'set-dynamic-color'; enabled: boolean }
  | { type: 'set-custom-hue'; hue: number }
  | { type: 'show-unavailable'; key: UnavailableReasonKey; monitorId?: string }
  | { type: 'close-unavailable' }
  | { type: 'close-app' }
  | { type: 'bar-state-change'; monitorId: string; state: PersistedBarState }
  | { type: 'bar-interaction-lock'; locked: boolean }
  | { type: 'set-hover-locked'; targetId: string | null }
  | { type: 'grid-draw-interact'; gridId: string }
  | { type: 'toggle-attach'; targetIds: string[]; monitorId?: string }
  | { type: 'detach-targets'; targetIds: string[] };
