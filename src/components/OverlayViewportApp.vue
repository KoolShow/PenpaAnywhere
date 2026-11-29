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
import { loadCanvasImageBlob } from '../core/canvasMediaDb';
import type { PenpaIframeBridge } from '../core/penpaBridge';
import { rectToQuad, type Point2D } from '../core/homography';
import {
  type ElementGroup,
  type GridElement,
  type GroupSelectionTarget,
  type ImageElement,
  type SelectableTarget,
  type WorldElement,
} from '../core/canvasItems';
import {
  monitorCssToDesktop,
  monitorToViewportTransform,
  type MonitorDescriptor,
  type WorkspaceMode,
  type WorldViewportTransform,
} from '../core/world';
import { getIsDebugBuild, toggleOsDevtools } from '../core/platform';
import { matchesHotkey } from '../core/hotkey';
import { setLocale } from '../core/i18n';
import { getExpectedWindowLabel, parseCurrentWindowRole } from '../core/windowRole';
import { getOpenerSharedHost } from '../core/sharedHost';
import { notifyViewportReady } from '../core/multiMonitor';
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
const layersVisible = ref(false);
const localImageUrls = ref<Map<string, string>>(new Map());
const dockBridges = ref<Map<string, PenpaIframeBridge>>(new Map());
const gridOuterQuads = ref<Map<string, [Point2D, Point2D, Point2D, Point2D]>>(new Map());

const barRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const toolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hoverToolbarRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const hotkeyWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const scaleWindowRect = ref({ x: 0, y: 0, w: 0, h: 0 });
const emptyDockRects = ref<Map<string, { x: number; y: number; w: number; h: number }>>(new Map());
const localCropDraft = ref(null);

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
    return el as GridElement;
  });
});

const gridElements = computed<GridElement[]>(() =>
  worldElements.value.filter((el): el is GridElement => el.kind === 'grid'),
);

function makeGroupTarget(g: ElementGroup, members: WorldElement[]): GroupSelectionTarget {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let minZ = Infinity;
  let gridCount = 0;
  let dockVisible = false;
  for (const m of members) {
    for (const p of m.corners) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (m.zIndex > maxZ) maxZ = m.zIndex;
    if (m.zIndex < minZ) minZ = m.zIndex;
    if (m.kind === 'grid') {
      gridCount += 1;
      if (m.dockVisible) dockVisible = true;
    }
  }
  const rect = Number.isFinite(minX)
    ? { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
    : { x: 0, y: 0, w: 1, h: 1 };
  return {
    id: g.id,
    kind: 'group',
    label: g.label,
    memberIds: [...g.memberIds],
    members,
    corners: rectToQuad(rect),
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
  const set = new Set<string>();
  for (const g of snapshot.value?.groups ?? []) {
    for (const mid of g.memberIds) set.add(mid);
  }
  return set;
});

const activeLayerTargets = computed<SelectableTarget[]>(() => {
  const groups = snapshot.value?.groups ?? [];
  const groupedIds = new Set<string>();
  const out: SelectableTarget[] = [];
  for (const g of groups) {
    const members = worldElements.value.filter((el) => g.memberIds.includes(el.id));
    if (members.length === 0) continue;
    for (const m of members) groupedIds.add(m.id);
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

const projection = useViewportProjection({
  elements: worldElements,
  activeLayerTargets,
  selectedTargets,
  hiddenAttachedTargetIds,
  isDesktopCoordSpace,
  monitor: myMonitor,
  monitors: monitorsRef,
  viewportTransform,
});

const singleSelectedTarget = computed<SelectableTarget | null>(() =>
  projection.selectedTargetsOnMonitor.value.length === 1
    ? projection.selectedTargetsOnMonitor.value[0]
    : null,
);

const hoveredTarget = computed<SelectableTarget | null>(() => {
  const hid = snapshot.value?.hoveredLockedId;
  if (!hid) return null;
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
    isModalHere.value &&
    Boolean(snapshot.value?.settingsOpen || snapshot.value?.unavailableReasonKey),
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
  cropDraft: localCropDraft,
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

watch(
  () => snapshot.value?.locale,
  (loc) => {
    if (loc) setLocale(loc);
  },
  { immediate: true },
);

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

function onElementPointerDown(targetId: string, ev: PointerEvent) {
  if (ev.button !== 0) return;
  dispatch({ type: 'select-target', targetId, additive: ev.ctrlKey || ev.metaKey });
  const mon = myMonitor.value;
  if (!mon) return;
  const startDesktop = monitorCssToDesktop({ x: ev.clientX, y: ev.clientY }, mon);
  dispatch({
    type: 'drag-move-start',
    targetId,
    startDesktop,
    sourceMonitorId: mon.id,
  });
  const onUp = () => {
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    dispatch({ type: 'drag-move-end' });
  };
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
}

function onRootPointerDown(ev: PointerEvent) {
  const target = ev.target as HTMLElement | null;
  if (
    target?.closest(
      '.ac-control-bar, .ac-element-toolbar, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-hotkey-window, .ac-scale-window',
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
  openerHost?.forwardDrop(ev.dataTransfer);
}

function onWindowKeyDown(ev: KeyboardEvent) {
  if (ev.key === 'F12' && isDebugBuild.value) {
    ev.preventDefault();
    void toggleOsDevtools(myWindowLabel);
    return;
  }
  const snap = snapshot.value;
  if (!snap) return;
  if (ev.key === 'Escape') {
    if (snap.unavailableReasonKey) {
      dispatch({ type: 'close-unavailable' });
    } else if (snap.settingsOpen) {
      dispatch({ type: 'close-settings' });
    } else if (snap.scaleWindowOpen) {
      dispatch({ type: 'close-global-scale' });
    } else if (snap.hotkeyWindowOpen) {
      dispatch({ type: 'close-hotkeys' });
    } else if (snap.selectedTargetIds.length > 0) {
      dispatch({ type: 'clear-selection' });
    }
    return;
  }
  if (
    (ev.key === 'Delete' || ev.key === 'Backspace') &&
    snap.selectedTargetIds.length > 0 &&
    !(ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement)
  ) {
    ev.preventDefault();
    dispatch({ type: 'remove-targets', targetIds: snap.selectedTargetIds });
    return;
  }
  if (
    snap.simpleOverlayResetHotkey &&
    !snap.overlayFullCanvas &&
    snap.workspaceMode === 'overlay' &&
    matchesHotkey(ev, snap.simpleOverlayResetHotkey)
  ) {
    ev.preventDefault();
    dispatch({ type: 'reset-simple-overlay-workspace' });
  }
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
        const hoveredId = projection.evaluateHoverLockedTargetAt(x, y, selectedIdSet.value);
        if (hoveredId !== (snapshot.value?.hoveredLockedId ?? null)) {
          dispatch({ type: 'set-hover-locked', targetId: hoveredId });
        }
      }),
    );
  }
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onWindowKeyDown);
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
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('keydown', onWindowKeyDown);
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
          :crop-draft="null"
          :space-panning="false"
          @select="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
          @draw-interact="dispatch({ type: 'grid-draw-interact', gridId: el.id })"
          @quad-geometry-change="(q) => gridOuterQuads.set(el.id, q)"
          @pointerdown.stop="!el.locked && onElementPointerDown(el.id, $event)"
        />
        <MediaElementView
          v-else-if="el.kind === 'image'"
          :element="el"
          :stream="null"
          :viewport-transform="viewportTransform"
          :selected="selectedIdSet.has(el.id)"
          :multi-selected="snapshot.selectedTargetIds.length >= 2 && selectedIdSet.has(el.id)"
          :grouped="fullCanvasEnabled && groupedElementIdSet.has(el.id)"
          :crop-draft="null"
          :space-panning="false"
          @select="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
          @pointerdown.stop="!el.locked && onElementPointerDown(el.id, $event)"
        />
      </template>

      <TransformGizmo
        :selected-targets="projection.selectedTargetsOnMonitor.value"
        :hovered-target="hoveredTarget"
        :viewport-transform="viewportTransform"
        :show-layer-order-actions="fullCanvasEnabled"
        :allow-delete="fullCanvasEnabled"
        :button-display-mode="snapshot.buttonDisplayMode"
        :crop-draft="null"
        :show-selection-toolbar="projection.showSelectionToolbarOnMonitor.value"
        :can-attach-window="snapshot.workspaceMode === 'overlay'"
        :attached-targets="snapshot.attachedTargets"
        @update-element="(id, patch) => patch.corners && dispatch({ type: 'update-corners', targetId: id, corners: patch.corners })"
        @update-quad-mode="(id) => dispatch({ type: 'toggle-quad-mode', targetIds: [id] })"
        @reset-size="(ids) => dispatch({ type: 'reset-size', targetIds: ids })"
        @group-selected="dispatch({ type: 'group-targets', targetIds: snapshot.selectedTargetIds })"
        @ungroup-target="(id) => dispatch({ type: 'ungroup-target', groupId: id })"
        @toggle-visible="(ids) => dispatch({ type: 'toggle-visible', targetIds: ids })"
        @toggle-passthrough="(id) => dispatch({ type: 'toggle-passthrough', targetIds: [id] })"
        @toggle-dock="(ids) => dispatch({ type: 'toggle-dock', targetIds: ids })"
        @toggle-attach="(ids) => dispatch({ type: 'toggle-attach', targetIds: ids, monitorId })"
        @bring-front="(ids) => ids[0] && dispatch({ type: 'move-up', targetId: ids[0] })"
        @send-back="(ids) => ids[0] && dispatch({ type: 'move-down', targetId: ids[0] })"
        @remove-element="(ids) => dispatch({ type: 'remove-targets', targetIds: ids })"
        @unlock-element="(id) => dispatch({ type: 'unlock-targets', targetIds: [id] })"
        @lock-element="(ids) => dispatch({ type: 'lock-targets', targetIds: ids })"
        @toolbar-bounds-change="toolbarRect = $event"
        @hover-toolbar-bounds-change="hoverToolbarRect = $event"
      />

      <ControlBar
        v-if="showControlBarHere"
        platform="tauri"
        :can-switch-overlay="true"
        :can-screen-capture="false"
        :can-pin-window="true"
        :always-on-top="snapshot.alwaysOnTop"
        :full-canvas-enabled="fullCanvasEnabled"
        :backdrop-mode="snapshot.workspaceMode"
        :layers-visible="layersVisible"
        :elements="activeLayerTargets"
        :selected-ids="snapshot.selectedTargetIds"
        :button-display-mode="snapshot.buttonDisplayMode"
        :global-scale="snapshot.globalScale"
        :show-unavailable-options="false"
        :initial-bar-override="snapshot.barByMonitor[monitorId] ?? null"
        :delegate-persistence="true"
        :attached-targets="snapshot.attachedTargets"
        @update:backdrop-mode="(mode) => dispatch({ type: 'set-workspace-mode', mode })"
        @update:layers-visible="layersVisible = $event"
        @update:always-on-top="dispatch({ type: 'toggle-always-on-top' })"
        @unavailable-click="(key) => dispatch({ type: 'show-unavailable', key, monitorId })"
        @add-grid="dispatch({ type: 'add-grid', monitorId })"
        @add-image="dispatch({ type: 'add-image', monitorId })"
        @select-element="(id, additive) => dispatch({ type: 'select-target', targetId: id, additive })"
        @toggle-visible="(id) => dispatch({ type: 'toggle-visible', targetIds: [id] })"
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
        :global-scale="snapshot.globalScale"
        @update:visible="(v) => !v && dispatch({ type: 'close-hotkeys' })"
        @update:hotkey="(binding) => dispatch({ type: 'set-reset-hotkey', binding })"
        @bounds-change="hotkeyWindowRect = $event"
      />
    </div>

    <SettingsDialog
      v-if="isModalHere"
      :open="snapshot.settingsOpen"
      platform="tauri"
      :custom-css-enabled="false"
      custom-css=""
      :button-display-mode="snapshot.buttonDisplayMode"
      :global-scale="snapshot.globalScale"
      :penpa-scale="1"
      :penpa-blur-opacity="0.85"
      :overlay-full-canvas="snapshot.overlayFullCanvas"
      :multi-monitor-enabled="snapshot.multiMonitorEnabled"
      :show-unavailable-options="false"
      @update:open="(v) => !v && dispatch({ type: 'close-settings' })"
      @update:button-display-mode="(mode) => dispatch({ type: 'set-button-display-mode', mode })"
      @update:overlay-full-canvas="(enabled) => dispatch({ type: 'set-overlay-full-canvas', enabled })"
      @update:multi-monitor-enabled="(enabled) => dispatch({ type: 'set-multi-monitor-enabled', enabled })"
      @unavailable-click="(key) => dispatch({ type: 'show-unavailable', key, monitorId })"
      @open-hotkeys="dispatch({ type: 'open-hotkeys', monitorId })"
      @open-global-scale="dispatch({ type: 'open-global-scale', monitorId })"
    />

    <UnavailableDialog
      :reason-key="isModalHere ? snapshot.unavailableReasonKey : null"
      @close="dispatch({ type: 'close-unavailable' })"
    />

    <Transition name="ac-toast">
      <div
        v-if="snapshot.hostToast && (showControlBarHere || isModalHere)"
        :key="snapshot.hostToast.key"
        class="ac-host-toast"
        role="status"
        aria-live="polite"
      >
        {{ snapshot.hostToast.message }}
      </div>
    </Transition>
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

.ac-host-toast {
  position: fixed;
  left: 50%;
  bottom: calc(28px + var(--ac-safe-bottom, 0px));
  transform: translateX(-50%);
  z-index: 500;
  padding: calc(8px * var(--ac-ui-scale, 1)) calc(16px * var(--ac-ui-scale, 1));
  border-radius: 999px;
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  font-size: calc(13px * var(--ac-ui-scale, 1));
  font-weight: 500;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
  pointer-events: none;
}
</style>
