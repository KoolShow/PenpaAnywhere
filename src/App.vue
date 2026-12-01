<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ControlBar from './components/ControlBar.vue';
import CanvasStage from './components/CanvasStage.vue';
import MediaElementView from './components/MediaElementView.vue';
import PerspectiveOverlay from './components/PerspectiveOverlay.vue';
import TransformGizmo from './components/TransformGizmo.vue';
import PenpaDockWindow from './components/PenpaDockWindow.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import HotkeyWindow from './components/HotkeyWindow.vue';
import GlobalScaleWindow from './components/GlobalScaleWindow.vue';
import UnavailableDialog from './components/UnavailableDialog.vue';
import NotificationHost from './components/NotificationHost.vue';
import TrayMenuPanel from './components/TrayMenuPanel.vue';
import LayersWindow from './components/LayersWindow.vue';
import {
  dismissNotification,
  installInteractionAnchorTracker,
  useHostNotification,
} from './core/notifications';
import { DEFAULT_PENPA_MD3_CSS } from './core/defaultPenpaCss';
import {
  customHue,
  dynamicColorEnabled,
  dynamicColorSupported,
  getCurrentMd3Tokens,
  setCustomHue,
  setDynamicColorEnabled,
  setThemeMode,
  themeMode,
} from './core/theme';
import { safeAreaInsets } from './core/safeArea';
import { currentLocale, formatMessage, getPenpaLangCode, messages, setLocale } from './core/i18n';
import { ROOT_WORLD_ID, type WorkspaceMode } from './core/world';
import type { UnavailableReasonKey } from './core/unavailable';
import {
  cloneQuad,
  inspectTargetSet,
  toCanvasImageMeta,
  type ImageElement,
  type SelectableTarget,
  type WorldElement,
} from './core/canvasItems';
import { awaitPendingMediaDbWrites } from './core/canvasMediaDb';
import { extractImportableUrlFromDeepLink } from './core/deepLink';
import { invokeTauri } from './core/sharedHost';
import {
  DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY,
  matchesHotkey,
  sanitizeHotkeyBinding,
  type HotkeyBinding,
} from './core/hotkey';
import type { PenpaIframeBridge } from './core/penpaBridge';
import {
  closeOverlayApp,
  detectPlatform,
  getInitialIsDebugBuild,
  getIsDebugBuild,
  notifyAndroidFlushComplete,
  openExternalLink,
  saveDownloadedFile,
  setOsAlwaysOnTop,
  setOsClickThrough,
  setOsFullscreenOverlay,
  setOsTrayVisible,
  supportsNativeTransparentOverlay,
  supportsOverlaySwitch,
  supportsScreenCapture,
  switchAndroidToImageActivity,
  switchAndroidToOverlayService,
  toggleOsDevtools,
} from './core/platform';
import {
  DEFAULT_ELEMENT_TOOLBAR_ORDER,
  STORAGE_ERROR_EVENT,
  consumePendingStorageError,
  flushPersistedStateNow,
  loadPersistedState,
  patchPersistedState,
  type ButtonDisplayMode,
  type ControlSurfaceMode,
  type ElementToolbarItemId,
  type PersistedGridElement,
  type PersistedHotkeyWindowState,
  type StorageErrorKind,
} from './core/storage';
import { trapModalTabKey, useModalFocus } from './core/modalFocus';
import { useCanvasScene, type DockRefHandle } from './composables/useCanvasScene';
import { useViewportNavigation } from './composables/useViewportNavigation';
import { useMediaImport } from './composables/useMediaImport';
import { useOverlaySync } from './composables/useOverlaySync';
import { useMultiMonitorHost } from './composables/useMultiMonitorHost';
import { useWindowAttachment } from './composables/useWindowAttachment';
import { useViewportProjection } from './composables/useViewportProjection';
import type { WorldCommand, WorldStateSnapshot } from './core/worldSync';

const platform = detectPlatform();
const canNativeOverlay = supportsNativeTransparentOverlay(platform);
const canSwitchOverlay = supportsOverlaySwitch(platform);
const canScreenCapture = supportsScreenCapture();
const savedState = loadPersistedState();

const backdropMode = ref<WorkspaceMode>(canNativeOverlay ? 'overlay' : 'canvas');
const overlayFullCanvas = ref(savedState.overlayFullCanvas ?? false);
const fullCanvasEnabled = computed(
  () => backdropMode.value === 'canvas' || overlayFullCanvas.value,
);
const hasDomBackdrop = computed(() => fullCanvasEnabled.value);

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

watch(
  globalScale,
  (s) => {
    const clamped = Math.max(0.7, Math.min(1.5, Number.isFinite(s) ? s : 1));
    document.documentElement.style.setProperty('--ac-ui-scale', String(clamped));
  },
  { immediate: true },
);

const alwaysOnTop = ref(true);
const layersVisible = ref(savedState.layersWindow?.open ?? false);
const elementToolbarOrder = ref<ElementToolbarItemId[]>(
  Array.isArray(savedState.elementToolbarOrder) && savedState.elementToolbarOrder.length > 0
    ? [...savedState.elementToolbarOrder]
    : [...DEFAULT_ELEMENT_TOOLBAR_ORDER],
);
const elementToolbarCollapsedItems = ref<ElementToolbarItemId[]>(
  Array.isArray(savedState.elementToolbarCollapsedItems)
    ? savedState.elementToolbarCollapsedItems.filter(
        (id): id is ElementToolbarItemId =>
          id !== 'more' && DEFAULT_ELEMENT_TOOLBAR_ORDER.includes(id),
      )
    : [],
);
const controlSurfaceMode = ref<ControlSurfaceMode>(
  savedState.controlSurfaceMode ??
    (platform === 'tauri' || platform === 'android-overlay' ? 'both' : 'bar-only'),
);
const trayMenuOpen = ref(false);
const trayAnchorPos = ref<{ x: number; y: number } | null>(null);
const layersWindowOpen = ref(false);
const layersWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const showControlBarBySetting = computed(
  () => backdropMode.value === 'canvas' || controlSurfaceMode.value !== 'tray-only',
);
const canShowFloatingLayersWindow = computed(
  () =>
    backdropMode.value === 'overlay' &&
    fullCanvasEnabled.value &&
    !showControlBarBySetting.value,
);
const showUnavailableOptions = ref(savedState.showUnavailableOptions ?? false);
const settingsOpen = ref(false);
const hotkeyWindowOpen = ref(false);
const hotkeyWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hotkeyWindowState = ref<PersistedHotkeyWindowState | undefined>(savedState.hotkeyWindow);
const scaleWindowOpen = ref(false);
const scaleWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const simpleOverlayResetHotkey = ref<HotkeyBinding | null>(
  savedState.simpleOverlayResetHotkey === null
    ? null
    : sanitizeHotkeyBinding(savedState.simpleOverlayResetHotkey) ?? {
        ...DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY,
      },
);

const unavailableReasonKey = ref<UnavailableReasonKey | null>(null);
const imagePreview = ref<{ dataUrl: string; filename: string; mimeType: string } | null>(null);
const previewCardEl = ref<HTMLElement | null>(null);
const highlightSettingKey = ref<'overlayFullCanvas' | null>(null);
const highlightSettingTick = ref(0);

const barRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const toolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hoverToolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });

const customCssEnabled = ref(savedState.customCssEnabled ?? true);
const customCss = ref(
  typeof savedState.customCss === 'string' ? savedState.customCss : DEFAULT_PENPA_MD3_CSS,
);

const { activeNotification, showNotification } = useHostNotification();

function showHostToast(msg: string) {
  showNotification(msg);
}

function isBlockingUiAt(x: number, y: number): boolean {
  const topEl = document.elementFromPoint(x, y);
  if (!topEl) return false;
  return !!topEl.closest(
    '.ac-control-bar, .ac-dock, .ac-hotkey-window, .ac-scale-window, .ac-layers-window, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-viewport-hud',
  );
}

function openSettings(highlight: 'overlayFullCanvas' | null = null) {
  highlightSettingKey.value = highlight;
  if (highlight) {
    highlightSettingTick.value++;
  }
  settingsOpen.value = true;
}

const modalDialogOpen = ref(false);
const activeDraggingElementIds = ref<Set<string>>(new Set());

const viewportNav = useViewportNavigation({
  initialViewport: savedState.canvasViewport,
  backdropMode,
  isAnyModalOpen: modalDialogOpen,
});

let pendingSpawnMonitorId: string | null = null;
let getMultiMonitorTransform = () => null as ReturnType<typeof multiMonitor.mainViewportTransform.value extends infer T ? () => T : never>;
let getMultiMonitorSpawnViewport = (_monitorId?: string | null) =>
  null as { transform: ReturnType<typeof viewportNav.effectiveViewportTransform.value extends infer T ? () => T : never>; width: number; height: number } | null;
const effectiveViewportTransform = computed(
  () => getMultiMonitorTransform() ?? viewportNav.effectiveViewportTransform.value,
);

const scene = useCanvasScene({
  savedState,
  backdropMode,
  fullCanvasEnabled,
  effectiveViewportTransform,
  getSpawnViewport: () => getMultiMonitorSpawnViewport(pendingSpawnMonitorId),
  isBlockingUiAt,
  isAnyOverlayModalOpen: modalDialogOpen,
  barRect,
  toolbarRect,
  hoverToolbarRect,
  onQuotaExceeded: () => showHostToast(messages.value.storageToast.quotaExceeded),
  onImageLoadFailed: () => showHostToast(messages.value.storageToast.imageLoadFailed),
  onSyncThemeAndCssForBridge: syncPenpaThemeAndCssForBridge,
  onOpenSettingsOverlayFullCanvas: () => openSettings('overlayFullCanvas'),
  onCloseLayersDrawerInSimpleOverlay: () => {
    layersVisible.value = false;
  },
});

let syncOverlayHitRegionsFn: () => Promise<void> = async () => {};

const mediaImport = useMediaImport({
  fullCanvasEnabled,
  effectiveViewportTransform,
  getSpawnViewport: () => getMultiMonitorSpawnViewport(pendingSpawnMonitorId),
  elements: scene.elements,
  screenStreams: scene.screenStreams,
  nextZIndex: scene.nextZIndex,
  selectElement: scene.selectElement,
  updateElement: scene.updateElement,
  removeElement: scene.removeElement,
  syncOverlayHitRegions: () => syncOverlayHitRegionsFn(),
  onImageLoadFailed: () => showHostToast(messages.value.storageToast.imageLoadFailed),
  onImageSaveFailed: () => showHostToast(messages.value.storageToast.imageSaveFailed),
  onDropRequiresFullCanvas: () => showHostToast(messages.value.storageToast.dropRequiresFullCanvas),
});

function getTargetById(targetId: string): SelectableTarget | null {
  return scene.activeLayerTargets.value.find((t) => t.id === targetId) ?? null;
}

function getMemberElementsForTarget(targetId: string): WorldElement[] {
  const grp = scene.groups.value.find((g) => g.id === targetId);
  if (grp) {
    return scene.elements.value.filter((el) => grp.memberIds.includes(el.id));
  }
  const el = scene.elements.value.find((e) => e.id === targetId);
  return el ? [el] : [];
}

function collectMovingElements(leafId: string): WorldElement[] {
  const out: WorldElement[] = [];
  const seen = new Set<string>();
  const addTarget = (t: SelectableTarget) => {
    if (t.locked) return;
    if (t.kind === 'group') {
      for (const m of t.members) {
        if (!m.locked && !seen.has(m.id)) {
          seen.add(m.id);
          out.push(m);
        }
      }
    } else if (!seen.has(t.id)) {
      seen.add(t.id);
      out.push(t);
    }
  };
  if (scene.selectedTargetIds.value.length >= 2 && scene.isElementVisuallySelected(leafId)) {
    for (const target of scene.selectedTargets.value) {
      addTarget(target);
    }
  } else {
    const target =
      scene.activeLayerTargets.value.find(
        (t) => t.id === leafId || (t.kind === 'group' && t.members.some((m) => m.id === leafId)),
      ) ?? null;
    if (target) addTarget(target);
  }
  return out;
}

function handleUnifiedMoveStart(leafId: string) {
  const moving = collectMovingElements(leafId);
  activeDraggingElementIds.value = new Set(moving.map((m) => m.id));
  if (multiMonitor.multiMonitorOverlayActive.value) {
    multiMonitor.startCrossMonitorMove(moving);
    multiMonitor.scheduleWorldStateBroadcast();
  } else {
    scene.handleMoveStart(leafId);
  }
}

function handleUnifiedTranslateBy(leafId: string, dxWorld: number, dyWorld: number) {
  if (multiMonitor.multiMonitorOverlayActive.value) {
    // Driven authoritatively by OS desktop cursor (`overlay-global-cursor`) across monitors & DPIs.
    return;
  }
  scene.handleTranslateBy(leafId, dxWorld, dyWorld);
}

function handleUnifiedMoveEnd() {
  activeDraggingElementIds.value = new Set();
  if (multiMonitor.multiMonitorOverlayActive.value) {
    multiMonitor.endCrossMonitorMove();
  } else {
    scene.handleMoveEnd();
  }
}

let snapshotVersion = 0;

function buildWorldStateSnapshot(): WorldStateSnapshot {
  snapshotVersion += 1;
  const gridBoundsById: WorldStateSnapshot['gridBoundsById'] = {};
  for (const [gid, bounds] of scene.gridBoundsMap.value.entries()) {
    gridBoundsById[gid] = bounds;
  }
  return {
    version: snapshotVersion,
    coordMode: multiMonitor.elementsInDesktopCoords.value ? 'desktop' : 'dip',
    monitors: multiMonitor.osMonitors.value,
    mainMonitorId: multiMonitor.mainMonitor.value?.id ?? null,
    activeControlBarMonitorId: multiMonitor.activeControlBarMonitorId.value,
    modalMonitorId: multiMonitor.modalMonitorId.value,
    multiMonitorEnabled: multiMonitor.multiMonitorEnabled.value,
    workspaceMode: backdropMode.value,
    overlayFullCanvas: overlayFullCanvas.value,
    alwaysOnTop: alwaysOnTop.value,
    elements: scene.elements.value.map((el) => ({
      ...el,
      corners: cloneQuad(el.corners),
    })),
    groups: scene.groups.value.map((g) => ({ ...g, memberIds: [...g.memberIds] })),
    selectedTargetIds: [...scene.selectedTargetIds.value],
    focusedDockId: scene.focusedDockId.value,
    cropDraft: scene.cropDraft.value
      ? {
          elementId: scene.cropDraft.value.elementId,
          fullRect: { ...scene.cropDraft.value.fullRect },
          crop: { ...scene.cropDraft.value.crop },
          croppedRect: { ...scene.cropDraft.value.croppedRect },
        }
      : null,
    hoveredLockedId: scene.hoveredLockedId.value,
    toolbarHiddenTargetIds: Array.from(scene.toolbarHiddenTargetIds.value),
    activeDraggingElementIds: Array.from(activeDraggingElementIds.value),
    layersVisible: layersVisible.value,
    globalScale: globalScale.value,
    penpaScale: penpaScale.value,
    penpaBlurOpacity: penpaBlurOpacity.value,
    customCssEnabled: customCssEnabled.value,
    customCss: customCss.value,
    showUnavailableOptions: showUnavailableOptions.value,
    buttonDisplayMode: buttonDisplayMode.value,
    elementToolbarOrder: [...elementToolbarOrder.value],
    elementToolbarCollapsedItems: [...elementToolbarCollapsedItems.value],
    controlSurfaceMode: controlSurfaceMode.value,
    locale: currentLocale.value,
    themeMode: themeMode.value,
    dynamicColor: dynamicColorEnabled.value,
    dynamicColorSupported: dynamicColorSupported.value,
    customHue: customHue.value,
    settingsOpen: settingsOpen.value,
    scaleWindowOpen: scaleWindowOpen.value,
    hotkeyWindowOpen: hotkeyWindowOpen.value,
    hotkeyWindowState: hotkeyWindowState.value,
    simpleOverlayResetHotkey: simpleOverlayResetHotkey.value,
    highlightSettingKey: highlightSettingKey.value,
    highlightSettingTick: highlightSettingTick.value,
    unavailableReasonKey: unavailableReasonKey.value,
    defaultBarState: loadPersistedState().bar ?? null,
    barByMonitor: multiMonitor.barPositionsByMonitor.value,
    gridDockStates: { ...scene.gridDockStates.value },
    gridBoundsById,
    linkedHighlightQuad: scene.linkedHighlightGridQuad.value
      ? cloneQuad(scene.linkedHighlightGridQuad.value)
      : null,
    attachedTargets: windowAttach.attachedTargets.value,
    hiddenAttachedTargetIds: Array.from(windowAttach.hiddenAttachedTargetIds.value),
    hostToast: activeNotification.value ? { ...activeNotification.value } : null,
  };
}

function handleWorldCommand(cmd: WorldCommand) {
  switch (cmd.type) {
    case 'select-target':
      scene.selectElement(cmd.targetId, Boolean(cmd.additive));
      break;
    case 'focus-multi-member':
      scene.focusMultiMember(cmd.targetId);
      break;
    case 'clear-selection':
      scene.selectElement(null);
      break;
    case 'move-start':
      handleUnifiedMoveStart(cmd.leafId);
      break;
    case 'translate-by':
      handleUnifiedTranslateBy(cmd.leafId, cmd.dxWorld, cmd.dyWorld);
      return;
    case 'move-end':
      handleUnifiedMoveEnd();
      break;
    case 'resize-start':
      scene.handleResizeStart(cmd.targetId);
      break;
    case 'resize-end':
      scene.handleResizeEnd();
      overlaySync.scheduleSyncOverlayHitRegions();
      break;
    case 'update-corners':
      scene.updateTarget(cmd.targetId, { corners: cmd.corners });
      multiMonitor.emitGeometryDelta(scene.elements.value);
      return;
    case 'commit-corners':
      overlaySync.scheduleSyncOverlayHitRegions();
      break;
    case 'start-crop':
      scene.startCropMode(cmd.targetId);
      break;
    case 'update-crop-draft':
      scene.updateCropDraft(cmd.draft);
      break;
    case 'commit-crop':
      scene.commitCropDraft();
      break;
    case 'cancel-crop':
      scene.cancelCropDraft();
      break;
    case 'lock-targets':
      scene.lockTargets(cmd.targetIds);
      break;
    case 'unlock-targets':
      for (const id of cmd.targetIds) scene.handleUnlockElement(id);
      break;
    case 'toggle-visible':
      scene.toggleTargetsVisible(cmd.targetIds, cmd.source ?? 'toolbar');
      break;
    case 'toggle-passthrough':
      for (const id of cmd.targetIds) scene.toggleElementPassThrough(id);
      break;
    case 'set-quad-mode':
      scene.updateElementQuadMode(cmd.targetId, cmd.mode);
      break;
    case 'set-opacity':
      for (const id of cmd.targetIds) scene.updateElement(id, { opacity: cmd.opacity });
      break;
    case 'set-blend-mode':
      for (const id of cmd.targetIds) scene.updateElement(id, { blendMode: cmd.mode });
      break;
    case 'toggle-enhance-opacity':
      for (const id of cmd.targetIds) {
        const el = scene.elements.value.find((e) => e.id === id);
        if (el && el.kind === 'grid') {
          scene.updateElement(id, { enhanceOpacity: !el.enhanceOpacity });
        }
      }
      break;
    case 'toggle-dock':
      scene.toggleTargetsDock(cmd.targetIds);
      multiMonitor.reconcileNativeDockSurfaces();
      break;
    case 'dock-visible':
      scene.updateElement(cmd.gridId, { dockVisible: cmd.visible });
      multiMonitor.reconcileNativeDockSurfaces();
      break;
    case 'dock-focus':
      scene.raiseDock(cmd.gridId, true);
      multiMonitor.bringGridDockToFront(cmd.gridId);
      break;
    case 'dock-state-change':
      scene.handleDockStateChange(cmd.gridId, cmd.state);
      break;
    case 'set-grid-bounds':
      scene.setGridBounds(cmd.gridId, cmd.bounds);
      break;
    case 'rename-target':
      scene.renameTarget(cmd.targetId, cmd.label);
      multiMonitor.syncGridDockTitle(cmd.targetId, cmd.label);
      break;
    case 'move-up':
      scene.moveElementLayerOrder(cmd.targetId, 'up');
      break;
    case 'move-down':
      scene.moveElementLayerOrder(cmd.targetId, 'down');
      break;
    case 'bring-front':
      scene.bringTargetsFront(cmd.targetIds);
      break;
    case 'send-back':
      scene.sendTargetsBack(cmd.targetIds);
      break;
    case 'reorder-element':
      scene.reorderElementLayerOrder(cmd.id, cmd.targetDisplayIndex);
      break;
    case 'set-layers-visible':
      layersVisible.value = cmd.visible;
      break;
    case 'group-targets':
      windowAttach.detachTargetIds(cmd.targetIds);
      scene.groupSelectedTargets();
      break;
    case 'ungroup-target':
      windowAttach.detachTargetIds([cmd.groupId]);
      scene.ungroupTarget(cmd.groupId);
      break;
    case 'remove-targets':
      suppressDraftSavesForTargets(cmd.targetIds);
      windowAttach.detachTargetIds(cmd.targetIds);
      scene.removeTargets(cmd.targetIds);
      break;
    case 'reset-size':
      pendingSpawnMonitorId = cmd.monitorId ?? null;
      scene.resetTargetsSize(cmd.targetIds);
      pendingSpawnMonitorId = null;
      multiMonitor.recoverOffScreenElements();
      break;
    case 'add-grid':
      pendingSpawnMonitorId = cmd.monitorId ?? null;
      scene.addPenpaGrid();
      pendingSpawnMonitorId = null;
      multiMonitor.reconcileNativeDockSurfaces();
      break;
    case 'update-media-natural-size':
      mediaImport.handleMediaNaturalSizeChange(cmd.targetId, cmd.w, cmd.h);
      break;
    case 'set-workspace-mode':
      void handleBackdropModeUpdate(cmd.mode);
      break;
    case 'toggle-always-on-top':
      alwaysOnTop.value = !alwaysOnTop.value;
      break;
    case 'open-settings':
      if (cmd.monitorId) multiMonitor.modalMonitorId.value = cmd.monitorId;
      openSettings();
      break;
    case 'close-settings':
      settingsOpen.value = false;
      break;
    case 'open-global-scale':
      if (cmd.monitorId) multiMonitor.modalMonitorId.value = cmd.monitorId;
      settingsOpen.value = false;
      scaleWindowOpen.value = true;
      break;
    case 'close-global-scale':
      scaleWindowOpen.value = false;
      break;
    case 'open-hotkeys':
      if (cmd.monitorId) multiMonitor.modalMonitorId.value = cmd.monitorId;
      settingsOpen.value = false;
      hotkeyWindowOpen.value = true;
      break;
    case 'close-hotkeys':
      hotkeyWindowOpen.value = false;
      break;
    case 'set-reset-hotkey':
      simpleOverlayResetHotkey.value = cmd.binding;
      break;
    case 'set-hotkey-window-state':
      hotkeyWindowState.value = cmd.state;
      break;
    case 'reset-simple-overlay-workspace':
      scene.resetSimpleOverlayWorkspace();
      multiMonitor.recoverOffScreenElements();
      overlaySync.scheduleSyncOverlayHitRegions();
      break;
    case 'set-multi-monitor-enabled':
      void multiMonitor.toggleMultiMonitorEnabled(cmd.enabled);
      break;
    case 'set-overlay-full-canvas':
      overlayFullCanvas.value = cmd.enabled;
      break;
    case 'set-global-scale':
      globalScale.value = cmd.scale;
      break;
    case 'set-penpa-scale':
      penpaScale.value = cmd.scale;
      break;
    case 'set-penpa-blur-opacity':
      penpaBlurOpacity.value = cmd.opacity;
      break;
    case 'set-custom-css-enabled':
      customCssEnabled.value = cmd.enabled;
      break;
    case 'set-custom-css':
      customCss.value = cmd.css;
      break;
    case 'set-show-unavailable-options':
      showUnavailableOptions.value = cmd.enabled;
      break;
    case 'set-button-display-mode':
      buttonDisplayMode.value = cmd.mode;
      break;
    case 'set-element-toolbar-order':
      elementToolbarOrder.value = [...cmd.order];
      break;
    case 'set-element-toolbar-collapsed-items':
      elementToolbarCollapsedItems.value = [...cmd.items];
      break;
    case 'set-control-surface-mode':
      controlSurfaceMode.value = cmd.mode;
      break;
    case 'set-locale':
      setLocale(cmd.locale);
      break;
    case 'set-theme-mode':
      setThemeMode(cmd.mode);
      break;
    case 'set-dynamic-color':
      setDynamicColorEnabled(cmd.enabled);
      break;
    case 'set-custom-hue':
      setCustomHue(cmd.hue);
      break;
    case 'show-unavailable':
      if (cmd.monitorId) multiMonitor.modalMonitorId.value = cmd.monitorId;
      unavailableReasonKey.value = cmd.key;
      break;
    case 'close-unavailable':
      unavailableReasonKey.value = null;
      break;
    case 'close-app':
      void handleCloseOverlay();
      break;
    case 'bar-state-change':
      multiMonitor.saveBarPositionForMonitor(cmd.monitorId, cmd.state);
      break;
    case 'bar-interaction-lock':
      multiMonitor.setBarInteractionLocked(cmd.locked);
      break;
    case 'set-hover-locked':
      scene.hoveredLockedId.value = cmd.targetId;
      break;
    case 'grid-draw-interact':
      scene.onGridDrawInteract(cmd.gridId);
      multiMonitor.bringGridDockToFront(cmd.gridId);
      break;
    case 'toggle-attach':
      void windowAttach.toggleAttachTargets(cmd.targetIds);
      break;
    case 'detach-targets':
      windowAttach.detachTargetIds(cmd.targetIds);
      break;
  }
  multiMonitor.scheduleWorldStateBroadcast();
}

function suppressDraftSavesForTargets(targetIds: string[]) {
  for (const tid of targetIds) {
    for (const member of getMemberElementsForTarget(tid)) {
      if (member.kind === 'grid') {
        multiMonitor.linkedDockBridges.value.get(member.id)?.suppressDraftSave?.();
      }
    }
  }
}

const multiMonitor = useMultiMonitorHost({
  platform,
  backdropMode,
  elements: scene.elements,
  groups: scene.groups,
  gridElements: scene.gridElements,
  gridDockStates: scene.gridDockStates,
  isAnyModalOpen: modalDialogOpen,
  getTargetById,
  getMemberElements: getMemberElementsForTarget,
  isDockEffectivelyVisible: scene.isDockEffectivelyVisible,
  onDispatchCommand: handleWorldCommand,
  onBuildSnapshot: buildWorldStateSnapshot,
  onElementsGeometryChanged: () => {
    overlaySync.scheduleSyncOverlayHitRegions();
  },
  onAllWindowsBlurred: () => handleWindowFocusLost(),
  onForwardDrop: (dt, monitorId) => {
    pendingSpawnMonitorId = monitorId ?? null;
    const ok = mediaImport.handleDropTransfer(dt);
    pendingSpawnMonitorId = null;
    return ok;
  },
  onImportImageFiles: (files, monitorId) => {
    pendingSpawnMonitorId = monitorId ?? null;
    mediaImport.importImageFiles(files);
    pendingSpawnMonitorId = null;
  },
  onAddScreenStream: (stream, monitorId) => {
    pendingSpawnMonitorId = monitorId ?? null;
    const promise = mediaImport.attachScreenStream(stream);
    pendingSpawnMonitorId = null;
    return promise;
  },
  getScreenStream: (streamId) => scene.screenStreams.value.get(streamId) ?? null,
  onDispatchKeyToActiveBridge: (type, init) => {
    const b = resolveActiveBridge();
    if (b && b.isReady()) {
      b.dispatchKey(type, init);
    }
  },
  onBeforeDockModeSwitch: () => {
    flushAllStateNow();
  },
  onDockBridgeReady: (_gridId, bridge) => {
    syncPenpaThemeAndCssForBridge(bridge);
  },
  onPersistScene: () => {
    multiMonitor.scheduleWorldStateBroadcast();
  },
  onSyncOverlayHitRegions: () => overlaySync.scheduleSyncOverlayHitRegions(),
});

getMultiMonitorTransform = () => multiMonitor.mainViewportTransform.value;
getMultiMonitorSpawnViewport = (monitorId) => multiMonitor.getSpawnViewport(monitorId);

const windowAttach = useWindowAttachment({
  platform,
  backdropMode,
  elementsInDesktopCoords: multiMonitor.elementsInDesktopCoords,
  osMonitors: multiMonitor.osMonitors,
  activeDraggingElementIds,
  getTargetById,
  getMemberElements: getMemberElementsForTarget,
  onElementsMoved: (moved) => {
    multiMonitor.emitGeometryDelta(moved);
    overlaySync.scheduleSyncOverlayHitRegions();
  },
  onVisibilityChanged: () => {
    overlaySync.scheduleSyncOverlayHitRegions();
    multiMonitor.scheduleWorldStateBroadcast();
  },
  showToast: showHostToast,
});

const mainProjection = useViewportProjection({
  elements: scene.elements,
  activeLayerTargets: scene.activeLayerTargets,
  selectedTargets: scene.selectedTargets,
  hiddenAttachedTargetIds: windowAttach.hiddenAttachedTargetIds,
  activeDraggingElementIds,
  toolbarHiddenTargetIds: scene.toolbarHiddenTargetIds,
  isDesktopCoordSpace: multiMonitor.elementsInDesktopCoords,
  monitor: multiMonitor.mainMonitor,
  monitors: multiMonitor.osMonitors,
  viewportTransform: effectiveViewportTransform,
});

function resolveGridBridge(gridId: string): PenpaIframeBridge | null {
  if (multiMonitor.nativeDocksActive.value) {
    return multiMonitor.linkedDockBridges.value.get(gridId) ?? null;
  }
  return scene.gridBridges.value.get(gridId) ?? null;
}

const pendingGridImports = new Map<string, string>();

async function tryFlushPendingGridImport(gridId: string): Promise<void> {
  const url = pendingGridImports.get(gridId);
  if (!url) return;
  const bridge = resolveGridBridge(gridId);
  if (!bridge || !bridge.isReady() || !bridge.importUrl) return;
  pendingGridImports.delete(gridId);
  const ok = await bridge.importUrl(url);
  if (ok) {
    // Allow Penpa+ canvas resize & bridge metrics sync before resetting the board quad
    await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    if (fullCanvasEnabled.value) {
      scene.resetTargetsSize([gridId]);
    } else {
      scene.resetSimpleOverlayWorkspace();
    }
    overlaySync.scheduleSyncOverlayHitRegions();
    multiMonitor.scheduleWorldStateBroadcast();
  }
  showHostToast(ok ? messages.value.deepLink.imported : messages.value.deepLink.failed);
}

function handleIncomingDeepLink(rawUrl: string): void {
  const importUrl = extractImportableUrlFromDeepLink(rawUrl);
  if (!importUrl) {
    showHostToast(messages.value.deepLink.invalidUrl);
    return;
  }
  let targetId: string;
  if (fullCanvasEnabled.value) {
    pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null;
    targetId = scene.addPenpaGrid();
    pendingSpawnMonitorId = null;
  } else {
    targetId =
      scene.simpleOverlayGrid.value?.id ??
      scene.gridElements.value[0]?.id ??
      scene.addPenpaGrid();
    const target = scene.gridElements.value.find((g) => g.id === targetId);
    if (target && !target.visible) {
      scene.updateElement(targetId, { visible: true });
    }
  }
  pendingGridImports.set(targetId, importUrl);
  void tryFlushPendingGridImport(targetId);
}

watch(
  [scene.gridBridges, multiMonitor.linkedDockBridges],
  () => {
    for (const gridId of Array.from(pendingGridImports.keys())) {
      void tryFlushPendingGridImport(gridId);
    }
  },
  { deep: true },
);

function resolveActiveBridge(): PenpaIframeBridge | null {
  if (!multiMonitor.nativeDocksActive.value) {
    return scene.activeBridge.value;
  }
  const sel = scene.singleSelectedTarget.value;
  if (sel) {
    if (sel.kind === 'grid') {
      return resolveGridBridge(sel.id);
    }
    if (sel.kind === 'group') {
      const groupGrids = sel.members.filter((m) => m.kind === 'grid');
      if (groupGrids.length === 0) return null;
      const preferred =
        groupGrids.find((g) => g.visible && resolveGridBridge(g.id)) ?? groupGrids[0];
      return resolveGridBridge(preferred.id);
    }
    return null;
  }
  const focusedId = scene.focusedDockId.value;
  if (focusedId) {
    const focusedBridge = resolveGridBridge(focusedId);
    if (focusedBridge) return focusedBridge;
  }
  const activeGrid =
    scene.gridElements.value.find((g) => g.visible || scene.isDockEffectivelyVisible(g)) ?? null;
  return activeGrid ? resolveGridBridge(activeGrid.id) : null;
}

const isAnyModalOpenOnMain = computed(
  () =>
    trayMenuOpen.value ||
    (modalDialogOpen.value && multiMonitor.isModalOnMainViewport.value),
);

const overlaySync = useOverlaySync({
  platform,
  backdropMode,
  isAnyModalOpen: isAnyModalOpenOnMain,
  gridElements: scene.gridElements,
  sortedVisibleElements: mainProjection.sortedVisibleElementsOnMonitor,
  singleSelectedTarget: computed(() =>
    mainProjection.selectedTargetsOnMonitor.value.length === 1
      ? mainProjection.selectedTargetsOnMonitor.value[0]
      : null,
  ),
  hoveredToolbarTarget: scene.hoveredToolbarTarget,
  cropDraft: scene.cropDraft,
  effectiveViewportTransform,
  gridOuterQuads: scene.gridOuterQuads,
  dockRects: scene.dockRects,
  barRect,
  toolbarRect,
  hoverToolbarRect,
  hotkeyWindowRect,
  scaleWindowRect,
  layersWindowRect,
  isDockEffectivelyVisible: (grid) =>
    !multiMonitor.nativeDocksActive.value && scene.isDockEffectivelyVisible(grid),
});

syncOverlayHitRegionsFn = overlaySync.syncOverlayHitRegions;

const isAnyModalOpen = computed(
  () =>
    settingsOpen.value ||
    trayMenuOpen.value ||
    mediaImport.screenPickerOpen.value ||
    !!imagePreview.value ||
    !!unavailableReasonKey.value,
);

watch(
  isAnyModalOpen,
  (open) => {
    modalDialogOpen.value = open;
  },
  { immediate: true, flush: 'sync' },
);

useModalFocus(() => !!imagePreview.value, previewCardEl);

watch(
  alwaysOnTop,
  (pinned) => {
    void setOsAlwaysOnTop(pinned);
  },
  { immediate: true },
);

watch(
  [controlSurfaceMode, backdropMode],
  ([mode, wsMode]) => {
    const trayActive = wsMode === 'overlay' && mode !== 'bar-only';
    void setOsTrayVisible(trayActive);
    if (!trayActive) {
      trayMenuOpen.value = false;
    }
  },
  { immediate: true },
);

watch(canShowFloatingLayersWindow, (allowed) => {
  if (!allowed) {
    layersWindowOpen.value = false;
  }
});

function syncPenpaThemeAndCssForBridge(b: PenpaIframeBridge) {
  b.setMd3Tokens?.(getCurrentMd3Tokens());
  b.setCustomCss?.(customCssEnabled.value ? customCss.value : '');
  b.setLanguage?.(getPenpaLangCode(currentLocale.value));
}

function syncAllPenpaThemeAndCss() {
  for (const b of scene.gridBridges.value.values()) {
    syncPenpaThemeAndCssForBridge(b);
  }
  for (const b of multiMonitor.linkedDockBridges.value.values()) {
    syncPenpaThemeAndCssForBridge(b);
  }
}

watch([customCssEnabled, customCss], () => {
  syncAllPenpaThemeAndCss();
});

watch(currentLocale, (loc) => {
  const code = getPenpaLangCode(loc);
  for (const b of scene.gridBridges.value.values()) {
    b.setLanguage?.(code);
  }
  for (const b of multiMonitor.linkedDockBridges.value.values()) {
    b.setLanguage?.(code);
  }
  multiMonitor.scheduleWorldStateBroadcast();
});

// Persist app state without redundant dual-writing of deprecated legacy single-grid keys
watch(
  [
    scene.elements,
    scene.groups,
    scene.gridDockStates,
    viewportNav.canvasViewport,
    layersVisible,
    buttonDisplayMode,
    elementToolbarOrder,
    elementToolbarCollapsedItems,
    controlSurfaceMode,
    globalScale,
    penpaScale,
    penpaBlurOpacity,
    overlayFullCanvas,
    showUnavailableOptions,
    customCssEnabled,
    customCss,
    simpleOverlayResetHotkey,
    hotkeyWindowState,
  ],
  () => {
    const serializedGrids: PersistedGridElement[] = scene.gridElements.value.map((item) => ({
      id: item.id,
      worldId: item.worldId || ROOT_WORLD_ID,
      label: item.label,
      corners: multiMonitor.toCanonicalDip(item.corners),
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
      gridDocks: { ...scene.gridDockStates.value },
      layersWindow: { xRatio: 0, yRatio: 0, open: layersVisible.value },
      hotkeyWindow: hotkeyWindowState.value,
      simpleOverlayResetHotkey: simpleOverlayResetHotkey.value,
      buttonDisplayMode: buttonDisplayMode.value,
      elementToolbarOrder: [...elementToolbarOrder.value],
      elementToolbarCollapsedItems: [...elementToolbarCollapsedItems.value],
      controlSurfaceMode: controlSurfaceMode.value,
      globalScale: globalScale.value,
      penpaScale: penpaScale.value,
      penpaBlurOpacity: penpaBlurOpacity.value,
      overlayFullCanvas: overlayFullCanvas.value,
      showUnavailableOptions: showUnavailableOptions.value,
      canvasViewport: { ...viewportNav.canvasViewport.value },
      customCssEnabled: customCssEnabled.value,
      customCss: customCss.value,
    };
    if (scene.itemsHydrated.value) {
      patch.canvasItems = scene.elements.value
        .filter((e): e is ImageElement => e.kind === 'image')
        .map((img) =>
          toCanvasImageMeta({
            ...img,
            corners: multiMonitor.toCanonicalDip(img.corners),
          }),
        );
    }
    if (scene.groupsHydrated.value) {
      patch.elementGroups = scene.groups.value.map((grp) => ({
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

watch(
  [
    backdropMode,
    overlayFullCanvas,
    settingsOpen,
    mediaImport.screenPickerOpen,
    imagePreview,
    unavailableReasonKey,
    layersVisible,
    elementToolbarOrder,
    elementToolbarCollapsedItems,
    controlSurfaceMode,
    hotkeyWindowOpen,
    hotkeyWindowRect,
    scaleWindowOpen,
    scaleWindowRect,
    scene.selectedTargetIds,
    scene.cropDraft,
    scene.hoveredLockedId,
    scene.toolbarHiddenTargetIds,
    barRect,
    toolbarRect,
    hoverToolbarRect,
    scene.dockRects,
    scene.elements,
    scene.groups,
    scene.gridOuterQuads,
    activeNotification,
  ],
  () => {
    overlaySync.scheduleSyncOverlayHitRegions();
    multiMonitor.scheduleWorldStateBroadcast();
  },
  { deep: true },
);

watch(
  [trayMenuOpen, layersWindowOpen, layersWindowRect],
  () => {
    overlaySync.scheduleSyncOverlayHitRegions();
  },
  { deep: true },
);

watch(
  () => scene.gridElements.value.map((g) => `${g.id}:${g.dockVisible}:${g.label}`).join('|'),
  () => {
    multiMonitor.reconcileNativeDockSurfaces();
  },
);

watch(backdropMode, async (mode) => {
  if (mode === 'overlay') {
    await setOsFullscreenOverlay(true);
  } else {
    windowAttach.clearAllWindowAttachments();
    await setOsClickThrough(false);
    await setOsFullscreenOverlay(false);
  }
  multiMonitor.syncMultiMonitorState();
});

function flushAllStateNow() {
  flushPersistedStateNow();
  for (const b of scene.gridBridges.value.values()) {
    b.saveDraftNow?.();
  }
  for (const b of multiMonitor.linkedDockBridges.value.values()) {
    b.saveDraftNow?.();
  }
}

async function flushAllStateNowAsync(token?: string) {
  flushAllStateNow();
  await awaitPendingMediaDbWrites();
  flushPersistedStateNow();
  if (token) {
    notifyAndroidFlushComplete(token);
  }
}

async function handleHostDownload(filename: string, mimeType: string, base64Data: string) {
  const savedName = await saveDownloadedFile(filename, mimeType, base64Data);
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

async function handleCloseOverlay() {
  await flushAllStateNowAsync();
  await closeOverlayApp();
}

function handleUnavailableClick(key: UnavailableReasonKey) {
  unavailableReasonKey.value = key;
}

async function handleBackdropModeUpdate(next: WorkspaceMode) {
  if (next === backdropMode.value) return;
  if (platform === 'android-overlay' && next === 'canvas') {
    await flushAllStateNowAsync();
    if (switchAndroidToImageActivity()) return;
  }
  if (platform === 'android-app' && next === 'overlay') {
    await flushAllStateNowAsync();
    if (switchAndroidToOverlayService()) return;
  }
  backdropMode.value = next;
}

function isEditableElement(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

function tryTriggerSimpleOverlayResetHotkey(e: KeyboardEvent): boolean {
  if (
    fullCanvasEnabled.value ||
    isAnyModalOpen.value ||
    !document.hasFocus() ||
    !simpleOverlayResetHotkey.value ||
    e.repeat
  ) {
    return false;
  }
  const activeEl = document.activeElement;
  if (isEditableElement(activeEl)) return false;
  if (!matchesHotkey(e, simpleOverlayResetHotkey.value)) return false;
  e.preventDefault();
  e.stopPropagation();
  scene.resetSimpleOverlayWorkspace();
  overlaySync.scheduleSyncOverlayHitRegions();
  return true;
}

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
    if (settingsOpen.value) {
      e.preventDefault();
      settingsOpen.value = false;
      return;
    }
    if (trayMenuOpen.value) {
      e.preventDefault();
      trayMenuOpen.value = false;
      return;
    }
    if (scaleWindowOpen.value) {
      e.preventDefault();
      scaleWindowOpen.value = false;
      return;
    }
    if (scene.cropDraft.value) {
      e.preventDefault();
      scene.cancelCropDraft();
      return;
    }
  }

  if (type === 'keydown' && tryTriggerSimpleOverlayResetHotkey(e)) {
    return;
  }

  if (type === 'keyup' && e.code === 'Space') {
    viewportNav.spacePanning.value = false;
  }

  if (isAnyModalOpen.value) return;

  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeTag = (activeEl?.tagName || '').toLowerCase();
  if (
    activeTag === 'input' ||
    activeTag === 'textarea' ||
    activeTag === 'select' ||
    activeTag === 'button' ||
    activeTag === 'a' ||
    activeEl?.isContentEditable ||
    activeEl?.closest(
      'button, a, [role="button"], [role="slider"], [role="switch"], [role="option"], [contenteditable="true"], .ac-control-bar, .ac-dock-header, .ac-dock-render-bar, .ac-hotkey-window, .ac-scale-window, .ac-element-toolbar, .ac-viewport-hud',
    )
  ) {
    return;
  }

  if (e.code === 'Space') {
    viewportNav.spacePanning.value = type === 'keydown' && backdropMode.value === 'canvas';
  }

  const unlockedSelected = scene.selectedTargets.value.filter((t) => !t.locked);
  const canDeleteSel =
    unlockedSelected.length > 0 &&
    inspectTargetSet(unlockedSelected, fullCanvasEnabled.value).canDelete;
  if (
    type === 'keydown' &&
    canDeleteSel &&
    (e.code === 'Delete' || e.code === 'Backspace')
  ) {
    e.preventDefault();
    scene.removeTargets(unlockedSelected.map((t) => t.id));
    return;
  }

  const b = resolveActiveBridge();
  if (!b || !b.isReady()) return;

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
}

function onKeyDown(e: KeyboardEvent) {
  onWindowKey('keydown', e);
}
function onKeyUp(e: KeyboardEvent) {
  onWindowKey('keyup', e);
}

function handleWindowFocusLost() {
  trayMenuOpen.value = false;
  handleUnifiedMoveEnd();
  viewportNav.spacePanning.value = false;
  viewportNav.endMiddlePan();
  scene.handleWindowFocusLostScene();
}

function onWindowBlur() {
  viewportNav.spacePanning.value = false;
  viewportNav.endMiddlePan();
  if (multiMonitor.multiMonitorOverlayActive.value) {
    multiMonitor.scheduleFocusCheck();
    return;
  }
  window.setTimeout(() => {
    if (!document.hasFocus()) {
      handleWindowFocusLost();
    }
  }, 0);
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    handleWindowFocusLost();
    flushAllStateNow();
  }
}

let unlistenOverlayCursor: (() => void) | null = null;
let unlistenWindowFocus: (() => void) | null = null;
let unlistenTrayToggle: (() => void) | null = null;
let unlistenSecondInstance: (() => void) | null = null;
let unlistenDeepLink: (() => void) | null = null;
let uninstallAnchorTracker: (() => void) | null = null;

const mainNotification = computed(() => {
  const n = activeNotification.value;
  if (!n) return null;
  if (!multiMonitor.multiMonitorOverlayActive.value) return n;
  const mainId = multiMonitor.mainMonitor.value?.id ?? null;
  if (!n.monitorId || n.monitorId === mainId) return n;
  return null;
});
let isDebugBuild = getInitialIsDebugBuild();
window.__PENPAANYWHERE_IS_DEBUG__ = isDebugBuild;

function onWindowContextMenu(e: MouseEvent) {
  if (!isDebugBuild) {
    e.preventDefault();
  }
}

function onGlobalPointerDownDeselect(e: PointerEvent) {
  const target = e.target instanceof Element ? e.target : null;
  if (scene.focusedDockId.value && (!target || !target.closest('.ac-dock'))) {
    scene.focusedDockId.value = null;
  }
  if (e.button === 1) return;
  if (scene.selectedTargetIds.value.length === 0 && !scene.cropDraft.value) return;
  if (!target) {
    scene.selectElement(null);
    return;
  }
  if (
    target.closest(
      '.ac-gizmo-layer, .ac-canvas-item, .ac-crop-ghost, .ac-draw-hit-poly, .ac-layers-scroll, .ac-layers-add-row, .ac-layers-window, .ac-hotkey-window, .ac-scale-window, .ac-tray-backdrop, .ac-tray-menu',
    )
  ) {
    return;
  }
  scene.selectElement(null);
}

function onGlobalFocusIn(e: FocusEvent) {
  if (!scene.focusedDockId.value) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target || !target.closest('.ac-dock')) {
    scene.focusedDockId.value = null;
  }
}

function handleStorageErrorDetail(kind: StorageErrorKind | null | undefined) {
  if (!kind) return;
  if (kind === 'quota') {
    showHostToast(messages.value.storageToast.quotaExceeded);
  } else if (kind === 'corrupt') {
    showHostToast(messages.value.storageToast.stateCorrupted);
  }
}

function onStorageErrorEvent(ev: Event) {
  const kind = (ev as CustomEvent<StorageErrorKind | undefined>).detail;
  handleStorageErrorDetail(kind);
}

watch(
  safeAreaInsets,
  () => {
    scene.applyInitialGridViewportLayoutIfNeeded();
  },
  { deep: true },
);

function onViewportResizeForHost() {
  scene.applyInitialGridViewportLayoutIfNeeded();
  if (platform === 'tauri' || platform === 'android-overlay') {
    overlaySync.scheduleSyncOverlayHitRegions();
  }
}

function onWindowPaste(e: ClipboardEvent) {
  const target = e.target instanceof Element ? e.target : document.activeElement;
  if (isEditableElement(target)) return;
  const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
  if (text && extractImportableUrlFromDeepLink(text)) {
    e.preventDefault();
    handleIncomingDeepLink(text);
    return;
  }
  mediaImport.onPaste(e);
}

onMounted(async () => {
  scene.applyInitialGridViewportLayoutIfNeeded();
  handleStorageErrorDetail(consumePendingStorageError());
  window.addEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  uninstallAnchorTracker = installInteractionAnchorTracker(
    () => multiMonitor.mainMonitor.value?.id ?? null,
  );
  window.addEventListener('focusin', onGlobalFocusIn, true);
  window.addEventListener('resize', onViewportResizeForHost);
  window.visualViewport?.addEventListener('resize', onViewportResizeForHost);
  window.screen?.orientation?.addEventListener?.('change', onViewportResizeForHost);
  window.addEventListener(STORAGE_ERROR_EVENT, onStorageErrorEvent);
  window.addEventListener('paste', onWindowPaste);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('contextmenu', onWindowContextMenu);
  window.addEventListener('pointermove', scene.onWindowPointerMoveForHover, { passive: true });
  window.addEventListener('pointermove', viewportNav.onWindowMiddlePanMove);
  window.addEventListener('pointerup', viewportNav.onWindowMiddlePanUp);
  window.addEventListener('pointercancel', viewportNav.onWindowMiddlePanUp);
  document.addEventListener('mouseleave', scene.onWindowPointerLeave);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('scroll', viewportNav.onWindowScrollGuard, { passive: true });
  window.addEventListener('pagehide', flushAllStateNow);
  window.addEventListener('beforeunload', flushAllStateNow);
  window.addEventListener('penpaanywhere-md3-updated', syncAllPenpaThemeAndCss);
  document.addEventListener('visibilitychange', onVisibilityChange);

  void scene.hydratePersistedImages();

  window.__PENPAANYWHERE_ON_ANDROID_IMAGE__ = (dataUrl: string) => {
    void mediaImport.addImageDataUrl(dataUrl);
  };
  window.__PENPAANYWHERE_ON_CLICK_THROUGH__ = scene.applyAndroidClickThroughCallback;
  window.__PENPAANYWHERE_FLUSH_STORAGE__ = flushAllStateNow;
  window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__ = flushAllStateNowAsync;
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
  window.__PENPAANYWHERE_HANDLE_HOTKEY__ = (ev) => {
    if (
      fullCanvasEnabled.value ||
      isAnyModalOpen.value ||
      !document.hasFocus() ||
      !simpleOverlayResetHotkey.value ||
      ev.repeat
    ) {
      return false;
    }
    if (!matchesHotkey(ev, simpleOverlayResetHotkey.value)) return false;
    scene.resetSimpleOverlayWorkspace();
    overlaySync.scheduleSyncOverlayHitRegions();
    return true;
  };
  window.__PENPAANYWHERE_ON_IFRAME_INTERACT__ = scene.notifyIframeInteract;
  window.__PENPAANYWHERE_CLONE_GRID__ = scene.cloneGridFromIframe;
  window.__PENPAANYWHERE_HANDLE_DROP__ = mediaImport.handleDropTransfer;
  window.__PENPAANYWHERE_TOGGLE_TRAY_MENU__ = () => {
    if (backdropMode.value !== 'overlay' || controlSurfaceMode.value === 'bar-only') {
      trayMenuOpen.value = false;
      return;
    }
    trayAnchorPos.value = null;
    trayMenuOpen.value = !trayMenuOpen.value;
  };
  window.__PENPAANYWHERE_OPEN_LINK__ = (rawUrl: string) => {
    handleIncomingDeepLink(rawUrl);
  };
  if (Array.isArray(window.__PENPAANYWHERE_PENDING_LINKS__) && window.__PENPAANYWHERE_PENDING_LINKS__.length > 0) {
    const queued = window.__PENPAANYWHERE_PENDING_LINKS__.splice(0);
    for (const raw of queued) {
      handleIncomingDeepLink(raw);
    }
  }

  isDebugBuild = await getIsDebugBuild();
  window.__PENPAANYWHERE_IS_DEBUG__ = isDebugBuild;

  if (platform === 'tauri') {
    try {
      const { listen } = await import('@tauri-apps/api/event');
      unlistenOverlayCursor = await listen<[number, number]>('overlay-cursor-pos', (ev) => {
        if (backdropMode.value === 'overlay' && Array.isArray(ev.payload)) {
          scene.evaluateLockedHoverAt(ev.payload[0], ev.payload[1]);
        }
      });
      unlistenTrayToggle = await listen<[number, number]>('tray-menu-toggle', (ev) => {
        if (backdropMode.value !== 'overlay' || controlSurfaceMode.value === 'bar-only') {
          trayMenuOpen.value = false;
          return;
        }
        if (Array.isArray(ev.payload) && ev.payload.length === 2) {
          const mon = multiMonitor.mainMonitor.value;
          const scale = mon ? Math.max(0.5, mon.scale) : (window.devicePixelRatio || 1);
          const ox = mon ? mon.desktopRect.x : 0;
          const oy = mon ? mon.desktopRect.y : 0;
          trayAnchorPos.value = {
            x: (ev.payload[0] - ox) / scale,
            y: (ev.payload[1] - oy) / scale,
          };
        } else {
          trayAnchorPos.value = null;
        }
        trayMenuOpen.value = !trayMenuOpen.value;
      });
      unlistenSecondInstance = await listen('second-instance-activated', () => {
        if (backdropMode.value === 'overlay' && controlSurfaceMode.value === 'tray-only') {
          trayAnchorPos.value = null;
          trayMenuOpen.value = true;
        }
      });
      unlistenDeepLink = await listen<string>('deep-link-open', (ev) => {
        if (typeof ev.payload === 'string') {
          handleIncomingDeepLink(ev.payload);
        }
      });
      try {
        const pendingUrls = await invokeTauri<string[]>('consume_pending_deep_links');
        if (Array.isArray(pendingUrls)) {
          for (const raw of pendingUrls) {
            handleIncomingDeepLink(raw);
          }
        }
      } catch {
        // ignore
      }
    } catch {
      // ignore
    }
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      unlistenWindowFocus = await getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (focused) {
          multiMonitor.cancelFocusCheck();
        } else if (multiMonitor.multiMonitorOverlayActive.value) {
          multiMonitor.scheduleFocusCheck();
        } else {
          handleWindowFocusLost();
        }
      });
    } catch {
      // ignore
    }
    await multiMonitor.init();
    await windowAttach.initListeners();
    await overlaySync.syncOverlayHitRegions();
  }
  if (platform === 'android-overlay') {
    requestAnimationFrame(() => overlaySync.syncOverlayHitRegions());
  }
});

onBeforeUnmount(() => {
  flushAllStateNow();
  viewportNav.endMiddlePan();
  scene.cancelHoverHideTimer();
  overlaySync.cancelSyncOverlayHitRegions();
  unlistenOverlayCursor?.();
  unlistenOverlayCursor = null;
  unlistenWindowFocus?.();
  unlistenWindowFocus = null;
  unlistenTrayToggle?.();
  unlistenTrayToggle = null;
  unlistenSecondInstance?.();
  unlistenSecondInstance = null;
  unlistenDeepLink?.();
  unlistenDeepLink = null;
  pendingGridImports.clear();
  delete window.__PENPAANYWHERE_OPEN_LINK__;
  delete window.__PENPAANYWHERE_TOGGLE_TRAY_MENU__;
  delete window.__PENPAANYWHERE_ON_ANDROID_IMAGE__;
  delete window.__PENPAANYWHERE_ON_CLICK_THROUGH__;
  delete window.__PENPAANYWHERE_FLUSH_STORAGE__;
  delete window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__;
  delete window.__PENPAANYWHERE_ON_UNAVAILABLE__;
  delete window.__PENPAANYWHERE_IS_DEBUG__;
  delete window.__PENPAANYWHERE_TOGGLE_DEVTOOLS__;
  delete window.__PENPAANYWHERE_HANDLE_HOTKEY__;
  delete window.__PENPAANYWHERE_ON_IFRAME_INTERACT__;
  delete window.__PENPAANYWHERE_CLONE_GRID__;
  delete window.__PENPAANYWHERE_HANDLE_DROP__;
  delete window.__PENPAANYWHERE_OPEN_EXTERNAL__;
  delete window.__PENPAANYWHERE_DOWNLOAD__;
  delete window.__PENPAANYWHERE_PREVIEW_IMAGE__;
  dismissNotification();
  uninstallAnchorTracker?.();
  uninstallAnchorTracker = null;
  window.removeEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  window.removeEventListener('focusin', onGlobalFocusIn, true);
  window.removeEventListener('resize', onViewportResizeForHost);
  window.visualViewport?.removeEventListener('resize', onViewportResizeForHost);
  window.screen?.orientation?.removeEventListener?.('change', onViewportResizeForHost);
  window.removeEventListener(STORAGE_ERROR_EVENT, onStorageErrorEvent);
  window.removeEventListener('paste', onWindowPaste);
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('contextmenu', onWindowContextMenu);
  window.removeEventListener('pointermove', scene.onWindowPointerMoveForHover);
  window.removeEventListener('pointermove', viewportNav.onWindowMiddlePanMove);
  window.removeEventListener('pointerup', viewportNav.onWindowMiddlePanUp);
  window.removeEventListener('pointercancel', viewportNav.onWindowMiddlePanUp);
  document.removeEventListener('mouseleave', scene.onWindowPointerLeave);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('scroll', viewportNav.onWindowScrollGuard);
  window.removeEventListener('pagehide', flushAllStateNow);
  window.removeEventListener('beforeunload', flushAllStateNow);
  window.removeEventListener('penpaanywhere-md3-updated', syncAllPenpaThemeAndCss);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  mediaImport.stopAllScreenStreams();
  for (const el of scene.elements.value) {
    if (el.kind === 'image' && el.src.startsWith('blob:')) {
      URL.revokeObjectURL(el.src);
    }
  }
});

const fileInputRef = mediaImport.fileInputEl;
</script>

<template>
  <main
    class="ac-root"
    @dragenter="mediaImport.onDragOver"
    @drop="mediaImport.onDrop"
    @dragover="mediaImport.onDragOver"
    @wheel="viewportNav.onRootWheel"
    @pointerdown="viewportNav.onRootPointerDown"
  >
    <!-- Hidden multi-file picker -->
    <input
      ref="fileInputRef"
      type="file"
      accept="image/*"
      multiple
      style="display: none"
      @change="mediaImport.onFileSelected"
    />

    <div class="ac-workspace-layer" :inert="isAnyModalOpenOnMain">
      <!-- Canvas Window Backdrop (checkerboard + symmetric origin crosshair + zoom HUD; omitted in transparent Overlay mode) -->
      <CanvasStage
        v-if="backdropMode === 'canvas'"
        v-model:viewport-transform="viewportNav.canvasViewport.value"
        :selected-id="scene.selectedElementId.value"
        :button-display-mode="buttonDisplayMode"
        :space-panning="backdropMode === 'canvas' && viewportNav.spacePanning.value"
        @select="(id) => scene.selectElement(id, false)"
      />

      <!-- Unified World Elements rendered as direct siblings in stable DOM order -->
      <template v-for="el in mainProjection.sortedVisibleElementsOnMonitor.value" :key="el.id">
        <PerspectiveOverlay
          v-if="el.kind === 'grid'"
          :element="el"
          :bridge="resolveGridBridge(el.id)"
          :has-dom-backdrop="hasDomBackdrop"
          :viewport-transform="effectiveViewportTransform"
          :selected="scene.isElementVisuallySelected(el.id)"
          :multi-selected="scene.selectedTargetIds.value.length >= 2 && scene.isElementVisuallySelected(el.id)"
          :grouped="fullCanvasEnabled && !!scene.getGroupForElement(el.id)"
          :crop-draft="scene.cropDraft.value?.elementId === el.id ? scene.cropDraft.value : null"
          :space-panning="backdropMode === 'canvas' && viewportNav.spacePanning.value"
          @select="scene.selectElement"
          @focus-multi-member="scene.focusMultiMember"
          @draw-interact="(id) => { scene.onGridDrawInteract(id); multiMonitor.bringGridDockToFront(id); }"
          @move-start="handleUnifiedMoveStart"
          @translate-by="handleUnifiedTranslateBy"
          @move-end="handleUnifiedMoveEnd"
          @update-corners="scene.updateElementCorners"
          @update-crop-draft="scene.updateCropDraft"
          @toggle-crop="(id) => { if (fullCanvasEnabled && scene.getGroupForElement(id)) return; scene.cropDraft.value?.elementId === id ? scene.cancelCropDraft() : scene.startCropMode(id); }"
          @quad-geometry-change="(q) => scene.setGridOuterQuad(el.id, q)"
          @bounds-change="(b) => scene.setGridBounds(el.id, b)"
        />
        <MediaElementView
          v-else
          :element="el"
          :stream="el.kind === 'screen' ? (scene.screenStreams.value.get(el.streamId) ?? null) : null"
          :viewport-transform="effectiveViewportTransform"
          :selected="scene.isElementVisuallySelected(el.id)"
          :multi-selected="scene.selectedTargetIds.value.length >= 2 && scene.isElementVisuallySelected(el.id)"
          :grouped="fullCanvasEnabled && !!scene.getGroupForElement(el.id)"
          :crop-draft="scene.cropDraft.value?.elementId === el.id ? scene.cropDraft.value : null"
          :space-panning="backdropMode === 'canvas' && viewportNav.spacePanning.value"
          @select="scene.selectElement"
          @focus-multi-member="scene.focusMultiMember"
          @move-start="handleUnifiedMoveStart"
          @translate-by="handleUnifiedTranslateBy"
          @move-end="handleUnifiedMoveEnd"
          @update-corners="scene.updateElementCorners"
          @update-crop-draft="scene.updateCropDraft"
          @update-natural-size="mediaImport.handleMediaNaturalSizeChange"
          @toggle-crop="(id) => { if (fullCanvasEnabled && scene.getGroupForElement(id)) return; scene.cropDraft.value?.elementId === id ? scene.cancelCropDraft() : scene.startCropMode(id); }"
        />
      </template>

      <!-- Unified Transform / Crop / Lock / Group Gizmo + Floating Context Toolbar -->
      <TransformGizmo
        :selected-targets="mainProjection.selectedTargetsOnMonitor.value"
        :crop-draft="scene.cropDraft.value"
        :hovered-target="scene.hoveredToolbarTarget.value"
        :linked-highlight-quad="scene.linkedHighlightGridQuad.value"
        :viewport-transform="effectiveViewportTransform"
        :show-layer-order-actions="fullCanvasEnabled"
        :allow-delete="fullCanvasEnabled"
        :button-display-mode="buttonDisplayMode"
        :element-toolbar-order="elementToolbarOrder"
        :element-toolbar-collapsed-items="elementToolbarCollapsedItems"
        :grid-bounds="scene.selectedElement.value?.kind === 'grid' ? scene.gridBoundsMap.value.get(scene.selectedElement.value.id) : undefined"
        :show-selection-toolbar="mainProjection.showSelectionToolbarOnMonitor.value"
        :can-attach-window="windowAttach.canAttachWindow.value"
        :attached-targets="windowAttach.attachedTargets.value"
        @resize-start="scene.handleResizeStart"
        @resize-end="scene.handleResizeEnd"
        @update-element="scene.updateTarget"
        @update-quad-mode="scene.updateElementQuadMode"
        @reset-size="(ids) => { scene.resetTargetsSize(ids); multiMonitor.recoverOffScreenElements(); }"
        @start-crop="scene.startCropMode"
        @update-crop-draft="scene.updateCropDraft"
        @commit-crop="scene.commitCropDraft"
        @cancel-crop="scene.cancelCropDraft"
        @group-selected="() => { windowAttach.detachTargetIds(scene.selectedTargetIds.value); scene.groupSelectedTargets(); }"
        @ungroup-target="(id) => { windowAttach.detachTargetIds([id]); scene.ungroupTarget(id); }"
        @toggle-visible="(ids) => scene.toggleTargetsVisible(ids, 'toolbar')"
        @toggle-passthrough="scene.toggleElementPassThrough"
        @toggle-dock="scene.toggleTargetsDock"
        @toggle-attach="windowAttach.toggleAttachTargets"
        @bring-front="scene.bringTargetsFront"
        @send-back="scene.sendTargetsBack"
        @remove-element="(ids) => { suppressDraftSavesForTargets(ids); windowAttach.detachTargetIds(ids); scene.removeTargets(ids); }"
        @lock-element="scene.lockTargets"
        @unlock-element="scene.handleUnlockElement"
        @toolbar-bounds-change="(r) => (toolbarRect = r)"
        @hover-toolbar-bounds-change="(r) => (hoverToolbarRect = r)"
      />

      <!-- Independent Penpa+ Tool Windows (inline in Canvas & single-monitor Overlay; native OS windows in multi-monitor Overlay) -->
      <template v-if="!multiMonitor.nativeDocksActive.value">
        <PenpaDockWindow
          v-for="(grid, gIdx) in scene.gridElements.value"
          :key="`dock-${grid.id}`"
          :ref="(inst) => scene.setDockRef(grid.id, inst as unknown as DockRefHandle | null)"
          :grid-id="grid.id"
          :visible="scene.isDockEffectivelyVisible(grid)"
          :title="grid.label || messages.stage.gridDefaultLabel"
          :label="grid.label"
          :dock-z-index="scene.getDockZIndex(grid.id)"
          :dock-index="gIdx"
          :initial-dock-state="scene.gridDockStates.value[grid.id]"
          :is-focused-dock="scene.focusedDockId.value === grid.id"
          :linked-highlight="scene.visibleDockCount.value >= 2 && scene.selectedGridIdSet.value.has(grid.id)"
          :backdrop-mode="backdropMode"
          :full-canvas-enabled="fullCanvasEnabled"
          :blend-mode="grid.blendMode"
          :board-opacity="grid.opacity"
          :enhance-opacity="grid.enhanceOpacity"
          :show-unavailable-options="showUnavailableOptions"
          :global-scale="globalScale"
          :penpa-scale="penpaScale"
          :blur-opacity="penpaBlurOpacity"
          @activate="scene.raiseDock(grid.id, true)"
          @rename="(label) => scene.renameTarget(grid.id, label)"
          @dock-state-change="(st) => scene.handleDockStateChange(grid.id, st)"
          @update:visible="(v) => scene.updateElement(grid.id, { dockVisible: v })"
          @update:blend-mode="(v) => scene.updateElement(grid.id, { blendMode: v })"
          @update:board-opacity="(v) => scene.updateElement(grid.id, { opacity: v })"
          @update:enhance-opacity="(v) => scene.updateElement(grid.id, { enhanceOpacity: v })"
          @unavailable-click="handleUnavailableClick"
          @bridge-ready="(b) => scene.setGridBridge(grid.id, b)"
          @bounds-change="(r) => scene.setDockRect(grid.id, r)"
        />
      </template>

      <!-- Independent Draggable Non-Blocking Shortcut Window -->
      <HotkeyWindow
        v-if="multiMonitor.isModalOnMainViewport.value"
        v-model:visible="hotkeyWindowOpen"
        v-model:hotkey="simpleOverlayResetHotkey"
        :initial-state="hotkeyWindowState"
        :global-scale="globalScale"
        @state-change="(st) => (hotkeyWindowState = st)"
        @bounds-change="(r) => (hotkeyWindowRect = r)"
      />

      <!-- Independent Draggable Non-Blocking Global Scale Window -->
      <GlobalScaleWindow
        v-if="multiMonitor.isModalOnMainViewport.value"
        v-model:visible="scaleWindowOpen"
        v-model:global-scale="globalScale"
        @bounds-change="(r) => (scaleWindowRect = r)"
      />

      <!-- Global MD3 Control Bar -->
      <ControlBar
        v-if="showControlBarBySetting && multiMonitor.showControlBarOnMainViewport.value"
        v-model:layers-visible="layersVisible"
        v-model:always-on-top="alwaysOnTop"
        :backdrop-mode="backdropMode"
        :platform="platform"
        :can-switch-overlay="canSwitchOverlay"
        :can-screen-capture="canScreenCapture"
        :can-pin-window="platform === 'tauri'"
        :full-canvas-enabled="fullCanvasEnabled"
        :elements="scene.activeLayerTargets.value"
        :selected-ids="scene.selectedTargetIds.value"
        :button-display-mode="buttonDisplayMode"
        :global-scale="globalScale"
        :show-unavailable-options="showUnavailableOptions"
        :initial-bar-override="multiMonitor.multiMonitorOverlayActive.value ? multiMonitor.getBarPositionForMonitor(multiMonitor.mainMonitor.value?.id ?? null) : null"
        :delegate-persistence="multiMonitor.multiMonitorOverlayActive.value"
        :attached-targets="windowAttach.attachedTargets.value"
        @update:backdrop-mode="handleBackdropModeUpdate"
        @unavailable-click="handleUnavailableClick"
        @add-grid="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; scene.addPenpaGrid(); pendingSpawnMonitorId = null; }"
        @add-image="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; mediaImport.triggerImagePicker(); }"
        @add-screen="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; void mediaImport.addScreenProjection(); }"
        @select-element="scene.selectElement"
        @toggle-visible="(id) => scene.toggleTargetsVisible([id], 'layers')"
        @toggle-lock="scene.toggleElementLock"
        @toggle-passthrough="scene.toggleElementPassThrough"
        @toggle-dock="scene.toggleGridDock"
        @detach-element="(id) => windowAttach.detachTargetIds([id])"
        @move-up="(id) => scene.moveElementLayerOrder(id, 'up')"
        @move-down="(id) => scene.moveElementLayerOrder(id, 'down')"
        @reorder-element="scene.reorderElementLayerOrder"
        @remove-element="(id) => { suppressDraftSavesForTargets([id]); windowAttach.detachTargetIds([id]); scene.removeElement(id); }"
        @rename-element="scene.renameTarget"
        @open-settings="multiMonitor.modalMonitorId.value = multiMonitor.mainMonitor.value?.id ?? null; openSettings()"
        @close-overlay="handleCloseOverlay"
        @bounds-change="(r) => (barRect = r)"
        @bar-state-change="(st) => { const mid = multiMonitor.mainMonitor.value?.id; if (mid && multiMonitor.multiMonitorOverlayActive.value) multiMonitor.saveBarPositionForMonitor(mid, st); }"
        @bar-interaction-lock="multiMonitor.setBarInteractionLocked"
      />
      <!-- Independent Draggable Floating Layers Window (only when ControlBar is hidden in tray-only Overlay mode) -->
      <LayersWindow
        :visible="canShowFloatingLayersWindow && layersWindowOpen"
        :can-screen-capture="canScreenCapture"
        :full-canvas-enabled="fullCanvasEnabled"
        :backdrop-mode="backdropMode"
        :elements="scene.activeLayerTargets.value"
        :selected-ids="scene.selectedTargetIds.value"
        :button-display-mode="buttonDisplayMode"
        :global-scale="globalScale"
        :show-unavailable-options="showUnavailableOptions"
        :attached-targets="windowAttach.attachedTargets.value"
        @update:visible="(v) => (layersWindowOpen = v)"
        @unavailable-click="handleUnavailableClick"
        @add-grid="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; scene.addPenpaGrid(); pendingSpawnMonitorId = null; }"
        @add-image="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; mediaImport.triggerImagePicker(); }"
        @add-screen="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; void mediaImport.addScreenProjection(); }"
        @select-element="scene.selectElement"
        @toggle-visible="(id) => scene.toggleTargetsVisible([id], 'layers')"
        @toggle-lock="scene.toggleElementLock"
        @toggle-passthrough="scene.toggleElementPassThrough"
        @toggle-dock="scene.toggleGridDock"
        @detach-element="(id) => windowAttach.detachTargetIds([id])"
        @reorder-element="scene.reorderElementLayerOrder"
        @remove-element="(id) => { suppressDraftSavesForTargets([id]); windowAttach.detachTargetIds([id]); scene.removeElement(id); }"
        @rename-element="scene.renameTarget"
        @bounds-change="(r) => (layersWindowRect = r)"
      />
    </div>

    <!-- Custom MD3 System Tray / Android Notification Menu Panel (Overlay mode only) -->
    <TrayMenuPanel
      :open="trayMenuOpen && backdropMode === 'overlay' && controlSurfaceMode !== 'bar-only'"
      :platform="platform"
      :anchor-pos="trayAnchorPos"
      :can-screen-capture="canScreenCapture"
      :can-pin-window="platform === 'tauri'"
      :always-on-top="alwaysOnTop"
      :full-canvas-enabled="fullCanvasEnabled"
      :layers-window-open="showControlBarBySetting ? layersVisible : layersWindowOpen"
      :show-unavailable-options="showUnavailableOptions"
      @close="trayMenuOpen = false"
      @switch-to-canvas="handleBackdropModeUpdate('canvas')"
      @update:always-on-top="(v) => (alwaysOnTop = v)"
      @toggle-layers-window="showControlBarBySetting ? (layersVisible = !layersVisible) : (layersWindowOpen = !layersWindowOpen)"
      @unavailable-click="handleUnavailableClick"
      @add-grid="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; scene.addPenpaGrid(); pendingSpawnMonitorId = null; }"
      @add-image="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; mediaImport.triggerImagePicker(); }"
      @add-screen="() => { pendingSpawnMonitorId = multiMonitor.mainMonitor.value?.id ?? null; void mediaImport.addScreenProjection(); }"
      @open-settings="multiMonitor.modalMonitorId.value = multiMonitor.mainMonitor.value?.id ?? null; openSettings()"
      @close-overlay="handleCloseOverlay"
    />

    <!-- Settings Modal -->
    <SettingsDialog
      v-if="multiMonitor.isModalOnMainViewport.value"
      v-model:open="settingsOpen"
      v-model:custom-css-enabled="customCssEnabled"
      v-model:custom-css="customCss"
      v-model:button-display-mode="buttonDisplayMode"
      v-model:element-toolbar-order="elementToolbarOrder"
      v-model:element-toolbar-collapsed-items="elementToolbarCollapsedItems"
      v-model:control-surface-mode="controlSurfaceMode"
      v-model:global-scale="globalScale"
      v-model:penpa-scale="penpaScale"
      v-model:penpa-blur-opacity="penpaBlurOpacity"
      v-model:overlay-full-canvas="overlayFullCanvas"
      v-model:show-unavailable-options="showUnavailableOptions"
      :multi-monitor-enabled="multiMonitor.multiMonitorEnabled.value"
      :platform="platform"
      :highlight-key="highlightSettingKey"
      :highlight-tick="highlightSettingTick"
      @update:multi-monitor-enabled="multiMonitor.toggleMultiMonitorEnabled"
      @unavailable-click="handleUnavailableClick"
      @open-hotkeys="settingsOpen = false; hotkeyWindowOpen = true"
      @open-global-scale="settingsOpen = false; scaleWindowOpen = true"
    />

    <!-- Unavailable Option Explanation Dialog -->
    <UnavailableDialog
      :reason-key="multiMonitor.isModalOnMainViewport.value ? unavailableReasonKey : null"
      @close="unavailableReasonKey = null"
    />

    <!-- In-App Exported Image Preview Dialog -->
    <div
      v-if="imagePreview"
      class="ac-prompt-backdrop ac-preview-backdrop"
      @pointerdown.self="imagePreview = null"
    >
      <section
        ref="previewCardEl"
        class="ac-prompt-card ac-preview-card"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="messages.imagePreview.ariaLabel"
        @keydown="trapModalTabKey($event, previewCardEl)"
      >
        <div class="ac-prompt-title">{{ messages.imagePreview.title }}</div>
        <div class="ac-preview-stage">
          <img :src="imagePreview.dataUrl" :alt="imagePreview.filename" class="ac-preview-img" />
        </div>
        <div class="ac-prompt-file">{{ imagePreview.filename }}</div>
        <div class="ac-prompt-actions">
          <button type="button" class="ac-btn" @click="imagePreview = null">
            {{ messages.imagePreview.close }}
          </button>
          <button type="button" class="ac-btn active" @click="handleSavePreviewImage">
            {{ messages.imagePreview.save }}
          </button>
        </div>
      </section>
    </div>

    <!-- Lightweight non-blocking host notification (anchored bubble on Desktop, Toast on Android) -->
    <NotificationHost
      :notification="mainNotification"
      :platform="platform"
      :fallback-bar-rect="barRect"
    />

  </main>
</template>

<style scoped>
.ac-workspace-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
}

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
  width: min(640px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 32px) / var(--ac-ui-scale, 1)));
  max-height: min(720px, calc((100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 32px) / var(--ac-ui-scale, 1)));
}

.ac-preview-stage {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1 1 auto;
  min-height: 0;
  max-height: min(520px, calc((60vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px)) / var(--ac-ui-scale, 1)));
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
  max-height: min(480px, 100%);
  object-fit: contain;
  border-radius: 6px;
}

.ac-prompt-card {
  flex-shrink: 0;
  width: min(380px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 32px) / var(--ac-ui-scale, 1)));
  max-height: calc((100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 32px) / var(--ac-ui-scale, 1));
  overflow-y: auto;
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
