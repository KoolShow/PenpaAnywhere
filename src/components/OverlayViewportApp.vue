<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import ControlBar from './ControlBar.vue';
import PerspectiveOverlay from './PerspectiveOverlay.vue';
import MediaElementView from './MediaElementView.vue';
import TransformGizmo from './TransformGizmo.vue';
import SettingsDialog from './SettingsDialog.vue';
import GlobalScaleWindow from './GlobalScaleWindow.vue';
import HotkeyWindow from './HotkeyWindow.vue';
import UnavailableDialog from './UnavailableDialog.vue';
import NotificationHost from './NotificationHost.vue';
import { loadCanvasImageBlob } from '../core/canvasMediaDb';
import type { PenpaIframeBridge } from '../core/penpaBridge';
import { rectToQuad, type Point2D } from '../core/homography';
import {
  computeCombinedWorldQuad,
  getDescendantLeafIds,
  inspectTargetSet,
  type CropDraft,
  type ElementGroup,
  type GridElement,
  type GroupSelectionTarget,
  type ImageElement,
  type SelectableTarget,
  type WorldElement,
} from '../core/canvasItems';
import {
  monitorToViewportTransform,
  type MonitorDescriptor,
  type WorkspaceMode,
  type WorldViewportTransform,
} from '../core/world';
import { getIsDebugBuild, toggleOsDevtools } from '../core/platform';
import { matchesHotkey } from '../core/hotkey';
import { currentLocale, setLocale } from '../core/i18n';
import {
  customHue,
  dynamicColorEnabled,
  setCustomHue,
  setDynamicColorEnabled,
  setThemeMode,
  themeMode,
} from '../core/theme';
import { getExpectedWindowLabel, parseCurrentWindowRole } from '../core/windowRole';
import { getOpenerSharedHost } from '../core/sharedHost';
import { focusWindow, notifyViewportReady } from '../core/multiMonitor';
import { useViewportProjection } from '../composables/useViewportProjection';
import { useOverlaySync } from '../composables/useOverlaySync';
import type {
  WorldCommand,
  WorldGeometryDelta,
  WorldStateSnapshot,
} from '../core/worldSync';

const roleDesc = parseCurrentWindowRole();
const monitorId = roleDesc.monitorId ?? '';
const myWindowLabel = getExpectedWindowLabel();
const openerHost = getOpenerSharedHost();

const snapshot = ref<WorldStateSnapshot | null>(openerHost?.getWorldState() ?? null);
const isDebugBuild = ref(false);
const localHoveredTargetId = ref<string | null>(null);
const localScreenPickerOpen = ref(false);
const fileInputEl = ref<HTMLInputElement | null>(null);
const canScreenCapture = Boolean(navigator.mediaDevices?.getDisplayMedia);
const localImageUrls = ref<Map<string, string>>(new Map());
const dockBridges = ref<Map<string, PenpaIframeBridge>>(new Map());
const gridOuterQuads = ref<Map<string, [Point2D, Point2D, Point2D, Point2D]>>(new Map());

const barRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const toolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hoverToolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hotkeyWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const scaleWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const emptyDockRects = ref<Map<string, { x: number; y: number; w: number; h: number }>>(new Map());
const activeCropDraft = computed<CropDraft | null>(() => snapshot.value?.cropDraft ?? null);

function dispatch(cmd: WorldCommand) {
  openerHost?.dispatchWorldCommand(cmd);
}

const myMonitor = computed<MonitorDescriptor | null>(() => {
  const list = snapshot.value?.monitors ?? [];
  return list.find((m) => m.id === monitorId) ?? null;
});

const monitorsRef = computed<MonitorDescriptor[]>(() => snapshot.value?.monitors ?? []);
const backdropMode = computed<WorkspaceMode>(() => snapshot.value?.workspaceMode ?? 'overlay');
const isDesktopCoordSpace = computed(() => snapshot.value?.coordMode === 'desktop');

const viewportTransform = computed<WorldViewportTransform>(() => {
  if (myMonitor.value) {
    return monitorToViewportTransform(myMonitor.value);
  }
  return { offsetX: 0, offsetY: 0, zoom: 1 };
});

const worldElements = computed<WorldElement[]>(() => {
  const raw = snapshot.value?.elements ?? [];
  return raw.map((el) => {
    if (el.kind === 'image') {
      return {
        ...el,
        src: localImageUrls.value.get(el.id) ?? el.src,
      } as ImageElement;
    }
    return el as WorldElement;
  });
});

const gridElements = computed<GridElement[]>(() =>
  worldElements.value.filter((el): el is GridElement => el.kind === 'grid'),
);

function makeGroupTarget(g: ElementGroup, members: WorldElement[]): GroupSelectionTarget {
  let maxZ = -Infinity;
  let minZ = Infinity;
  let gridCount = 0;
  let dockVisible = false;
  for (const m of members) {
    if (m.zIndex > maxZ) maxZ = m.zIndex;
    if (m.zIndex < minZ) minZ = m.zIndex;
    if (m.kind === 'grid') {
      gridCount += 1;
      if (m.dockVisible) dockVisible = true;
    }
  }
  const corners =
    computeCombinedWorldQuad(members) ??
    rectToQuad({ x: 0, y: 0, w: 1, h: 1 });
  return {
    id: g.id,
    kind: 'group',
    label: g.label,
    memberIds: [...g.memberIds],
    members,
    corners,
    zIndex: Number.isFinite(maxZ) ? maxZ : 1,
    minZIndex: Number.isFinite(minZ) ? minZ : 1,
    visible: g.visible,
    locked: g.locked,
    passThrough: g.passThrough,
    hasGrid: gridCount > 0,
    gridCount,
    dockVisible,
  };
}

const groupedElementIdSet = computed<Set<string>>(() => {
  const groups = snapshot.value?.groups ?? [];
  const elementIdSet = new Set(worldElements.value.map((el) => el.id));
  const set = new Set<string>();
  for (const g of groups) {
    for (const lid of getDescendantLeafIds(g.id, groups, elementIdSet)) {
      set.add(lid);
    }
  }
  return set;
});

const activeLayerTargets = computed<SelectableTarget[]>(() => {
  const groups = snapshot.value?.groups ?? [];
  const elById = new Map(worldElements.value.map((el) => [el.id, el]));
  const elementIdSet = new Set(elById.keys());
  const childGroupIds = new Set<string>();
  for (const g of groups) {
    for (const mid of g.memberIds) {
      if (!elementIdSet.has(mid)) childGroupIds.add(mid);
    }
  }
  const groupedIds = new Set<string>();
  const out: SelectableTarget[] = [];
  for (const g of groups) {
    if (childGroupIds.has(g.id)) continue;
    const leafIds = getDescendantLeafIds(g.id, groups, elementIdSet);
    const members: WorldElement[] = [];
    for (const lid of leafIds) {
      const el = elById.get(lid);
      if (el) {
        members.push(el);
        groupedIds.add(el.id);
      }
    }
    if (members.length === 0) continue;
    out.push(makeGroupTarget(g as ElementGroup, members));
  }
  for (const el of worldElements.value) {
    if (!groupedIds.has(el.id)) out.push(el);
  }
  return out.sort((a, b) => a.zIndex - b.zIndex);
});

const selectedIdSet = computed(() => new Set(snapshot.value?.selectedTargetIds ?? []));

const selectedTargets = computed<SelectableTarget[]>(() =>
  activeLayerTargets.value.filter((t) => selectedIdSet.value.has(t.id)),
);

const hiddenAttachedTargetIds = computed<Set<string>>(
  () => new Set(snapshot.value?.hiddenAttachedTargetIds ?? []),
);

const activeDraggingElementIds = computed<Set<string>>(
  () => new Set(snapshot.value?.activeDraggingElementIds ?? []),
);

const toolbarHiddenTargetIds = computed<Set<string>>(
  () => new Set(snapshot.value?.toolbarHiddenTargetIds ?? []),
);

const projection = useViewportProjection({
  elements: worldElements,
  activeLayerTargets,
  selectedTargets,
  hiddenAttachedTargetIds,
  activeDraggingElementIds,
  toolbarHiddenTargetIds,
  isDesktopCoordSpace,
  monitor: myMonitor,
  monitors: monitorsRef,
  viewportTransform,
});

const gizmoSelectedTargets = computed<SelectableTarget[]>(() =>
  projection.showSelectionToolbarOnMonitor.value && selectedTargets.value.length >= 2
    ? selectedTargets.value
    : projection.selectedTargetsOnMonitor.value,
);

const singleSelectedTarget = computed<SelectableTarget | null>(() =>
  gizmoSelectedTargets.value.length === 1 ? gizmoSelectedTargets.value[0] : null,
);

const hoveredTarget = computed<SelectableTarget | null>(() => {
  const hid = localHoveredTargetId.value;
  if (!hid) return null;
  if (selectedIdSet.value.has(hid)) return null;
  const target = activeLayerTargets.value.find((t) => t.id === hid) ?? null;
  if (!target || projection.isTargetTemporarilyHidden(target.id)) return null;
  return target;
});

const showControlBarHere = computed<boolean>(
  () => Boolean(myMonitor.value && snapshot.value?.activeControlBarMonitorId === myMonitor.value.id),
);

const isModalHere = computed<boolean>(
  () => Boolean(myMonitor.value && snapshot.value?.modalMonitorId === myMonitor.value.id),
);

const isAnyModalOpenHere = computed<boolean>(
  () =>
    localScreenPickerOpen.value ||
    (isModalHere.value &&
      Boolean(snapshot.value?.settingsOpen || snapshot.value?.unavailableReasonKey)),
);

const fullCanvasEnabled = computed<boolean>(
  () =>
    snapshot.value?.workspaceMode === 'canvas' || Boolean(snapshot.value?.overlayFullCanvas),
);

const overlaySync = useOverlaySync({
  platform: 'tauri',
  targetLabel: myWindowLabel,
  backdropMode,
  isAnyModalOpen: isAnyModalOpenHere,
  gridElements,
  sortedVisibleElements: projection.sortedVisibleElementsOnMonitor,
  singleSelectedTarget,
  hoveredToolbarTarget: hoveredTarget,
  cropDraft: activeCropDraft,
  effectiveViewportTransform: viewportTransform,
  gridOuterQuads,
  dockRects: emptyDockRects,
  barRect,
  toolbarRect,
  hoverToolbarRect,
  hotkeyWindowRect,
  scaleWindowRect,
  isDockEffectivelyVisible: () => false,
});

watch(
  () => snapshot.value?.globalScale ?? 1,
  (scale) => {
    document.documentElement.style.setProperty('--ac-ui-scale', String(scale));
  },
  { immediate: true },
);

let syncingFromHost = false;

watch(
  snapshot,
  (snap) => {
    if (!snap) return;
    syncingFromHost = true;
    try {
      if (snap.locale && snap.locale !== currentLocale.value) setLocale(snap.locale);
      if (snap.themeMode !== themeMode.value) setThemeMode(snap.themeMode);
      if (snap.dynamicColor !== dynamicColorEnabled.value) setDynamicColorEnabled(snap.dynamicColor);
      if (snap.customHue !== customHue.value) setCustomHue(snap.customHue);
    } finally {
      syncingFromHost = false;
    }
  },
  { immediate: true },
);

watch([themeMode, dynamicColorEnabled, customHue, currentLocale], () => {
  if (syncingFromHost || !isModalHere.value || !snapshot.value?.settingsOpen) return;
  if (themeMode.value !== snapshot.value.themeMode) {
    dispatch({ type: 'set-theme-mode', mode: themeMode.value });
  }
  if (dynamicColorEnabled.value !== snapshot.value.dynamicColor) {
    dispatch({ type: 'set-dynamic-color', enabled: dynamicColorEnabled.value });
  }
  if (customHue.value !== snapshot.value.customHue) {
    dispatch({ type: 'set-custom-hue', hue: customHue.value });
  }
  if (currentLocale.value !== snapshot.value.locale) {
    dispatch({ type: 'set-locale', locale: currentLocale.value });
  }
});

const hasSecondaryModalOrToolWindow = computed<boolean>(
  () =>
    isAnyModalOpenHere.value ||
    (isModalHere.value && Boolean(snapshot.value?.scaleWindowOpen || snapshot.value?.hotkeyWindowOpen)),
);

watch(hasSecondaryModalOrToolWindow, (open) => {
  if (open) {
    void focusWindow(myWindowLabel);
  }
});

// Hydrate IndexedDB blobs for any image elements so MediaElementView renders cleanly on secondary monitors.
watch(
  () =>
    (snapshot.value?.elements ?? [])
      .filter((e) => e.kind === 'image')
      .map((e) => e.id)
      .join(','),
  async () => {
    const imgs = (snapshot.value?.elements ?? []).filter((e) => e.kind === 'image');
    const keepIds = new Set(imgs.map((e) => e.id));
    const next = new Map(localImageUrls.value);
    let mutated = false;
    for (const [id, url] of Array.from(next.entries())) {
      if (!keepIds.has(id)) {
        URL.revokeObjectURL(url);
        next.delete(id);
        mutated = true;
      }
    }
    for (const img of imgs) {
      if (next.has(img.id)) continue;
      try {
        const blob = await loadCanvasImageBlob(img.id);
        if (blob) {
          next.set(img.id, URL.createObjectURL(blob));
          mutated = true;
        }
      } catch {
        // IndexedDB temporarily unavailable
      }
    }
    if (mutated) localImageUrls.value = next;
  },
  { immediate: true },
);

watch(
  [
    snapshot,
    barRect,
    toolbarRect,
    hoverToolbarRect,
    hotkeyWindowRect,
    scaleWindowRect,
    isAnyModalOpenHere,
  ],
  () => {
    overlaySync.scheduleSyncOverlayHitRegions();
  },
  { deep: false },
);

function applyGeometryDelta(delta: WorldGeometryDelta) {
  if (!snapshot.value) return;
  const byId = new Map(delta.elements.map((e) => [e.id, e.corners]));
  for (const el of snapshot.value.elements) {
    const next = byId.get(el.id);
    if (next) {
      el.corners = next;
    }
  }
  overlaySync.scheduleSyncOverlayHitRegions();
}

function onRootPointerDown(ev: PointerEvent) {
  const target = ev.target as HTMLElement | null;
  if (
    target?.closest(
      '.ac-control-bar, .ac-element-toolbar, .ac-gizmo-layer, .ac-canvas-item, .ac-crop-ghost, .ac-draw-hit-poly, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-hotkey-window, .ac-scale-window',
    )
  ) {
    return;
  }
  dispatch({ type: 'clear-selection' });
}

function onRootDragOver(ev: DragEvent) {
  ev.preventDefault();
}

function onRootDrop(ev: DragEvent) {
  ev.preventDefault();
  openerHost?.forwardDrop(ev.dataTransfer, monitorId);
}

function handleAddImage() {
  fileInputEl.value?.click();
}

function onLocalFileSelected(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  if (files.length > 0) {
    openerHost?.importImageFiles(files, monitorId);
  }
  input.value = '';
}

async function handleAddScreenProjection() {
  if (!navigator.mediaDevices?.getDisplayMedia || !openerHost) return;
  try {
    localScreenPickerOpen.value = true;
    await overlaySync.syncOverlayHitRegions();
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 } },
      audio: false,
    });
    await openerHost.addScreenStream(stream, monitorId);
  } catch {
    // User cancelled capture dialog
  } finally {
    localScreenPickerOpen.value = false;
    await overlaySync.syncOverlayHitRegions();
  }
}

function isEditableElement(el: Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

function pointInUiRect(
  x: number,
  y: number,
  r: { x: number; y: number; w: number; h: number },
  pad = 0,
): boolean {
  return r.w > 0 && r.h > 0 && x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
}

function onWindowPaste(ev: ClipboardEvent) {
  if (isAnyModalOpenHere.value) return;
  if (isEditableElement(document.activeElement)) return;
  if (openerHost?.forwardDrop(ev.clipboardData, monitorId)) {
    ev.preventDefault();
  }
}

function onWindowKey(type: 'keydown' | 'keyup', ev: KeyboardEvent) {
  if (type === 'keydown' && ev.key === 'F12' && isDebugBuild.value) {
    ev.preventDefault();
    void toggleOsDevtools(myWindowLabel);
    return;
  }
  const snap = snapshot.value;
  if (!snap) return;
  if (type === 'keydown' && ev.key === 'Escape') {
    if (snap.unavailableReasonKey) {
      dispatch({ type: 'close-unavailable' });
    } else if (snap.settingsOpen) {
      dispatch({ type: 'close-settings' });
    } else if (snap.scaleWindowOpen) {
      dispatch({ type: 'close-global-scale' });
    } else if (snap.hotkeyWindowOpen) {
      dispatch({ type: 'close-hotkeys' });
    } else if (snap.cropDraft) {
      dispatch({ type: 'cancel-crop' });
    } else if (snap.selectedTargetIds.length > 0) {
      dispatch({ type: 'clear-selection' });
    }
    return;
  }
  if (
    type === 'keydown' &&
    snap.simpleOverlayResetHotkey &&
    !snap.overlayFullCanvas &&
    snap.workspaceMode === 'overlay' &&
    !isAnyModalOpenHere.value &&
    !ev.repeat &&
    !isEditableElement(document.activeElement) &&
    matchesHotkey(ev, snap.simpleOverlayResetHotkey)
  ) {
    ev.preventDefault();
    dispatch({ type: 'reset-simple-overlay-workspace' });
    return;
  }
  if (isAnyModalOpenHere.value) return;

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
      'button, a, [role="button"], [role="slider"], [role="switch"], [role="option"], [contenteditable="true"], .ac-control-bar, .ac-hotkey-window, .ac-scale-window, .ac-element-toolbar',
    )
  ) {
    return;
  }

  if (type === 'keydown' && (ev.code === 'Delete' || ev.code === 'Backspace')) {
    const unlockedSelected = selectedTargets.value.filter((t) => !t.locked);
    const canDeleteSel =
      unlockedSelected.length > 0 &&
      inspectTargetSet(unlockedSelected, fullCanvasEnabled.value).canDelete;
    if (canDeleteSel) {
      ev.preventDefault();
      dispatch({ type: 'remove-targets', targetIds: unlockedSelected.map((t) => t.id) });
      return;
    }
  }

  openerHost?.dispatchKeyToActiveBridge(type, {
    key: ev.key,
    code: ev.code,
    keyCode: ev.keyCode,
    ctrlKey: ev.ctrlKey,
    shiftKey: ev.shiftKey,
    altKey: ev.altKey,
    metaKey: ev.metaKey,
    repeat: ev.repeat,
  });
}

function onWindowKeyDown(ev: KeyboardEvent) {
  onWindowKey('keydown', ev);
}

function onWindowKeyUp(ev: KeyboardEvent) {
  onWindowKey('keyup', ev);
}

const secondaryNotification = computed(() => {
  const n = snapshot.value?.hostToast;
  if (!n) return null;
  if (n.monitorId) return n.monitorId === monitorId ? n : null;
  return showControlBarHere.value || isModalHere.value ? n : null;
});

function onLocalPointerForAnchor(ev: PointerEvent) {
  openerHost?.recordInteractionAnchor(ev.clientX, ev.clientY, monitorId);
}

function onWindowFocus() {
  openerHost?.notifyChildFocus(myWindowLabel);
}

function onWindowBlur() {
  openerHost?.notifyChildBlur(myWindowLabel);
}

function onContextMenu(ev: MouseEvent) {
  if (!isDebugBuild.value) ev.preventDefault();
}

const cleanups: Array<() => void> = [];

onMounted(() => {
  void getIsDebugBuild().then((v) => {
    isDebugBuild.value = v;
  });
  if (openerHost) {
    // Hydrate existing dock bridges for zero-copy WebGL rendering
    for (const g of gridElements.value) {
      const b = openerHost.getDockBridge(g.id);
      if (b) dockBridges.value.set(g.id, b);
    }
    cleanups.push(
      openerHost.subscribeWorldState((next) => {
        snapshot.value = next;
      }),
    );
    cleanups.push(
      openerHost.subscribeGeometryDelta((delta) => {
        applyGeometryDelta(delta);
      }),
    );
    cleanups.push(
      openerHost.subscribeDockBridge((gid, bridge) => {
        const next = new Map(dockBridges.value);
        if (bridge) next.set(gid, bridge);
        else next.delete(gid);
        dockBridges.value = next;
      }),
    );
    cleanups.push(
      openerHost.subscribeOverlayCursor(myWindowLabel, (x, y) => {
        if (x < -5000 || y < -5000) {
          localHoveredTargetId.value = null;
          return;
        }
        if (localHoveredTargetId.value && pointInUiRect(x, y, hoverToolbarRect.value, 10)) {
          return;
        }
        if (
          pointInUiRect(x, y, barRect.value, 4) ||
          pointInUiRect(x, y, toolbarRect.value, 4) ||
          pointInUiRect(x, y, scaleWindowRect.value, 4) ||
          pointInUiRect(x, y, hotkeyWindowRect.value, 4)
        ) {
          localHoveredTargetId.value = null;
          return;
        }
        localHoveredTargetId.value = projection.evaluateHoverLockedTargetAt(x, y, selectedIdSet.value);
      }),
    );
  }
  window.addEventListener('pointerdown', onLocalPointerForAnchor, true);
  window.addEventListener('pointerup', onLocalPointerForAnchor, true);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onWindowKeyDown);
  window.addEventListener('keyup', onWindowKeyUp);
  window.addEventListener('paste', onWindowPaste);
  window.addEventListener('contextmenu', onContextMenu);
  void notifyViewportReady(myWindowLabel);
  overlaySync.scheduleSyncOverlayHitRegions();
});

onBeforeUnmount(() => {
  overlaySync.cancelSyncOverlayHitRegions();
  for (const fn of cleanups) fn();
  cleanups.length = 0;
  for (const url of localImageUrls.value.values()) {
    URL.revokeObjectURL(url);
  }
  localImageUrls.value.clear();
  window.removeEventListener('pointerdown', onLocalPointerForAnchor, true);
  window.removeEventListener('pointerup', onLocalPointerForAnchor, true);
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('keydown', onWindowKeyDown);
  window.removeEventListener('keyup', onWindowKeyUp);
  window.removeEventListener('paste', onWindowPaste);
  window.removeEventListener('contextmenu', onContextMenu);
});
</script>

<template>
  <main
    v-if="snapshot"
    class="ac-root"
    @pointerdown="onRootPointerDown"
    @dragenter.prevent
    @dragover="onRootDragOver"
    @drop="onRootDrop"
  >
    <input
      ref="fileInputEl"
      type="file"
      accept="image/*"
      multiple
      style="display: none"
      @change="onLocalFileSelected"
    />
    <div class="ac-workspace-layer" :inert="isAnyModalOpenHere">
      <template v-for="el in projection.sortedVisibleElementsOnMonitor.value" :key="el.id">
        <PerspectiveOverlay
          v-if="el.kind === 'grid'"
          :element="el"
          :bridge="dockBridges.get(el.id) ?? null"
          :has-dom-backdrop="fullCanvasEnabled"
          :viewport-transform="viewportTransform"
          :selected="selectedIdSet.has(el.id)"
          :multi-selected="snapshot.selectedTargetIds.length >= 2 && selectedIdSet.has(el.id)"
          :grouped="fullCanvasEnabled && groupedElementIdSet.has(el.id)"
          :crop-draft="activeCropDraft?.elementId === el.id ? activeCropDraft : null"
          :space-panning="false"
          @select="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
          @focus-multi-member="(id) => dispatch({ type: 'focus-multi-member', targetId: id })"
          @draw-interact="dispatch({ type: 'grid-draw-interact', gridId: el.id })"
          @move-start="(id) => dispatch({ type: 'move-start', leafId: id })"
          @translate-by="(id, dx, dy) => dispatch({ type: 'translate-by', leafId: id, dxWorld: dx, dyWorld: dy })"
          @move-end="dispatch({ type: 'move-end' })"
          @update-corners="(id, corners) => dispatch({ type: 'update-corners', targetId: id, corners })"
          @update-crop-draft="(draft) => dispatch({ type: 'update-crop-draft', draft })"
          @toggle-crop="(id) => { if (fullCanvasEnabled && groupedElementIdSet.has(id)) return; activeCropDraft?.elementId === id ? dispatch({ type: 'cancel-crop' }) : dispatch({ type: 'start-crop', targetId: id }); }"
          @quad-geometry-change="(q) => gridOuterQuads.set(el.id, q)"
          @bounds-change="(bounds) => dispatch({ type: 'set-grid-bounds', gridId: el.id, bounds })"
        />
        <MediaElementView
          v-else
          :element="el"
          :stream="el.kind === 'screen' ? (openerHost?.getScreenStream(el.streamId) ?? null) : null"
          :viewport-transform="viewportTransform"
          :selected="selectedIdSet.has(el.id)"
          :multi-selected="snapshot.selectedTargetIds.length >= 2 && selectedIdSet.has(el.id)"
          :grouped="fullCanvasEnabled && groupedElementIdSet.has(el.id)"
          :crop-draft="activeCropDraft?.elementId === el.id ? activeCropDraft : null"
          :space-panning="false"
          @select="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
          @focus-multi-member="(id) => dispatch({ type: 'focus-multi-member', targetId: id })"
          @move-start="(id) => dispatch({ type: 'move-start', leafId: id })"
          @translate-by="(id, dx, dy) => dispatch({ type: 'translate-by', leafId: id, dxWorld: dx, dyWorld: dy })"
          @move-end="dispatch({ type: 'move-end' })"
          @update-corners="(id, corners) => dispatch({ type: 'update-corners', targetId: id, corners })"
          @update-crop-draft="(draft) => dispatch({ type: 'update-crop-draft', draft })"
          @update-natural-size="(id, w, h) => dispatch({ type: 'update-media-natural-size', targetId: id, w, h })"
          @toggle-crop="(id) => { if (fullCanvasEnabled && groupedElementIdSet.has(id)) return; activeCropDraft?.elementId === id ? dispatch({ type: 'cancel-crop' }) : dispatch({ type: 'start-crop', targetId: id }); }"
        />
      </template>

      <TransformGizmo
        :selected-targets="gizmoSelectedTargets"
        :hovered-target="hoveredTarget"
        :linked-highlight-quad="snapshot.linkedHighlightQuad"
        :viewport-transform="viewportTransform"
        :show-layer-order-actions="fullCanvasEnabled"
        :allow-delete="fullCanvasEnabled"
        :button-display-mode="snapshot.buttonDisplayMode"
        :element-toolbar-order="snapshot.elementToolbarOrder"
        :element-toolbar-collapsed-items="snapshot.elementToolbarCollapsedItems"
        :grid-bounds="singleSelectedTarget?.kind === 'grid' ? snapshot.gridBoundsById[singleSelectedTarget.id] : undefined"
        :crop-draft="activeCropDraft"
        :show-selection-toolbar="projection.showSelectionToolbarOnMonitor.value"
        :can-attach-window="snapshot.workspaceMode === 'overlay'"
        :attached-targets="snapshot.attachedTargets"
        @resize-start="(id) => dispatch({ type: 'resize-start', targetId: id })"
        @resize-end="() => { dispatch({ type: 'resize-end' }); overlaySync.scheduleSyncOverlayHitRegions(); }"
        @update-element="(id, patch) => patch.corners && dispatch({ type: 'update-corners', targetId: id, corners: patch.corners })"
        @update-quad-mode="(id, mode) => dispatch({ type: 'set-quad-mode', targetId: id, mode })"
        @reset-size="(ids) => dispatch({ type: 'reset-size', targetIds: ids, monitorId })"
        @start-crop="(id) => dispatch({ type: 'start-crop', targetId: id })"
        @update-crop-draft="(draft) => dispatch({ type: 'update-crop-draft', draft })"
        @commit-crop="dispatch({ type: 'commit-crop' })"
        @cancel-crop="dispatch({ type: 'cancel-crop' })"
        @group-selected="dispatch({ type: 'group-targets', targetIds: snapshot.selectedTargetIds })"
        @ungroup-target="(id) => dispatch({ type: 'ungroup-target', groupId: id })"
        @toggle-visible="(ids) => dispatch({ type: 'toggle-visible', targetIds: ids, source: 'toolbar' })"
        @toggle-passthrough="(id) => dispatch({ type: 'toggle-passthrough', targetIds: [id] })"
        @toggle-dock="(ids) => dispatch({ type: 'toggle-dock', targetIds: ids })"
        @toggle-attach="(ids) => dispatch({ type: 'toggle-attach', targetIds: ids, monitorId })"
        @bring-front="(ids) => dispatch({ type: 'bring-front', targetIds: ids })"
        @send-back="(ids) => dispatch({ type: 'send-back', targetIds: ids })"
        @remove-element="(ids) => dispatch({ type: 'remove-targets', targetIds: ids })"
        @unlock-element="(id) => dispatch({ type: 'unlock-targets', targetIds: [id] })"
        @lock-element="(ids) => dispatch({ type: 'lock-targets', targetIds: ids })"
        @toolbar-bounds-change="toolbarRect = $event"
        @hover-toolbar-bounds-change="hoverToolbarRect = $event"
      />

      <ControlBar
        v-if="showControlBarHere && (snapshot.workspaceMode === 'canvas' || snapshot.controlSurfaceMode !== 'tray-only')"
        platform="tauri"
        :can-switch-overlay="true"
        :can-screen-capture="canScreenCapture"
        :can-pin-window="true"
        :always-on-top="snapshot.alwaysOnTop"
        :full-canvas-enabled="fullCanvasEnabled"
        :backdrop-mode="snapshot.workspaceMode"
        :layers-visible="snapshot.layersVisible"
        :elements="activeLayerTargets"
        :selected-ids="snapshot.selectedTargetIds"
        :button-display-mode="snapshot.buttonDisplayMode"
        :global-scale="snapshot.globalScale"
        :show-unavailable-options="snapshot.showUnavailableOptions"
        :initial-bar-override="snapshot.barByMonitor[monitorId] ?? snapshot.defaultBarState"
        :delegate-persistence="true"
        :attached-targets="snapshot.attachedTargets"
        @update:backdrop-mode="(mode) => dispatch({ type: 'set-workspace-mode', mode })"
        @update:layers-visible="(visible) => dispatch({ type: 'set-layers-visible', visible })"
        @update:always-on-top="dispatch({ type: 'toggle-always-on-top' })"
        @unavailable-click="(key) => dispatch({ type: 'show-unavailable', key, monitorId })"
        @add-grid="dispatch({ type: 'add-grid', monitorId })"
        @add-image="handleAddImage"
        @add-screen="handleAddScreenProjection"
        @select-element="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
        @toggle-visible="(id) => dispatch({ type: 'toggle-visible', targetIds: [id], source: 'layers' })"
        @toggle-lock="(id) => { const t = activeLayerTargets.find((x) => x.id === id); if (t) dispatch({ type: t.locked ? 'unlock-targets' : 'lock-targets', targetIds: [id] }); }"
        @toggle-passthrough="(id) => dispatch({ type: 'toggle-passthrough', targetIds: [id] })"
        @toggle-dock="(id) => dispatch({ type: 'toggle-dock', targetIds: [id] })"
        @detach-element="(id) => dispatch({ type: 'detach-targets', targetIds: [id] })"
        @move-up="(id) => dispatch({ type: 'move-up', targetId: id })"
        @move-down="(id) => dispatch({ type: 'move-down', targetId: id })"
        @reorder-element="(id, idx) => dispatch({ type: 'reorder-element', id, targetDisplayIndex: idx })"
        @remove-element="(id) => dispatch({ type: 'remove-targets', targetIds: [id] })"
        @rename-element="(id, label) => dispatch({ type: 'rename-target', targetId: id, label })"
        @open-settings="dispatch({ type: 'open-settings', monitorId })"
        @close-overlay="dispatch({ type: 'close-app' })"
        @bounds-change="barRect = $event"
        @bar-state-change="(state) => dispatch({ type: 'bar-state-change', monitorId, state })"
        @bar-interaction-lock="(locked) => dispatch({ type: 'bar-interaction-lock', locked })"
      />

      <GlobalScaleWindow
        v-if="isModalHere && snapshot.scaleWindowOpen"
        :visible="snapshot.scaleWindowOpen"
        :global-scale="snapshot.globalScale"
        @update:visible="(v) => !v && dispatch({ type: 'close-global-scale' })"
        @update:global-scale="(scale) => dispatch({ type: 'set-global-scale', scale })"
        @bounds-change="scaleWindowRect = $event"
      />

      <HotkeyWindow
        v-if="isModalHere && snapshot.hotkeyWindowOpen"
        :visible="snapshot.hotkeyWindowOpen"
        :hotkey="snapshot.simpleOverlayResetHotkey"
        :initial-state="snapshot.hotkeyWindowState"
        :global-scale="snapshot.globalScale"
        @update:visible="(v) => !v && dispatch({ type: 'close-hotkeys' })"
        @update:hotkey="(binding) => dispatch({ type: 'set-reset-hotkey', binding })"
        @state-change="(state) => dispatch({ type: 'set-hotkey-window-state', state })"
        @bounds-change="hotkeyWindowRect = $event"
      />
    </div>

    <SettingsDialog
      v-if="isModalHere"
      :open="snapshot.settingsOpen"
      platform="tauri"
      :custom-css-enabled="snapshot.customCssEnabled"
      :custom-css="snapshot.customCss"
      :button-display-mode="snapshot.buttonDisplayMode"
      :element-toolbar-order="snapshot.elementToolbarOrder"
      :element-toolbar-collapsed-items="snapshot.elementToolbarCollapsedItems"
      :control-surface-mode="snapshot.controlSurfaceMode"
      :global-scale="snapshot.globalScale"
      :penpa-scale="snapshot.penpaScale"
      :penpa-blur-opacity="snapshot.penpaBlurOpacity"
      :overlay-full-canvas="snapshot.overlayFullCanvas"
      :multi-monitor-enabled="snapshot.multiMonitorEnabled"
      :show-unavailable-options="snapshot.showUnavailableOptions"
      :highlight-key="snapshot.highlightSettingKey"
      :highlight-tick="snapshot.highlightSettingTick"
      @update:open="(v) => !v && dispatch({ type: 'close-settings' })"
      @update:custom-css-enabled="(enabled) => dispatch({ type: 'set-custom-css-enabled', enabled })"
      @update:custom-css="(css) => dispatch({ type: 'set-custom-css', css })"
      @update:button-display-mode="(mode) => dispatch({ type: 'set-button-display-mode', mode })"
      @update:element-toolbar-order="(order) => dispatch({ type: 'set-element-toolbar-order', order })"
      @update:element-toolbar-collapsed-items="(items) => dispatch({ type: 'set-element-toolbar-collapsed-items', items })"
      @update:control-surface-mode="(mode) => dispatch({ type: 'set-control-surface-mode', mode })"
      @update:penpa-scale="(scale) => dispatch({ type: 'set-penpa-scale', scale })"
      @update:penpa-blur-opacity="(opacity) => dispatch({ type: 'set-penpa-blur-opacity', opacity })"
      @update:overlay-full-canvas="(enabled) => dispatch({ type: 'set-overlay-full-canvas', enabled })"
      @update:multi-monitor-enabled="(enabled) => dispatch({ type: 'set-multi-monitor-enabled', enabled })"
      @update:show-unavailable-options="(enabled) => dispatch({ type: 'set-show-unavailable-options', enabled })"
      @unavailable-click="(key) => dispatch({ type: 'show-unavailable', key, monitorId })"
      @open-hotkeys="dispatch({ type: 'open-hotkeys', monitorId })"
      @open-global-scale="dispatch({ type: 'open-global-scale', monitorId })"
    />

    <UnavailableDialog
      :reason-key="isModalHere ? snapshot.unavailableReasonKey : null"
      @close="dispatch({ type: 'close-unavailable' })"
    />

    <NotificationHost
      :notification="secondaryNotification"
      platform="tauri"
      :fallback-bar-rect="barRect"
    />
  </main>
</template>

<style scoped>
.ac-root {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: transparent;
}

.ac-workspace-layer {
  position: fixed;
  inset: 0;
  pointer-events: none;
}
</style>
