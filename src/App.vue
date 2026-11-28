<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ControlBar, { type UnavailableReasonKey } from './components/ControlBar.vue';
import CanvasStage from './components/CanvasStage.vue';
import MediaElementView from './components/MediaElementView.vue';
import PerspectiveOverlay from './components/PerspectiveOverlay.vue';
import TransformGizmo from './components/TransformGizmo.vue';
import PenpaDockWindow from './components/PenpaDockWindow.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import {
  isPointInQuad,
  quadToBoundingRect,
  rectToQuad,
  type Point2D,
  type Rect2D,
} from './core/homography';
import type { BlendRenderMode } from './core/webglOverlay';
import type { GridBoundsNormalized, PenpaIframeBridge } from './core/penpaBridge';
import { DEFAULT_PENPA_MD3_CSS } from './core/defaultPenpaCss';
import {
  customHue,
  dynamicColorEnabled,
  getCurrentMd3Tokens,
  setCustomHue,
  setDynamicColorEnabled,
  setThemeMode,
  themeMode,
} from './core/theme';
import { safeAreaInsets, type SafeAreaInsets } from './core/safeArea';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from './core/dragGuard';
import { currentLocale, formatMessage, getPenpaLangCode, messages, setLocale } from './core/i18n';
import {
  attachTargetToWindowUnderPoint,
  bringNativeSurfaceToFront,
  broadcastWorldState,
  destroyNativeSurfaceWindow,
  detachAllWindowAttachments,
  detachTargetWindow,
  ensureNativeSurfaceWindow,
  getAllGridFrameMetas,
  getGridFrameRgba,
  isAnyAppWindowFocused,
  openLinkedWindow,
  relayPenpaInput,
  setNativeSurfaceTitle,
  setNativeSurfaceVisible,
  setOsMultiMonitorEnabled,
  type AttachedWindowMoveDelta,
  type GridFrameMeta,
  type SharedBarPositionState,
  type SharedMultiMonitorHost,
  type SharedThemeLocaleState,
} from './core/multiMonitor';
import type {
  PenpaInputMessage,
  PenpaPointerOpts,
  PenpaPointerType,
  RemoteGridFrame,
  SerializedWorldElement,
  WorldCommand,
  WorldGeometryDelta,
  WorldStateSnapshot,
} from './core/worldSync';
import {
  IDENTITY_VIEWPORT_TRANSFORM,
  ROOT_WORLD_ID,
  dipQuadToPhysical,
  findMonitorContainingPhysicalPoint,
  findOwnerMonitorForPhysicalQuad,
  monitorToViewportTransform,
  panViewportBy,
  physicalQuadToDip,
  quadCentroid,
  quadIntersectsMonitor,
  rescalePhysicalQuadForMonitorChange,
  sanitizeViewportTransform,
  viewportToWorld,
  worldQuadToViewport,
  zoomViewportAt,
  type MonitorDescriptor,
  type WorkspaceMode,
  type WorldViewportTransform,
} from './core/world';
import {
  cloneQuad,
  computeCombinedWorldQuad,
  computeInitialItemWorldRect,
  convertElementQuadMode,
  createCropDraft,
  createDefaultCrop,
  generateCanvasItemId,
  generateGroupId,
  getDescendantGroupIds,
  getDescendantLeafIds,
  getParentGroup,
  inspectTargetSet,
  isElementPassThrough,
  isItemCropped,
  resetElementSizeCorners,
  resolveTopLevelTargetId,
  sanitizeCrop,
  sanitizeQuad,
  toCanvasImageMeta,
  type CropDraft,
  type ElementGroup,
  type GridElement,
  type GroupSelectionTarget,
  type ImageElement,
  type QuadMode,
  type ScreenElement,
  type SelectableTarget,
  type WorldElement,
} from './core/canvasItems';
import {
  deleteCanvasImageBlob,
  loadCanvasImageBlob,
  pruneCanvasImageBlobs,
  saveCanvasImageBlob,
} from './core/canvasMediaDb';
import {
  closeOverlayApp,
  detectPlatform,
  getInitialIsDebugBuild,
  getIsDebugBuild,
  openExternalLink,
  saveDownloadedFile,
  setOsAlwaysOnTop,
  setOsClickThrough,
  setOsFullscreenOverlay,
  supportsNativeTransparentOverlay,
  supportsOverlaySwitch,
  supportsScreenCapture,
  switchAndroidToImageActivity,
  switchAndroidToOverlayService,
  toggleOsDevtools,
  type AndroidScreenshotCompositeStatus,
} from './core/platform';
import {
  PRIMARY_GRID_ID,
  deletePenpaDraftStorage,
  flushPersistedStateNow,
  getPenpaDraftStorageKey,
  loadPersistedState,
  patchPersistedState,
  type ButtonDisplayMode,
  type PersistedDockState,
  type PersistedGridElement,
} from './core/storage';

const platform = detectPlatform();
const canNativeOverlay = supportsNativeTransparentOverlay(platform);
const canSwitchOverlay = supportsOverlaySwitch(platform);
const canScreenCapture = supportsScreenCapture();
const savedState = loadPersistedState();

const VALID_BLEND_MODES: ReadonlySet<BlendRenderMode> = new Set([
  'multiply',
  'multiply-inv',
  'alpha-luma',
  'alpha-luma-inv',
  'alpha-minrgb',
  'alpha-minrgb-inv',
]);

// Window presentation mode: 'overlay' = transparent always-on-top window; 'canvas' = normal window/web page
const backdropMode = ref<WorkspaceMode>(canNativeOverlay ? 'overlay' : 'canvas');

function sanitizeBlendForMode(
  raw: BlendRenderMode | undefined,
  overlayActive: boolean,
): BlendRenderMode {
  let mode: BlendRenderMode =
    raw && VALID_BLEND_MODES.has(raw) ? raw : 'alpha-minrgb';
  if (overlayActive) {
    if (mode === 'multiply') mode = 'alpha-minrgb';
    else if (mode === 'multiply-inv') mode = 'alpha-minrgb-inv';
  }
  return mode;
}

function resolveInitialBlendMode(): BlendRenderMode {
  return sanitizeBlendForMode(savedState.blendMode, canNativeOverlay);
}

function makeDefaultCorners(
  vp: WorldViewportTransform = IDENTITY_VIEWPORT_TRANSFORM,
  cascadeIndex = 0,
): [Point2D, Point2D, Point2D, Point2D] {
  const safe = safeAreaInsets.value;
  const w = window.innerWidth || 1280;
  const h = window.innerHeight || 800;
  const safeW = Math.max(120, w - safe.left - safe.right);
  const safeH = Math.max(120, h - safe.top - safe.bottom);
  const isPortrait = safeH > safeW;
  const side = isPortrait ? Math.min(safeW, safeH) * 0.72 : Math.min(safeW, safeH) * 0.52;
  const cascade = (cascadeIndex % 6) * 32;
  const cx =
    (isPortrait
      ? safe.left + safeW * 0.5
      : safeW >= 1150
        ? Math.min(w - safe.right - side * 0.56, safe.left + safeW * 0.68)
        : safe.left + safeW * 0.5) + cascade;
  const cy =
    (isPortrait
      ? Math.max(safe.top + side * 0.5 + 96, safe.top + safeH * 0.39)
      : safe.top + safeH * 0.53) + cascade;
  const half = side * 0.5;
  return [
    viewportToWorld({ x: cx - half, y: cy - half }, vp),
    viewportToWorld({ x: cx + half, y: cy - half }, vp),
    viewportToWorld({ x: cx + half, y: cy + half }, vp),
    viewportToWorld({ x: cx - half, y: cy + half }, vp),
  ];
}

function loadInitialWorldCorners(): [Point2D, Point2D, Point2D, Point2D] {
  const fromWorld = sanitizeQuad(savedState.worldCorners);
  if (fromWorld) return fromWorld;

  // One-time migration from legacy viewport-normalized cornersNorm
  const norm = savedState.cornersNorm;
  if (Array.isArray(norm) && norm.length === 4) {
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 800;
    const safe = safeAreaInsets.value;
    const minX = safe.left + 8;
    const maxX = Math.max(minX + 48, w - safe.right - 8);
    const minY = safe.top + 8;
    const maxY = Math.max(minY + 48, h - safe.bottom - 8);
    const scaled = norm.map((p) => ({
      x: Math.max(minX, Math.min(maxX, p.x * w)),
      y: Math.max(minY, Math.min(maxY, p.y * h)),
    }));
    const valid = sanitizeQuad(scaled);
    if (valid) return valid;
  }
  return makeDefaultCorners();
}

function createLegacyPrimaryGridElement(): GridElement {
  const initialLocked =
    typeof savedState.gridLocked === 'boolean'
      ? savedState.gridLocked
      : savedState.calibrating === undefined
        ? false
        : !savedState.calibrating;
  return {
    id: PRIMARY_GRID_ID,
    kind: 'grid',
    worldId: ROOT_WORLD_ID,
    label: typeof savedState.gridLabel === 'string' ? savedState.gridLabel : '',
    corners: loadInitialWorldCorners(),
    quadMode: savedState.quadMode ?? 'rect',
    crop: sanitizeCrop(savedState.gridCrop),
    blendMode: resolveInitialBlendMode(),
    opacity:
      typeof savedState.opacity === 'number' && savedState.opacity >= 0.1 && savedState.opacity <= 1
        ? savedState.opacity
        : 1.0,
    enhanceOpacity: !!savedState.gridEnhanceOpacity,
    dockVisible: savedState.dockVisible ?? true,
    visible: savedState.canvasVisible ?? true,
    locked: initialLocked,
    passThrough: !!savedState.gridPassThrough,
    zIndex: typeof savedState.gridZIndex === 'number' && Number.isFinite(savedState.gridZIndex)
      ? savedState.gridZIndex
      : 10,
  };
}

function loadInitialGridElements(): GridElement[] {
  const savedGrids = savedState.gridItems;
  if (Array.isArray(savedGrids)) {
    const restored: GridElement[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < savedGrids.length; i++) {
      const raw = savedGrids[i];
      if (!raw || typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) continue;
      seen.add(raw.id);
      const corners = sanitizeQuad(raw.corners) ?? makeDefaultCorners(IDENTITY_VIEWPORT_TRANSFORM, i);
      restored.push({
        id: raw.id,
        kind: 'grid',
        worldId: raw.worldId || ROOT_WORLD_ID,
        label: typeof raw.label === 'string' ? raw.label : '',
        corners,
        quadMode: raw.quadMode === 'free' ? 'free' : 'rect',
        crop: sanitizeCrop(raw.crop),
        blendMode: sanitizeBlendForMode(raw.blendMode, canNativeOverlay),
        opacity:
          typeof raw.opacity === 'number' && raw.opacity >= 0.1 && raw.opacity <= 1
            ? raw.opacity
            : 1.0,
        enhanceOpacity: !!raw.enhanceOpacity,
        dockVisible: raw.dockVisible !== false,
        visible: raw.visible !== false,
        locked: !!raw.locked,
        passThrough: !!raw.passThrough,
        zIndex:
          typeof raw.zIndex === 'number' && Number.isFinite(raw.zIndex) ? raw.zIndex : 10 + i,
      });
    }
    return restored;
  }
  return [createLegacyPrimaryGridElement()];
}

function loadInitialGridDockStates(initialGrids: GridElement[]): Record<string, PersistedDockState> {
  const result: Record<string, PersistedDockState> = {};
  if (savedState.gridDocks && typeof savedState.gridDocks === 'object') {
    for (const g of initialGrids) {
      const st = savedState.gridDocks[g.id];
      if (st && typeof st === 'object') {
        result[g.id] = { ...st };
      }
    }
  }
  if (savedState.dock && initialGrids[0] && !result[initialGrids[0].id]) {
    result[initialGrids[0].id] = { ...savedState.dock };
  }
  return result;
}

const initialGrids = loadInitialGridElements();
// ONE unified store for ALL World Elements (grids, images, screen projections) sharing one zIndex axis!
const elements = ref<WorldElement[]>(initialGrids);
const groups = ref<ElementGroup[]>([]);
const screenStreams = ref<Map<string, MediaStream>>(new Map());
const gridDockStates = ref<Record<string, PersistedDockState>>(loadInitialGridDockStates(initialGrids));
const dockZOrder = ref<string[]>(initialGrids.map((g) => g.id));
const focusedDockId = ref<string | null>(null);
const lastActiveGridId = ref<string>(initialGrids[0]?.id ?? PRIMARY_GRID_ID);
let itemsHydrated = false;

const buttonDisplayMode = ref<ButtonDisplayMode>(
  savedState.buttonDisplayMode === 'icon-only' || savedState.buttonDisplayMode === 'text-only'
    ? savedState.buttonDisplayMode
    : 'icon-text',
);
const globalScale = ref<number>(
  typeof savedState.globalScale === 'number' &&
    savedState.globalScale >= 0.7 &&
    savedState.globalScale <= 1.5
    ? savedState.globalScale
    : 1,
);
const penpaScale = ref<number>(
  typeof savedState.penpaScale === 'number' &&
    savedState.penpaScale >= 0.5 &&
    savedState.penpaScale <= 1.25
    ? savedState.penpaScale
    : typeof savedState.dock?.scale === 'number' &&
        savedState.dock.scale >= 0.5 &&
        savedState.dock.scale <= 1.25
      ? savedState.dock.scale
      : 1,
);
const penpaBlurOpacity = ref<number>(
  typeof savedState.penpaBlurOpacity === 'number' &&
    savedState.penpaBlurOpacity >= 0.2 &&
    savedState.penpaBlurOpacity <= 1
    ? savedState.penpaBlurOpacity
    : 0.85,
);

function getDockZIndex(gridId: string): number {
  const idx = dockZOrder.value.indexOf(gridId);
  const rank = idx >= 0 ? idx : 0;
  return 1100 + Math.min(40, rank);
}

function raiseDock(gridId: string, focus = true) {
  if (!gridElements.value.some((g) => g.id === gridId)) return;
  lastActiveGridId.value = gridId;
  if (focus) {
    focusedDockId.value = gridId;
  }
  const list = dockZOrder.value.filter((id) => id !== gridId);
  list.push(gridId);
  dockZOrder.value = list;
}

function handleDockStateChange(gridId: string, state: PersistedDockState) {
  gridDockStates.value = {
    ...gridDockStates.value,
    [gridId]: { ...state },
  };
  const firstGridId = gridElements.value[0]?.id;
  patchPersistedState({
    gridDocks: { ...gridDockStates.value },
    ...(gridId === firstGridId ? { dock: { ...state } } : {}),
  });
}

watch(
  globalScale,
  (s) => {
    const clamped = Math.max(0.7, Math.min(1.5, Number.isFinite(s) ? s : 1));
    document.documentElement.style.setProperty('--ac-ui-scale', String(clamped));
  },
  { immediate: true },
);

const overlayFullCanvas = ref(savedState.overlayFullCanvas ?? false);
const multiMonitorEnabled = ref(platform === 'tauri' ? (savedState.multiMonitorEnabled ?? false) : false);
const osMonitors = ref<MonitorDescriptor[]>([]);
const multiMonitorActive = computed(() => platform === 'tauri' && multiMonitorEnabled.value);
const mainMonitor = computed<MonitorDescriptor | null>(() => {
  const list = osMonitors.value;
  if (list.length === 0) return null;
  return list.find((m) => m.isLaunch) ?? list.find((m) => m.isPrimary) ?? list[0] ?? null;
});
const multiMonitorOverlayActive = computed(
  () => multiMonitorActive.value && backdropMode.value === 'overlay' && !!mainMonitor.value,
);
// Tracks whether element corners are currently expressed in Desktop Physical Pixels (multi-monitor Overlay)
// vs canonical DIP coordinates (Single-monitor Overlay & Canvas mode).
const elementsInPhysicalCoords = ref(false);
let physicalCoordAnchorMonitor: MonitorDescriptor | null = null;
const remoteGridFrames = ref<Map<string, RemoteGridFrame>>(new Map());
const managedNativeDockIds = new Set<string>();
const openedViewportWindows = new Map<string, Window | null>();
const openedDockWindows = new Map<string, Window | null>();
const sharedBridgeSubscribers = new Set<() => void>();
const sharedScreenStreamSubscribers = new Set<() => void>();
const sharedMonitorSubscribers = new Set<(monitors: MonitorDescriptor[]) => void>();
const sharedWorldStateSubscribers = new Set<(snap: WorldStateSnapshot) => void>();
const sharedWorldDeltaSubscribers = new Set<(delta: WorldGeometryDelta) => void>();
const sharedThemeTokenSubscribers = new Set<(tokens: Record<string, string>) => void>();
const sharedCursorSubscribers = new Map<string, Set<(x: number, y: number) => void>>();
const sharedSafeAreaSubscribers = new Map<string, Set<(insets: SafeAreaInsets) => void>>();
const sharedSurfaceDragEndedSubscribers = new Map<string, Set<() => void>>();
const sharedPenpaInputSubscribers = new Map<string, Set<(msg: PenpaInputMessage) => void>>();
let latestWorldStateSnapshot: WorldStateSnapshot | null = null;
const activeCursorMonitorId = ref<string | null>(null);
const modalMonitorId = ref<string | null>(null);
const sharedBarPosition = ref<SharedBarPositionState | null>(savedState.bar ? { ...savedState.bar } : null);
const barPositionsByMonitor = ref<Record<string, SharedBarPositionState>>(
  savedState.barByMonitor ? { ...savedState.barByMonitor } : {},
);

function getBarPositionForMonitor(monitorId?: string): SharedBarPositionState | null {
  if (monitorId && monitorId !== mainMonitor.value?.id) {
    const perMon = barPositionsByMonitor.value[monitorId];
    if (perMon) return perMon;
  }
  return sharedBarPosition.value;
}

function saveBarPositionForMonitor(st: SharedBarPositionState, monitorId?: string) {
  const clean: SharedBarPositionState = {
    xRatio: st.xRatio,
    yRatio: st.yRatio,
    compact: !!st.compact,
  };
  if (monitorId && monitorId !== mainMonitor.value?.id) {
    barPositionsByMonitor.value = {
      ...barPositionsByMonitor.value,
      [monitorId]: clean,
    };
    patchPersistedState({ barByMonitor: { ...barPositionsByMonitor.value } });
  } else {
    sharedBarPosition.value = clean;
    patchPersistedState({ bar: clean });
  }
}
const activeDraggingElementIds = ref<Set<string>>(new Set());
const attachedTargets = ref<Record<string, string>>({});
const canAttachWindow = computed(() => platform === 'tauri' && backdropMode.value === 'overlay');

function detachTargetIds(ids: Iterable<string>) {
  let changed = false;
  const next = { ...attachedTargets.value };
  for (const id of ids) {
    if (id in next) {
      delete next[id];
      changed = true;
      void detachTargetWindow(id);
    }
  }
  if (changed) {
    attachedTargets.value = next;
  }
}

function clearAllWindowAttachments() {
  if (Object.keys(attachedTargets.value).length > 0) {
    attachedTargets.value = {};
  }
  void detachAllWindowAttachments();
}

async function toggleAttachTargets(ids: ReadonlyArray<string>) {
  if (!canAttachWindow.value || ids.length === 0) return;
  const uniqueIds = Array.from(new Set(ids.map((id) => resolveTargetId(id))));
  if (uniqueIds.length === 0) return;

  const allAttached = uniqueIds.every((id) => Boolean(attachedTargets.value[id]));
  if (allAttached) {
    detachTargetIds(uniqueIds);
    showHostToast(messages.value.stage.attachDetached);
    return;
  }

  let attachedCount = 0;
  let lastTitle = '';
  const coordSpace: 'desktop' | 'main_viewport' = elementsInPhysicalCoords.value
    ? 'desktop'
    : 'main_viewport';
  const next = { ...attachedTargets.value };

  for (const tid of uniqueIds) {
    if (next[tid]) continue;
    const target = allLayerTargets.value.find((t) => t.id === tid);
    if (!target) continue;
    const center = quadCentroid(target.corners);
    const info = await attachTargetToWindowUnderPoint({
      targetId: tid,
      x: center.x,
      y: center.y,
      coordSpace,
    });
    if (info) {
      next[tid] = info.title;
      attachedCount += 1;
      lastTitle = info.title;
    }
  }

  if (attachedCount > 0) {
    attachedTargets.value = next;
    showHostToast(formatMessage(messages.value.stage.attachSuccess, { title: lastTitle }));
  } else {
    showHostToast(messages.value.stage.attachNotFound);
  }
}

function applyAttachedWindowMoves(deltas: ReadonlyArray<AttachedWindowMoveDelta>) {
  if (backdropMode.value !== 'overlay' || deltas.length === 0) return;
  const dragging = activeDraggingElementIds.value;
  const useDesktop = elementsInPhysicalCoords.value;
  const monitors = multiMonitorOverlayActive.value ? osMonitors.value : [];
  const nextCornersById = new Map<string, [Point2D, Point2D, Point2D, Point2D]>();
  const elById = new Map(elements.value.map((e) => [e.id, e]));

  for (const delta of deltas) {
    if (!attachedTargets.value[delta.targetId]) continue;
    const dx = useDesktop ? delta.dxDesktop : delta.dxCss;
    const dy = useDesktop ? delta.dyDesktop : delta.dyCss;
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
    if (Math.abs(dx) < 1e-4 && Math.abs(dy) < 1e-4) continue;

    const { leafIds } = collectTargetSubtree([delta.targetId]);
    if (leafIds.size === 0) continue;
    let anyDragging = false;
    for (const lid of leafIds) {
      if (dragging.has(lid)) {
        anyDragging = true;
        break;
      }
    }
    if (anyDragging) continue;

    const leaves: WorldElement[] = [];
    for (const lid of leafIds) {
      const el = elById.get(lid);
      if (el) leaves.push(el);
    }
    if (leaves.length === 0) continue;

    let prevCenter: Point2D | null = null;
    let nextCenter: Point2D | null = null;
    let prevMon: MonitorDescriptor | null = null;
    let nextMon: MonitorDescriptor | null = null;
    if (monitors.length > 1) {
      const combinedQuad =
        leaves.length === 1 ? leaves[0].corners : computeCombinedWorldQuad(leaves);
      prevCenter = quadCentroid(combinedQuad);
      nextCenter = { x: prevCenter.x + dx, y: prevCenter.y + dy };
      prevMon = findMonitorContainingPhysicalPoint(prevCenter, monitors);
      nextMon = findMonitorContainingPhysicalPoint(nextCenter, monitors);
    }

    for (const el of leaves) {
      const base = nextCornersById.get(el.id) ?? el.corners;
      let moved = base.map((p) => ({ x: p.x + dx, y: p.y + dy })) as [
        Point2D,
        Point2D,
        Point2D,
        Point2D,
      ];
      if (
        prevMon &&
        nextMon &&
        nextCenter &&
        Math.abs(prevMon.scale - nextMon.scale) > 0.01
      ) {
        moved = rescalePhysicalQuadForMonitorChange(
          moved,
          prevMon.scale,
          nextMon.scale,
          nextCenter,
        );
      }
      nextCornersById.set(el.id, moved);
    }
  }

  if (nextCornersById.size === 0) return;
  elements.value = elements.value.map((el) => {
    const moved = nextCornersById.get(el.id);
    return moved ? ({ ...el, corners: moved } as WorldElement) : el;
  });

  if (multiMonitorActive.value) {
    const cornersRecord: Record<string, [Point2D, Point2D, Point2D, Point2D]> = {};
    for (const [id, q] of nextCornersById.entries()) {
      cornersRecord[id] = q;
    }
    emitGeometryDelta(cornersRecord);
  }
}
let worldStateRev = 0;
let stateBroadcastPending = false;
let reconcileDockQueue: Promise<void> = Promise.resolve();

function notifySharedBridgeSubscribers() {
  for (const fn of sharedBridgeSubscribers) {
    try {
      fn();
    } catch {
      // ignore detached child window listener
    }
  }
}

function notifySharedScreenStreamSubscribers() {
  for (const fn of sharedScreenStreamSubscribers) {
    try {
      fn();
    } catch {
      // ignore detached child window listener
    }
  }
}

function notifySharedMonitors(monitors: MonitorDescriptor[]) {
  for (const fn of sharedMonitorSubscribers) {
    try {
      fn(monitors);
    } catch {
      // ignore detached child window listener
    }
  }
}

function notifySharedWorldState(snap: WorldStateSnapshot) {
  latestWorldStateSnapshot = snap;
  for (const fn of sharedWorldStateSubscribers) {
    try {
      fn(snap);
    } catch {
      // ignore detached child window listener
    }
  }
}

function notifySharedWorldDelta(delta: WorldGeometryDelta) {
  for (const fn of sharedWorldDeltaSubscribers) {
    try {
      fn(delta);
    } catch {
      // ignore detached child window listener
    }
  }
}

function notifySharedThemeTokens(tokens: Record<string, string>) {
  for (const fn of sharedThemeTokenSubscribers) {
    try {
      fn(tokens);
    } catch {
      // ignore detached child window listener
    }
  }
}

function deliverPenpaInputToDock(targetLabel: string, msg: PenpaInputMessage): Promise<void> {
  const subs = sharedPenpaInputSubscribers.get(targetLabel);
  if (subs && subs.size > 0) {
    for (const fn of subs) {
      try {
        fn(msg);
      } catch {
        // ignore detached child window listener
      }
    }
    return Promise.resolve();
  }
  return relayPenpaInput(targetLabel, msg);
}

function hasFallbackSeparateProcessWindows(): boolean {
  return managedNativeDockIds.size > openedDockWindows.size;
}

watch(osMonitors, (list) => {
  if (sharedMonitorSubscribers.size > 0) {
    notifySharedMonitors(list);
  }
});

watch(screenStreams, () => {
  notifySharedScreenStreamSubscribers();
});

const isModalOnMainViewport = computed<boolean>(() => {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value || osMonitors.value.length < 2) {
    return true;
  }
  const targetId = modalMonitorId.value;
  if (!targetId) return true;
  return targetId === mainMonitor.value.id;
});

const activeControlBarMonitorId = computed<string | null>(() => {
  if (!multiMonitorOverlayActive.value || osMonitors.value.length < 2) {
    return mainMonitor.value?.id ?? null;
  }
  if (settingsOpen.value || !!unavailableReasonKey.value) {
    return modalMonitorId.value ?? mainMonitor.value?.id ?? null;
  }
  if (screenPickerOpen.value || !!imagePreview.value) {
    return mainMonitor.value?.id ?? null;
  }
  if (
    activeCursorMonitorId.value &&
    osMonitors.value.some((m) => m.id === activeCursorMonitorId.value)
  ) {
    return activeCursorMonitorId.value;
  }
  return mainMonitor.value?.id ?? null;
});

const showControlBarOnMainViewport = computed<boolean>(() => {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value || osMonitors.value.length < 2) {
    return true;
  }
  return activeControlBarMonitorId.value === mainMonitor.value.id;
});

// Active monitor viewport transform for spawning newly added elements right where the user's cursor is!
const activeSpawnViewport = computed<{
  vp: WorldViewportTransform;
  vw: number;
  vh: number;
}>(() => {
  if (multiMonitorOverlayActive.value) {
    const mon =
      osMonitors.value.find((m) => m.id === activeControlBarMonitorId.value) ?? mainMonitor.value;
    if (mon) {
      const scale = mon.scale > 0.1 ? mon.scale : 1;
      return {
        vp: monitorToViewportTransform(mon),
        vw: Math.max(320, Math.round(mon.physRect.w / scale)),
        vh: Math.max(240, Math.round(mon.physRect.h / scale)),
      };
    }
  }
  return {
    vp: effectiveViewportTransform.value,
    vw: window.innerWidth || 1280,
    vh: window.innerHeight || 800,
  };
});

function reconcileLinkedSecondaryViewports() {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value) {
    openedViewportWindows.clear();
    return;
  }
  const mainId = mainMonitor.value.id;
  const secondaryMons = osMonitors.value.filter((m) => m.id !== mainId);
  const validIds = new Set(secondaryMons.map((m) => m.id));
  for (const oldId of Array.from(openedViewportWindows.keys())) {
    if (!validIds.has(oldId)) {
      openedViewportWindows.delete(oldId);
    }
  }
  for (const mon of secondaryMons) {
    const existing = openedViewportWindows.get(mon.id);
    if (existing && !existing.closed) continue;
    const labelName = `overlay-${mon.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    const child = openLinkedWindow(
      `role=viewport&monitorId=${encodeURIComponent(mon.id)}`,
      labelName,
    );
    openedViewportWindows.set(mon.id, child);
  }
}

function convertAllElementCoordsToPhysical(anchor: MonitorDescriptor) {
  if (elementsInPhysicalCoords.value) return;
  elements.value = elements.value.map((el) => ({
    ...el,
    corners: dipQuadToPhysical(el.corners, anchor),
  }) as WorldElement);
  elementsInPhysicalCoords.value = true;
  physicalCoordAnchorMonitor = { ...anchor };
}

function convertAllElementCoordsToDip(anchor: MonitorDescriptor | null) {
  if (!elementsInPhysicalCoords.value) return;
  const mon = anchor ?? physicalCoordAnchorMonitor;
  if (mon) {
    elements.value = elements.value.map((el) => ({
      ...el,
      corners: physicalQuadToDip(el.corners, mon),
    }) as WorldElement);
  }
  elementsInPhysicalCoords.value = false;
  physicalCoordAnchorMonitor = null;
}

watch(
  [multiMonitorOverlayActive, mainMonitor],
  ([active, mon]) => {
    if (active && mon) {
      convertAllElementCoordsToPhysical(mon);
    } else if (!active && elementsInPhysicalCoords.value) {
      convertAllElementCoordsToDip(mon);
    }
  },
  { immediate: true },
);

watch(multiMonitorEnabled, async (enabled) => {
  if (platform !== 'tauri') return;
  if (!enabled) {
    openedViewportWindows.clear();
    openedDockWindows.clear();
    // Flush drafts on all native dock windows before tearing them down and restoring inline docks
    for (const gid of Array.from(managedNativeDockIds)) {
      await deliverPenpaInputToDock(`dock-${gid}`, { type: 'save-draft' });
      await destroyNativeSurfaceWindow(`dock-${gid}`);
      managedNativeDockIds.delete(gid);
    }
    sharedMonitorSubscribers.clear();
    sharedWorldStateSubscribers.clear();
    sharedWorldDeltaSubscribers.clear();
    sharedThemeTokenSubscribers.clear();
    sharedCursorSubscribers.clear();
    sharedSafeAreaSubscribers.clear();
    sharedSurfaceDragEndedSubscribers.clear();
    sharedPenpaInputSubscribers.clear();
    latestWorldStateSnapshot = null;
  } else {
    // Flush drafts on inline Penpa+ bridges before promoting them to persistent native dock windows
    for (const b of gridBridges.value.values()) {
      b.saveDraftNow?.();
    }
  }
  const list = await setOsMultiMonitorEnabled(enabled);
  if (list.length > 0) osMonitors.value = list;
  reconcileLinkedSecondaryViewports();
  await reconcileNativeDockSurfaces();
  scheduleWorldStateBroadcast();
});

watch(
  [multiMonitorOverlayActive, osMonitors, mainMonitor],
  () => {
    reconcileLinkedSecondaryViewports();
  },
  { deep: true },
);
const fullCanvasEnabled = computed(
  () => backdropMode.value === 'canvas' || overlayFullCanvas.value,
);

const gridElements = computed<GridElement[]>(() =>
  elements.value.filter((e): e is GridElement => e.kind === 'grid'),
);
const primaryGrid = computed<GridElement | null>(() => gridElements.value[0] ?? null);

// Simple Overlay mode invariant: strictly 1 active Penpa+ grid (no other grids/elements visible)
const simpleOverlayGrid = computed<GridElement | null>(() => {
  const active = gridElements.value.find((g) => g.id === lastActiveGridId.value);
  return active ?? gridElements.value[0] ?? null;
});

function isDockEffectivelyVisible(grid: GridElement): boolean {
  if (!grid.dockVisible) return false;
  return fullCanvasEnabled.value || grid.id === simpleOverlayGrid.value?.id;
}

// Stable DOM insertion order for template v-for so zIndex / group reordering NEVER detaches
// live WebGL2 <canvas> or <video> elements (visual stacking is controlled via CSS zIndex).
const visibleElementsStable = computed<WorldElement[]>(() => {
  if (fullCanvasEnabled.value) {
    return elements.value.filter((e) => e.visible);
  }
  const active = simpleOverlayGrid.value;
  return active && active.visible ? [active] : [];
});

const visibleElementsOnMainViewport = computed<WorldElement[]>(() => {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value) {
    return visibleElementsStable.value;
  }
  const mon = mainMonitor.value;
  const margin = Math.round(160 * (mon.scale || 1));
  const dragging = activeDraggingElementIds.value;
  return visibleElementsStable.value.filter(
    (el) => dragging.has(el.id) || quadIntersectsMonitor(el.corners, mon, margin),
  );
});

const sortedVisibleElements = computed<WorldElement[]>(() =>
  [...visibleElementsOnMainViewport.value].sort((a, b) => a.zIndex - b.zIndex),
);

function getGroupForElement(elementId: string): ElementGroup | null {
  return getParentGroup(elementId, groups.value);
}

function resolveTargetId(id: string): string {
  return resolveTopLevelTargetId(id, groups.value);
}

function buildGroupTarget(g: ElementGroup): GroupSelectionTarget | null {
  const byId = new Map(elements.value.map((e) => [e.id, e]));
  const elementIdSet = new Set(byId.keys());
  const leafIds = getDescendantLeafIds(g.id, groups.value, elementIdSet);
  const members: WorldElement[] = [];
  for (const lid of leafIds) {
    const el = byId.get(lid);
    if (el) members.push(el);
  }
  if (members.length < 2) return null;
  let maxZ = -Infinity;
  let minZ = Infinity;
  let hasGrid = false;
  let gridCount = 0;
  let dockVisible = false;
  for (const m of members) {
    if (m.zIndex > maxZ) maxZ = m.zIndex;
    if (m.zIndex < minZ) minZ = m.zIndex;
    if (m.kind === 'grid') {
      hasGrid = true;
      gridCount++;
      if (m.dockVisible) dockVisible = true;
    }
  }
  return {
    id: g.id,
    kind: 'group',
    label: g.label,
    memberIds: [...g.memberIds],
    members,
    corners: computeCombinedWorldQuad(members),
    zIndex: maxZ,
    minZIndex: minZ,
    visible: g.visible,
    locked: g.locked,
    passThrough: g.passThrough,
    hasGrid,
    gridCount,
    dockVisible,
  };
}

// Top-level selectable targets (each top-level group is ONE indivisible entry; nested child groups stay inside)
const allLayerTargets = computed<SelectableTarget[]>(() => {
  const childIdSet = new Set<string>();
  for (const g of groups.value) {
    for (const mid of g.memberIds) childIdSet.add(mid);
  }
  const targets: SelectableTarget[] = [];
  for (const g of groups.value) {
    if (childIdSet.has(g.id)) continue; // nested inside a parent group
    const gt = buildGroupTarget(g);
    if (gt) {
      targets.push(gt);
    }
  }
  for (const el of elements.value) {
    if (!childIdSet.has(el.id)) {
      targets.push(el);
    }
  }
  return targets.sort((a, b) => a.zIndex - b.zIndex);
});

const activeLayerTargets = computed<SelectableTarget[]>(() => {
  if (fullCanvasEnabled.value) return allLayerTargets.value;
  // Simple Overlay mode: strictly the single active Penpa+ grid
  return simpleOverlayGrid.value ? [simpleOverlayGrid.value] : [];
});

// World -> Viewport transform:
// - Canvas mode: user pan/zoom transform
// - Multi-monitor Overlay mode: exact physical-pixel -> mainMonitor CSS transform
// - Single-monitor Overlay mode: identity (1:1 DIP)
const canvasViewport = ref<WorldViewportTransform>(
  sanitizeViewportTransform(savedState.canvasViewport),
);
const effectiveViewportTransform = computed<WorldViewportTransform>(() => {
  if (backdropMode.value === 'canvas') return canvasViewport.value;
  if (multiMonitorOverlayActive.value && mainMonitor.value) {
    return monitorToViewportTransform(mainMonitor.value);
  }
  return IDENTITY_VIEWPORT_TRANSFORM;
});

const selectedTargetIds = ref<string[]>(
  primaryGrid.value && primaryGrid.value.visible && !primaryGrid.value.locked
    ? [primaryGrid.value.id]
    : [],
);
const hoveredLockedId = ref<string | null>(null);
// Implicit runtime state: top-level target IDs hidden from a floating toolbar
// (keeps hover-toolbar sensor active; hiding from Layers does NOT).
const toolbarHiddenTargetIds = ref<Set<string>>(new Set());
const cropDraft = ref<CropDraft | null>(null);

function markToolbarHidden(ids: Iterable<string>) {
  const next = new Set(toolbarHiddenTargetIds.value);
  let changed = false;
  for (const id of ids) {
    if (!next.has(id)) {
      next.add(id);
      changed = true;
    }
  }
  if (changed) toolbarHiddenTargetIds.value = next;
}

function unmarkToolbarHidden(ids: Iterable<string>) {
  const next = new Set(toolbarHiddenTargetIds.value);
  let changed = false;
  for (const id of ids) {
    if (next.delete(id)) changed = true;
  }
  if (changed) toolbarHiddenTargetIds.value = next;
}
const alwaysOnTop = ref(true);
const spacePanning = ref(false);
const layersVisible = ref(savedState.layersWindow?.open ?? false);

watch(
  alwaysOnTop,
  (pinned) => {
    void setOsAlwaysOnTop(pinned);
  },
  { immediate: true },
);

function startCropMode(id: string) {
  if (fullCanvasEnabled.value && (getGroupForElement(id) || groups.value.some((g) => g.id === id))) {
    return;
  }
  const el = elements.value.find((e) => e.id === id);
  if (!el || el.locked || !el.visible) return;
  selectedTargetIds.value = [el.id];
  cropDraft.value = createCropDraft(el);
}

function updateCropDraft(draft: CropDraft) {
  if (!cropDraft.value || cropDraft.value.elementId !== draft.elementId) return;
  cropDraft.value = draft;
}

function commitCropDraft() {
  const draft = cropDraft.value;
  if (!draft) return;
  const el = elements.value.find((e) => e.id === draft.elementId);
  cropDraft.value = null;
  if (!el) return;
  if (el.quadMode === 'free') {
    updateElement(el.id, { crop: { ...draft.crop } });
  } else {
    updateElement(el.id, {
      crop: { ...draft.crop },
      corners: rectToQuad(draft.croppedRect),
    });
  }
}

function cancelCropDraft() {
  cropDraft.value = null;
}

const selectedTargets = computed<SelectableTarget[]>(() => {
  const map = new Map(activeLayerTargets.value.map((t) => [t.id, t]));
  const list: SelectableTarget[] = [];
  for (const id of selectedTargetIds.value) {
    const t = map.get(id);
    if (t && t.visible) list.push(t);
  }
  return list;
});

const selectedTargetsOnMainViewport = computed<SelectableTarget[]>(() => {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value) {
    return selectedTargets.value;
  }
  const mon = mainMonitor.value;
  const margin = Math.round(180 * (mon.scale || 1));
  return selectedTargets.value.filter((t) => quadIntersectsMonitor(t.corners, mon, margin));
});

// Show the floating selection toolbar ONLY on the single monitor owning the selection's center!
const showSelectionToolbarOnMainViewport = computed<boolean>(() => {
  if (!multiMonitorOverlayActive.value || !mainMonitor.value || osMonitors.value.length < 2) {
    return true;
  }
  if (selectedTargets.value.length === 0) return false;
  let combinedQuad: [Point2D, Point2D, Point2D, Point2D];
  if (selectedTargets.value.length === 1) {
    combinedQuad = selectedTargets.value[0].corners;
  } else {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const t of selectedTargets.value) {
      for (const p of t.corners) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    combinedQuad = rectToQuad({
      x: minX,
      y: minY,
      w: Math.max(1, maxX - minX),
      h: Math.max(1, maxY - minY),
    });
  }
  const owner = findOwnerMonitorForPhysicalQuad(combinedQuad, osMonitors.value);
  return owner?.id === mainMonitor.value.id;
});

// Mutual focus highlight between Penpa+ dock windows and canvas grids
// (only activates when >= 2 candidate windows/grids are currently visible so single-grid stays calm).
const visibleDockCount = computed(
  () => gridElements.value.filter((g) => isDockEffectivelyVisible(g)).length,
);

const selectedGridIdSet = computed<Set<string>>(() => {
  const ids = new Set<string>();
  for (const t of selectedTargets.value) {
    if (t.kind === 'grid') {
      ids.add(t.id);
    } else if (t.kind === 'group') {
      for (const m of t.members) {
        if (m.kind === 'grid') ids.add(m.id);
      }
    }
  }
  return ids;
});

const visibleGridCount = computed(
  () => visibleElementsStable.value.filter((e) => e.kind === 'grid').length,
);

const linkedHighlightGridQuad = computed<[Point2D, Point2D, Point2D, Point2D] | null>(() => {
  if (visibleGridCount.value < 2 || !focusedDockId.value) return null;
  const grid = visibleElementsStable.value.find(
    (e): e is GridElement => e.kind === 'grid' && e.id === focusedDockId.value,
  );
  if (!grid) return null;
  return grid.corners;
});

const highlightSettingKey = ref<'overlayFullCanvas' | null>(null);
const highlightSettingTick = ref(0);

function openSettings(highlight: 'overlayFullCanvas' | null = null, targetMonitorId?: string | null) {
  highlightSettingKey.value = highlight;
  if (highlight) {
    highlightSettingTick.value++;
  }
  modalMonitorId.value =
    targetMonitorId ?? activeControlBarMonitorId.value ?? mainMonitor.value?.id ?? null;
  settingsOpen.value = true;
}

const singleSelectedTarget = computed<SelectableTarget | null>(() =>
  selectedTargets.value.length === 1 ? selectedTargets.value[0] : null,
);

const selectedElement = computed<WorldElement | null>(() =>
  singleSelectedTarget.value && singleSelectedTarget.value.kind !== 'group'
    ? singleSelectedTarget.value
    : null,
);

const selectedElementId = computed<string | null>(() => singleSelectedTarget.value?.id ?? null);

function isTargetHoverBarEligible(t: SelectableTarget): boolean {
  if (t.visible) return t.locked;
  return toolbarHiddenTargetIds.value.has(t.id);
}

const hoveredToolbarTarget = computed<SelectableTarget | null>(() => {
  if (!hoveredLockedId.value) return null;
  const t = activeLayerTargets.value.find((x) => x.id === hoveredLockedId.value) ?? null;
  if (!t || !isTargetHoverBarEligible(t)) return null;
  return t;
});

function isElementVisuallySelected(elId: string): boolean {
  const targetId = fullCanvasEnabled.value ? resolveTargetId(elId) : elId;
  return selectedTargetIds.value.includes(targetId);
}

const showUnavailableOptions = ref(savedState.showUnavailableOptions ?? false);
const settingsOpen = ref(false);
const screenPickerOpen = ref(false);
const unavailableReasonKey = ref<UnavailableReasonKey | null>(null);
const screenshotPromptOpen = ref(false);
const screenshotPromptFile = ref('');
const androidScreenshotStatus = ref<AndroidScreenshotCompositeStatus | null>(null);
const imagePreview = ref<{ dataUrl: string; filename: string; mimeType: string } | null>(null);
const toastMessage = ref<string | null>(null);
let toastTimer = 0;

function showHostToast(msg: string) {
  toastMessage.value = msg;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastMessage.value = null;
    toastTimer = 0;
  }, 2600);
}

async function handleHostDownload(filename: string, mimeType: string, base64Data: string) {
  const savedName = await saveDownloadedFile(filename, mimeType, base64Data);
  // Android already shows a native system Toast; show a lightweight host toast on desktop Tauri
  if (platform === 'tauri') {
    if (savedName) {
      showHostToast(formatMessage(messages.value.downloadToast.saved, { name: savedName }));
    } else {
      showHostToast(messages.value.downloadToast.failed);
    }
  }
}

async function handleSavePreviewImage() {
  const preview = imagePreview.value;
  if (!preview) return;
  const commaIdx = preview.dataUrl.indexOf(',');
  const base64Data = commaIdx >= 0 ? preview.dataUrl.slice(commaIdx + 1) : preview.dataUrl;
  await handleHostDownload(preview.filename, preview.mimeType, base64Data);
  imagePreview.value = null;
}

const customCssEnabled = ref(savedState.customCssEnabled ?? true);
const customCss = ref(
  typeof savedState.customCss === 'string' ? savedState.customCss : DEFAULT_PENPA_MD3_CSS,
);

// Per-grid runtime references (keyed by grid.id)
const overlayRefs = new Map<string, InstanceType<typeof PerspectiveOverlay>>();
const gridBridges = ref<Map<string, PenpaIframeBridge>>(new Map());
const gridBoundsMap = ref<Map<string, GridBoundsNormalized>>(new Map());
const gridOuterQuads = ref<Map<string, [Point2D, Point2D, Point2D, Point2D]>>(new Map());
const dockRects = ref<Map<string, { x: number; y: number; w: number; h: number }>>(new Map());

const fileInputEl = ref<HTMLInputElement | null>(null);
const barRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const toolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hoverToolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });

function setOverlayRef(gridId: string, inst: InstanceType<typeof PerspectiveOverlay> | null) {
  if (inst) overlayRefs.set(gridId, inst);
  else overlayRefs.delete(gridId);
}

function setGridBridge(gridId: string, b: PenpaIframeBridge) {
  const next = new Map(gridBridges.value);
  next.set(gridId, b);
  gridBridges.value = next;
  syncPenpaThemeAndCssForBridge(b);
  notifySharedBridgeSubscribers();
}

function setGridBounds(gridId: string, bounds: GridBoundsNormalized) {
  const prev = gridBoundsMap.value.get(gridId);
  if (
    prev &&
    Math.abs(prev.u0 - bounds.u0) <= 1e-4 &&
    Math.abs(prev.v0 - bounds.v0) <= 1e-4 &&
    Math.abs(prev.u1 - bounds.u1) <= 1e-4 &&
    Math.abs(prev.v1 - bounds.v1) <= 1e-4 &&
    Math.abs(prev.canvasCssW - bounds.canvasCssW) <= 0.5 &&
    Math.abs(prev.canvasCssH - bounds.canvasCssH) <= 0.5
  ) {
    return;
  }
  const next = new Map(gridBoundsMap.value);
  next.set(gridId, bounds);
  gridBoundsMap.value = next;
}

function setGridOuterQuad(gridId: string, q: [Point2D, Point2D, Point2D, Point2D]) {
  const next = new Map(gridOuterQuads.value);
  next.set(gridId, q);
  gridOuterQuads.value = next;
}

function setDockRect(gridId: string, r: { x: number; y: number; w: number; h: number }) {
  const next = new Map(dockRects.value);
  next.set(gridId, r);
  dockRects.value = next;
}

const activeBridge = computed<PenpaIframeBridge | null>(() => {
  const fallbackGridId = gridElements.value[0]?.id ?? PRIMARY_GRID_ID;
  const sel = singleSelectedTarget.value;
  if (sel && sel.kind === 'grid') {
    return gridBridges.value.get(sel.id) ?? gridBridges.value.get(fallbackGridId) ?? null;
  }
  if (sel && sel.kind === 'group') {
    const groupGrids = sel.members.filter((m): m is GridElement => m.kind === 'grid');
    if (groupGrids.length > 0) {
      const preferred =
        groupGrids.find((g) => g.id === lastActiveGridId.value) ?? groupGrids[0];
      return gridBridges.value.get(preferred.id) ?? gridBridges.value.get(fallbackGridId) ?? null;
    }
  }
  return (
    gridBridges.value.get(lastActiveGridId.value) ??
    gridBridges.value.get(fallbackGridId) ??
    null
  );
});

function bringGridDockToFront(gridId: string) {
  const g = gridElements.value.find((item) => item.id === gridId);
  if (!g) return;
  raiseDock(gridId, false);
  if (multiMonitorActive.value && isDockEffectivelyVisible(g)) {
    void bringNativeSurfaceToFront(`dock-${gridId}`);
  }
}

function onGridDrawInteract(gridId: string) {
  lastActiveGridId.value = gridId;
  bringGridDockToFront(gridId);
}

// --- Unified Operations Shared by ALL Elements (Grid, Image, Screen) ---
function nextZIndex(): number {
  let maxZ = 0;
  for (const el of elements.value) {
    if (el.zIndex > maxZ) maxZ = el.zIndex;
  }
  return maxZ + 1;
}

function cancelHoverHideTimer() {
  // No-op: locked element hover now hides immediately on leave
}

function clearHoverLocked() {
  hoveredLockedId.value = null;
}

function scheduleHoverHide() {
  hoveredLockedId.value = null;
}

function selectElement(id: string | null, additive = false) {
  if (id === null) {
    cancelCropDraft();
    selectedTargetIds.value = [];
    return;
  }
  const targetId = fullCanvasEnabled.value ? resolveTargetId(id) : id;
  const clickedGrid = gridElements.value.find((g) => g.id === id);
  if (clickedGrid) {
    lastActiveGridId.value = clickedGrid.id;
    bringGridDockToFront(clickedGrid.id);
  } else {
    const clickedTargetForDock = activeLayerTargets.value.find((t) => t.id === targetId);
    if (clickedTargetForDock?.kind === 'group') {
      const groupGrids = clickedTargetForDock.members.filter(
        (m): m is GridElement => m.kind === 'grid',
      );
      if (groupGrids.length > 0) {
        const preferred =
          groupGrids.find((g) => g.id === lastActiveGridId.value) ?? groupGrids[0];
        lastActiveGridId.value = preferred.id;
        bringGridDockToFront(preferred.id);
      }
    }
  }
  if (!additive) {
    if (cropDraft.value && cropDraft.value.elementId !== targetId) {
      cancelCropDraft();
    }
    selectedTargetIds.value = [targetId];
    return;
  }

  // Ctrl / Command additive multi-selection: locked targets can NEVER participate in multi-selection!
  const clickedTarget = activeLayerTargets.value.find((t) => t.id === targetId);
  if (!clickedTarget || clickedTarget.locked) return;

  cancelCropDraft();
  const unlockedSelected = selectedTargetIds.value.filter((sid) => {
    const st = activeLayerTargets.value.find((t) => t.id === sid);
    return !!st && !st.locked;
  });

  if (unlockedSelected.includes(targetId)) {
    if (unlockedSelected.length > 1) {
      selectedTargetIds.value = unlockedSelected.filter((x) => x !== targetId);
    } else {
      selectedTargetIds.value = unlockedSelected;
    }
  } else {
    selectedTargetIds.value = [...unlockedSelected, targetId];
  }
}

function pruneInvalidGroups() {
  const validElementIds = new Set(elements.value.map((e) => e.id));
  let curGroups = groups.value.map((g) => ({ ...g, memberIds: [...g.memberIds] }));
  let anyChanged = false;

  for (let pass = 0; pass < 32; pass++) {
    const validGroupIds = new Set(curGroups.map((g) => g.id));
    const dissolvedPromote = new Map<string, string | null>();
    let passChanged = false;

    for (const g of curGroups) {
      const seen = new Set<string>();
      const kept: string[] = [];
      for (const mid of g.memberIds) {
        if (mid === g.id || seen.has(mid)) {
          passChanged = true;
          continue;
        }
        if (validElementIds.has(mid) || validGroupIds.has(mid)) {
          seen.add(mid);
          kept.push(mid);
        } else {
          passChanged = true;
        }
      }
      g.memberIds = kept;
      if (kept.length < 2) {
        dissolvedPromote.set(g.id, kept.length === 1 ? kept[0] : null);
        passChanged = true;
      }
    }

    if (dissolvedPromote.size > 0) {
      curGroups = curGroups
        .filter((g) => !dissolvedPromote.has(g.id))
        .map((g) => {
          const nextIds: string[] = [];
          for (const mid of g.memberIds) {
            if (dissolvedPromote.has(mid)) {
              const promoted = dissolvedPromote.get(mid);
              if (promoted) nextIds.push(promoted);
            } else {
              nextIds.push(mid);
            }
          }
          return { ...g, memberIds: nextIds };
        });
    }

    if (passChanged) anyChanged = true;
    else break;
  }

  if (anyChanged) {
    groups.value = curGroups;
  }
}

function applyLayerTargetOrder(orderedTargets: SelectableTarget[]) {
  const zById = new Map<string, number>();
  let nextZ = 1;
  for (const t of orderedTargets) {
    if (t.kind === 'group') {
      const sortedMembers = [...t.members].sort((a, b) => a.zIndex - b.zIndex);
      for (const m of sortedMembers) {
        zById.set(m.id, nextZ++);
      }
    } else {
      zById.set(t.id, nextZ++);
    }
  }
  elements.value = elements.value.map((el) => ({
    ...el,
    zIndex: zById.get(el.id) ?? el.zIndex,
  }));
}

function groupSelectedTargets() {
  if (!fullCanvasEnabled.value) return;
  const targets = selectedTargets.value;
  if (targets.length < 2) return;

  // True nested ("套娃") grouping: keep child groups intact instead of flattening!
  const sortedTargets = [...targets].sort((a, b) => a.zIndex - b.zIndex);
  const directMemberIds = sortedTargets.map((t) => t.id);

  detachTargetIds(directMemberIds);
  cancelCropDraft();

  const newGroup: ElementGroup = {
    id: generateGroupId(),
    label: '',
    memberIds: directMemberIds,
    visible: true,
    locked: false,
    passThrough: false,
  };

  const descendantGroupIds = new Set<string>();
  const descendantLeafIds = new Set<string>();
  for (const t of sortedTargets) {
    if (t.kind === 'group') {
      for (const gid of getDescendantGroupIds(t.id, groups.value)) descendantGroupIds.add(gid);
      for (const m of t.members) descendantLeafIds.add(m.id);
    } else {
      descendantLeafIds.add(t.id);
    }
  }

  // Unlock & show all nested descendants without touching their corners, quadMode, or crop!
  elements.value = elements.value.map((el) =>
    descendantLeafIds.has(el.id)
      ? ({ ...el, visible: true, locked: false, passThrough: false } as WorldElement)
      : el,
  );
  groups.value = [
    ...groups.value.map((g) =>
      descendantGroupIds.has(g.id)
        ? { ...g, visible: true, locked: false, passThrough: false }
        : g,
    ),
    newGroup,
  ];

  // Make all grouped descendant leaves contiguous in zIndex at the group's slot
  const ordered = [...allLayerTargets.value];
  applyLayerTargetOrder(ordered);
  unmarkToolbarHidden([...directMemberIds, ...descendantGroupIds, ...descendantLeafIds]);
  clearHoverLocked();
  selectedTargetIds.value = [newGroup.id];
}

function ungroupTarget(groupId: string) {
  const grp = groups.value.find((g) => g.id === groupId);
  if (!grp) return;
  if (cropDraft.value?.elementId === groupId) cancelCropDraft();

  // Remove ONLY the outer group modifier; every direct child (leaf or nested child group)
  // immediately restores 100% to its exact untouched original geometry & crop!
  const remainingGroups = groups.value.filter((g) => g.id !== groupId);
  groups.value = remainingGroups;

  const validElementIds = new Set(elements.value.map((e) => e.id));
  const validGroupIds = new Set(remainingGroups.map((g) => g.id));
  const released = grp.memberIds.filter(
    (mid) => validElementIds.has(mid) || validGroupIds.has(mid),
  );
  unmarkToolbarHidden([groupId]);
  detachTargetIds([groupId]);
  if (hoveredLockedId.value === groupId) clearHoverLocked();
  selectedTargetIds.value = grp.locked ? [] : released;
}

function collectTargetSubtree(ids: ReadonlyArray<string>): {
  targetIds: Set<string>;
  groupIds: Set<string>;
  leafIds: Set<string>;
} {
  const elIdSet = new Set(elements.value.map((e) => e.id));
  const grpIdSet = new Set(groups.value.map((g) => g.id));
  const targetIds = new Set<string>();
  const groupIds = new Set<string>();
  const leafIds = new Set<string>();
  for (const rawId of ids) {
    const id = fullCanvasEnabled.value ? resolveTargetId(rawId) : rawId;
    targetIds.add(id);
    if (grpIdSet.has(id)) {
      for (const gid of getDescendantGroupIds(id, groups.value)) groupIds.add(gid);
      for (const lid of getDescendantLeafIds(id, groups.value, elIdSet)) leafIds.add(lid);
    } else if (elIdSet.has(id)) {
      leafIds.add(id);
    }
  }
  return { targetIds, groupIds, leafIds };
}

function lockTargets(ids: ReadonlyArray<string>) {
  if (ids.length === 0) return;
  const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
  if (groupIds.size === 0 && leafIds.size === 0) return;

  detachTargetIds([...targetIds, ...groupIds, ...leafIds]);

  if (
    cropDraft.value &&
    (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
  ) {
    cancelCropDraft();
  }
  if (groupIds.size > 0) {
    groups.value = groups.value.map((g) => (groupIds.has(g.id) ? { ...g, locked: true } : g));
  }
  if (leafIds.size > 0) {
    elements.value = elements.value.map((el) =>
      leafIds.has(el.id) ? ({ ...el, locked: true } as WorldElement) : el,
    );
  }
  if (selectedTargetIds.value.length > 1) {
    selectedTargetIds.value = selectedTargetIds.value.filter((x) => !targetIds.has(x));
  }
}

function handleLockElement(id: string) {
  lockTargets([id]);
}

function handleUnlockElement(id: string) {
  const grp = groups.value.find((g) => g.id === id);
  if (grp) {
    const descGroupIds = new Set(getDescendantGroupIds(grp.id, groups.value));
    const descLeafIds = new Set(
      getDescendantLeafIds(grp.id, groups.value, new Set(elements.value.map((e) => e.id))),
    );
    groups.value = groups.value.map((g) =>
      descGroupIds.has(g.id) ? { ...g, locked: false, passThrough: false } : g,
    );
    elements.value = elements.value.map((el) =>
      descLeafIds.has(el.id) ? ({ ...el, locked: false, passThrough: false } as WorldElement) : el,
    );
    if (grp.visible) {
      clearHoverLocked();
      selectedTargetIds.value = [id];
    } else if (toolbarHiddenTargetIds.value.has(id)) {
      hoveredLockedId.value = id;
    } else {
      clearHoverLocked();
    }
    return;
  }
  const el = elements.value.find((e) => e.id === id);
  if (!el) return;
  updateElement(id, { locked: false, passThrough: false });
  if (el.visible) {
    clearHoverLocked();
    selectedTargetIds.value = [id];
  } else if (toolbarHiddenTargetIds.value.has(id)) {
    hoveredLockedId.value = id;
  } else {
    clearHoverLocked();
  }
}

function updateElement(id: string, patch: Partial<WorldElement>) {
  elements.value = elements.value.map((el) =>
    el.id === id ? ({ ...el, ...patch } as WorldElement) : el,
  );
}

function updateGroup(id: string, patch: Partial<ElementGroup>) {
  groups.value = groups.value.map((g) => (g.id === id ? { ...g, ...patch } : g));
}

// Session-baseline snapshot for drift-free group rect scaling applied directly to descendant leaves
let activeGroupResizeSnapshot: {
  groupId: string;
  baseRect: Rect2D;
  leafCorners: Map<string, [Point2D, Point2D, Point2D, Point2D]>;
} | null = null;

function handleResizeStart(id: string) {
  const grp = groups.value.find((g) => g.id === id);
  if (!grp) {
    activeGroupResizeSnapshot = null;
    return;
  }
  const gt = buildGroupTarget(grp);
  if (!gt) {
    activeGroupResizeSnapshot = null;
    return;
  }
  const leafCorners = new Map<string, [Point2D, Point2D, Point2D, Point2D]>();
  for (const m of gt.members) {
    leafCorners.set(m.id, cloneQuad(m.corners));
  }
  activeGroupResizeSnapshot = {
    groupId: id,
    baseRect: quadToBoundingRect(gt.corners, 1),
    leafCorners,
  };
}

function handleResizeEnd() {
  activeGroupResizeSnapshot = null;
}

function applyGroupRectScale(groupId: string, nextCorners: [Point2D, Point2D, Point2D, Point2D]) {
  if (!activeGroupResizeSnapshot || activeGroupResizeSnapshot.groupId !== groupId) {
    handleResizeStart(groupId);
  }
  const snap = activeGroupResizeSnapshot;
  if (!snap || snap.leafCorners.size === 0) return;

  const oldRect = snap.baseRect;
  const newRect = quadToBoundingRect(nextCorners, 48);
  const oldW = Math.max(1, oldRect.w);
  const oldH = Math.max(1, oldRect.h);
  const mapPt = (p: Point2D): Point2D => ({
    x: newRect.x + ((p.x - oldRect.x) / oldW) * newRect.w,
    y: newRect.y + ((p.y - oldRect.y) / oldH) * newRect.h,
  });

  elements.value = elements.value.map((el) => {
    const base = snap.leafCorners.get(el.id);
    if (!base) return el;
    return {
      ...el,
      corners: [mapPt(base[0]), mapPt(base[1]), mapPt(base[2]), mapPt(base[3])],
    } as WorldElement;
  });
}

function updateTarget(id: string, patch: Partial<WorldElement>) {
  const grp = groups.value.find((g) => g.id === id);
  if (grp) {
    if (patch.corners) {
      applyGroupRectScale(id, patch.corners);
    }
    if (typeof patch.label === 'string') {
      updateGroup(id, { label: patch.label });
    }
    return;
  }
  updateElement(id, patch);
}

function focusMultiMember(id: string) {
  const targetId = fullCanvasEnabled.value ? resolveTargetId(id) : id;
  if (!selectedTargetIds.value.includes(targetId)) return;
  if (selectedTargetIds.value[selectedTargetIds.value.length - 1] === targetId) return;
  selectedTargetIds.value = [
    ...selectedTargetIds.value.filter((x) => x !== targetId),
    targetId,
  ];
}

function renameTarget(id: string, nextLabel: string) {
  const grp = groups.value.find((g) => g.id === id);
  if (grp) {
    updateGroup(id, { label: nextLabel });
    return;
  }
  updateElement(id, { label: nextLabel });
  if (multiMonitorActive.value && gridElements.value.some((g) => g.id === id)) {
    const trimmed = nextLabel.trim();
    void setNativeSurfaceTitle(`dock-${id}`, trimmed ? `Penpa+ — ${trimmed}` : 'Penpa+');
  }
}

// Session-baseline translation snapshot: translates descendant leaf elements directly with zero drift!
// Groups share ONE unified DPI unit determined by the Group's combined center so all members
// rescale rigidly together around the group center when crossing mixed-DPI displays.
let activeMoveUnits: Map<string, { baseCenter: Point2D; ownerScale: number }> | null = null;
let activeMoveSnapshot: Map<
  string,
  { corners: [Point2D, Point2D, Point2D, Point2D]; unitId: string }
> | null = null;
let activeMoveGlobalOriginPhys: Point2D | null = null;
let activeMoveLeafId: string | null = null;

function handleMoveStart(leafId: string) {
  const unitMap = new Map<string, { baseCenter: Point2D; ownerScale: number }>();
  const elMap = new Map<
    string,
    { corners: [Point2D, Point2D, Point2D, Point2D]; unitId: string }
  >();

  const registerUnit = (unitId: string, corners: [Point2D, Point2D, Point2D, Point2D]) => {
    const baseCenter = quadCentroid(corners);
    const ownerScale =
      elementsInPhysicalCoords.value && osMonitors.value.length > 0
        ? (findMonitorContainingPhysicalPoint(baseCenter, osMonitors.value)?.scale ?? 1)
        : 1;
    unitMap.set(unitId, { baseCenter, ownerScale });
  };

  const captureTarget = (t: SelectableTarget) => {
    if (t.locked) return;
    if (t.kind === 'group') {
      registerUnit(t.id, t.corners);
      for (const m of t.members) {
        if (!m.locked) {
          elMap.set(m.id, { corners: cloneQuad(m.corners), unitId: t.id });
        }
      }
    } else {
      registerUnit(t.id, t.corners);
      elMap.set(t.id, { corners: cloneQuad(t.corners), unitId: t.id });
    }
  };

  if (selectedTargetIds.value.length >= 2 && isElementVisuallySelected(leafId)) {
    for (const target of selectedTargets.value) {
      captureTarget(target);
    }
  } else {
    const targetId = fullCanvasEnabled.value ? resolveTargetId(leafId) : leafId;
    const target = activeLayerTargets.value.find((t) => t.id === targetId);
    if (target) captureTarget(target);
  }

  activeMoveUnits = unitMap;
  activeMoveSnapshot = elMap;
  activeMoveGlobalOriginPhys = null;
  activeMoveLeafId = leafId;
  activeDraggingElementIds.value = new Set(elMap.keys());
}

function handleTranslateBy(
  leafId: string,
  dxWorld: number,
  dyWorld: number,
  source: 'dom' | 'global-cursor' = 'dom',
) {
  if (!activeMoveSnapshot || !activeMoveUnits) handleMoveStart(leafId);
  if (!activeMoveSnapshot || !activeMoveUnits || activeMoveSnapshot.size === 0) return;
  if (
    source === 'dom' &&
    multiMonitorOverlayActive.value &&
    platform === 'tauri' &&
    activeMoveGlobalOriginPhys !== null
  ) {
    // Physical global cursor stream is active — ignore local DOM delta to avoid mixed-DPI jitter
    return;
  }

  const snap = activeMoveSnapshot;
  const units = activeMoveUnits;
  const monitors = elementsInPhysicalCoords.value ? osMonitors.value : [];
  const unitScaleByUnitId = new Map<string, { nextScale: number; pivot: Point2D; baseScale: number }>();
  if (monitors.length >= 2) {
    for (const [uid, u] of units.entries()) {
      const translatedCenter: Point2D = {
        x: u.baseCenter.x + dxWorld,
        y: u.baseCenter.y + dyWorld,
      };
      const nextOwner = findMonitorContainingPhysicalPoint(translatedCenter, monitors);
      if (nextOwner && Math.abs(nextOwner.scale - u.ownerScale) > 1e-3) {
        unitScaleByUnitId.set(uid, {
          nextScale: nextOwner.scale,
          pivot: translatedCenter,
          baseScale: u.ownerScale,
        });
      }
    }
  }

  const deltaCorners: Record<string, [Point2D, Point2D, Point2D, Point2D]> = {};
  elements.value = elements.value.map((el) => {
    const entry = snap.get(el.id);
    if (!entry) return el;
    const b = entry.corners;
    let nextCorners: [Point2D, Point2D, Point2D, Point2D] = [
      { x: b[0].x + dxWorld, y: b[0].y + dyWorld },
      { x: b[1].x + dxWorld, y: b[1].y + dyWorld },
      { x: b[2].x + dxWorld, y: b[2].y + dyWorld },
      { x: b[3].x + dxWorld, y: b[3].y + dyWorld },
    ];
    const scaleInfo = unitScaleByUnitId.get(entry.unitId);
    if (scaleInfo) {
      nextCorners = rescalePhysicalQuadForMonitorChange(
        nextCorners,
        scaleInfo.baseScale,
        scaleInfo.nextScale,
        scaleInfo.pivot,
      );
    }
    deltaCorners[el.id] = nextCorners;
    return {
      ...el,
      corners: nextCorners,
    } as WorldElement;
  });
  if (multiMonitorActive.value && Object.keys(deltaCorners).length > 0) {
    emitGeometryDelta(deltaCorners);
  }
}

function handleMoveEnd() {
  activeMoveUnits = null;
  activeMoveSnapshot = null;
  activeMoveGlobalOriginPhys = null;
  activeMoveLeafId = null;
  if (activeDraggingElementIds.value.size > 0) {
    activeDraggingElementIds.value = new Set();
  }
  if (multiMonitorActive.value) {
    scheduleWorldStateBroadcast();
  }
}

function updateElementCorners(id: string, corners: [Point2D, Point2D, Point2D, Point2D]) {
  updateElement(id, { corners });
}

function updateElementQuadMode(id: string, nextMode: QuadMode) {
  const el = elements.value.find((e) => e.id === id);
  if (!el) return;
  updateElement(id, convertElementQuadMode(el, nextMode));
}

function resetElementSize(id: string) {
  const el = elements.value.find((e) => e.id === id);
  if (!el) return;
  let natW = 440;
  let natH = 440;
  if (el.kind === 'grid') {
    const gb = gridBoundsMap.value.get(el.id);
    if (gb && gb.canvasCssW > 16 && gb.canvasCssH > 16) {
      natW = gb.canvasCssW;
      natH = gb.canvasCssH;
    }
  } else {
    natW = el.naturalW;
    natH = el.naturalH;
  }
  const nextCorners = resetElementSizeCorners(
    el,
    natW,
    natH,
    effectiveViewportTransform.value,
    window.innerWidth || 1280,
    window.innerHeight || 800,
    safeAreaInsets.value,
  );
  updateElement(id, { corners: nextCorners });
}

function bringTargetsFront(ids: ReadonlyArray<string>) {
  if (ids.length === 0) return;
  const { targetIds } = collectTargetSubtree(ids);
  const ordered = [...allLayerTargets.value];
  const rest: SelectableTarget[] = [];
  const moving: SelectableTarget[] = [];
  for (const t of ordered) {
    if (targetIds.has(t.id)) moving.push(t);
    else rest.push(t);
  }
  if (moving.length === 0) return;
  applyLayerTargetOrder([...rest, ...moving]);
}

function sendTargetsBack(ids: ReadonlyArray<string>) {
  if (ids.length === 0) return;
  const { targetIds } = collectTargetSubtree(ids);
  const ordered = [...allLayerTargets.value];
  const rest: SelectableTarget[] = [];
  const moving: SelectableTarget[] = [];
  for (const t of ordered) {
    if (targetIds.has(t.id)) moving.push(t);
    else rest.push(t);
  }
  if (moving.length === 0) return;
  applyLayerTargetOrder([...moving, ...rest]);
}

function normalizeZIndices() {
  applyLayerTargetOrder([...allLayerTargets.value]);
}

function moveElementLayerOrder(id: string, dir: 'up' | 'down') {
  const targetId = resolveTargetId(id);
  const ordered = [...allLayerTargets.value];
  const idx = ordered.findIndex((t) => t.id === targetId);
  if (idx < 0) return;
  const swapIdx = dir === 'up' ? idx + 1 : idx - 1;
  if (swapIdx < 0 || swapIdx >= ordered.length) return;
  const [moved] = ordered.splice(idx, 1);
  ordered.splice(swapIdx, 0, moved);
  applyLayerTargetOrder(ordered);
}

function toggleTargetsVisible(ids: ReadonlyArray<string>, source: 'toolbar' | 'layers') {
  if (ids.length === 0) return;
  const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
  if (groupIds.size === 0 && leafIds.size === 0) return;

  detachTargetIds([...targetIds, ...groupIds, ...leafIds]);

  const targetMap = new Map(allLayerTargets.value.map((t) => [t.id, t]));
  let anyVisible = false;
  for (const tid of targetIds) {
    if (targetMap.get(tid)?.visible) {
      anyVisible = true;
      break;
    }
  }
  const nextVis = !anyVisible;

  if (groupIds.size > 0) {
    groups.value = groups.value.map((g) =>
      groupIds.has(g.id) ? { ...g, visible: nextVis } : g,
    );
  }
  if (leafIds.size > 0) {
    elements.value = elements.value.map((el) =>
      leafIds.has(el.id) ? ({ ...el, visible: nextVis } as WorldElement) : el,
    );
  }

  if (!nextVis) {
    if (
      cropDraft.value &&
      (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
    ) {
      cancelCropDraft();
    }
    selectedTargetIds.value = selectedTargetIds.value.filter(
      (x) => !targetIds.has(x) && !groupIds.has(x) && !leafIds.has(x),
    );
    if (source === 'toolbar') {
      markToolbarHidden(targetIds);
      if (targetIds.size === 1) {
        const [onlyId] = targetIds;
        hoveredLockedId.value = onlyId;
      } else if (hoveredLockedId.value && targetIds.has(hoveredLockedId.value)) {
        clearHoverLocked();
      }
    } else {
      unmarkToolbarHidden(targetIds);
      if (hoveredLockedId.value && targetIds.has(hoveredLockedId.value)) {
        clearHoverLocked();
      }
    }
  } else {
    unmarkToolbarHidden(targetIds);
    if (source === 'toolbar' && targetIds.size === 1) {
      const [onlyId] = targetIds;
      const refreshed = activeLayerTargets.value.find((t) => t.id === onlyId);
      if (refreshed && !refreshed.locked) {
        clearHoverLocked();
        selectedTargetIds.value = [onlyId];
      }
    }
  }
}

function toggleElementLock(id: string) {
  const grp = groups.value.find((g) => g.id === id);
  if (grp) {
    if (grp.locked) handleUnlockElement(id);
    else handleLockElement(id);
    return;
  }
  const el = elements.value.find((e) => e.id === id);
  if (!el) return;
  if (el.locked) {
    handleUnlockElement(id);
  } else {
    handleLockElement(id);
  }
}

function toggleElementPassThrough(id: string) {
  const grp = groups.value.find((g) => g.id === id);
  if (grp) {
    if (!grp.locked || !grp.visible) return;
    const nextPt = !grp.passThrough;
    const descGroupIds = new Set(getDescendantGroupIds(grp.id, groups.value));
    const descLeafIds = new Set(
      getDescendantLeafIds(grp.id, groups.value, new Set(elements.value.map((e) => e.id))),
    );
    groups.value = groups.value.map((g) =>
      descGroupIds.has(g.id) ? { ...g, passThrough: nextPt } : g,
    );
    elements.value = elements.value.map((el) =>
      descLeafIds.has(el.id) ? ({ ...el, passThrough: nextPt } as WorldElement) : el,
    );
    return;
  }
  const el = elements.value.find((e) => e.id === id);
  if (!el || !el.locked || !el.visible) return;
  updateElement(id, { passThrough: !el.passThrough });
}

function toggleTargetsDock(ids: ReadonlyArray<string>) {
  if (ids.length === 0) return;
  const { leafIds } = collectTargetSubtree(ids);
  const grids = elements.value.filter(
    (e): e is GridElement => e.kind === 'grid' && leafIds.has(e.id),
  );
  if (grids.length === 0) return;
  const nextDock = !grids.some((g) => g.dockVisible);
  const gridIdSet = new Set(grids.map((g) => g.id));
  elements.value = elements.value.map((el) =>
    gridIdSet.has(el.id) ? ({ ...el, dockVisible: nextDock } as WorldElement) : el,
  );
}

function toggleGridDock(id: string) {
  toggleTargetsDock([id]);
}

function disposeGridResources(gridId: string) {
  gridBridges.value.get(gridId)?.suppressDraftSave?.();
  if (managedNativeDockIds.has(gridId)) {
    managedNativeDockIds.delete(gridId);
    void deliverPenpaInputToDock(`dock-${gridId}`, { type: 'suppress-draft' }).then(() =>
      destroyNativeSurfaceWindow(`dock-${gridId}`),
    );
  }
  if (remoteGridFrames.value.has(gridId)) {
    const next = new Map(remoteGridFrames.value);
    next.delete(gridId);
    remoteGridFrames.value = next;
  }
  overlayRefs.delete(gridId);
  if (gridBridges.value.has(gridId)) {
    const next = new Map(gridBridges.value);
    next.delete(gridId);
    gridBridges.value = next;
  }
  if (gridBoundsMap.value.has(gridId)) {
    const next = new Map(gridBoundsMap.value);
    next.delete(gridId);
    gridBoundsMap.value = next;
  }
  if (gridOuterQuads.value.has(gridId)) {
    const next = new Map(gridOuterQuads.value);
    next.delete(gridId);
    gridOuterQuads.value = next;
  }
  if (dockRects.value.has(gridId)) {
    const next = new Map(dockRects.value);
    next.delete(gridId);
    dockRects.value = next;
  }
  dockZOrder.value = dockZOrder.value.filter((id) => id !== gridId);
  if (focusedDockId.value === gridId) {
    focusedDockId.value = null;
  }
  if (gridDockStates.value[gridId]) {
    const nextDocks = { ...gridDockStates.value };
    delete nextDocks[gridId];
    gridDockStates.value = nextDocks;
  }
  deletePenpaDraftStorage(gridId);
}

function disposeElementResources(el: WorldElement) {
  if (el.kind === 'grid') {
    disposeGridResources(el.id);
  } else if (el.kind === 'image') {
    if (el.src.startsWith('blob:')) URL.revokeObjectURL(el.src);
    void deleteCanvasImageBlob(el.id);
  } else if (el.kind === 'screen') {
    const stream = screenStreams.value.get(el.streamId);
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      const nextStreams = new Map(screenStreams.value);
      nextStreams.delete(el.streamId);
      screenStreams.value = nextStreams;
    }
  }
}

function removeTargets(ids: ReadonlyArray<string>) {
  if (!fullCanvasEnabled.value || ids.length === 0) return;
  const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
  if (groupIds.size === 0 && leafIds.size === 0) return;

  detachTargetIds([...targetIds, ...groupIds, ...leafIds]);

  if (
    cropDraft.value &&
    (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
  ) {
    cancelCropDraft();
  }
  for (const el of elements.value) {
    if (leafIds.has(el.id)) {
      disposeElementResources(el);
    }
  }
  if (groupIds.size > 0) {
    groups.value = groups.value.filter((g) => !groupIds.has(g.id));
  }
  if (leafIds.size > 0) {
    elements.value = elements.value.filter((e) => !leafIds.has(e.id));
  }
  pruneInvalidGroups();
  unmarkToolbarHidden([...targetIds, ...groupIds, ...leafIds]);
  if (
    hoveredLockedId.value &&
    (targetIds.has(hoveredLockedId.value) ||
      groupIds.has(hoveredLockedId.value) ||
      leafIds.has(hoveredLockedId.value))
  ) {
    clearHoverLocked();
  }
  selectedTargetIds.value = selectedTargetIds.value.filter(
    (x) => !targetIds.has(x) && !groupIds.has(x) && !leafIds.has(x),
  );
  if (!gridElements.value.some((g) => g.id === lastActiveGridId.value)) {
    lastActiveGridId.value = gridElements.value[0]?.id ?? PRIMARY_GRID_ID;
  }
}

function removeElement(id: string) {
  removeTargets([id]);
}

function addPenpaGrid(opts?: { cloneFromId?: string; initialPenpaParam?: string }) {
  const id = generateCanvasItemId('grid');
  const sourceGrid = opts?.cloneFromId
    ? gridElements.value.find((g) => g.id === opts.cloneFromId)
    : undefined;

  // Pre-seed cloned Penpa+ state into this grid's isolated localStorage draft BEFORE mounting iframe
  if (opts?.initialPenpaParam && opts.initialPenpaParam.includes('p=')) {
    try {
      window.localStorage.setItem(getPenpaDraftStorageKey(id), opts.initialPenpaParam);
    } catch {
      // non-fatal if storage full
    }
  }

  const { vp } = activeSpawnViewport.value;
  const shiftWorld = 36 / Math.max(0.1, vp.zoom || 1);
  const corners: [Point2D, Point2D, Point2D, Point2D] = sourceGrid
    ? [
        { x: sourceGrid.corners[0].x + shiftWorld, y: sourceGrid.corners[0].y + shiftWorld },
        { x: sourceGrid.corners[1].x + shiftWorld, y: sourceGrid.corners[1].y + shiftWorld },
        { x: sourceGrid.corners[2].x + shiftWorld, y: sourceGrid.corners[2].y + shiftWorld },
        { x: sourceGrid.corners[3].x + shiftWorld, y: sourceGrid.corners[3].y + shiftWorld },
      ]
    : makeDefaultCorners(vp, gridElements.value.length);

  // Cascade new dock geometry from source dock (if cloning) or default offset
  if (sourceGrid && gridDockStates.value[sourceGrid.id]) {
    const srcDock = gridDockStates.value[sourceGrid.id];
    const vw = Math.max(1, window.innerWidth || 1280);
    const vh = Math.max(1, window.innerHeight || 800);
    gridDockStates.value = {
      ...gridDockStates.value,
      [id]: {
        ...srcDock,
        xRatio: Math.min(0.82, srcDock.xRatio + 28 / vw),
        yRatio: Math.min(0.82, srcDock.yRatio + 28 / vh),
        collapsed: false,
      },
    };
  }

  const newGrid: GridElement = {
    id,
    kind: 'grid',
    worldId: ROOT_WORLD_ID,
    label: sourceGrid ? sourceGrid.label : '',
    corners,
    quadMode: sourceGrid ? sourceGrid.quadMode : 'rect',
    crop: sourceGrid ? { ...sourceGrid.crop } : createDefaultCrop(),
    blendMode: sanitizeBlendForMode(
      sourceGrid?.blendMode ?? primaryGrid.value?.blendMode,
      backdropMode.value === 'overlay',
    ),
    opacity: sourceGrid ? sourceGrid.opacity : 1.0,
    enhanceOpacity: sourceGrid ? sourceGrid.enhanceOpacity : false,
    dockVisible: true,
    visible: true,
    locked: false,
    passThrough: false,
    zIndex: nextZIndex(),
  };

  elements.value = [...elements.value, newGrid];
  raiseDock(id, false);
  selectElement(id);
}

// Enforce simple Overlay mode invariant: strictly 1 active grid at all times (never 0, never >1 visible)
watch(
  fullCanvasEnabled,
  (enabled) => {
    if (!enabled) {
      layersVisible.value = false;
      if (gridElements.value.length === 0) {
        addPenpaGrid();
      }
      const active = simpleOverlayGrid.value;
      if (active) {
        lastActiveGridId.value = active.id;
        if (!active.visible) {
          updateElement(active.id, { visible: true });
          unmarkToolbarHidden([active.id]);
        }
        if (cropDraft.value && cropDraft.value.elementId !== active.id) {
          cancelCropDraft();
        }
        const filtered = selectedTargetIds.value.filter((id) => id === active.id);
        if (filtered.length !== selectedTargetIds.value.length) {
          selectedTargetIds.value = filtered;
        }
        if (hoveredLockedId.value && hoveredLockedId.value !== active.id) {
          clearHoverLocked();
        }
        if (focusedDockId.value && focusedDockId.value !== active.id) {
          focusedDockId.value = null;
        }
      }
    }
  },
  { immediate: true },
);

// --- Persistence ---
  watch(
    [
      elements,
      groups,
      gridDockStates,
      canvasViewport,
      layersVisible,
      buttonDisplayMode,
      globalScale,
      penpaScale,
      penpaBlurOpacity,
      overlayFullCanvas,
      multiMonitorEnabled,
      showUnavailableOptions,
      customCssEnabled,
      customCss,
    ],
    () => {
      const grids = gridElements.value;
      const persistAnchor = elementsInPhysicalCoords.value
        ? (mainMonitor.value ?? physicalCoordAnchorMonitor)
        : null;
      const toCanonicalDip = (
        c: [Point2D, Point2D, Point2D, Point2D],
      ): [Point2D, Point2D, Point2D, Point2D] =>
        persistAnchor ? physicalQuadToDip(c, persistAnchor) : cloneQuad(c);
      const g = grids[0];
      const serializedGrids: PersistedGridElement[] = grids.map((item) => ({
        id: item.id,
        worldId: item.worldId || ROOT_WORLD_ID,
        label: item.label,
        corners: toCanonicalDip(item.corners),
        quadMode: item.quadMode,
        crop: { ...item.crop },
        blendMode: item.blendMode,
        opacity: item.opacity,
        enhanceOpacity: item.enhanceOpacity,
        dockVisible: item.dockVisible,
        visible: item.visible,
        locked: item.locked,
        passThrough: item.passThrough,
        zIndex: item.zIndex,
      }));
      const patch: Parameters<typeof patchPersistedState>[0] = {
        gridItems: serializedGrids,
        gridDocks: { ...gridDockStates.value },
        blendMode: g?.blendMode ?? 'alpha-minrgb',
        quadMode: g?.quadMode ?? 'rect',
        opacity: g?.opacity ?? 1.0,
        gridEnhanceOpacity: g?.enhanceOpacity ?? false,
        gridLocked: g?.locked ?? false,
        gridPassThrough: g?.passThrough ?? false,
        gridCrop: g ? { ...g.crop } : createDefaultCrop(),
        gridZIndex: g?.zIndex ?? 10,
        gridLabel: g?.label ?? '',
        calibrating: g ? !g.locked : true,
        dockVisible: g?.dockVisible ?? true,
        canvasVisible: g?.visible ?? true,
        layersWindow: { xRatio: 0, yRatio: 0, open: layersVisible.value },
        buttonDisplayMode: buttonDisplayMode.value,
        globalScale: globalScale.value,
        penpaScale: penpaScale.value,
        penpaBlurOpacity: penpaBlurOpacity.value,
        overlayFullCanvas: overlayFullCanvas.value,
        multiMonitorEnabled: multiMonitorEnabled.value,
        showUnavailableOptions: showUnavailableOptions.value,
        worldCorners: g ? toCanonicalDip(g.corners) : makeDefaultCorners(),
        canvasViewport: { ...canvasViewport.value },
        customCssEnabled: customCssEnabled.value,
        customCss: customCss.value,
      };
      if (itemsHydrated) {
        patch.canvasItems = elements.value
          .filter((e): e is ImageElement => e.kind === 'image')
          .map((img) => ({
            ...toCanvasImageMeta(img),
            corners: toCanonicalDip(img.corners),
          }));
        patch.elementGroups = groups.value.map((grp) => ({
          id: grp.id,
          label: grp.label,
          memberIds: [...grp.memberIds],
          visible: grp.visible,
          locked: grp.locked,
          passThrough: grp.passThrough,
        }));
      }
      patchPersistedState(patch);
    },
    { deep: true },
  );

function syncPenpaThemeAndCssForBridge(b: PenpaIframeBridge) {
  b.setMd3Tokens?.(getCurrentMd3Tokens());
  b.setCustomCss?.(customCssEnabled.value ? customCss.value : '');
  b.setLanguage?.(getPenpaLangCode(currentLocale.value));
}

function syncAllPenpaThemeAndCss() {
  for (const b of gridBridges.value.values()) {
    syncPenpaThemeAndCssForBridge(b);
  }
  if (multiMonitorActive.value) {
    const tokens = getCurrentMd3Tokens();
    const cssText = customCssEnabled.value ? customCss.value : '';
    const lang = getPenpaLangCode(currentLocale.value);
    notifySharedThemeTokens(tokens);
    if (hasFallbackSeparateProcessWindows()) {
      void broadcastWorldState('app-theme-sync', tokens);
    }
    for (const gid of managedNativeDockIds) {
      void deliverPenpaInputToDock(`dock-${gid}`, {
        type: 'sync-theme',
        tokens,
        customCss: cssText,
        lang,
      });
    }
  }
}

watch([customCssEnabled, customCss], () => {
  syncAllPenpaThemeAndCss();
});

watch(currentLocale, (loc) => {
  const code = getPenpaLangCode(loc);
  for (const b of gridBridges.value.values()) {
    b.setLanguage?.(code);
  }
  if (multiMonitorActive.value) {
    syncAllPenpaThemeAndCss();
  }
});

function flushAllStateNow() {
  flushPersistedStateNow();
  for (const b of gridBridges.value.values()) {
    b.saveDraftNow?.();
  }
  if (multiMonitorActive.value) {
    for (const gid of managedNativeDockIds) {
      void deliverPenpaInputToDock(`dock-${gid}`, { type: 'save-draft' });
    }
  }
}

function buildWorldStateSnapshot(): WorldStateSnapshot {
  const serializedElements: SerializedWorldElement[] = elements.value.map((el) => {
    if (el.kind === 'grid') {
      return {
        id: el.id,
        kind: 'grid',
        worldId: el.worldId,
        label: el.label,
        corners: cloneQuad(el.corners),
        quadMode: el.quadMode,
        crop: { ...el.crop },
        zIndex: el.zIndex,
        visible: el.visible,
        locked: el.locked,
        passThrough: el.passThrough,
        blendMode: el.blendMode,
        opacity: el.opacity,
        enhanceOpacity: el.enhanceOpacity,
        dockVisible: isDockEffectivelyVisible(el),
      };
    }
    if (el.kind === 'image') {
      return {
        id: el.id,
        kind: 'image',
        worldId: el.worldId,
        label: el.label,
        corners: cloneQuad(el.corners),
        quadMode: el.quadMode,
        crop: { ...el.crop },
        zIndex: el.zIndex,
        visible: el.visible,
        locked: el.locked,
        passThrough: el.passThrough,
        naturalW: el.naturalW,
        naturalH: el.naturalH,
      };
    }
    return {
      id: el.id,
      kind: 'screen',
      worldId: el.worldId,
      label: el.label,
      corners: cloneQuad(el.corners),
      quadMode: el.quadMode,
      crop: { ...el.crop },
      zIndex: el.zIndex,
      visible: el.visible,
      locked: el.locked,
      passThrough: el.passThrough,
      streamId: el.streamId,
      naturalW: el.naturalW,
      naturalH: el.naturalH,
      sourceWindowLabel: 'main',
    };
  });
  const boundsRecord: Record<string, GridBoundsNormalized> = {};
  for (const [gid, b] of gridBoundsMap.value.entries()) {
    boundsRecord[gid] = b;
  }
  return {
    rev: ++worldStateRev,
    coordMode: elementsInPhysicalCoords.value ? 'physical' : 'dip',
    monitors: osMonitors.value,
    mainMonitorId: mainMonitor.value?.id ?? null,
    activeControlBarMonitorId: activeControlBarMonitorId.value,
    modalMonitorId: modalMonitorId.value,
    settingsOpen: settingsOpen.value,
    highlightSettingKey: highlightSettingKey.value,
    highlightSettingTick: highlightSettingTick.value,
    customCssEnabled: customCssEnabled.value,
    customCss: customCss.value,
    unavailableReasonKey: unavailableReasonKey.value,
    backdropMode: backdropMode.value,
    fullCanvasEnabled: fullCanvasEnabled.value,
    multiMonitorEnabled: multiMonitorEnabled.value,
    layersVisible: layersVisible.value,
    alwaysOnTop: alwaysOnTop.value,
    canScreenCapture,
    canSwitchOverlay,
    elements: serializedElements,
    groups: groups.value.map((g) => ({ ...g, memberIds: [...g.memberIds] })),
    selectedTargetIds: [...selectedTargetIds.value],
    activeDraggingElementIds: Array.from(activeDraggingElementIds.value),
    hoveredLockedId: hoveredLockedId.value,
    toolbarHiddenTargetIds: Array.from(toolbarHiddenTargetIds.value),
    cropDraft: cropDraft.value ? { ...cropDraft.value } : null,
    focusedDockId: focusedDockId.value,
    buttonDisplayMode: buttonDisplayMode.value,
    globalScale: globalScale.value,
    penpaScale: penpaScale.value,
    penpaBlurOpacity: penpaBlurOpacity.value,
    showUnavailableOptions: showUnavailableOptions.value,
    gridBoundsById: boundsRecord,
    attachedTargets: { ...attachedTargets.value },
  };
}

function scheduleWorldStateBroadcast(targetLabel?: string) {
  if (!multiMonitorActive.value) return;
  if (targetLabel) {
    const snap = buildWorldStateSnapshot();
    notifySharedWorldState(snap);
    if (hasFallbackSeparateProcessWindows()) {
      void broadcastWorldState('world-state', snap, targetLabel);
    }
    return;
  }
  if (stateBroadcastPending) return;
  stateBroadcastPending = true;
  queueMicrotask(() => {
    stateBroadcastPending = false;
    if (!multiMonitorActive.value) return;
    const snap = buildWorldStateSnapshot();
    notifySharedWorldState(snap);
    if (hasFallbackSeparateProcessWindows()) {
      void broadcastWorldState('world-state', snap);
    }
  });
}

function emitGeometryDelta(cornersById: Record<string, [Point2D, Point2D, Point2D, Point2D]>) {
  if (!multiMonitorActive.value) return;
  const delta: WorldGeometryDelta = {
    rev: ++worldStateRev,
    cornersById,
  };
  notifySharedWorldDelta(delta);
  if (hasFallbackSeparateProcessWindows()) {
    void broadcastWorldState('world-geometry-delta', delta);
  }
}

const mainFetchInFlightIds = new Set<string>();
const mainPendingFetchMetaById = new Map<string, GridFrameMeta>();

async function fetchRemoteGridFrame(meta: GridFrameMeta) {
  // Zero-copy same-renderer bridge already supplies live GPU canvas directly!
  if (gridBridges.value.has(meta.gridId)) return;
  if (!visibleElementsOnMainViewport.value.some((e) => e.id === meta.gridId)) return;
  const existing = remoteGridFrames.value.get(meta.gridId);
  if (existing && existing.seq >= meta.seq) return;
  if (mainFetchInFlightIds.has(meta.gridId)) {
    mainPendingFetchMetaById.set(meta.gridId, meta);
    return;
  }
  mainFetchInFlightIds.add(meta.gridId);
  try {
    const rgba = await getGridFrameRgba(meta.gridId);
    if (!rgba || rgba.byteLength < meta.width * meta.height * 4) return;
    const next = new Map(remoteGridFrames.value);
    next.set(meta.gridId, {
      rgba,
      width: meta.width,
      height: meta.height,
      seq: meta.seq,
    });
    remoteGridFrames.value = next;
  } finally {
    mainFetchInFlightIds.delete(meta.gridId);
    const nextMeta = mainPendingFetchMetaById.get(meta.gridId);
    if (nextMeta) {
      mainPendingFetchMetaById.delete(meta.gridId);
      void fetchRemoteGridFrame(nextMeta);
    }
  }
}

function reconcileNativeDockSurfaces(): Promise<void> {
  reconcileDockQueue = reconcileDockQueue
    .catch(() => {})
    .then(() => reconcileNativeDockSurfacesInner());
  return reconcileDockQueue;
}

async function reconcileNativeDockSurfacesInner() {
  if (!multiMonitorActive.value) return;
  const grids = gridElements.value;
  const activeIds = new Set(grids.map((g) => g.id));

  for (const staleId of Array.from(managedNativeDockIds)) {
    if (!activeIds.has(staleId)) {
      managedNativeDockIds.delete(staleId);
      openedDockWindows.delete(staleId);
      await destroyNativeSurfaceWindow(`dock-${staleId}`);
    }
  }

  const mon = mainMonitor.value;
  const baseX = mon ? mon.physRect.x : 0;
  const baseY = mon ? mon.physRect.y : 0;
  const scale = mon ? mon.scale : 1;

  for (let i = 0; i < grids.length; i++) {
    const g = grids[i];
    const vis = isDockEffectivelyVisible(g);
    const surfaceId = `dock-${g.id}`;
    if (managedNativeDockIds.has(g.id)) {
      await setNativeSurfaceVisible(surfaceId, vis);
      continue;
    }
    const saved = gridDockStates.value[g.id];
    const cascade = (i % 6) * 28;
    const logicalW = (saved && saved.w >= 260 ? saved.w : 660) + 8;
    const logicalH = (saved && saved.h >= 180 ? saved.h : 420) + 8;
    const physX = Math.round(
      baseX +
        (typeof saved?.xRatio === 'number'
          ? saved.xRatio * (mon ? mon.physRect.w : (window.innerWidth || 1280) * scale)
          : (20 + cascade) * scale),
    );
    const physY = Math.round(
      baseY +
        (typeof saved?.yRatio === 'number'
          ? saved.yRatio * (mon ? mon.physRect.h : (window.innerHeight || 800) * scale)
          : (64 + cascade) * scale),
    );
    managedNativeDockIds.add(g.id);
    const dockTitle = g.label?.trim() ? `Penpa+ — ${g.label.trim()}` : 'Penpa+';
    const query =
      `role=dock&gridId=${encodeURIComponent(g.id)}` +
      `&surfaceId=${encodeURIComponent(surfaceId)}` +
      `&title=${encodeURIComponent(dockTitle)}` +
      `&physX=${physX}&physY=${physY}` +
      `&logicalW=${Math.round(logicalW)}&logicalH=${Math.round(logicalH)}` +
      `&visible=${vis ? 1 : 0}`;
    // Preferred path: same-renderer `window.open()` intercepted by Tauri `on_new_window`
    // -> true GPU-to-GPU zero-copy `gl.texImage2D(srcCanvas)` across all monitors!
    const linked = openLinkedWindow(query, surfaceId);
    if (linked) {
      openedDockWindows.set(g.id, linked);
    } else {
      const created = await ensureNativeSurfaceWindow({
        surfaceId,
        urlQuery: query,
        physX,
        physY,
        logicalW,
        logicalH,
        visible: vis,
      });
      if (!created) {
        managedNativeDockIds.delete(g.id);
      }
    }
  }
}

function handleRemoteGridPointer(
  gridId: string,
  eventType: PenpaPointerType,
  u: number,
  v: number,
  opts?: PenpaPointerOpts,
) {
  const localBridge = gridBridges.value.get(gridId);
  if (localBridge?.isReady()) {
    localBridge.dispatchPointer(eventType, u, v, opts);
    return;
  }
  if (multiMonitorActive.value) {
    void deliverPenpaInputToDock(`dock-${gridId}`, {
      type: 'pointer',
      eventType,
      u,
      v,
      opts,
    });
  }
}

function handleWorldCommand(cmd: WorldCommand) {
  switch (cmd.type) {
    case 'request-snapshot':
      scheduleWorldStateBroadcast(cmd.fromLabel);
      break;
    case 'select':
      selectElement(cmd.id, !!cmd.additive);
      break;
    case 'focus-multi-member':
      focusMultiMember(cmd.id);
      break;
    case 'move-start':
      handleMoveStart(cmd.leafId);
      break;
    case 'translate-by':
      handleTranslateBy(cmd.leafId, cmd.dxWorld, cmd.dyWorld);
      break;
    case 'move-end':
      handleMoveEnd();
      break;
    case 'resize-start':
      handleResizeStart(cmd.id);
      break;
    case 'resize-end':
      handleResizeEnd();
      break;
    case 'update-target':
      updateTarget(cmd.id, cmd.patch);
      break;
    case 'update-quad-mode':
      updateElementQuadMode(cmd.id, cmd.mode);
      break;
    case 'reset-size':
      resetElementSize(cmd.id);
      break;
    case 'start-crop':
      startCropMode(cmd.id);
      break;
    case 'update-crop-draft':
      updateCropDraft(cmd.draft);
      break;
    case 'commit-crop':
      commitCropDraft();
      break;
    case 'cancel-crop':
      cancelCropDraft();
      break;
    case 'group-selected':
      groupSelectedTargets();
      break;
    case 'ungroup-target':
      ungroupTarget(cmd.id);
      break;
    case 'toggle-visible':
      toggleTargetsVisible(cmd.ids, cmd.source);
      break;
    case 'toggle-passthrough':
      toggleElementPassThrough(cmd.id);
      break;
    case 'toggle-dock':
      toggleTargetsDock(cmd.ids);
      break;
    case 'bring-front':
      bringTargetsFront(cmd.ids);
      break;
    case 'send-back':
      sendTargetsBack(cmd.ids);
      break;
    case 'remove-targets':
      removeTargets(cmd.ids);
      break;
    case 'lock-targets':
      lockTargets(cmd.ids);
      break;
    case 'unlock-target':
      handleUnlockElement(cmd.id);
      break;
    case 'toggle-attach-window':
      void toggleAttachTargets(cmd.ids);
      break;
    case 'draw-interact':
      onGridDrawInteract(cmd.gridId);
      break;
    case 'penpa-pointer':
      handleRemoteGridPointer(cmd.gridId, cmd.eventType, cmd.u, cmd.v, cmd.opts);
      break;
    case 'penpa-key': {
      const targetGridId = cmd.gridId ?? lastActiveGridId.value ?? gridElements.value[0]?.id;
      if (!targetGridId) break;
      const localBridge = gridBridges.value.get(targetGridId);
      if (localBridge?.isReady()) {
        localBridge.dispatchKey(cmd.eventType, cmd);
      } else if (multiMonitorActive.value) {
        void deliverPenpaInputToDock(`dock-${targetGridId}`, {
          type: 'key',
          eventType: cmd.eventType,
          key: cmd.key,
          code: cmd.code,
          keyCode: cmd.keyCode,
          ctrlKey: cmd.ctrlKey,
          shiftKey: cmd.shiftKey,
          altKey: cmd.altKey,
          metaKey: cmd.metaKey,
          repeat: cmd.repeat,
        });
      }
      break;
    }
    case 'dock-ready': {
      const tokens = getCurrentMd3Tokens();
      const cssText = customCssEnabled.value ? customCss.value : '';
      const lang = getPenpaLangCode(currentLocale.value);
      void deliverPenpaInputToDock(`dock-${cmd.gridId}`, {
        type: 'sync-theme',
        tokens,
        customCss: cssText,
        lang,
      });
      scheduleWorldStateBroadcast(`dock-${cmd.gridId}`);
      break;
    }
    case 'dock-activate':
      raiseDock(cmd.gridId, true);
      if (selectedTargetIds.value.length > 0 || cropDraft.value) {
        selectElement(null);
      }
      break;
    case 'dock-rename':
      renameTarget(cmd.gridId, cmd.label);
      break;
    case 'dock-visible':
      updateElement(cmd.gridId, { dockVisible: cmd.visible });
      break;
    case 'dock-render-patch':
      updateElement(cmd.gridId, cmd.patch);
      break;
    case 'dock-state-change':
      handleDockStateChange(cmd.gridId, cmd.state);
      break;
    case 'dock-clone':
      if (!fullCanvasEnabled.value) {
        openSettings('overlayFullCanvas');
      } else {
        addPenpaGrid({ cloneFromId: cmd.gridId, initialPenpaParam: cmd.penpaParam });
      }
      break;
    case 'dock-grid-bounds':
      setGridBounds(cmd.gridId, cmd.bounds);
      break;
    case 'dock-unavailable':
      handleUnavailableClick(cmd.key);
      break;
    case 'dock-preview-image':
      imagePreview.value = {
        dataUrl: cmd.dataUrl,
        filename: cmd.filename || 'penpa-image.png',
        mimeType: cmd.mimeType || 'image/png',
      };
      break;
    case 'dock-download':
      void handleHostDownload(cmd.filename, cmd.mimeType, cmd.base64Data);
      break;
    case 'update-natural-size':
      handleMediaNaturalSizeChange(cmd.id, cmd.w, cmd.h);
      break;
    case 'add-grid':
      addPenpaGrid();
      break;
    case 'add-image':
      triggerImagePicker();
      break;
    case 'add-screen':
      void addScreenProjection();
      break;
    case 'set-layers-visible':
      layersVisible.value = cmd.visible;
      break;
    case 'set-always-on-top':
      alwaysOnTop.value = cmd.pinned;
      break;
    case 'set-backdrop-mode':
      handleBackdropModeUpdate(cmd.mode);
      break;
    case 'move-layer-order':
      moveElementLayerOrder(cmd.id, cmd.dir);
      break;
    case 'rename-target':
      renameTarget(cmd.id, cmd.label);
      break;
    case 'open-settings':
      openSettings(cmd.highlight ?? null, cmd.monitorId ?? null);
      if (!cmd.monitorId || cmd.monitorId === mainMonitor.value?.id) {
        void import('@tauri-apps/api/window')
          .then(({ getCurrentWindow }) => getCurrentWindow().setFocus())
          .catch(() => {});
      }
      break;
    case 'close-settings':
      settingsOpen.value = false;
      break;
    case 'update-settings': {
      const p = cmd.patch;
      if (typeof p.customCssEnabled === 'boolean') customCssEnabled.value = p.customCssEnabled;
      if (typeof p.customCss === 'string') customCss.value = p.customCss;
      if (p.buttonDisplayMode) buttonDisplayMode.value = p.buttonDisplayMode;
      if (typeof p.globalScale === 'number') globalScale.value = p.globalScale;
      if (typeof p.penpaScale === 'number') penpaScale.value = p.penpaScale;
      if (typeof p.penpaBlurOpacity === 'number') penpaBlurOpacity.value = p.penpaBlurOpacity;
      if (typeof p.overlayFullCanvas === 'boolean') overlayFullCanvas.value = p.overlayFullCanvas;
      if (typeof p.multiMonitorEnabled === 'boolean') {
        multiMonitorEnabled.value = p.multiMonitorEnabled;
      }
      if (typeof p.showUnavailableOptions === 'boolean') {
        showUnavailableOptions.value = p.showUnavailableOptions;
      }
      break;
    }
    case 'close-unavailable':
      unavailableReasonKey.value = null;
      break;
    case 'bar-state-change':
      saveBarPositionForMonitor(cmd.state, cmd.monitorId);
      break;
    case 'close-overlay':
      void handleCloseOverlay();
      break;
  }
}

const nativeDockReconcileKey = computed(() => {
  if (!multiMonitorActive.value) return '';
  return gridElements.value
    .map((g) => `${g.id}:${isDockEffectivelyVisible(g) ? 1 : 0}`)
    .join('|');
});

watch(nativeDockReconcileKey, () => {
  if (!multiMonitorActive.value) return;
  void reconcileNativeDockSurfaces();
});

watch(
  [
    elements,
    groups,
    selectedTargetIds,
    activeDraggingElementIds,
    hoveredLockedId,
    toolbarHiddenTargetIds,
    cropDraft,
    focusedDockId,
    backdropMode,
    overlayFullCanvas,
    layersVisible,
    alwaysOnTop,
    activeControlBarMonitorId,
    modalMonitorId,
    settingsOpen,
    highlightSettingKey,
    highlightSettingTick,
    customCssEnabled,
    customCss,
    unavailableReasonKey,
    buttonDisplayMode,
    globalScale,
    penpaScale,
    penpaBlurOpacity,
    showUnavailableOptions,
    osMonitors,
    gridBoundsMap,
    attachedTargets,
  ],
  () => {
    if (!multiMonitorActive.value) return;
    scheduleWorldStateBroadcast();
  },
  { deep: true },
);

async function handleCloseOverlay() {
  flushAllStateNow();
  await closeOverlayApp();
}

const hasDomBackdrop = computed(() => backdropMode.value === 'canvas');

const unavailableDialogInfo = computed<{ title: string; body: string } | null>(() => {
  const key = unavailableReasonKey.value;
  if (!key) return null;
  const u = messages.value.unavailable;
  switch (key) {
    case 'multiplyOverlay':
      return { title: u.multiplyOverlayTitle, body: u.multiplyOverlayBody };
    case 'overlayWeb':
      return { title: u.overlayWebTitle, body: u.overlayWebBody };
    case 'screenUnsupported':
      return { title: u.screenUnsupportedTitle, body: u.screenUnsupportedBody };
    case 'clickThroughUnavailable':
      return { title: u.clickThroughUnavailableTitle, body: u.clickThroughUnavailableBody };
    case 'androidShotUnavailable':
      return { title: u.androidShotUnavailableTitle, body: u.androidShotUnavailableBody };
    case 'dynamicColorUnavailable':
      return { title: u.dynamicColorUnavailableTitle, body: u.dynamicColorUnavailableBody };
    case 'penpaCloneUnsupported':
      return { title: u.penpaCloneUnsupportedTitle, body: u.penpaCloneUnsupportedBody };
    case 'multiMonitorUnavailable':
      return { title: u.multiMonitorUnavailableTitle, body: u.multiMonitorUnavailableBody };
  }
});

function handleUnavailableClick(key: UnavailableReasonKey) {
  if (!settingsOpen.value) {
    modalMonitorId.value = activeControlBarMonitorId.value ?? mainMonitor.value?.id ?? null;
  }
  unavailableReasonKey.value = key;
}

function handleBackdropModeUpdate(next: WorkspaceMode) {
  if (next === backdropMode.value) return;
  if (platform === 'android-overlay' && next === 'canvas') {
    flushAllStateNow();
    if (switchAndroidToImageActivity()) return;
  }
  if (platform === 'android-app' && next === 'overlay') {
    flushAllStateNow();
    if (switchAndroidToOverlayService()) return;
  }
  backdropMode.value = next;
}

watch(backdropMode, async (mode) => {
  if (mode === 'overlay') {
    for (const g of gridElements.value) {
      if (g.blendMode === 'multiply') {
        updateElement(g.id, { blendMode: 'alpha-minrgb' });
      } else if (g.blendMode === 'multiply-inv') {
        updateElement(g.id, { blendMode: 'alpha-minrgb-inv' });
      }
    }
    await setOsFullscreenOverlay(true);
  } else {
    clearAllWindowAttachments();
    await setOsClickThrough(false);
    await setOsFullscreenOverlay(false);
  }
});

// Sync interactive regions to Windows (Tauri 2) and Android (OverlayService)
// ALL visible non-passing elements (grids, images, screens) register their viewport quad!
// ALL UI floating windows (ControlBar, PenpaDockWindow(s), LayersWindow, ElementToolbar) never pass through!
async function syncOverlayHitRegions() {
  const modalBlocking =
    (settingsOpen.value && isModalOnMainViewport.value) ||
    screenPickerOpen.value ||
    screenshotPromptOpen.value ||
    !!imagePreview.value ||
    (!!unavailableReasonKey.value && isModalOnMainViewport.value);
  const visibleDockRects: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const grid of gridElements.value) {
    const dr = dockRects.value.get(grid.id);
    if (isDockEffectivelyVisible(grid) && dr && dr.w > 0 && dr.h > 0) {
      visibleDockRects.push(dr);
    }
  }
  const primaryDock = visibleDockRects[0] ?? { x: 0, y: 0, w: 0, h: 0 };

  const extraUiRects: Array<{ x: number; y: number; w: number; h: number }> = [];
  if (selectedTargets.value.length > 0 && toolbarRect.value.w > 0 && toolbarRect.value.h > 0) {
    extraUiRects.push(toolbarRect.value);
  }
  if (hoveredToolbarTarget.value && hoverToolbarRect.value.w > 0 && hoverToolbarRect.value.h > 0) {
    extraUiRects.push(hoverToolbarRect.value);
  }
  for (let i = 1; i < visibleDockRects.length; i++) {
    extraUiRects.push(visibleDockRects[i]);
  }

  const interactiveQuads: Array<[Point2D, Point2D, Point2D, Point2D]> = [];
  for (const el of sortedVisibleElements.value) {
    if (isElementPassThrough(el)) continue;
    if (el.kind === 'grid') {
      const q =
        gridOuterQuads.value.get(el.id) ??
        worldQuadToViewport(el.corners, effectiveViewportTransform.value);
      interactiveQuads.push(q);
    } else {
      interactiveQuads.push(worldQuadToViewport(el.corners, effectiveViewportTransform.value));
    }
  }

  // Active unlocked transform/crop gizmo quad: gives its 4 edges & 4 corners an explicit OS touchable
  // border strip in Overlay mode (essential for Groups whose bounding corners/edges may lie outside
  // every individual child element), while keeping hollow interiors pass-through.
  let gizmoQuad: [Point2D, Point2D, Point2D, Point2D] | null = null;
  if (cropDraft.value) {
    gizmoQuad = worldQuadToViewport(
      rectToQuad(cropDraft.value.croppedRect),
      effectiveViewportTransform.value,
    );
  } else if (
    singleSelectedTarget.value &&
    singleSelectedTarget.value.visible &&
    !singleSelectedTarget.value.locked
  ) {
    gizmoQuad = worldQuadToViewport(
      singleSelectedTarget.value.corners,
      effectiveViewportTransform.value,
    );
  }

  if (platform === 'tauri') {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('update_hit_regions', {
        enabled: backdropMode.value === 'overlay' && !modalBlocking,
        forceClickThrough: false,
        barRect: showControlBarOnMainViewport.value ? barRect.value : { x: 0, y: 0, w: 0, h: 0 },
        dockRect: primaryDock,
        uiRects: extraUiRects,
        quads: interactiveQuads,
        gizmoQuad,
      });
    } catch {
      // Non-fatal in web/dev fallback
    }
    return;
  }

  if (platform === 'android-overlay' && window.AndroidOverlay?.updateHitRegions) {
    let boardRect = { x: 0, y: 0, w: 0, h: 0 };
    const androidHandlePts: Point2D[] = [];
    const boundsQuads = gizmoQuad ? [...interactiveQuads, gizmoQuad] : interactiveQuads;
    if (boundsQuads.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const q of boundsQuads) {
        for (const p of q) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      }
      const pad = gizmoQuad ? 26 : 10;
      if (isFinite(minX) && maxX > minX && maxY > minY) {
        boardRect = {
          x: Math.max(0, minX - pad),
          y: Math.max(0, minY - pad),
          w: maxX - minX + pad * 2,
          h: maxY - minY + pad * 2,
        };
      }
    }
    if (gizmoQuad) {
      androidHandlePts.push(
        ...gizmoQuad,
        { x: (gizmoQuad[0].x + gizmoQuad[1].x) * 0.5, y: (gizmoQuad[0].y + gizmoQuad[1].y) * 0.5 },
        { x: (gizmoQuad[1].x + gizmoQuad[2].x) * 0.5, y: (gizmoQuad[1].y + gizmoQuad[2].y) * 0.5 },
        { x: (gizmoQuad[2].x + gizmoQuad[3].x) * 0.5, y: (gizmoQuad[2].y + gizmoQuad[3].y) * 0.5 },
        { x: (gizmoQuad[3].x + gizmoQuad[0].x) * 0.5, y: (gizmoQuad[3].y + gizmoQuad[0].y) * 0.5 },
      );
    }

    const payload = {
      passthroughEnabled: backdropMode.value === 'overlay' && !modalBlocking,
      forceClickThrough: false,
      calibrating: androidHandlePts.length > 0,
      viewportW: window.innerWidth || 1,
      viewportH: window.innerHeight || 1,
      barRect: barRect.value,
      dockRect: primaryDock,
      uiRects: extraUiRects,
      boardRect,
      quads: interactiveQuads,
      gizmoQuad,
      corners: androidHandlePts,
    };
    try {
      window.AndroidOverlay.updateHitRegions(JSON.stringify(payload));
    } catch {
      // ignore bridge errors
    }
  }
}

watch(settingsOpen, (open) => {
  if (open) refreshAndroidScreenshotStatus();
});

watch(
  [
    backdropMode,
    overlayFullCanvas,
    settingsOpen,
    screenPickerOpen,
    screenshotPromptOpen,
    imagePreview,
    unavailableReasonKey,
    layersVisible,
    showControlBarOnMainViewport,
    selectedTargetIds,
    cropDraft,
    hoveredLockedId,
    toolbarHiddenTargetIds,
    barRect,
    toolbarRect,
    hoverToolbarRect,
    dockRects,
    elements,
    groups,
    gridOuterQuads,
  ],
  () => {
    syncOverlayHitRegions();
  },
  { deep: true },
);

function refreshAndroidScreenshotStatus() {
  if (platform !== 'android-overlay') return;
  try {
    const raw = window.AndroidOverlay?.getScreenshotCompositeStatus?.();
    if (raw) {
      androidScreenshotStatus.value = JSON.parse(raw) as AndroidScreenshotCompositeStatus;
    }
  } catch {}
}

function handleToggleAndroidScreenshotComposite(enabled: boolean) {
  window.AndroidOverlay?.setScreenshotCompositeEnabled?.(enabled);
  refreshAndroidScreenshotStatus();
}

function handleRequestAndroidAllFiles() {
  window.AndroidOverlay?.requestAllFilesPermission?.();
}

function handleRespondScreenshotPrompt(choice: 'enable' | 'dismiss' | 'later') {
  screenshotPromptOpen.value = false;
  window.AndroidOverlay?.respondScreenshotPrompt?.(choice);
  refreshAndroidScreenshotStatus();
}

// --- Adding & Hydrating Media Elements (Identical in BOTH Overlay & Canvas modes!) ---
function measureImageDimensions(src: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 800, h: img.naturalHeight || 600 });
    img.onerror = () => resolve({ w: 800, h: 600 });
    img.src = src;
  });
}

async function hydratePersistedImages() {
  const metas = savedState.canvasItems;
  if (!Array.isArray(metas) || metas.length === 0) {
    itemsHydrated = true;
    void pruneCanvasImageBlobs(new Set());
    return;
  }

  const restored: ImageElement[] = [];
  const keepIds = new Set<string>();
  for (const meta of metas) {
    if (!meta || meta.kind !== 'image' || typeof meta.id !== 'string') continue;
    const blob = await loadCanvasImageBlob(meta.id);
    if (!blob) continue;
    keepIds.add(meta.id);
    const src = URL.createObjectURL(blob);
    const fallbackRect = {
      x: typeof meta.x === 'number' && Number.isFinite(meta.x) ? meta.x : 120,
      y: typeof meta.y === 'number' && Number.isFinite(meta.y) ? meta.y : 120,
      w: typeof meta.w === 'number' && Number.isFinite(meta.w) ? meta.w : 480,
      h: typeof meta.h === 'number' && Number.isFinite(meta.h) ? meta.h : 360,
    };
    const corners = sanitizeQuad(meta.corners, fallbackRect) ?? rectToQuad(fallbackRect);
    restored.push({
      id: meta.id,
      kind: 'image',
      worldId: meta.worldId || ROOT_WORLD_ID,
      label: typeof meta.label === 'string' ? meta.label : '',
      corners,
      quadMode: meta.quadMode === 'free' ? 'free' : 'rect',
      naturalW: typeof meta.naturalW === 'number' && meta.naturalW > 0 ? meta.naturalW : 480,
      naturalH: typeof meta.naturalH === 'number' && meta.naturalH > 0 ? meta.naturalH : 360,
      crop: sanitizeCrop(meta.crop),
      zIndex: typeof meta.zIndex === 'number' && Number.isFinite(meta.zIndex) ? meta.zIndex : restored.length + 1,
      visible: meta.visible !== false,
      locked: !!meta.locked,
      passThrough: !!meta.passThrough,
      src,
    });
  }

  if (restored.length > 0) {
    elements.value = [...elements.value, ...restored];
  }
  // Restore persisted nested element groups once all images are hydrated
  const savedGroups = savedState.elementGroups;
  if (Array.isArray(savedGroups) && savedGroups.length > 0) {
    const elById = new Map(elements.value.map((e) => [e.id, e]));
    const rawById = new Map<string, (typeof savedGroups)[number]>();
    for (const rawG of savedGroups) {
      if (rawG && typeof rawG.id === 'string' && Array.isArray(rawG.memberIds)) {
        rawById.set(rawG.id, rawG);
      }
    }

    const usedChildren = new Set<string>();
    const restoredMap = new Map<string, ElementGroup>();
    const visiting = new Set<string>();

    const restoreGroupRec = (gid: string): ElementGroup | null => {
      if (restoredMap.has(gid)) return restoredMap.get(gid)!;
      if (visiting.has(gid)) return null; // cycle guard
      const rawG = rawById.get(gid);
      if (!rawG) return null;
      visiting.add(gid);

      const memberIds: string[] = [];
      for (const mid of rawG.memberIds) {
        if (typeof mid !== 'string' || mid === gid || usedChildren.has(mid)) continue;
        if (elById.has(mid)) {
          memberIds.push(mid);
        } else if (rawById.has(mid)) {
          const childGrp = restoreGroupRec(mid);
          if (childGrp) {
            memberIds.push(mid);
          }
        }
      }
      visiting.delete(gid);
      if (memberIds.length < 2) return null;
      memberIds.forEach((mid) => usedChildren.add(mid));

      const grp: ElementGroup = {
        id: rawG.id,
        label: typeof rawG.label === 'string' ? rawG.label : '',
        memberIds,
        visible: rawG.visible !== false,
        locked: !!rawG.locked,
        passThrough: !!rawG.passThrough,
      };
      restoredMap.set(gid, grp);
      return grp;
    };

    for (const rawG of savedGroups) {
      if (rawG && typeof rawG.id === 'string') {
        restoreGroupRec(rawG.id);
      }
    }

    const restoredGroups = Array.from(restoredMap.values());
    if (restoredGroups.length > 0) {
      groups.value = restoredGroups;
      // Sync top-level group visible/locked/passThrough states down to all nested descendants
      const childIds = new Set<string>();
      for (const grp of restoredGroups) {
        for (const mid of grp.memberIds) childIds.add(mid);
      }
      const elementIdSet = new Set(elById.keys());
      const leafOverride = new Map<string, { visible: boolean; locked: boolean; passThrough: boolean }>();
      const groupOverride = new Map<string, { visible: boolean; locked: boolean; passThrough: boolean }>();
      for (const grp of restoredGroups) {
        if (childIds.has(grp.id)) continue;
        const st = { visible: grp.visible, locked: grp.locked, passThrough: grp.passThrough };
        for (const gid of getDescendantGroupIds(grp.id, restoredGroups)) groupOverride.set(gid, st);
        for (const lid of getDescendantLeafIds(grp.id, restoredGroups, elementIdSet)) {
          leafOverride.set(lid, st);
        }
      }
      groups.value = restoredGroups.map((g) => {
        const st = groupOverride.get(g.id);
        return st ? { ...g, ...st } : g;
      });
      elements.value = elements.value.map((el) => {
        const st = leafOverride.get(el.id);
        return st ? ({ ...el, ...st } as WorldElement) : el;
      });
    }
  }
  normalizeZIndices();
  itemsHydrated = true;
  void pruneCanvasImageBlobs(
    new Set([
      ...keepIds,
      ...elements.value.filter((e): e is ImageElement => e.kind === 'image').map((e) => e.id),
    ]),
  );
}

function triggerImagePicker() {
  if (window.AndroidOverlay?.pickImage) {
    window.AndroidOverlay.pickImage();
    return;
  }
  fileInputEl.value?.click();
}

async function addImageBlob(blob: Blob, label = '') {
  const id = generateCanvasItemId('img');
  const src = URL.createObjectURL(blob);
  const { w: naturalW, h: naturalH } = await measureImageDimensions(src);
  const safe = safeAreaInsets.value;
  const { vp: spawnVp, vw: spawnW, vh: spawnH } = activeSpawnViewport.value;
  const rect = computeInitialItemWorldRect(
    naturalW,
    naturalH,
    spawnVp,
    spawnW,
    spawnH,
    safe.top,
    safe.right,
    safe.bottom,
    safe.left,
    elements.value.length - 1,
  );
  const item: ImageElement = {
    id,
    kind: 'image',
    worldId: ROOT_WORLD_ID,
    label,
    corners: rectToQuad(rect),
    quadMode: 'rect',
    naturalW,
    naturalH,
    crop: createDefaultCrop(),
    zIndex: nextZIndex(),
    visible: true,
    locked: false,
    passThrough: false,
    src,
  };
  elements.value = [...elements.value, item];
  selectElement(id);
  void saveCanvasImageBlob(id, blob);
}

async function addImageDataUrl(dataUrl: string, label = '') {
  try {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    await addImageBlob(blob, label);
  } catch {
    const id = generateCanvasItemId('img');
    const { w: naturalW, h: naturalH } = await measureImageDimensions(dataUrl);
    const safe = safeAreaInsets.value;
    const rect = computeInitialItemWorldRect(
      naturalW,
      naturalH,
      effectiveViewportTransform.value,
      window.innerWidth || 1280,
      window.innerHeight || 800,
      safe.top,
      safe.right,
      safe.bottom,
      safe.left,
      elements.value.length - 1,
    );
    const item: ImageElement = {
      id,
      kind: 'image',
      worldId: ROOT_WORLD_ID,
      label,
      corners: rectToQuad(rect),
      quadMode: 'rect',
      naturalW,
      naturalH,
      crop: createDefaultCrop(),
      zIndex: nextZIndex(),
      visible: true,
      locked: false,
      passThrough: false,
      src: dataUrl,
    };
    elements.value = [...elements.value, item];
    selectElement(id);
  }
}

function onFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  for (const file of files) {
    if (file.type.startsWith('image/') || !file.type) {
      void addImageBlob(file, file.name);
    }
  }
  input.value = '';
}

function onDrop(e: DragEvent) {
  if (!fullCanvasEnabled.value) return;
  const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return;
  e.preventDefault();
  for (const file of files) {
    void addImageBlob(file, file.name);
  }
}

function onDragOver(e: DragEvent) {
  if (!fullCanvasEnabled.value) return;
  if (e.dataTransfer?.types.includes('Files')) {
    e.preventDefault();
  }
}

function onPaste(e: ClipboardEvent) {
  if (!fullCanvasEnabled.value) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      const blob = item.getAsFile();
      if (blob) void addImageBlob(blob);
    }
  }
}

function probeVideoStreamDimensions(
  stream: MediaStream,
  track?: MediaStreamTrack,
): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    let settled = false;

    const finish = (w: number, h: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('resize', onMeta);
      video.pause();
      video.srcObject = null;
      resolve({ w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) });
    };

    const onMeta = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        finish(video.videoWidth, video.videoHeight);
      }
    };

    const timer = window.setTimeout(() => {
      const settings = track?.getSettings?.();
      const fw = settings?.width && settings.width > 0 ? settings.width : 1280;
      const fh = settings?.height && settings.height > 0 ? settings.height : 720;
      finish(fw, fh);
    }, 700);

    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('resize', onMeta);
    video.srcObject = stream;
    void video.play().catch(() => {});
  });
}

function handleMediaNaturalSizeChange(id: string, w: number, h: number) {
  if (w <= 0 || h <= 0) return;
  const el = elements.value.find((e) => e.id === id);
  if (!el || el.kind !== 'screen') return;
  if (el.naturalW === w && el.naturalH === h) return;

  // Update true source dimensions; if uncropped rect, preserve center & scale to match true source aspect
  const patch: Partial<ScreenElement> = { naturalW: w, naturalH: h };
  if (el.quadMode === 'rect' && !isItemCropped(el.crop)) {
    const rect = quadToBoundingRect(el.corners);
    const cx = rect.x + rect.w * 0.5;
    const cy = rect.y + rect.h * 0.5;
    const oldDiag = Math.hypot(rect.w, rect.h);
    const newDiag = Math.hypot(w, h);
    if (oldDiag > 16 && newDiag > 0) {
      const scale = oldDiag / newDiag;
      const nextW = Math.max(48, w * scale);
      const nextH = Math.max(48, h * scale);
      patch.corners = rectToQuad({
        x: cx - nextW * 0.5,
        y: cy - nextH * 0.5,
        w: nextW,
        h: nextH,
      });
    }
  }
  updateElement(id, patch);
}

async function addScreenProjection() {
  if (!canScreenCapture) {
    handleUnavailableClick('screenUnsupported');
    return;
  }
  screenPickerOpen.value = true;
  clearHoverLocked();
  // Ensure OS overlay click-through (WS_EX_TRANSPARENT) is disabled BEFORE the native screen picker opens!
  await syncOverlayHitRegions();
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { cursor: 'always' } as MediaTrackConstraints,
      audio: false,
    });
    const id = generateCanvasItemId('scr');
    const track = stream.getVideoTracks()[0];
    // Probe the actual decoded video source dimensions (window/tab/region size), NOT the monitor size!
    const { w: naturalW, h: naturalH } = await probeVideoStreamDimensions(stream, track);
    const safe = safeAreaInsets.value;
    const rect = computeInitialItemWorldRect(
      naturalW,
      naturalH,
      effectiveViewportTransform.value,
      window.innerWidth || 1280,
      window.innerHeight || 800,
      safe.top,
      safe.right,
      safe.bottom,
      safe.left,
      elements.value.length - 1,
    );

    const nextStreams = new Map(screenStreams.value);
    nextStreams.set(id, stream);
    screenStreams.value = nextStreams;

    const item: ScreenElement = {
      id,
      kind: 'screen',
      worldId: ROOT_WORLD_ID,
      label: track?.label || '',
      streamId: id,
      corners: rectToQuad(rect),
      quadMode: 'rect',
      naturalW,
      naturalH,
      crop: createDefaultCrop(),
      zIndex: nextZIndex(),
      visible: true,
      locked: false,
      passThrough: false,
    };
    elements.value = [...elements.value, item];
    selectElement(id);

    track?.addEventListener('ended', () => {
      removeElement(id);
    });
  } catch {
    // User cancelled capture dialog
  } finally {
    screenPickerOpen.value = false;
    await syncOverlayHitRegions();
  }
}

function stopAllScreenStreams() {
  for (const stream of screenStreams.value.values()) {
    stream.getTracks().forEach((t) => t.stop());
  }
  screenStreams.value = new Map();
}

function isBlockingUiAt(x: number, y: number): boolean {
  const topEl = document.elementFromPoint(x, y);
  if (!topEl) return false;
  return !!topEl.closest(
    '.ac-control-bar, .ac-dock, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-viewport-hud',
  );
}

function pointInPaddedRect(
  x: number,
  y: number,
  r: { x: number; y: number; w: number; h: number },
  pad: number,
): boolean {
  return (
    r.w > 0 &&
    r.h > 0 &&
    x >= r.x - pad &&
    x <= r.x + r.w + pad &&
    y >= r.y - pad &&
    y <= r.y + r.h + pad
  );
}

function evaluateLockedHoverAt(x: number, y: number) {
  if (
    settingsOpen.value ||
    screenPickerOpen.value ||
    unavailableReasonKey.value ||
    screenshotPromptOpen.value
  ) {
    clearHoverLocked();
    return;
  }

  // 1. Keep current hover toolbar pinned while cursor is inside its floating toolbar
  //    or traveling through the tapered bridge corridor between the element and its toolbar.
  //    Leaving in any other direction hides immediately (0ms).
  const cur = hoveredToolbarTarget.value;
  if (cur) {
    const usePrimaryTb = singleSelectedTarget.value?.id === cur.id;
    const tbRect = usePrimaryTb ? toolbarRect.value : hoverToolbarRect.value;
    if (pointInPaddedRect(x, y, tbRect, 6)) {
      return;
    }
    if (tbRect.w > 0 && tbRect.h > 0 && !isBlockingUiAt(x, y)) {
      const vp = worldQuadToViewport(cur.corners, effectiveViewportTransform.value);
      const elMinX = Math.min(vp[0].x, vp[1].x, vp[2].x, vp[3].x);
      const elMaxX = Math.max(vp[0].x, vp[1].x, vp[2].x, vp[3].x);
      const elMinY = Math.min(vp[0].y, vp[1].y, vp[2].y, vp[3].y);
      const elMaxY = Math.max(vp[0].y, vp[1].y, vp[2].y, vp[3].y);
      const tbAbove = tbRect.y + tbRect.h <= elMinY + 6;
      const tbBelow = tbRect.y >= elMaxY - 6;
      if (tbAbove && y >= tbRect.y + tbRect.h - 4 && y <= elMinY + 4) {
        const span = Math.max(1, elMinY - (tbRect.y + tbRect.h));
        const t = Math.max(0, Math.min(1, (elMinY - y) / span));
        const baseL = Math.max(elMinX, tbRect.x - 44);
        const baseR = Math.min(elMaxX, tbRect.x + tbRect.w + 44);
        const corrL = baseL + (tbRect.x - 6 - baseL) * t;
        const corrR = baseR + (tbRect.x + tbRect.w + 6 - baseR) * t;
        if (x >= corrL && x <= corrR) return;
      } else if (tbBelow && y >= elMaxY - 4 && y <= tbRect.y + 4) {
        const span = Math.max(1, tbRect.y - elMaxY);
        const t = Math.max(0, Math.min(1, (y - elMaxY) / span));
        const baseL = Math.max(elMinX, tbRect.x - 44);
        const baseR = Math.min(elMaxX, tbRect.x + tbRect.w + 44);
        const corrL = baseL + (tbRect.x - 6 - baseL) * t;
        const corrR = baseR + (tbRect.x + tbRect.w + 6 - baseR) * t;
        if (x >= corrL && x <= corrR) return;
      }
    }
  }

  // 2. If cursor is over an obstructing UI window (ControlBar, PenpaDock, HUD, modals), schedule hide
  if (isBlockingUiAt(x, y)) {
    scheduleHoverHide();
    return;
  }

  // 3. Geometric top-to-bottom hit test across ALL visible elements PLUS elements hidden via
  //    their floating toolbar (Layers-hidden elements are excluded and never sense hover).
  const modeElements = fullCanvasEnabled.value
    ? elements.value
    : simpleOverlayGrid.value
      ? [simpleOverlayGrid.value]
      : [];
  const hoverCandidates = modeElements.filter((el) => {
    if (el.visible) return true;
    const tid = fullCanvasEnabled.value ? resolveTargetId(el.id) : el.id;
    return toolbarHiddenTargetIds.value.has(tid);
  });
  const desc = [...hoverCandidates].sort((a, b) => b.zIndex - a.zIndex);
  let hitHoverable: WorldElement | null = null;
  for (const el of desc) {
    const vpQuad =
      el.visible && el.kind === 'grid' && el.locked && !isItemCropped(el.crop)
        ? (gridOuterQuads.value.get(el.id) ??
          worldQuadToViewport(el.corners, effectiveViewportTransform.value))
        : worldQuadToViewport(el.corners, effectiveViewportTransform.value);
    if (!isPointInQuad({ x, y }, vpQuad)) continue;

    if (!el.visible) {
      hitHoverable = el;
      break;
    }
    if (isElementPassThrough(el)) {
      hitHoverable = el;
      break;
    }
    // Visible non-pass-through element blocks everything beneath it
    if (el.locked) {
      hitHoverable = el;
    }
    break;
  }

  if (hitHoverable) {
    cancelHoverHideTimer();
    hoveredLockedId.value = fullCanvasEnabled.value ? resolveTargetId(hitHoverable.id) : hitHoverable.id;
  } else {
    scheduleHoverHide();
  }
}

function onWindowPointerMoveForHover(e: PointerEvent) {
  if (e.pointerType === 'touch') return;
  evaluateLockedHoverAt(e.clientX, e.clientY);
}

function onWindowPointerLeave() {
  scheduleHoverHide();
}

// --- Viewport Wheel Zoom & Middle-Mouse Pan (Canvas window mode only) ---
function isUiControlTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  return !!el.closest(
    '.ac-control-bar, .ac-dock, .ac-element-toolbar, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-viewport-hud',
  );
}

function canScrollAncestorConsumeWheel(
  target: EventTarget | null,
  boundary: EventTarget | null,
  deltaX: number,
  deltaY: number,
): boolean {
  let el: Element | null = target instanceof Element ? target : null;
  while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
    if (el instanceof HTMLElement) {
      const style = window.getComputedStyle(el);
      const canY =
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        el.scrollHeight > el.clientHeight + 1;
      if (canY && deltaY !== 0) {
        if (deltaY < 0 && el.scrollTop > 0) return true;
        if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
      }
      const canX =
        (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
        el.scrollWidth > el.clientWidth + 1;
      if (canX && deltaX !== 0) {
        if (deltaX < 0 && el.scrollLeft > 0) return true;
        if (deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

function onRootWheel(e: WheelEvent) {
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    return;
  }
  if (
    backdropMode.value !== 'canvas' ||
    settingsOpen.value ||
    !!imagePreview.value ||
    unavailableReasonKey.value ||
    isUiControlTarget(e.target)
  ) {
    if (!canScrollAncestorConsumeWheel(e.target, e.currentTarget, e.deltaX, e.deltaY)) {
      e.preventDefault();
    }
    return;
  }
  e.preventDefault();
  const deltaY = Math.max(-180, Math.min(180, e.deltaY));
  const factor = Math.exp(-deltaY * 0.0014);
  canvasViewport.value = zoomViewportAt(
    canvasViewport.value,
    canvasViewport.value.zoom * factor,
    { x: e.clientX, y: e.clientY },
  );
}

function onWindowScrollGuard() {
  if (window.scrollX !== 0 || window.scrollY !== 0) {
    window.scrollTo(0, 0);
  }
}

let middlePanSession: {
  pointerId: number;
  captureEl: Element | null;
  startClient: { x: number; y: number };
  baseTransform: WorldViewportTransform;
} | null = null;

function endMiddlePan() {
  if (!middlePanSession) return;
  tryReleasePointer(middlePanSession.captureEl, middlePanSession.pointerId);
  middlePanSession = null;
  endGlobalDrag();
}

function onRootPointerDown(e: PointerEvent) {
  if (backdropMode.value !== 'canvas') return;
  if (e.button !== 1) return;
  if (isUiControlTarget(e.target)) return;
  e.preventDefault();
  if (middlePanSession) endMiddlePan();
  const captureEl = tryCapturePointer(e.currentTarget as HTMLElement | null, e.pointerId);
  beginGlobalDrag();
  middlePanSession = {
    pointerId: e.pointerId,
    captureEl,
    startClient: { x: e.clientX, y: e.clientY },
    baseTransform: { ...canvasViewport.value },
  };
}

function onWindowMiddlePanMove(e: PointerEvent) {
  if (!middlePanSession || e.pointerId !== middlePanSession.pointerId) return;
  e.preventDefault();
  const dx = e.clientX - middlePanSession.startClient.x;
  const dy = e.clientY - middlePanSession.startClient.y;
  canvasViewport.value = panViewportBy(middlePanSession.baseTransform, dx, dy);
}

function onWindowMiddlePanUp(e: PointerEvent) {
  if (!middlePanSession || e.pointerId !== middlePanSession.pointerId) return;
  endMiddlePan();
}

// Forward keyboard shortcuts to active Penpa+ instance
function onWindowKey(type: 'keydown' | 'keyup', e: KeyboardEvent) {
  if (
    type === 'keydown' &&
    e.code === 'F12' &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.shiftKey &&
    !e.metaKey &&
    platform === 'tauri' &&
    isDebugBuild
  ) {
    if (!e.repeat) {
      void toggleOsDevtools();
    }
    e.preventDefault();
    e.stopPropagation();
    return;
  }

  if (type === 'keydown' && e.code === 'Escape') {
    if (imagePreview.value) {
      e.preventDefault();
      imagePreview.value = null;
      return;
    }
    if (unavailableReasonKey.value) {
      e.preventDefault();
      unavailableReasonKey.value = null;
      return;
    }
    if (cropDraft.value) {
      e.preventDefault();
      cancelCropDraft();
      return;
    }
  }

  if (settingsOpen.value || !!imagePreview.value || unavailableReasonKey.value) return;

  const activeTag = (document.activeElement?.tagName || '').toLowerCase();
  if (activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select') return;

  if (e.code === 'Space') {
    spacePanning.value = type === 'keydown' && backdropMode.value === 'canvas';
  }

  const unlockedSelected = selectedTargets.value.filter((t) => !t.locked);
  const canDeleteSel =
    unlockedSelected.length > 0 &&
    inspectTargetSet(unlockedSelected, fullCanvasEnabled.value).canDelete;
  if (
    type === 'keydown' &&
    canDeleteSel &&
    (e.code === 'Delete' || e.code === 'Backspace')
  ) {
    e.preventDefault();
    removeTargets(unlockedSelected.map((t) => t.id));
    return;
  }

  const b = activeBridge.value;
  if (b && b.isReady()) {
    b.dispatchKey(type, {
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      repeat: e.repeat,
    });
  } else if (multiMonitorActive.value) {
    const targetGridId = lastActiveGridId.value || gridElements.value[0]?.id;
    if (targetGridId) {
      void deliverPenpaInputToDock(`dock-${targetGridId}`, {
        type: 'key',
        eventType: type,
        key: e.key,
        code: e.code,
        keyCode: e.keyCode,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
        repeat: e.repeat,
      });
    }
  }
}

function onKeyDown(e: KeyboardEvent) {
  onWindowKey('keydown', e);
}
function onKeyUp(e: KeyboardEvent) {
  onWindowKey('keyup', e);
}
function handleWindowFocusLost() {
  spacePanning.value = false;
  focusedDockId.value = null;
  endMiddlePan();
  cancelCropDraft();
  if (selectedTargetIds.value.length > 0) {
    selectElement(null);
  }
  clearHoverLocked();
}

function onWindowBlur() {
  spacePanning.value = false;
  endMiddlePan();
  // Defer so clicking inside our own Penpa+ Dock iframe OR another PenpaAnywhere native window
  // (overlay-* / dock-*) does NOT falsely cancel selection, while leaving the app immediately deselects.
  window.setTimeout(async () => {
    if (document.hasFocus()) return;
    if (multiMonitorActive.value && (await isAnyAppWindowFocused())) return;
    handleWindowFocusLost();
  }, multiMonitorActive.value ? 60 : 0);
}
function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    handleWindowFocusLost();
    flushAllStateNow();
  }
}

let unlistenOverlayCursor: (() => void) | null = null;
let unlistenChildOverlayCursor: (() => void) | null = null;
let unlistenChildSafeArea: (() => void) | null = null;
let unlistenChildSurfaceDragEnded: (() => void) | null = null;
let unlistenAttachedWindowMoved: (() => void) | null = null;
let unlistenAttachedWindowClosed: (() => void) | null = null;
let unlistenGlobalDragCursor: (() => void) | null = null;
let unlistenCursorMonitor: (() => void) | null = null;
let unlistenWindowFocus: (() => void) | null = null;
let unlistenMonitorsChanged: (() => void) | null = null;
let unlistenWorldCommand: (() => void) | null = null;
let unlistenGridFrameReady: (() => void) | null = null;
let isDebugBuild = getInitialIsDebugBuild();
window.__PENPAANYWHERE_IS_DEBUG__ = isDebugBuild;

function onWindowContextMenu(e: MouseEvent) {
  if (!isDebugBuild) {
    e.preventDefault();
  }
}

// Unified click-outside deselection: clicking ANY surface outside the selected canvas element(s),
// their transform gizmo/toolbar, or the Layers table rows immediately cancels selection.
// Also unfocuses Penpa+ dock windows when clicking outside all docks.
function onGlobalPointerDownDeselect(e: PointerEvent) {
  const target = e.target instanceof Element ? e.target : null;
  if (focusedDockId.value && (!target || !target.closest('.ac-dock'))) {
    focusedDockId.value = null;
  }
  if (e.button === 1) return; // keep selection when middle-mouse panning
  if (selectedTargetIds.value.length === 0 && !cropDraft.value) return;
  if (!target) {
    selectElement(null);
    return;
  }
  if (
    target.closest(
      '.ac-gizmo-layer, .ac-canvas-item, .ac-crop-ghost, .ac-draw-hit-poly, .ac-layers-scroll, .ac-layers-add-row',
    )
  ) {
    return;
  }
  selectElement(null);
}

function captureAllVisibleGridsOverlayPng(): { active: boolean; dataUrl: string } {
  if (backdropMode.value !== 'overlay') {
    return { active: false, dataUrl: '' };
  }
  const visGrids = visibleElementsStable.value
    .filter((e): e is GridElement => e.kind === 'grid')
    .sort((a, b) => a.zIndex - b.zIndex);
  if (visGrids.length === 0) {
    return { active: false, dataUrl: '' };
  }
  if (visGrids.length === 1) {
    return {
      active: true,
      dataUrl: overlayRefs.get(visGrids[0].id)?.captureOverlayPng() ?? '',
    };
  }
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round((window.innerWidth || 1) * dpr));
  const h = Math.max(1, Math.round((window.innerHeight || 1) * dpr));
  const composite = document.createElement('canvas');
  composite.width = w;
  composite.height = h;
  const ctx = composite.getContext('2d');
  if (!ctx) {
    return {
      active: true,
      dataUrl: overlayRefs.get(visGrids[0].id)?.captureOverlayPng() ?? '',
    };
  }
  for (const g of visGrids) {
    const glCanvas = overlayRefs.get(g.id)?.renderFrameNow();
    if (glCanvas && glCanvas.width > 0 && glCanvas.height > 0) {
      ctx.drawImage(glCanvas, 0, 0, w, h);
    }
  }
  try {
    return { active: true, dataUrl: composite.toDataURL('image/png') };
  } catch {
    return { active: true, dataUrl: '' };
  }
}

onMounted(async () => {
  window.addEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  window.addEventListener('paste', onPaste);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('contextmenu', onWindowContextMenu);
  window.addEventListener('pointermove', onWindowPointerMoveForHover, { passive: true });
  window.addEventListener('pointermove', onWindowMiddlePanMove);
  window.addEventListener('pointerup', onWindowMiddlePanUp);
  window.addEventListener('pointercancel', onWindowMiddlePanUp);
  document.addEventListener('mouseleave', onWindowPointerLeave);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('scroll', onWindowScrollGuard, { passive: true });
  window.addEventListener('pagehide', flushAllStateNow);
  window.addEventListener('beforeunload', flushAllStateNow);
  window.addEventListener('penpaanywhere-md3-updated', syncAllPenpaThemeAndCss);
  document.addEventListener('visibilitychange', onVisibilityChange);

  void hydratePersistedImages();

  window.__PENPAANYWHERE_ON_ANDROID_IMAGE__ = (dataUrl: string) => {
    void addImageDataUrl(dataUrl);
  };
  window.__PENPAANYWHERE_ON_CLICK_THROUGH__ = (enabled: boolean) => {
    const gridIdSet = new Set(gridElements.value.map((g) => g.id));
    elements.value = elements.value.map((el) =>
      gridIdSet.has(el.id)
        ? ({ ...el, locked: true, passThrough: enabled } as WorldElement)
        : el,
    );
    const elIdSet = new Set(elements.value.map((e) => e.id));
    groups.value = groups.value.map((g) => {
      const leaves = getDescendantLeafIds(g.id, groups.value, elIdSet);
      return leaves.some((lid) => gridIdSet.has(lid))
        ? { ...g, locked: true, passThrough: enabled }
        : g;
    });
  };
  window.__PENPAANYWHERE_FLUSH_STORAGE__ = flushAllStateNow;
  window.__PENPAANYWHERE_CAPTURE_OVERLAY__ = captureAllVisibleGridsOverlayPng;
  window.__PENPAANYWHERE_ON_SCREENSHOT_PROMPT__ = (fileName: string) => {
    screenshotPromptFile.value = fileName || '';
    screenshotPromptOpen.value = true;
  };
  window.__PENPAANYWHERE_ON_SCREENSHOT_STATUS__ = (status: AndroidScreenshotCompositeStatus) => {
    androidScreenshotStatus.value = status;
  };
  window.__PENPAANYWHERE_ON_UNAVAILABLE__ = (key: string) => {
    if (key === 'penpaCloneUnsupported') {
      handleUnavailableClick(key);
    }
  };
  window.__PENPAANYWHERE_OPEN_EXTERNAL__ = (url: string) => {
    void openExternalLink(url);
  };
  window.__PENPAANYWHERE_DOWNLOAD__ = (filename: string, mimeType: string, base64Data: string) => {
    void handleHostDownload(filename, mimeType, base64Data);
  };
  window.__PENPAANYWHERE_PREVIEW_IMAGE__ = (dataUrl: string, filename: string, mimeType: string) => {
    if (!dataUrl) return;
    imagePreview.value = {
      dataUrl,
      filename: filename || 'penpa-image.png',
      mimeType: mimeType || 'image/png',
    };
  };
  window.__PENPAANYWHERE_TOGGLE_DEVTOOLS__ = (shouldToggle = true) => {
    if (platform !== 'tauri' || !isDebugBuild) return false;
    if (shouldToggle) {
      void toggleOsDevtools();
    }
    return true;
  };
  window.__PENPAANYWHERE_ON_IFRAME_INTERACT__ = (gridId?: string) => {
    const targetGridId =
      gridId && gridElements.value.some((g) => g.id === gridId)
        ? gridId
        : (gridElements.value[0]?.id ?? PRIMARY_GRID_ID);
    raiseDock(targetGridId, true);
    if (selectedTargetIds.value.length > 0 || cropDraft.value) {
      selectElement(null);
    }
  };
  window.__PENPAANYWHERE_CLONE_GRID__ = (sourceGridId: string, penpaParam: string) => {
    if (!fullCanvasEnabled.value) {
      // Simple Overlay mode keeps strictly 1 grid: guide user to enable Full Canvas in Settings
      openSettings('overlayFullCanvas');
      return;
    }
    addPenpaGrid({ cloneFromId: sourceGridId, initialPenpaParam: penpaParam });
  };

  if (platform === 'tauri') {
    const addKeyedSub = <T extends (...args: never[]) => void>(
      map: Map<string, Set<T>>,
      key: string,
      fn: T,
    ) => {
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(fn);
      return () => {
        set?.delete(fn);
        if (set && set.size === 0) map.delete(key);
      };
    };

    window.__PENPA_SHARED_HOST__ = {
      async invokeCommand<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        const { invoke } = await import('@tauri-apps/api/core');
        return invoke<T>(cmd, args);
      },
      isDebugBuild() {
        return isDebugBuild;
      },
      getMd3Tokens() {
        return getCurrentMd3Tokens();
      },
      getMonitors() {
        return osMonitors.value;
      },
      subscribeMonitors(fn) {
        sharedMonitorSubscribers.add(fn);
        return () => {
          sharedMonitorSubscribers.delete(fn);
        };
      },
      getLatestWorldState() {
        return latestWorldStateSnapshot ?? (multiMonitorActive.value ? buildWorldStateSnapshot() : null);
      },
      subscribeWorldState(fn) {
        sharedWorldStateSubscribers.add(fn);
        return () => {
          sharedWorldStateSubscribers.delete(fn);
        };
      },
      subscribeWorldGeometryDelta(fn) {
        sharedWorldDeltaSubscribers.add(fn);
        return () => {
          sharedWorldDeltaSubscribers.delete(fn);
        };
      },
      subscribeThemeTokens(fn) {
        sharedThemeTokenSubscribers.add(fn);
        return () => {
          sharedThemeTokenSubscribers.delete(fn);
        };
      },
      subscribeCursorPos(windowLabel, fn) {
        return addKeyedSub(sharedCursorSubscribers, windowLabel, fn);
      },
      subscribeSafeArea(windowLabel, fn) {
        return addKeyedSub(sharedSafeAreaSubscribers, windowLabel, fn);
      },
      subscribeSurfaceDragEnded(windowLabel, fn) {
        return addKeyedSub(sharedSurfaceDragEndedSubscribers, windowLabel, fn);
      },
      subscribePenpaInput(windowLabel, fn) {
        return addKeyedSub(sharedPenpaInputSubscribers, windowLabel, fn);
      },
      dispatchWorldCommand(cmd) {
        handleWorldCommand(cmd);
      },
      registerDockBridge(gridId: string, bridge: PenpaIframeBridge) {
        setGridBridge(gridId, bridge);
      },
      unregisterDockBridge(gridId: string) {
        if (gridBridges.value.has(gridId)) {
          const next = new Map(gridBridges.value);
          next.delete(gridId);
          gridBridges.value = next;
          notifySharedBridgeSubscribers();
        }
      },
      getDockBridge(gridId: string) {
        return gridBridges.value.get(gridId) ?? null;
      },
      getAllDockBridges() {
        return gridBridges.value;
      },
      subscribeDockBridges(fn: () => void) {
        sharedBridgeSubscribers.add(fn);
        return () => {
          sharedBridgeSubscribers.delete(fn);
        };
      },
      getAllScreenStreams() {
        return screenStreams.value;
      },
      subscribeScreenStreams(fn: () => void) {
        sharedScreenStreamSubscribers.add(fn);
        return () => {
          sharedScreenStreamSubscribers.delete(fn);
        };
      },
      getBarPosition(monitorId?: string) {
        return getBarPositionForMonitor(monitorId);
      },
      setBarPosition(st: SharedBarPositionState, monitorId?: string) {
        saveBarPositionForMonitor(st, monitorId);
      },
      getThemeAndLocale(): SharedThemeLocaleState {
        return {
          themeMode: themeMode.value,
          dynamicColorEnabled: dynamicColorEnabled.value,
          customHue: customHue.value,
          locale: currentLocale.value,
        };
      },
      syncThemeAndLocaleFromChild(st: Partial<SharedThemeLocaleState>) {
        if (st.themeMode && st.themeMode !== themeMode.value) setThemeMode(st.themeMode);
        if (
          typeof st.dynamicColorEnabled === 'boolean' &&
          st.dynamicColorEnabled !== dynamicColorEnabled.value
        ) {
          setDynamicColorEnabled(st.dynamicColorEnabled);
        }
        if (typeof st.customHue === 'number' && st.customHue !== customHue.value) {
          setCustomHue(st.customHue);
        }
        if (st.locale && st.locale !== currentLocale.value) {
          setLocale(st.locale);
        }
      },
    } satisfies SharedMultiMonitorHost;
  }

  isDebugBuild = await getIsDebugBuild();
  window.__PENPAANYWHERE_IS_DEBUG__ = isDebugBuild;

  if (platform === 'tauri') {
    try {
      const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const curWin = getCurrentWebviewWindow();
      unlistenOverlayCursor = await curWin.listen<[number, number]>('overlay-cursor-pos', (ev) => {
        if (backdropMode.value === 'overlay' && Array.isArray(ev.payload)) {
          evaluateLockedHoverAt(ev.payload[0], ev.payload[1]);
        }
      });
      unlistenChildOverlayCursor = await curWin.listen<[string, number, number]>(
        'overlay-cursor-pos-for',
        (ev) => {
          if (!Array.isArray(ev.payload)) return;
          const [lbl, x, y] = ev.payload;
          const subs = sharedCursorSubscribers.get(lbl);
          if (!subs) return;
          for (const fn of subs) {
            try {
              fn(x, y);
            } catch {
              // ignore detached child window
            }
          }
        },
      );
      unlistenChildSafeArea = await curWin.listen<[string, SafeAreaInsets]>(
        'safe-area-insets-for',
        (ev) => {
          if (!Array.isArray(ev.payload)) return;
          const [lbl, insets] = ev.payload;
          const subs = sharedSafeAreaSubscribers.get(lbl);
          if (!subs) return;
          for (const fn of subs) {
            try {
              fn(insets);
            } catch {
              // ignore detached child window
            }
          }
        },
      );
      unlistenChildSurfaceDragEnded = await curWin.listen<string>(
        'surface-drag-ended-for',
        (ev) => {
          if (typeof ev.payload !== 'string') return;
          const subs = sharedSurfaceDragEndedSubscribers.get(ev.payload);
          if (!subs) return;
          for (const fn of subs) {
            try {
              fn();
            } catch {
              // ignore detached child window
            }
          }
        },
      );
      unlistenAttachedWindowMoved = await curWin.listen<AttachedWindowMoveDelta[]>(
        'attached-window-moved',
        (ev) => {
          if (Array.isArray(ev.payload)) {
            applyAttachedWindowMoves(ev.payload);
          }
        },
      );
      unlistenAttachedWindowClosed = await curWin.listen<string[]>(
        'attached-window-closed',
        (ev) => {
          if (!Array.isArray(ev.payload) || ev.payload.length === 0) return;
          let removedAny = false;
          const next = { ...attachedTargets.value };
          for (const tid of ev.payload) {
            if (tid in next) {
              delete next[tid];
              removedAny = true;
            }
          }
          if (removedAny) {
            attachedTargets.value = next;
            showHostToast(messages.value.stage.attachWindowClosed);
          }
        },
      );
      unlistenGlobalDragCursor = await curWin.listen<[number, number]>(
        'overlay-global-cursor',
        (ev) => {
          if (
            !multiMonitorOverlayActive.value ||
            !activeMoveSnapshot ||
            !activeMoveLeafId ||
            !Array.isArray(ev.payload)
          ) {
            return;
          }
          const [gx, gy] = ev.payload;
          if (!activeMoveGlobalOriginPhys) {
            activeMoveGlobalOriginPhys = { x: gx, y: gy };
            return;
          }
          handleTranslateBy(
            activeMoveLeafId,
            gx - activeMoveGlobalOriginPhys.x,
            gy - activeMoveGlobalOriginPhys.y,
            'global-cursor',
          );
        },
      );
      unlistenCursorMonitor = await curWin.listen<string | null>(
        'cursor-monitor-changed',
        (ev) => {
          if (typeof ev.payload === 'string' && ev.payload) {
            activeCursorMonitorId.value = ev.payload;
          }
        },
      );
      unlistenMonitorsChanged = await curWin.listen<MonitorDescriptor[]>(
        'monitors-changed',
        (ev) => {
          if (Array.isArray(ev.payload)) {
            osMonitors.value = ev.payload;
          }
        },
      );
      unlistenWorldCommand = await curWin.listen<WorldCommand>('world-command', (ev) => {
        if (ev.payload) handleWorldCommand(ev.payload);
      });
      unlistenGridFrameReady = await curWin.listen<GridFrameMeta>('grid-frame-ready', (ev) => {
        if (ev.payload && multiMonitorActive.value) {
          void fetchRemoteGridFrame(ev.payload);
        }
      });
    } catch {
      // ignore if listener unavailable
    }
    if (multiMonitorEnabled.value) {
      osMonitors.value = await setOsMultiMonitorEnabled(true);
      reconcileLinkedSecondaryViewports();
      const metas = await getAllGridFrameMetas();
      for (const meta of metas) {
        void fetchRemoteGridFrame(meta);
      }
      await reconcileNativeDockSurfaces();
      scheduleWorldStateBroadcast();
    }
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      unlistenWindowFocus = await getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (!focused) {
          if (multiMonitorActive.value) {
            window.setTimeout(async () => {
              if (!(await isAnyAppWindowFocused())) {
                handleWindowFocusLost();
              }
            }, 60);
          } else {
            handleWindowFocusLost();
          }
        }
      });
    } catch {
      // ignore if window focus listener unavailable
    }
    syncOverlayHitRegions();
  }
  if (platform === 'android-overlay') {
    refreshAndroidScreenshotStatus();
    requestAnimationFrame(() => syncOverlayHitRegions());
  }
});

onBeforeUnmount(() => {
  flushAllStateNow();
  endMiddlePan();
  cancelHoverHideTimer();
  unlistenOverlayCursor?.();
  unlistenOverlayCursor = null;
  unlistenChildOverlayCursor?.();
  unlistenChildOverlayCursor = null;
  unlistenChildSafeArea?.();
  unlistenChildSafeArea = null;
  unlistenChildSurfaceDragEnded?.();
  unlistenChildSurfaceDragEnded = null;
  unlistenAttachedWindowMoved?.();
  unlistenAttachedWindowMoved = null;
  unlistenAttachedWindowClosed?.();
  unlistenAttachedWindowClosed = null;
  clearAllWindowAttachments();
  unlistenGlobalDragCursor?.();
  unlistenGlobalDragCursor = null;
  unlistenCursorMonitor?.();
  unlistenCursorMonitor = null;
  unlistenWindowFocus?.();
  unlistenWindowFocus = null;
  unlistenMonitorsChanged?.();
  unlistenMonitorsChanged = null;
  unlistenWorldCommand?.();
  unlistenWorldCommand = null;
  unlistenGridFrameReady?.();
  unlistenGridFrameReady = null;
  delete window.__PENPA_SHARED_HOST__;
  sharedBridgeSubscribers.clear();
  sharedScreenStreamSubscribers.clear();
  sharedMonitorSubscribers.clear();
  sharedWorldStateSubscribers.clear();
  sharedWorldDeltaSubscribers.clear();
  sharedThemeTokenSubscribers.clear();
  sharedCursorSubscribers.clear();
  sharedSafeAreaSubscribers.clear();
  sharedSurfaceDragEndedSubscribers.clear();
  sharedPenpaInputSubscribers.clear();
  openedViewportWindows.clear();
  openedDockWindows.clear();
  delete window.__PENPAANYWHERE_TOGGLE_DEVTOOLS__;
  delete window.__PENPAANYWHERE_ON_IFRAME_INTERACT__;
  delete window.__PENPAANYWHERE_CLONE_GRID__;
  delete window.__PENPAANYWHERE_OPEN_EXTERNAL__;
  delete window.__PENPAANYWHERE_DOWNLOAD__;
  delete window.__PENPAANYWHERE_PREVIEW_IMAGE__;
  if (toastTimer) {
    window.clearTimeout(toastTimer);
    toastTimer = 0;
  }
  window.removeEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  window.removeEventListener('paste', onPaste);
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('contextmenu', onWindowContextMenu);
  window.removeEventListener('pointermove', onWindowPointerMoveForHover);
  window.removeEventListener('pointermove', onWindowMiddlePanMove);
  window.removeEventListener('pointerup', onWindowMiddlePanUp);
  window.removeEventListener('pointercancel', onWindowMiddlePanUp);
  document.removeEventListener('mouseleave', onWindowPointerLeave);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('scroll', onWindowScrollGuard);
  window.removeEventListener('pagehide', flushAllStateNow);
  window.removeEventListener('beforeunload', flushAllStateNow);
  window.removeEventListener('penpaanywhere-md3-updated', syncAllPenpaThemeAndCss);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopAllScreenStreams();
  for (const el of elements.value) {
    if (el.kind === 'image' && el.src.startsWith('blob:')) {
      URL.revokeObjectURL(el.src);
    }
  }
});
</script>

<template>
  <main
    class="ac-root"
    @drop="onDrop"
    @dragover="onDragOver"
    @wheel="onRootWheel"
    @pointerdown="onRootPointerDown"
  >
    <!-- Hidden multi-file picker -->
    <input
      ref="fileInputEl"
      type="file"
      accept="image/*"
      multiple
      style="display: none"
      @change="onFileSelected"
    />

    <!-- Canvas Window Backdrop (checkerboard + symmetric origin crosshair + zoom HUD; omitted in transparent Overlay mode) -->
    <CanvasStage
      v-if="backdropMode === 'canvas'"
      v-model:viewport-transform="canvasViewport"
      :selected-id="selectedElementId"
      :button-display-mode="buttonDisplayMode"
      @select="(id) => selectElement(id, false)"
    />

    <!-- Unified World Elements rendered as direct siblings in stable DOM order (true shared zIndex via CSS!) -->
    <template v-for="el in visibleElementsOnMainViewport" :key="el.id">
      <PerspectiveOverlay
        v-if="el.kind === 'grid'"
        :ref="(inst) => setOverlayRef(el.id, inst as InstanceType<typeof PerspectiveOverlay> | null)"
        :element="el"
        :bridge="gridBridges.get(el.id) ?? null"
        :remote-frame="gridBridges.has(el.id) ? null : (multiMonitorActive ? (remoteGridFrames.get(el.id) ?? null) : null)"
        :remote-bounds="multiMonitorActive ? (gridBoundsMap.get(el.id) ?? null) : null"
        :has-dom-backdrop="hasDomBackdrop"
        :viewport-transform="effectiveViewportTransform"
        :world-bounded-to-viewport="backdropMode === 'overlay' && !multiMonitorOverlayActive"
        :selected="isElementVisuallySelected(el.id)"
        :multi-selected="selectedTargetIds.length >= 2 && isElementVisuallySelected(el.id)"
        :grouped="fullCanvasEnabled && !!getGroupForElement(el.id)"
        :crop-draft="cropDraft?.elementId === el.id ? cropDraft : null"
        :space-panning="backdropMode === 'canvas' && spacePanning"
        @select="selectElement"
        @focus-multi-member="focusMultiMember"
        @draw-interact="onGridDrawInteract"
        @remote-pointer="handleRemoteGridPointer"
        @move-start="handleMoveStart"
        @translate-by="handleTranslateBy"
        @move-end="handleMoveEnd"
        @update-corners="updateElementCorners"
        @update-crop-draft="updateCropDraft"
        @toggle-crop="(id) => { if (fullCanvasEnabled && getGroupForElement(id)) return; cropDraft?.elementId === id ? cancelCropDraft() : startCropMode(id); }"
        @quad-geometry-change="(q) => setGridOuterQuad(el.id, q)"
        @bounds-change="(b) => setGridBounds(el.id, b)"
      />
      <MediaElementView
        v-else
        :element="el"
        :stream="el.kind === 'screen' ? (screenStreams.get(el.streamId) ?? null) : null"
        :viewport-transform="effectiveViewportTransform"
        :world-bounded-to-viewport="backdropMode === 'overlay' && !multiMonitorOverlayActive"
        :selected="isElementVisuallySelected(el.id)"
        :multi-selected="selectedTargetIds.length >= 2 && isElementVisuallySelected(el.id)"
        :grouped="fullCanvasEnabled && !!getGroupForElement(el.id)"
        :crop-draft="cropDraft?.elementId === el.id ? cropDraft : null"
        :space-panning="backdropMode === 'canvas' && spacePanning"
        @select="selectElement"
        @focus-multi-member="focusMultiMember"
        @move-start="handleMoveStart"
        @translate-by="handleTranslateBy"
        @move-end="handleMoveEnd"
        @update-corners="updateElementCorners"
        @update-crop-draft="updateCropDraft"
        @update-natural-size="handleMediaNaturalSizeChange"
        @toggle-crop="(id) => { if (fullCanvasEnabled && getGroupForElement(id)) return; cropDraft?.elementId === id ? cancelCropDraft() : startCropMode(id); }"
      />
    </template>

    <!-- Unified Transform / Crop / Lock / Group Gizmo + Floating Context Toolbar for ALL World Elements & Groups -->
    <TransformGizmo
      :selected-targets="selectedTargetsOnMainViewport"
      :show-selection-toolbar="showSelectionToolbarOnMainViewport"
      :can-attach-window="canAttachWindow"
      :attached-targets="attachedTargets"
      :crop-draft="cropDraft"
      :hovered-target="hoveredToolbarTarget"
      :linked-highlight-quad="linkedHighlightGridQuad"
      :viewport-transform="effectiveViewportTransform"
      :world-bounded-to-viewport="backdropMode === 'overlay' && !multiMonitorOverlayActive"
      :show-layer-order-actions="fullCanvasEnabled"
      :allow-delete="fullCanvasEnabled"
      :button-display-mode="buttonDisplayMode"
      :grid-bounds="selectedElement?.kind === 'grid' ? gridBoundsMap.get(selectedElement.id) : undefined"
      @resize-start="handleResizeStart"
      @resize-end="handleResizeEnd"
      @update-element="updateTarget"
      @update-quad-mode="updateElementQuadMode"
      @reset-size="resetElementSize"
      @start-crop="startCropMode"
      @update-crop-draft="updateCropDraft"
      @commit-crop="commitCropDraft"
      @cancel-crop="cancelCropDraft"
      @group-selected="groupSelectedTargets"
      @ungroup-target="ungroupTarget"
      @toggle-visible="(ids) => toggleTargetsVisible(ids, 'toolbar')"
      @toggle-passthrough="toggleElementPassThrough"
      @toggle-dock="toggleTargetsDock"
      @toggle-attach="toggleAttachTargets"
      @bring-front="bringTargetsFront"
      @send-back="sendTargetsBack"
      @remove-element="removeTargets"
      @lock-element="lockTargets"
      @unlock-element="handleUnlockElement"
      @toolbar-bounds-change="(r) => (toolbarRect = r)"
      @hover-toolbar-bounds-change="(r) => (hoverToolbarRect = r)"
    />

    <!-- Independent Penpa+ Tool Windows (inline when single-window / Web / Android; native OS windows when Multi-Monitor ON) -->
    <template v-if="!multiMonitorActive">
      <PenpaDockWindow
        v-for="(grid, gIdx) in gridElements"
        :key="`dock-${grid.id}`"
        :grid-id="grid.id"
        :visible="isDockEffectivelyVisible(grid)"
        :title="grid.label || messages.stage.gridDefaultLabel"
        :label="grid.label"
        :dock-z-index="getDockZIndex(grid.id)"
        :dock-index="gIdx"
        :initial-dock-state="gridDockStates[grid.id]"
        :is-focused-dock="focusedDockId === grid.id"
        :linked-highlight="visibleDockCount >= 2 && selectedGridIdSet.has(grid.id)"
        :backdrop-mode="backdropMode"
        :blend-mode="grid.blendMode"
        :board-opacity="grid.opacity"
        :enhance-opacity="grid.enhanceOpacity"
        :show-unavailable-options="showUnavailableOptions"
        :global-scale="globalScale"
        :penpa-scale="penpaScale"
        :blur-opacity="penpaBlurOpacity"
        @activate="raiseDock(grid.id, true)"
        @rename="(label) => renameTarget(grid.id, label)"
        @dock-state-change="(st) => handleDockStateChange(grid.id, st)"
        @update:visible="(v) => updateElement(grid.id, { dockVisible: v })"
        @update:blend-mode="(v) => updateElement(grid.id, { blendMode: v })"
        @update:board-opacity="(v) => updateElement(grid.id, { opacity: v })"
        @update:enhance-opacity="(v) => updateElement(grid.id, { enhanceOpacity: v })"
        @unavailable-click="handleUnavailableClick"
        @bridge-ready="(b) => setGridBridge(grid.id, b)"
        @bounds-change="(r) => setDockRect(grid.id, r)"
      />
    </template>

    <!-- Global MD3 Control Bar (follows active cursor monitor in multi-monitor Overlay mode) -->
    <ControlBar
      v-if="showControlBarOnMainViewport"
      v-model:layers-visible="layersVisible"
      v-model:always-on-top="alwaysOnTop"
      :backdrop-mode="backdropMode"
      :platform="platform"
      :can-switch-overlay="canSwitchOverlay"
      :can-screen-capture="canScreenCapture"
      :can-pin-window="platform === 'tauri'"
      :full-canvas-enabled="fullCanvasEnabled"
      :elements="activeLayerTargets"
      :selected-ids="selectedTargetIds"
      :button-display-mode="buttonDisplayMode"
      :global-scale="globalScale"
      :show-unavailable-options="showUnavailableOptions"
      :initial-bar-override="sharedBarPosition"
      @update:backdrop-mode="handleBackdropModeUpdate"
      @unavailable-click="handleUnavailableClick"
      @add-grid="() => addPenpaGrid()"
      @add-image="triggerImagePicker"
      @add-screen="addScreenProjection"
      @select-element="selectElement"
      @toggle-visible="(id) => toggleTargetsVisible([id], 'layers')"
      @toggle-lock="toggleElementLock"
      @toggle-passthrough="toggleElementPassThrough"
      @toggle-dock="toggleGridDock"
      @move-up="(id) => moveElementLayerOrder(id, 'up')"
      @move-down="(id) => moveElementLayerOrder(id, 'down')"
      @remove-element="removeElement"
      @rename-element="renameTarget"
      @open-settings="openSettings()"
      @close-overlay="handleCloseOverlay"
      @bar-state-change="(st) => saveBarPositionForMonitor(st, mainMonitor?.id)"
      @bounds-change="(r) => (barRect = r)"
    />

    <!-- Settings Modal (rendered on whichever monitor triggered it) -->
    <SettingsDialog
      :open="settingsOpen && isModalOnMainViewport"
      v-model:custom-css-enabled="customCssEnabled"
      v-model:custom-css="customCss"
      v-model:button-display-mode="buttonDisplayMode"
      v-model:global-scale="globalScale"
      v-model:penpa-scale="penpaScale"
      v-model:penpa-blur-opacity="penpaBlurOpacity"
      v-model:overlay-full-canvas="overlayFullCanvas"
      v-model:multi-monitor-enabled="multiMonitorEnabled"
      v-model:show-unavailable-options="showUnavailableOptions"
      :platform="platform"
      :highlight-key="highlightSettingKey"
      :highlight-tick="highlightSettingTick"
      :android-screenshot-status="androidScreenshotStatus"
      @update:open="(v) => (settingsOpen = v)"
      @unavailable-click="handleUnavailableClick"
      @toggle-android-screenshot-composite="handleToggleAndroidScreenshotComposite"
      @request-android-all-files="handleRequestAndroidAllFiles"
    />

    <!-- Unavailable Option Explanation Dialog -->
    <div
      v-if="unavailableDialogInfo && isModalOnMainViewport"
      class="ac-prompt-backdrop ac-unavailable-backdrop"
      @pointerdown.self="unavailableReasonKey = null"
    >
      <section
        class="ac-prompt-card"
        role="dialog"
        aria-modal="true"
        :aria-label="messages.unavailable.ariaLabel"
      >
        <div class="ac-prompt-title">{{ unavailableDialogInfo.title }}</div>
        <p class="ac-prompt-body">{{ unavailableDialogInfo.body }}</p>
        <div class="ac-prompt-actions">
          <button class="ac-btn active" @click="unavailableReasonKey = null">
            {{ messages.unavailable.ok }}
          </button>
        </div>
      </section>
    </div>

    <!-- In-App Exported Image Preview Dialog (non-Web saveimage_window) -->
    <div
      v-if="imagePreview"
      class="ac-prompt-backdrop ac-preview-backdrop"
      @pointerdown.self="imagePreview = null"
    >
      <section
        class="ac-prompt-card ac-preview-card"
        role="dialog"
        aria-modal="true"
        :aria-label="messages.imagePreview.ariaLabel"
      >
        <div class="ac-prompt-title">{{ messages.imagePreview.title }}</div>
        <div class="ac-preview-stage">
          <img :src="imagePreview.dataUrl" :alt="imagePreview.filename" class="ac-preview-img" />
        </div>
        <div class="ac-prompt-file">{{ imagePreview.filename }}</div>
        <div class="ac-prompt-actions">
          <button class="ac-btn" @click="imagePreview = null">
            {{ messages.imagePreview.close }}
          </button>
          <button class="ac-btn active" @click="handleSavePreviewImage">
            {{ messages.imagePreview.save }}
          </button>
        </div>
      </section>
    </div>

    <!-- Lightweight non-blocking host Toast (e.g. desktop Downloads feedback) -->
    <div v-if="toastMessage" class="ac-host-toast" role="status" aria-live="polite">
      {{ toastMessage }}
    </div>

    <!-- First-time Android Screenshot Auto-Composite Prompt -->
    <div
      v-if="screenshotPromptOpen"
      class="ac-prompt-backdrop"
      @pointerdown.self="handleRespondScreenshotPrompt('later')"
    >
      <section
        class="ac-prompt-card"
        role="dialog"
        aria-modal="true"
        :aria-label="messages.screenshotPrompt.ariaLabel"
      >
        <div class="ac-prompt-title">{{ messages.screenshotPrompt.title }}</div>
        <p class="ac-prompt-body">{{ messages.screenshotPrompt.body }}</p>
        <div v-if="screenshotPromptFile" class="ac-prompt-file">{{ screenshotPromptFile }}</div>
        <div class="ac-prompt-actions">
          <button class="ac-btn" @click="handleRespondScreenshotPrompt('dismiss')">
            {{ messages.screenshotPrompt.dismiss }}
          </button>
          <button class="ac-btn" @click="handleRespondScreenshotPrompt('later')">
            {{ messages.screenshotPrompt.later }}
          </button>
          <button class="ac-btn active" @click="handleRespondScreenshotPrompt('enable')">
            {{ messages.screenshotPrompt.enable }}
          </button>
        </div>
      </section>
    </div>
  </main>
</template>

<style scoped>
.ac-prompt-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(16px + var(--ac-safe-top, 0px)) calc(16px + var(--ac-safe-right, 0px))
    calc(16px + var(--ac-safe-bottom, 0px)) calc(16px + var(--ac-safe-left, 0px));
  background: color-mix(in srgb, var(--md-sys-color-scrim) 52%, transparent);
  pointer-events: auto;
}

.ac-unavailable-backdrop {
  z-index: 1250;
}

.ac-preview-backdrop {
  z-index: 1240;
}

.ac-preview-card {
  width: min(640px, 92vw);
  max-height: min(86vh, 720px);
}

.ac-preview-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  max-height: min(60vh, 520px);
  overflow: auto;
  overscroll-behavior: contain;
  padding: 10px;
  border-radius: 12px;
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
}

.ac-preview-img {
  display: block;
  max-width: 100%;
  max-height: min(56vh, 480px);
  object-fit: contain;
  border-radius: 6px;
}

/* Material Design 3 Snackbar (Inverse Surface + Extra-Small 4dp corners + Level 3 shadow) */
.ac-host-toast {
  position: fixed;
  left: 50%;
  bottom: calc(20px + var(--ac-safe-bottom, 0px));
  transform: translateX(-50%) scale(var(--ac-ui-scale, 1));
  transform-origin: bottom center;
  z-index: 1300;
  max-width: min(460px, calc(90vw / var(--ac-ui-scale, 1)));
  min-height: 40px;
  padding: 10px 16px;
  border-radius: 4px;
  display: inline-flex;
  align-items: center;
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.4;
  letter-spacing: 0.015em;
  box-shadow:
    0 4px 8px 3px color-mix(in srgb, var(--md-sys-color-shadow) 15%, transparent),
    0 1px 3px color-mix(in srgb, var(--md-sys-color-shadow) 30%, transparent);
  pointer-events: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ac-prompt-card {
  width: min(380px, calc((100vw - 32px) / var(--ac-ui-scale, 1)));
  transform: scale(var(--ac-ui-scale, 1));
  transform-origin: center center;
  padding: 16px 18px;
  border-radius: 20px;
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 18px 44px rgba(0, 0, 0, 0.56);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-prompt-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.ac-prompt-body {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-prompt-file {
  font-size: 11px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-low);
  border: 1px solid var(--md-sys-color-outline-variant);
  border-radius: 8px;
  padding: 5px 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ac-prompt-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
