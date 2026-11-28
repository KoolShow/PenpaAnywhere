<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ControlBar, { type UnavailableReasonKey } from './components/ControlBar.vue';
import CanvasStage from './components/CanvasStage.vue';
import MediaElementView from './components/MediaElementView.vue';
import PerspectiveOverlay from './components/PerspectiveOverlay.vue';
import TransformGizmo from './components/TransformGizmo.vue';
import PenpaDockWindow from './components/PenpaDockWindow.vue';
import SettingsDialog from './components/SettingsDialog.vue';
import HotkeyWindow from './components/HotkeyWindow.vue';
import GlobalScaleWindow from './components/GlobalScaleWindow.vue';
import { DEFAULT_PENPA_MD3_CSS } from './core/defaultPenpaCss';
import { getCurrentMd3Tokens } from './core/theme';
import { safeAreaInsets } from './core/safeArea';
import { currentLocale, formatMessage, getPenpaLangCode, messages } from './core/i18n';
import { ROOT_WORLD_ID, type WorkspaceMode } from './core/world';
import {
  cloneQuad,
  inspectTargetSet,
  toCanvasImageMeta,
  type ImageElement,
} from './core/canvasItems';
import { awaitPendingMediaDbWrites } from './core/canvasMediaDb';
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
  supportsNativeTransparentOverlay,
  supportsOverlaySwitch,
  supportsScreenCapture,
  switchAndroidToImageActivity,
  switchAndroidToOverlayService,
  toggleOsDevtools,
  type AndroidScreenshotCompositeStatus,
} from './core/platform';
import {
  STORAGE_ERROR_EVENT,
  consumePendingStorageError,
  flushPersistedStateNow,
  loadPersistedState,
  patchPersistedState,
  type ButtonDisplayMode,
  type PersistedGridElement,
  type PersistedHotkeyWindowState,
  type StorageErrorKind,
} from './core/storage';
import { trapModalTabKey, useModalFocus } from './core/modalFocus';
import { useCanvasScene, type DockRefHandle, type OverlayRefHandle } from './composables/useCanvasScene';
import { useViewportNavigation } from './composables/useViewportNavigation';
import { useMediaImport } from './composables/useMediaImport';
import { useOverlaySync } from './composables/useOverlaySync';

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
const unavailableCardEl = ref<HTMLElement | null>(null);
const previewCardEl = ref<HTMLElement | null>(null);
const screenshotPromptCardEl = ref<HTMLElement | null>(null);
const highlightSettingKey = ref<'overlayFullCanvas' | null>(null);
const highlightSettingTick = ref(0);

const barRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const toolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hoverToolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });

const customCssEnabled = ref(savedState.customCssEnabled ?? true);
const customCss = ref(
  typeof savedState.customCss === 'string' ? savedState.customCss : DEFAULT_PENPA_MD3_CSS,
);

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

function isBlockingUiAt(x: number, y: number): boolean {
  const topEl = document.elementFromPoint(x, y);
  if (!topEl) return false;
  return !!topEl.closest(
    '.ac-control-bar, .ac-dock, .ac-hotkey-window, .ac-scale-window, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-viewport-hud',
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

const viewportNav = useViewportNavigation({
  initialViewport: savedState.canvasViewport,
  backdropMode,
  isAnyModalOpen: modalDialogOpen,
});

const scene = useCanvasScene({
  savedState,
  backdropMode,
  fullCanvasEnabled,
  effectiveViewportTransform: viewportNav.effectiveViewportTransform,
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
  effectiveViewportTransform: viewportNav.effectiveViewportTransform,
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

const overlaySync = useOverlaySync({
  platform,
  backdropMode,
  isAnyModalOpen: modalDialogOpen,
  gridElements: scene.gridElements,
  visibleElementsStable: scene.visibleElementsStable,
  sortedVisibleElements: scene.sortedVisibleElements,
  singleSelectedTarget: scene.singleSelectedTarget,
  hoveredToolbarTarget: scene.hoveredToolbarTarget,
  cropDraft: scene.cropDraft,
  effectiveViewportTransform: viewportNav.effectiveViewportTransform,
  gridOuterQuads: scene.gridOuterQuads,
  dockRects: scene.dockRects,
  barRect,
  toolbarRect,
  hoverToolbarRect,
  hotkeyWindowRect,
  scaleWindowRect,
  isDockEffectivelyVisible: scene.isDockEffectivelyVisible,
  overlayRefs: scene.overlayRefs,
});

syncOverlayHitRegionsFn = overlaySync.syncOverlayHitRegions;

const isAnyModalOpen = computed(
  () =>
    settingsOpen.value ||
    mediaImport.screenPickerOpen.value ||
    overlaySync.screenshotPromptOpen.value ||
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

useModalFocus(() => !!unavailableReasonKey.value, unavailableCardEl);
useModalFocus(() => !!imagePreview.value, previewCardEl);
useModalFocus(() => overlaySync.screenshotPromptOpen.value, screenshotPromptCardEl);

watch(
  alwaysOnTop,
  (pinned) => {
    void setOsAlwaysOnTop(pinned);
  },
  { immediate: true },
);

function syncPenpaThemeAndCssForBridge(b: PenpaIframeBridge) {
  b.setMd3Tokens?.(getCurrentMd3Tokens());
  b.setCustomCss?.(customCssEnabled.value ? customCss.value : '');
  b.setLanguage?.(getPenpaLangCode(currentLocale.value));
}

function syncAllPenpaThemeAndCss() {
  for (const b of scene.gridBridges.value.values()) {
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
      corners: cloneQuad(item.corners),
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
        .map(toCanvasImageMeta);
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

watch(settingsOpen, (open) => {
  if (open) overlaySync.refreshAndroidScreenshotStatus();
});

watch(
  [
    backdropMode,
    overlayFullCanvas,
    settingsOpen,
    mediaImport.screenPickerOpen,
    overlaySync.screenshotPromptOpen,
    imagePreview,
    unavailableReasonKey,
    layersVisible,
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
  ],
  () => {
    overlaySync.scheduleSyncOverlayHitRegions();
  },
  { deep: true },
);

watch(backdropMode, async (mode) => {
  if (mode === 'overlay') {
    await setOsFullscreenOverlay(true);
  } else {
    await setOsClickThrough(false);
    await setOsFullscreenOverlay(false);
  }
});

function flushAllStateNow() {
  flushPersistedStateNow();
  for (const b of scene.gridBridges.value.values()) {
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
  }
});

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
    if (overlaySync.screenshotPromptOpen.value) {
      e.preventDefault();
      overlaySync.handleRespondScreenshotPrompt('later');
      return;
    }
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

  const b = scene.activeBridge.value;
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
  viewportNav.spacePanning.value = false;
  viewportNav.endMiddlePan();
  scene.handleWindowFocusLostScene();
}

function onWindowBlur() {
  viewportNav.spacePanning.value = false;
  viewportNav.endMiddlePan();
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
      '.ac-gizmo-layer, .ac-canvas-item, .ac-crop-ghost, .ac-draw-hit-poly, .ac-layers-scroll, .ac-layers-add-row, .ac-hotkey-window, .ac-scale-window',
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

onMounted(async () => {
  scene.applyInitialGridViewportLayoutIfNeeded();
  handleStorageErrorDetail(consumePendingStorageError());
  window.addEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  window.addEventListener('focusin', onGlobalFocusIn, true);
  window.addEventListener('resize', onViewportResizeForHost);
  window.visualViewport?.addEventListener('resize', onViewportResizeForHost);
  window.screen?.orientation?.addEventListener?.('change', onViewportResizeForHost);
  window.addEventListener(STORAGE_ERROR_EVENT, onStorageErrorEvent);
  window.addEventListener('paste', mediaImport.onPaste);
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
  window.__PENPAANYWHERE_CAPTURE_OVERLAY__ = overlaySync.captureAllVisibleGridsOverlayPng;
  window.__PENPAANYWHERE_ON_SCREENSHOT_PROMPT__ = (fileName: string) => {
    overlaySync.screenshotPromptFile.value = fileName || '';
    overlaySync.screenshotPromptOpen.value = true;
  };
  window.__PENPAANYWHERE_ON_SCREENSHOT_STATUS__ = (status: AndroidScreenshotCompositeStatus) => {
    overlaySync.androidScreenshotStatus.value = status;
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
    } catch {
      // ignore
    }
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      unlistenWindowFocus = await getCurrentWindow().onFocusChanged(({ payload: focused }) => {
        if (!focused) handleWindowFocusLost();
      });
    } catch {
      // ignore
    }
    await overlaySync.syncOverlayHitRegions();
  }
  if (platform === 'android-overlay') {
    overlaySync.refreshAndroidScreenshotStatus();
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
  delete window.__PENPAANYWHERE_ON_ANDROID_IMAGE__;
  delete window.__PENPAANYWHERE_ON_CLICK_THROUGH__;
  delete window.__PENPAANYWHERE_FLUSH_STORAGE__;
  delete window.__PENPAANYWHERE_FLUSH_ALL_ASYNC__;
  delete window.__PENPAANYWHERE_CAPTURE_OVERLAY__;
  delete window.__PENPAANYWHERE_ON_SCREENSHOT_PROMPT__;
  delete window.__PENPAANYWHERE_ON_SCREENSHOT_STATUS__;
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
  if (toastTimer) {
    window.clearTimeout(toastTimer);
    toastTimer = 0;
  }
  window.removeEventListener('pointerdown', onGlobalPointerDownDeselect, true);
  window.removeEventListener('focusin', onGlobalFocusIn, true);
  window.removeEventListener('resize', onViewportResizeForHost);
  window.visualViewport?.removeEventListener('resize', onViewportResizeForHost);
  window.screen?.orientation?.removeEventListener?.('change', onViewportResizeForHost);
  window.removeEventListener(STORAGE_ERROR_EVENT, onStorageErrorEvent);
  window.removeEventListener('paste', mediaImport.onPaste);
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

    <div class="ac-workspace-layer" :inert="isAnyModalOpen">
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
      <template v-for="el in scene.visibleElementsStable.value" :key="el.id">
        <PerspectiveOverlay
          v-if="el.kind === 'grid'"
          :ref="(inst) => scene.setOverlayRef(el.id, inst as unknown as OverlayRefHandle | null)"
          :element="el"
          :bridge="scene.gridBridges.value.get(el.id) ?? null"
          :has-dom-backdrop="hasDomBackdrop"
          :viewport-transform="viewportNav.effectiveViewportTransform.value"
          :selected="scene.isElementVisuallySelected(el.id)"
          :multi-selected="scene.selectedTargetIds.value.length >= 2 && scene.isElementVisuallySelected(el.id)"
          :grouped="fullCanvasEnabled && !!scene.getGroupForElement(el.id)"
          :crop-draft="scene.cropDraft.value?.elementId === el.id ? scene.cropDraft.value : null"
          :space-panning="backdropMode === 'canvas' && viewportNav.spacePanning.value"
          @select="scene.selectElement"
          @focus-multi-member="scene.focusMultiMember"
          @draw-interact="scene.onGridDrawInteract"
          @move-start="scene.handleMoveStart"
          @translate-by="scene.handleTranslateBy"
          @move-end="scene.handleMoveEnd"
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
          :viewport-transform="viewportNav.effectiveViewportTransform.value"
          :selected="scene.isElementVisuallySelected(el.id)"
          :multi-selected="scene.selectedTargetIds.value.length >= 2 && scene.isElementVisuallySelected(el.id)"
          :grouped="fullCanvasEnabled && !!scene.getGroupForElement(el.id)"
          :crop-draft="scene.cropDraft.value?.elementId === el.id ? scene.cropDraft.value : null"
          :space-panning="backdropMode === 'canvas' && viewportNav.spacePanning.value"
          @select="scene.selectElement"
          @focus-multi-member="scene.focusMultiMember"
          @move-start="scene.handleMoveStart"
          @translate-by="scene.handleTranslateBy"
          @move-end="scene.handleMoveEnd"
          @update-corners="scene.updateElementCorners"
          @update-crop-draft="scene.updateCropDraft"
          @update-natural-size="mediaImport.handleMediaNaturalSizeChange"
          @toggle-crop="(id) => { if (fullCanvasEnabled && scene.getGroupForElement(id)) return; scene.cropDraft.value?.elementId === id ? scene.cancelCropDraft() : scene.startCropMode(id); }"
        />
      </template>

      <!-- Unified Transform / Crop / Lock / Group Gizmo + Floating Context Toolbar -->
      <TransformGizmo
        :selected-targets="scene.selectedTargets.value"
        :crop-draft="scene.cropDraft.value"
        :hovered-target="scene.hoveredToolbarTarget.value"
        :linked-highlight-quad="scene.linkedHighlightGridQuad.value"
        :viewport-transform="viewportNav.effectiveViewportTransform.value"
        :show-layer-order-actions="fullCanvasEnabled"
        :allow-delete="fullCanvasEnabled"
        :button-display-mode="buttonDisplayMode"
        :grid-bounds="scene.selectedElement.value?.kind === 'grid' ? scene.gridBoundsMap.value.get(scene.selectedElement.value.id) : undefined"
        @resize-start="scene.handleResizeStart"
        @resize-end="scene.handleResizeEnd"
        @update-element="scene.updateTarget"
        @update-quad-mode="scene.updateElementQuadMode"
        @reset-size="scene.resetTargetsSize"
        @start-crop="scene.startCropMode"
        @update-crop-draft="scene.updateCropDraft"
        @commit-crop="scene.commitCropDraft"
        @cancel-crop="scene.cancelCropDraft"
        @group-selected="scene.groupSelectedTargets"
        @ungroup-target="scene.ungroupTarget"
        @toggle-visible="(ids) => scene.toggleTargetsVisible(ids, 'toolbar')"
        @toggle-passthrough="scene.toggleElementPassThrough"
        @toggle-dock="scene.toggleTargetsDock"
        @bring-front="scene.bringTargetsFront"
        @send-back="scene.sendTargetsBack"
        @remove-element="scene.removeTargets"
        @lock-element="scene.lockTargets"
        @unlock-element="scene.handleUnlockElement"
        @toolbar-bounds-change="(r) => (toolbarRect = r)"
        @hover-toolbar-bounds-change="(r) => (hoverToolbarRect = r)"
      />

      <!-- Independent Penpa+ Tool Windows (one per GridElement) -->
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

      <!-- Independent Draggable Non-Blocking Shortcut Window -->
      <HotkeyWindow
        v-model:visible="hotkeyWindowOpen"
        v-model:hotkey="simpleOverlayResetHotkey"
        :initial-state="hotkeyWindowState"
        :global-scale="globalScale"
        @state-change="(st) => (hotkeyWindowState = st)"
        @bounds-change="(r) => (hotkeyWindowRect = r)"
      />

      <!-- Independent Draggable Non-Blocking Global Scale Window -->
      <GlobalScaleWindow
        v-model:visible="scaleWindowOpen"
        v-model:global-scale="globalScale"
        @bounds-change="(r) => (scaleWindowRect = r)"
      />

      <!-- Global MD3 Control Bar -->
      <ControlBar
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
        @update:backdrop-mode="handleBackdropModeUpdate"
        @unavailable-click="handleUnavailableClick"
        @add-grid="() => scene.addPenpaGrid()"
        @add-image="mediaImport.triggerImagePicker"
        @add-screen="mediaImport.addScreenProjection"
        @select-element="scene.selectElement"
        @toggle-visible="(id) => scene.toggleTargetsVisible([id], 'layers')"
        @toggle-lock="scene.toggleElementLock"
        @toggle-passthrough="scene.toggleElementPassThrough"
        @toggle-dock="scene.toggleGridDock"
        @move-up="(id) => scene.moveElementLayerOrder(id, 'up')"
        @move-down="(id) => scene.moveElementLayerOrder(id, 'down')"
        @reorder-element="scene.reorderElementLayerOrder"
        @remove-element="scene.removeElement"
        @rename-element="scene.renameTarget"
        @open-settings="openSettings()"
        @close-overlay="handleCloseOverlay"
        @bounds-change="(r) => (barRect = r)"
      />
    </div>

    <!-- Settings Modal -->
    <SettingsDialog
      v-model:open="settingsOpen"
      v-model:custom-css-enabled="customCssEnabled"
      v-model:custom-css="customCss"
      v-model:button-display-mode="buttonDisplayMode"
      v-model:global-scale="globalScale"
      v-model:penpa-scale="penpaScale"
      v-model:penpa-blur-opacity="penpaBlurOpacity"
      v-model:overlay-full-canvas="overlayFullCanvas"
      v-model:show-unavailable-options="showUnavailableOptions"
      :platform="platform"
      :highlight-key="highlightSettingKey"
      :highlight-tick="highlightSettingTick"
      :android-screenshot-status="overlaySync.androidScreenshotStatus.value"
      @unavailable-click="handleUnavailableClick"
      @open-hotkeys="settingsOpen = false; hotkeyWindowOpen = true"
      @open-global-scale="settingsOpen = false; scaleWindowOpen = true"
      @toggle-android-screenshot-composite="overlaySync.handleToggleAndroidScreenshotComposite"
      @request-android-all-files="overlaySync.handleRequestAndroidAllFiles"
    />

    <!-- Unavailable Option Explanation Dialog -->
    <div
      v-if="unavailableDialogInfo"
      class="ac-prompt-backdrop ac-unavailable-backdrop"
      @pointerdown.self="unavailableReasonKey = null"
    >
      <section
        ref="unavailableCardEl"
        class="ac-prompt-card"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="messages.unavailable.ariaLabel"
        @keydown="trapModalTabKey($event, unavailableCardEl)"
      >
        <div class="ac-prompt-title">{{ unavailableDialogInfo.title }}</div>
        <p class="ac-prompt-body">{{ unavailableDialogInfo.body }}</p>
        <div class="ac-prompt-actions">
          <button type="button" class="ac-btn active" @click="unavailableReasonKey = null">
            {{ messages.unavailable.ok }}
          </button>
        </div>
      </section>
    </div>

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

    <!-- Lightweight non-blocking host Toast -->
    <div v-if="toastMessage" class="ac-host-toast" role="status" aria-live="polite">
      {{ toastMessage }}
    </div>

    <!-- First-time Android Screenshot Auto-Composite Prompt -->
    <div
      v-if="overlaySync.screenshotPromptOpen.value"
      class="ac-prompt-backdrop"
      @pointerdown.self="overlaySync.handleRespondScreenshotPrompt('later')"
    >
      <section
        ref="screenshotPromptCardEl"
        class="ac-prompt-card"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="messages.screenshotPrompt.ariaLabel"
        @keydown="trapModalTabKey($event, screenshotPromptCardEl)"
      >
        <div class="ac-prompt-title">{{ messages.screenshotPrompt.title }}</div>
        <p class="ac-prompt-body">{{ messages.screenshotPrompt.body }}</p>
        <div v-if="overlaySync.screenshotPromptFile.value" class="ac-prompt-file">
          {{ overlaySync.screenshotPromptFile.value }}
        </div>
        <div class="ac-prompt-actions">
          <button type="button" class="ac-btn" @click="overlaySync.handleRespondScreenshotPrompt('dismiss')">
            {{ messages.screenshotPrompt.dismiss }}
          </button>
          <button type="button" class="ac-btn" @click="overlaySync.handleRespondScreenshotPrompt('later')">
            {{ messages.screenshotPrompt.later }}
          </button>
          <button type="button" class="ac-btn active" @click="overlaySync.handleRespondScreenshotPrompt('enable')">
            {{ messages.screenshotPrompt.enable }}
          </button>
        </div>
      </section>
    </div>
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

/* Material Design 3 Snackbar */
.ac-host-toast {
  position: fixed;
  left: 50%;
  bottom: calc(20px + var(--ac-safe-bottom, 0px));
  transform: translateX(-50%) scale(var(--ac-ui-scale, 1));
  transform-origin: bottom center;
  z-index: 1300;
  max-width: min(460px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 32px) / var(--ac-ui-scale, 1)));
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
