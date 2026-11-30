import type { Point2D } from './homography';
import type {
  CropDraft,
  ElementGroup,
  GridElement,
  ImageElement,
  QuadMode,
  ScreenElement,
} from './canvasItems';
import type { GridBoundsNormalized } from './penpaBridge';
import type { BlendRenderMode } from './webglOverlay';
import type {
  ButtonDisplayMode,
  ControlSurfaceMode,
  ElementToolbarItemId,
  PersistedBarState,
  PersistedDockState,
  PersistedHotkeyWindowState,
  ThemeMode,
} from './storage';
import type { AppLocale } from './i18n';
import type { MonitorDescriptor } from './world';
import type { UnavailableReasonKey } from './unavailable';
import type { HotkeyBinding } from './hotkey';
import type { HostNotification } from './notifications';

export type SerializedGridElement = Omit<GridElement, 'corners'> & {
  corners: [Point2D, Point2D, Point2D, Point2D];
};

export type SerializedImageElement = Omit<ImageElement, 'corners'> & {
  corners: [Point2D, Point2D, Point2D, Point2D];
};

export type SerializedScreenElement = Omit<ScreenElement, 'corners'> & {
  corners: [Point2D, Point2D, Point2D, Point2D];
};

export type SerializedWorldElement =
  | SerializedGridElement
  | SerializedImageElement
  | SerializedScreenElement;

export type HostToastState = HostNotification;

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
  cropDraft: CropDraft | null;
  hoveredLockedId: string | null;
  toolbarHiddenTargetIds: string[];
  activeDraggingElementIds: string[];
  layersVisible: boolean;
  globalScale: number;
  penpaScale: number;
  penpaBlurOpacity: number;
  customCssEnabled: boolean;
  customCss: string;
  showUnavailableOptions: boolean;
  buttonDisplayMode: ButtonDisplayMode;
  elementToolbarOrder: ElementToolbarItemId[];
  elementToolbarCollapsedItems: ElementToolbarItemId[];
  controlSurfaceMode: ControlSurfaceMode;
  locale: AppLocale;
  themeMode: ThemeMode;
  dynamicColor: boolean;
  dynamicColorSupported: boolean;
  customHue: number;
  settingsOpen: boolean;
  scaleWindowOpen: boolean;
  hotkeyWindowOpen: boolean;
  hotkeyWindowState: PersistedHotkeyWindowState | undefined;
  simpleOverlayResetHotkey: HotkeyBinding | null;
  highlightSettingKey: 'overlayFullCanvas' | null;
  highlightSettingTick: number;
  unavailableReasonKey: UnavailableReasonKey | null;
  defaultBarState: PersistedBarState | null;
  barByMonitor: Record<string, PersistedBarState>;
  gridDockStates: Record<string, PersistedDockState>;
  gridBoundsById: Record<string, GridBoundsNormalized>;
  linkedHighlightQuad: [Point2D, Point2D, Point2D, Point2D] | null;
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
  | { type: 'focus-multi-member'; targetId: string }
  | { type: 'clear-selection' }
  | { type: 'move-start'; leafId: string }
  | { type: 'translate-by'; leafId: string; dxWorld: number; dyWorld: number }
  | { type: 'move-end' }
  | { type: 'resize-start'; targetId: string }
  | { type: 'resize-end' }
  | {
      type: 'update-corners';
      targetId: string;
      corners: [Point2D, Point2D, Point2D, Point2D];
      commit?: boolean;
    }
  | { type: 'commit-corners'; targetId: string }
  | { type: 'start-crop'; targetId: string }
  | { type: 'update-crop-draft'; draft: CropDraft }
  | { type: 'commit-crop' }
  | { type: 'cancel-crop' }
  | { type: 'lock-targets'; targetIds: string[] }
  | { type: 'unlock-targets'; targetIds: string[] }
  | { type: 'toggle-visible'; targetIds: string[]; source?: 'toolbar' | 'layers' }
  | { type: 'toggle-passthrough'; targetIds: string[] }
  | { type: 'set-quad-mode'; targetId: string; mode: QuadMode }
  | { type: 'set-opacity'; targetIds: string[]; opacity: number }
  | { type: 'set-blend-mode'; targetIds: string[]; mode: BlendRenderMode }
  | { type: 'toggle-enhance-opacity'; targetIds: string[] }
  | { type: 'toggle-dock'; targetIds: string[] }
  | { type: 'dock-visible'; gridId: string; visible: boolean }
  | { type: 'dock-focus'; gridId: string }
  | { type: 'dock-state-change'; gridId: string; state: PersistedDockState }
  | { type: 'set-grid-bounds'; gridId: string; bounds: GridBoundsNormalized }
  | { type: 'rename-target'; targetId: string; label: string }
  | { type: 'move-up'; targetId: string }
  | { type: 'move-down'; targetId: string }
  | { type: 'bring-front'; targetIds: string[] }
  | { type: 'send-back'; targetIds: string[] }
  | { type: 'reorder-element'; id: string; targetDisplayIndex: number }
  | { type: 'set-layers-visible'; visible: boolean }
  | { type: 'group-targets'; targetIds: string[] }
  | { type: 'ungroup-target'; groupId: string }
  | { type: 'remove-targets'; targetIds: string[] }
  | { type: 'reset-size'; targetIds: string[]; monitorId?: string }
  | { type: 'add-grid'; monitorId?: string }
  | { type: 'update-media-natural-size'; targetId: string; w: number; h: number }
  | { type: 'set-workspace-mode'; mode: 'overlay' | 'canvas' }
  | { type: 'toggle-always-on-top' }
  | { type: 'open-settings'; monitorId?: string }
  | { type: 'close-settings' }
  | { type: 'open-global-scale'; monitorId?: string }
  | { type: 'close-global-scale' }
  | { type: 'open-hotkeys'; monitorId?: string }
  | { type: 'close-hotkeys' }
  | { type: 'set-reset-hotkey'; binding: HotkeyBinding | null }
  | { type: 'set-hotkey-window-state'; state: PersistedHotkeyWindowState }
  | { type: 'reset-simple-overlay-workspace' }
  | { type: 'set-multi-monitor-enabled'; enabled: boolean }
  | { type: 'set-overlay-full-canvas'; enabled: boolean }
  | { type: 'set-global-scale'; scale: number }
  | { type: 'set-penpa-scale'; scale: number }
  | { type: 'set-penpa-blur-opacity'; opacity: number }
  | { type: 'set-custom-css-enabled'; enabled: boolean }
  | { type: 'set-custom-css'; css: string }
  | { type: 'set-show-unavailable-options'; enabled: boolean }
  | { type: 'set-button-display-mode'; mode: ButtonDisplayMode }
  | { type: 'set-element-toolbar-order'; order: ElementToolbarItemId[] }
  | { type: 'set-element-toolbar-collapsed-items'; items: ElementToolbarItemId[] }
  | { type: 'set-control-surface-mode'; mode: ControlSurfaceMode }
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
