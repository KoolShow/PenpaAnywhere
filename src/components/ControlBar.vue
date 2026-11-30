<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { setAndroidKeyboardFocusable, type RuntimePlatform } from '../core/platform';
import type { WorkspaceMode } from '../core/world';
import { canDeleteSingleTarget, type SelectableTarget } from '../core/canvasItems';
import {
  loadPersistedState,
  patchPersistedState,
  type ButtonDisplayMode,
  type PersistedBarState,
} from '../core/storage';
import type { UnavailableReasonKey } from '../core/unavailable';
import { safeAreaInsets } from '../core/safeArea';
import { currentLocale, formatMessage, messages } from '../core/i18n';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';
import MdIcon, { type MdIconName } from './MdIcon.vue';
import MdActionBtn from './MdActionBtn.vue';

export type BackdropMode = WorkspaceMode;
export type { UnavailableReasonKey };

const props = defineProps<{
  platform: RuntimePlatform;
  canSwitchOverlay: boolean;
  canScreenCapture: boolean;
  canPinWindow: boolean;
  alwaysOnTop: boolean;
  fullCanvasEnabled: boolean;
  backdropMode: WorkspaceMode;
  layersVisible: boolean;
  elements: SelectableTarget[];
  selectedIds: string[];
  buttonDisplayMode: ButtonDisplayMode;
  globalScale: number;
  showUnavailableOptions: boolean;
  initialBarOverride?: PersistedBarState | null;
  delegatePersistence?: boolean;
  attachedTargets?: Record<string, string>;
}>();

const emit = defineEmits<{
  (e: 'update:backdropMode', v: WorkspaceMode): void;
  (e: 'update:layersVisible', v: boolean): void;
  (e: 'update:alwaysOnTop', v: boolean): void;
  (e: 'unavailable-click', key: UnavailableReasonKey): void;
  (e: 'add-grid'): void;
  (e: 'add-image'): void;
  (e: 'add-screen'): void;
  (e: 'select-element', id: string, additive: boolean): void;
  (e: 'toggle-visible', id: string): void;
  (e: 'toggle-lock', id: string): void;
  (e: 'toggle-passthrough', id: string): void;
  (e: 'toggle-dock', id: string): void;
  (e: 'detach-element', id: string): void;
  (e: 'move-up', id: string): void;
  (e: 'move-down', id: string): void;
  (e: 'reorder-element', id: string, targetDisplayIndex: number): void;
  (e: 'remove-element', id: string): void;
  (e: 'rename-element', id: string, label: string): void;
  (e: 'open-settings'): void;
  (e: 'close-overlay'): void;
  (e: 'bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
  (e: 'bar-state-change', state: PersistedBarState): void;
  (e: 'bar-interaction-lock', locked: boolean): void;
}>();

const barEl = ref<HTMLElement | null>(null);
const barRowEl = ref<HTMLElement | null>(null);
const layersScrollEl = ref<HTMLElement | null>(null);
const barRowScrollable = ref(false);
const initialSavedBar =
  props.initialBarOverride ?? (props.delegatePersistence ? undefined : loadPersistedState().bar);
const compact = ref(initialSavedBar?.compact ?? false);
const editingId = ref<string | null>(null);
const editingValue = ref('');
let renameInputEl: HTMLInputElement | null = null;
let renameReturnEl: HTMLElement | null = null;
const initSafe = safeAreaInsets.value;

function extractSavedRatio(
  st: PersistedBarState | null | undefined,
): { xRatio: number; yRatio: number } | null {
  if (
    typeof st?.xRatio === 'number' &&
    Number.isFinite(st.xRatio) &&
    typeof st?.yRatio === 'number' &&
    Number.isFinite(st.yRatio)
  ) {
    return { xRatio: st.xRatio, yRatio: st.yRatio };
  }
  return null;
}

let savedBarRatio = extractSavedRatio(initialSavedBar);

function setRenameInputRef(el: HTMLInputElement | null) {
  renameInputEl = el;
}

function restoreRenameFocus(el: HTMLElement | null) {
  if (!el || !el.isConnected) return;
  void nextTick(() => {
    el.focus();
  });
}

function startRename(el: SelectableTarget, returnEl?: HTMLElement | null) {
  renameReturnEl = returnEl ?? (document.activeElement as HTMLElement | null);
  editingId.value = el.id;
  editingValue.value = el.label || displayLabel(el);
  void nextTick(() => {
    if (renameInputEl) {
      renameInputEl.focus();
      renameInputEl.select();
    }
  });
}

function commitRename(restoreFocus = false) {
  const id = editingId.value;
  if (!id) return;
  const trimmed = editingValue.value.trim();
  const returnEl = renameReturnEl;
  editingId.value = null;
  renameReturnEl = null;
  setAndroidKeyboardFocusable(false);
  emit('rename-element', id, trimmed);
  if (restoreFocus) restoreRenameFocus(returnEl);
}

function cancelRename(restoreFocus = false) {
  if (!editingId.value) return;
  const returnEl = renameReturnEl;
  editingId.value = null;
  renameReturnEl = null;
  setAndroidKeyboardFocusable(false);
  if (restoreFocus) restoreRenameFocus(returnEl);
}

function onLayerRowKeyDown(e: KeyboardEvent, el: SelectableTarget) {
  if (e.target !== e.currentTarget) return;
  if (e.key === 'F2') {
    e.preventDefault();
    startRename(el, e.currentTarget as HTMLElement);
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    emit('select-element', el.id, e.ctrlKey || e.metaKey);
  } else if (e.altKey && e.key === 'ArrowUp') {
    e.preventDefault();
    emit('move-up', el.id);
  } else if (e.altKey && e.key === 'ArrowDown') {
    e.preventDefault();
    emit('move-down', el.id);
  }
}

const pos = ref({
  x:
    savedBarRatio && window.innerWidth > 1
      ? Math.max(
          initSafe.left + 4,
          Math.min(
            Math.max(initSafe.left + 4, window.innerWidth - initSafe.right - 100),
            savedBarRatio.xRatio * window.innerWidth,
          ),
        )
      : initSafe.left + 8,
  y:
    savedBarRatio && window.innerHeight > 1
      ? Math.max(
          initSafe.top + 4,
          Math.min(
            Math.max(initSafe.top + 4, window.innerHeight - initSafe.bottom - 44),
            savedBarRatio.yRatio * window.innerHeight,
          ),
        )
      : initSafe.top + 8,
});

const displayElements = computed(() =>
  [...props.elements].sort((a, b) => b.zIndex - a.zIndex),
);

const layersPanelOpen = computed(
  () => !compact.value && props.fullCanvasEnabled && props.layersVisible,
);
const layersDomMounted = ref(layersPanelOpen.value);
const layersAnimOpen = ref(layersPanelOpen.value);
let layersAnimTimer = 0;

function cancelLayersAnimTimer() {
  if (layersAnimTimer) {
    window.clearTimeout(layersAnimTimer);
    layersAnimTimer = 0;
  }
}

const canShowExit = computed(
  () => props.platform === 'tauri' || props.platform === 'android-overlay' || props.platform === 'android-app',
);

watch(layersPanelOpen, (open) => {
  cancelLayersAnimTimer();
  if (open) {
    layersDomMounted.value = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (layersPanelOpen.value) {
          layersAnimOpen.value = true;
          clampBarToViewport();
        }
      });
    });
  } else {
    layersAnimOpen.value = false;
    cancelRename();
    finishLayerDrag(false);
    layersAnimTimer = window.setTimeout(() => {
      layersAnimTimer = 0;
      if (!layersPanelOpen.value) {
        layersDomMounted.value = false;
        requestAnimationFrame(clampBarToViewport);
      }
    }, 220);
  }
});

watch(editingId, (id) => {
  emit('bar-interaction-lock', Boolean(id));
});

watch(
  () => props.initialBarOverride,
  (next) => {
    if (!next || dragMoved) return;
    const ratio = extractSavedRatio(next);
    if (ratio) savedBarRatio = ratio;
    if (typeof next.compact === 'boolean') compact.value = next.compact;
    requestAnimationFrame(clampBarToViewport);
  },
);

watch(
  () => props.fullCanvasEnabled,
  () => {
    requestAnimationFrame(clampBarToViewport);
  },
);

function kindLabel(el: SelectableTarget): string {
  if (el.kind === 'group') return messages.value.layers.kindGroup;
  if (el.kind === 'grid') return messages.value.layers.kindGrid;
  if (el.kind === 'image') return messages.value.layers.kindImage;
  return messages.value.layers.kindScreen;
}

function kindIconName(el: SelectableTarget): MdIconName {
  if (el.kind === 'group') return 'stack_group';
  if (el.kind === 'grid') return 'grid_on';
  if (el.kind === 'image') return 'image';
  return 'cast';
}

function displayLabel(el: SelectableTarget): string {
  if (el.label) return el.label;
  if (el.kind === 'group') {
    return formatMessage(messages.value.stage.groupDefaultLabel, { count: el.memberIds.length });
  }
  if (el.kind === 'grid') return messages.value.stage.gridDefaultLabel;
  if (el.kind === 'image') return messages.value.stage.imageDefaultLabel;
  return messages.value.stage.screenDefaultLabel;
}

function targetHasGrid(el: SelectableTarget): boolean {
  return el.kind === 'grid' || (el.kind === 'group' && el.hasGrid);
}

function targetDockVisible(el: SelectableTarget): boolean {
  return (el.kind === 'grid' || el.kind === 'group') && el.dockVisible;
}

function persistBarState() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  savedBarRatio = {
    xRatio: pos.value.x / vw,
    yRatio: pos.value.y / vh,
  };
  const nextState: PersistedBarState = {
    xRatio: savedBarRatio.xRatio,
    yRatio: savedBarRatio.yRatio,
    compact: compact.value,
  };
  emit('bar-state-change', nextState);
  if (!props.delegatePersistence) {
    patchPersistedState({ bar: nextState });
  }
}

function getSafeDragLimits() {
  const safe = safeAreaInsets.value;
  const r = barEl.value?.getBoundingClientRect();
  const rowR = barRowEl.value?.getBoundingClientRect();
  const scale = Number.isFinite(props.globalScale) && props.globalScale > 0 ? props.globalScale : 1;
  const bw = r && r.width > 1 ? r.width : 160 * scale;
  const bh = r && r.height > 1 ? r.height : 40 * scale;
  const rowH = rowR && rowR.height > 1 ? rowR.height : Math.min(bh, 44 * scale);
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const availW = Math.max(100, window.innerWidth - safe.left - safe.right - 8);
  const maxX = Math.max(minX, window.innerWidth - safe.right - Math.min(bw, availW) - 4);
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(bh, rowH) - 4);
  return { minX, minY, maxX, maxY };
}

function clampBarToViewport() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  if (!dragMoved) {
    if (savedBarRatio) {
      pos.value.x = savedBarRatio.xRatio * vw;
      pos.value.y = savedBarRatio.yRatio * vh;
    } else {
      const safe = safeAreaInsets.value;
      pos.value.x = safe.left + 8;
      pos.value.y = safe.top + 8;
    }
  }
  const { minX, minY, maxX, maxY } = getSafeDragLimits();
  pos.value.x = Math.max(minX, Math.min(maxX, pos.value.x));
  pos.value.y = Math.max(minY, Math.min(maxY, pos.value.y));
  reportBounds();
  void nextTick(reportBounds);
}

function reportBounds() {
  if (!barEl.value) return;
  const row = barRowEl.value;
  barRowScrollable.value = !!row && row.scrollWidth > row.clientWidth + 1;
  const r = barEl.value.getBoundingClientRect();
  emit('bounds-change', { x: pos.value.x, y: pos.value.y, w: r.width, h: r.height });
}

function onBarRowWheel(e: WheelEvent) {
  const row = barRowEl.value;
  if (!row || row.scrollWidth <= row.clientWidth + 1) return;
  const delta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (delta === 0) return;
  const step =
    e.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? delta * 24
      : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? delta * row.clientWidth
        : delta;
  row.scrollLeft += step;
  e.preventDefault();
  e.stopPropagation();
}

function handleOverlayModeClick() {
  if (!props.canSwitchOverlay) {
    emit('unavailable-click', 'overlayWeb');
    return;
  }
  emit('update:backdropMode', 'overlay');
}

function handleToggleLayers() {
  emit('update:layersVisible', !props.layersVisible);
  requestAnimationFrame(clampBarToViewport);
}

function handleAddGridClick() {
  emit('add-grid');
  requestAnimationFrame(reportBounds);
}

function handleAddImageClick() {
  emit('add-image');
  requestAnimationFrame(reportBounds);
}

function handleAddScreenClick() {
  requestAnimationFrame(reportBounds);
  if (!props.canScreenCapture) {
    emit('unavailable-click', 'screenUnsupported');
    return;
  }
  emit('add-screen');
}

// Universal drag from toolbar header/buttons (ignores scrollable layers table body so clicks/scrolls feel native)
const DRAG_THRESHOLD_PX = 8;
let pointerId: number | null = null;
let dragMoved = false;
let dragCapturedEl: Element | null = null;
let suppressNextClick = false;
let dragStart = { x: 0, y: 0, ox: 0, oy: 0 };

function finishBarDrag(persist: boolean) {
  if (pointerId === null) return;
  const pid = pointerId;
  const wasMoved = dragMoved;
  pointerId = null;
  dragMoved = false;
  tryReleasePointer(dragCapturedEl, pid);
  dragCapturedEl = null;
  if (wasMoved) {
    endGlobalDrag();
    emit('bar-interaction-lock', Boolean(editingId.value));
    reportBounds();
    if (persist) persistBarState();
    window.setTimeout(() => {
      suppressNextClick = false;
    }, 80);
  }
}

function onBarPointerDown(e: PointerEvent) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('.ac-layers-scroll')) return;
  const row = barRowEl.value;
  if (row && row.scrollWidth > row.clientWidth + 1) {
    // Allow native scrollbar dragging on mouse and horizontal touch-panning across overflowing buttons
    if (target === row && e.offsetY >= row.clientHeight - 2) return;
    if (e.pointerType === 'touch' && target?.closest('.ac-bar-row') && !target.closest('.ac-brand')) {
      return;
    }
  }
  if (pointerId !== null) finishBarDrag(false);
  pointerId = e.pointerId;
  dragMoved = false;
  dragStart = { x: e.clientX, y: e.clientY, ox: pos.value.x, oy: pos.value.y };
}

// Direct vertical drag-to-reorder on layer rows (desktop row body + dedicated touch handle)
const LAYER_DRAG_THRESHOLD_PX = 5;
let layerDragPointerId: number | null = null;
let layerDragCandidateId: string | null = null;
let layerDragCandidateIdx = -1;
let layerDragStartY = 0;
let layerDragMoved = false;
let layerDragCaptureEl: Element | null = null;
let layerDragSuppressClick = false;
let layerDragSuppressTimer: number | null = null;
const dragLayerId = ref<string | null>(null);
const dragLayerFromIdx = ref(-1);
const dragLayerDropSlot = ref(-1);

function computeLayerDropSlot(clientY: number): number {
  const scroll = layersScrollEl.value;
  if (!scroll) return -1;
  const rows = scroll.querySelectorAll<HTMLTableRowElement>('tr.ac-layer-tr');
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i].getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return i;
  }
  return rows.length;
}

function finishLayerDrag(commit: boolean) {
  if (layerDragPointerId === null) return;
  const pid = layerDragPointerId;
  const id = dragLayerId.value;
  const fromIdx = dragLayerFromIdx.value;
  const slot = dragLayerDropSlot.value;
  const wasMoved = layerDragMoved;

  layerDragPointerId = null;
  layerDragCandidateId = null;
  layerDragCandidateIdx = -1;
  layerDragMoved = false;
  dragLayerId.value = null;
  dragLayerFromIdx.value = -1;
  dragLayerDropSlot.value = -1;
  tryReleasePointer(layerDragCaptureEl, pid);
  layerDragCaptureEl = null;

  if (wasMoved) {
    endGlobalDrag();
    layerDragSuppressClick = true;
    if (layerDragSuppressTimer !== null) window.clearTimeout(layerDragSuppressTimer);
    layerDragSuppressTimer = window.setTimeout(() => {
      layerDragSuppressClick = false;
      layerDragSuppressTimer = null;
    }, 80);

    if (commit && id && fromIdx >= 0 && slot >= 0) {
      const targetIdx = slot > fromIdx ? slot - 1 : slot;
      if (targetIdx !== fromIdx) {
        emit('reorder-element', id, targetIdx);
      }
    }
  }
}

function onLayerRowPointerDown(e: PointerEvent, el: SelectableTarget, idx: number) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (displayElements.value.length <= 1) return;
  if (editingId.value === el.id) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest('button, input')) return;
  const fromHandle = Boolean(target?.closest('.col-drag'));
  const scroll = layersScrollEl.value;
  const canScrollY = scroll ? scroll.scrollHeight > scroll.clientHeight + 2 : false;
  if (e.pointerType === 'touch' && !fromHandle && canScrollY) return;

  if (layerDragPointerId !== null) finishLayerDrag(false);
  layerDragPointerId = e.pointerId;
  layerDragCandidateId = el.id;
  layerDragCandidateIdx = idx;
  layerDragStartY = e.clientY;
  layerDragMoved = false;
}

function onWindowBarPointerMove(e: PointerEvent) {
  if (layerDragPointerId !== null && e.pointerId === layerDragPointerId) {
    const dy = e.clientY - layerDragStartY;
    if (!layerDragMoved) {
      if (Math.abs(dy) < LAYER_DRAG_THRESHOLD_PX) return;
      layerDragMoved = true;
      dragLayerId.value = layerDragCandidateId;
      dragLayerFromIdx.value = layerDragCandidateIdx;
      layerDragCaptureEl = tryCapturePointer(layersScrollEl.value, e.pointerId);
      beginGlobalDrag();
    }
    e.preventDefault();
    const scroll = layersScrollEl.value;
    if (scroll) {
      const sr = scroll.getBoundingClientRect();
      if (e.clientY < sr.top + 18) scroll.scrollTop -= 6;
      else if (e.clientY > sr.bottom - 18) scroll.scrollTop += 6;
    }
    dragLayerDropSlot.value = computeLayerDropSlot(e.clientY);
    return;
  }

  if (pointerId === null || e.pointerId !== pointerId) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;

  if (!dragMoved) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
    dragMoved = true;
    suppressNextClick = true;
    dragCapturedEl = tryCapturePointer(barEl.value, e.pointerId);
    beginGlobalDrag();
    emit('bar-interaction-lock', true);
  }

  e.preventDefault();
  const { minX, minY, maxX, maxY } = getSafeDragLimits();
  pos.value.x = Math.max(minX, Math.min(maxX, dragStart.ox + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, dragStart.oy + dy));
  reportBounds();
}

function onWindowBarPointerUp(e: PointerEvent) {
  if (layerDragPointerId !== null && e.pointerId === layerDragPointerId) {
    finishLayerDrag(e.type !== 'pointercancel');
  }
  if (pointerId === null || e.pointerId !== pointerId) return;
  finishBarDrag(e.type !== 'pointercancel');
}

function onWindowBarBlur() {
  finishLayerDrag(false);
  finishBarDrag(true);
}

function onBarClickCapture(e: MouseEvent) {
  if (suppressNextClick || layerDragSuppressClick) {
    e.preventDefault();
    e.stopPropagation();
    suppressNextClick = false;
    layerDragSuppressClick = false;
  }
}

function toggleCompact() {
  compact.value = !compact.value;
  persistBarState();
  requestAnimationFrame(clampBarToViewport);
}

watch(
  [safeAreaInsets, currentLocale, () => props.globalScale, () => props.buttonDisplayMode],
  () => {
    requestAnimationFrame(clampBarToViewport);
  },
  { deep: true },
);

watch(
  [
    () => props.backdropMode,
    () => props.layersVisible,
    () => props.elements.length,
  ],
  () => {
    requestAnimationFrame(clampBarToViewport);
  },
);

let barResizeObserver: ResizeObserver | null = null;

onMounted(() => {
  clampBarToViewport();
  requestAnimationFrame(clampBarToViewport);
  barResizeObserver = new ResizeObserver(clampBarToViewport);
  if (barEl.value) barResizeObserver.observe(barEl.value);
  window.addEventListener('pointermove', onWindowBarPointerMove);
  window.addEventListener('pointerup', onWindowBarPointerUp);
  window.addEventListener('pointercancel', onWindowBarPointerUp);
  window.addEventListener('blur', onWindowBarBlur);
  window.addEventListener('resize', clampBarToViewport);
  window.visualViewport?.addEventListener('resize', clampBarToViewport);
  window.screen?.orientation?.addEventListener?.('change', clampBarToViewport);
});

onBeforeUnmount(() => {
  cancelLayersAnimTimer();
  finishBarDrag(false);
  finishLayerDrag(false);
  emit('bar-interaction-lock', false);
  emit('bounds-change', { x: 0, y: 0, w: 0, h: 0 });
  if (layerDragSuppressTimer !== null) {
    window.clearTimeout(layerDragSuppressTimer);
    layerDragSuppressTimer = null;
  }
  barResizeObserver?.disconnect();
  window.removeEventListener('pointermove', onWindowBarPointerMove);
  window.removeEventListener('pointerup', onWindowBarPointerUp);
  window.removeEventListener('pointercancel', onWindowBarPointerUp);
  window.removeEventListener('blur', onWindowBarBlur);
  window.removeEventListener('resize', clampBarToViewport);
  window.visualViewport?.removeEventListener('resize', clampBarToViewport);
  window.screen?.orientation?.removeEventListener?.('change', clampBarToViewport);
});
</script>

<template>
  <nav
    ref="barEl"
    class="ac-control-bar"
    :class="{ compact }"
    aria-label="PenpaAnywhere"
    :style="{ left: `${pos.x}px`, top: `${pos.y}px` }"
    @pointerdown="onBarPointerDown"
    @click.capture="onBarClickCapture"
  >
    <div
      ref="barRowEl"
      class="ac-bar-row"
      :class="{ 'can-scroll-x': barRowScrollable }"
      @wheel="onBarRowWheel"
    >
      <span class="ac-brand" :title="messages.bar.dragTitle">
        <MdIcon name="drag_indicator" :size="16" />
      </span>

      <div class="ac-anim-slot" :class="{ closed: compact }" :inert="compact">
        <div class="ac-anim-inner">
          <div class="ac-segmented" role="group" :aria-label="messages.bar.backdropGroupAria">
            <button
              v-if="canSwitchOverlay || showUnavailableOptions"
              type="button"
              class="ac-seg-btn"
              :class="{ active: backdropMode === 'overlay', unavailable: !canSwitchOverlay }"
              :aria-pressed="backdropMode === 'overlay'"
              :aria-disabled="!canSwitchOverlay ? 'true' : undefined"
              @click="handleOverlayModeClick"
            >
              {{ messages.bar.modeOverlay }}
            </button>
            <button
              type="button"
              class="ac-seg-btn"
              :class="{ active: backdropMode === 'canvas' }"
              :aria-pressed="backdropMode === 'canvas'"
              @click="emit('update:backdropMode', 'canvas')"
            >
              {{ messages.bar.modeCanvas }}
            </button>
          </div>

          <MdActionBtn
            v-if="fullCanvasEnabled"
            class="ac-gap-left"
            icon="layers"
            :label="messages.bar.layers"
            :title="messages.bar.layersTitle"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="layersVisible"
            :aria-expanded="layersVisible"
            @click="handleToggleLayers"
          />
        </div>
      </div>

      <MdActionBtn
        v-if="canPinWindow"
        class="ac-gap-left"
        icon="keep"
        :label="messages.bar.pin"
        :title="messages.bar.pinTitle"
        :mode="buttonDisplayMode"
        variant="toggle"
        :active="alwaysOnTop"
        @click="emit('update:alwaysOnTop', !alwaysOnTop)"
      />

      <div class="ac-anim-slot" :class="{ closed: compact }" :inert="compact">
        <div class="ac-anim-inner">
          <MdActionBtn
            class="ac-gap-left"
            icon="settings"
            :label="messages.bar.settings"
            :title="messages.bar.settingsTitle"
            :mode="buttonDisplayMode"
            variant="trigger"
            @click="emit('open-settings')"
          />

          <MdActionBtn
            v-if="canShowExit"
            class="ac-gap-left"
            icon="logout"
            :label="messages.bar.exit"
            :title="platform === 'android-app' ? messages.bar.exitAppTitle : messages.bar.exitOverlayTitle"
            :mode="buttonDisplayMode"
            variant="trigger"
            tone="danger"
            @click="emit('close-overlay')"
          />
        </div>
      </div>

      <MdActionBtn
        class="ac-gap-left"
        :icon="compact ? 'chevron_right' : 'chevron_left'"
        :label="compact ? messages.bar.expand : messages.bar.collapse"
        :title="compact ? messages.bar.expandTitle : messages.bar.collapseTitle"
        :mode="buttonDisplayMode"
        variant="trigger"
        :icon-size="buttonDisplayMode === 'icon-only' ? 20 : 17"
        :aria-expanded="!compact"
        @click="toggleCompact"
      />
    </div>

    <!-- Pure-DOM MD3 inline expandable Layers drawer (with merged Add strip at top) -->
    <div
      v-if="layersDomMounted"
      class="ac-popover-wrap"
      :class="{ open: layersAnimOpen }"
      :inert="!layersAnimOpen"
    >
      <div class="ac-popover-inner">
          <div class="ac-layers-add-row">
            <MdActionBtn
              icon="grid_on"
              :label="messages.bar.addGridOption"
              :mode="buttonDisplayMode"
              variant="trigger"
              tone="tonal"
              size="sm"
              @click="handleAddGridClick"
            />
            <MdActionBtn
              icon="image"
              :label="messages.bar.addImageOption"
              :mode="buttonDisplayMode"
              variant="trigger"
              tone="tonal"
              size="sm"
              @click="handleAddImageClick"
            />
            <MdActionBtn
              v-if="canScreenCapture || showUnavailableOptions"
              icon="cast"
              :label="messages.bar.addScreenOption"
              :mode="buttonDisplayMode"
              variant="trigger"
              tone="tonal"
              size="sm"
              :unavailable="!canScreenCapture"
              @click="handleAddScreenClick"
            />
          </div>

          <div
            ref="layersScrollEl"
            class="ac-layers-scroll"
            :class="{ 'dragging-layer': Boolean(dragLayerId) }"
            @wheel.stop
          >
          <div v-if="displayElements.length === 0" class="ac-layers-empty">
            {{ messages.layers.empty }}
          </div>
          <table v-else class="ac-layers-table">
            <tbody>
              <tr
                v-for="(el, idx) in displayElements"
                :key="el.id"
                class="ac-layer-tr"
                :class="{
                  selected: selectedIds.includes(el.id),
                  muted: !el.visible,
                  dragging: dragLayerId === el.id,
                  'drop-above':
                    Boolean(dragLayerId) &&
                    dragLayerDropSlot === idx &&
                    dragLayerFromIdx !== idx &&
                    dragLayerFromIdx !== idx - 1,
                  'drop-below':
                    Boolean(dragLayerId) &&
                    idx === displayElements.length - 1 &&
                    dragLayerDropSlot === displayElements.length &&
                    dragLayerFromIdx !== idx,
                }"
                tabindex="0"
                :aria-selected="selectedIds.includes(el.id)"
                @pointerdown="onLayerRowPointerDown($event, el, idx)"
                @click="emit('select-element', el.id, $event.ctrlKey || $event.metaKey)"
                @keydown="onLayerRowKeyDown($event, el)"
              >
                <td
                  class="col-drag"
                  :title="messages.layers.dragReorderTitle"
                  :aria-label="messages.layers.dragReorderTitle"
                >
                  <span class="ac-layer-drag-handle">
                    <MdIcon name="drag_indicator" :size="15" />
                  </span>
                </td>
                <td class="col-kind">
                  <span
                    class="ac-layer-kind-icon"
                    :class="`kind-${el.kind}`"
                    :title="kindLabel(el)"
                    :aria-label="kindLabel(el)"
                  >
                    <MdIcon :name="kindIconName(el)" :size="17" />
                  </span>
                </td>
                <td class="col-name" :title="displayLabel(el)" @dblclick.stop="startRename(el)">
                  <input
                    v-if="editingId === el.id"
                    :ref="(node) => setRenameInputRef(node as HTMLInputElement | null)"
                    v-model="editingValue"
                    type="text"
                    class="ac-layer-rename-input"
                    :aria-label="messages.layers.renameLabel"
                    @click.stop
                    @pointerdown.stop
                    @dblclick.stop
                    @keydown.stop
                    @keydown.enter.prevent="commitRename(true)"
                    @keydown.esc.prevent="cancelRename(true)"
                    @focus="setAndroidKeyboardFocusable(true)"
                    @blur="commitRename(false)"
                  />
                  <div v-else class="ac-layer-name-wrap">
                    <span class="ac-layer-name">{{ displayLabel(el) }}</span>
                    <button
                      v-if="attachedTargets?.[el.id]"
                      type="button"
                      class="ac-icon-btn xs active ac-layer-attach-btn"
                      :title="formatMessage(messages.stage.attachedTitle, { title: attachedTargets[el.id] })"
                      :aria-label="formatMessage(messages.stage.attachedTitle, { title: attachedTargets[el.id] })"
                      @click.stop="emit('detach-element', el.id)"
                    >
                      <MdIcon name="anchor" :size="13" />
                    </button>
                  </div>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :class="{ active: el.visible }"
                    :title="el.visible ? messages.layers.hide : messages.layers.show"
                    :aria-label="el.visible ? messages.layers.hide : messages.layers.show"
                    :aria-pressed="el.visible"
                    @click="emit('toggle-visible', el.id)"
                  >
                    <MdIcon :name="el.visible ? 'visibility' : 'visibility_off'" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :class="{ active: el.locked }"
                    :title="el.locked ? messages.layers.unlock : messages.layers.lock"
                    :aria-label="el.locked ? messages.layers.unlock : messages.layers.lock"
                    :aria-pressed="el.locked"
                    @click="emit('toggle-lock', el.id)"
                  >
                    <MdIcon :name="el.locked ? 'lock' : 'lock_open'" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :class="{
                      danger: el.locked && el.visible && el.passThrough,
                      active: el.locked && el.visible && el.passThrough,
                    }"
                    :disabled="!el.locked || !el.visible"
                    :title="messages.layers.passThrough"
                    :aria-label="messages.layers.passThrough"
                    :aria-pressed="el.locked && el.visible && el.passThrough"
                    @click="emit('toggle-passthrough', el.id)"
                  >
                    <MdIcon name="do_not_touch" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :class="{ active: targetDockVisible(el) }"
                    :disabled="!targetHasGrid(el)"
                    :title="messages.layers.tools"
                    :aria-label="messages.layers.tools"
                    :aria-pressed="targetHasGrid(el) ? targetDockVisible(el) : undefined"
                    @click="emit('toggle-dock', el.id)"
                  >
                    <MdIcon name="build" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :disabled="idx === 0"
                    :title="messages.layers.moveUp"
                    :aria-label="messages.layers.moveUp"
                    @click="emit('move-up', el.id)"
                  >
                    <MdIcon name="arrow_upward" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :disabled="idx === displayElements.length - 1"
                    :title="messages.layers.moveDown"
                    :aria-label="messages.layers.moveDown"
                    @click="emit('move-down', el.id)"
                  >
                    <MdIcon name="arrow_downward" :size="16" />
                  </button>
                </td>
                <td class="col-act" @click.stop>
                  <button
                    type="button"
                    class="ac-icon-btn xs"
                    :class="{ danger: canDeleteSingleTarget(el) }"
                    :disabled="!canDeleteSingleTarget(el)"
                    :title="messages.layers.remove"
                    :aria-label="messages.layers.remove"
                    @click="emit('remove-element', el.id)"
                  >
                    <MdIcon name="delete" :size="16" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          </div>
      </div>
    </div>
  </nav>
</template>

<style scoped>
.ac-control-bar {
  position: fixed;
  z-index: 1150;
  width: max-content;
  transform: scale(var(--ac-ui-scale, 1));
  transform-origin: top left;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  max-width: calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 16px) / var(--ac-ui-scale, 1));
  padding: 6px 10px;
  border-radius: 18px;
  background: color-mix(in srgb, var(--md-sys-color-surface-container) 92%, transparent);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(12px);
  pointer-events: auto;
  cursor: move;
  touch-action: none;
}

.ac-bar-row {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  overscroll-behavior-x: contain;
  scrollbar-width: thin;
  scrollbar-color: var(--md-sys-color-outline-variant) transparent;
  padding: 2px 0;
  margin: -2px 0;
}

.ac-bar-row.can-scroll-x {
  touch-action: pan-x;
}

.ac-bar-row > * {
  flex-shrink: 0;
}

.ac-bar-row::-webkit-scrollbar {
  height: 4px;
}

.ac-bar-row::-webkit-scrollbar-track {
  background: transparent;
}

.ac-bar-row::-webkit-scrollbar-thumb {
  background: var(--md-sys-color-outline-variant);
  border-radius: 999px;
}

.ac-bar-row::-webkit-scrollbar-thumb:hover {
  background: var(--md-sys-color-outline);
}

.ac-anim-slot {
  display: inline-grid;
  grid-template-columns: 1fr;
  flex-shrink: 0;
  align-items: center;
  opacity: 1;
  transition:
    grid-template-columns 0.22s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.16s cubic-bezier(0.2, 0, 0, 1);
}

.ac-anim-slot.closed {
  grid-template-columns: 0fr;
  opacity: 0;
  pointer-events: none;
}

.ac-anim-inner {
  overflow: hidden;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
  padding: 3px;
  margin: -3px;
}

.ac-anim-slot.closed .ac-anim-inner {
  padding: 0;
  margin: 0;
}

.ac-gap-left {
  margin-left: 5px;
}

.ac-brand {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  font-size: 13px;
  font-weight: 700;
  line-height: 1;
  color: var(--md-sys-color-primary);
  padding: 0 3px;
  user-select: none;
  white-space: nowrap;
  flex-shrink: 0;
}

.ac-segmented {
  display: inline-flex;
  align-items: stretch;
  height: 30px;
  border-radius: 9999px;
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  overflow: hidden;
  flex-shrink: 0;
}

.ac-seg-btn {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 0 10px;
  border: none;
  border-right: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.15s cubic-bezier(0.2, 0, 0, 1), color 0.15s cubic-bezier(0.2, 0, 0, 1);
}

.ac-seg-btn::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: currentColor;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s cubic-bezier(0.2, 0, 0, 1);
}

.ac-seg-btn:first-child {
  border-radius: 9999px 0 0 9999px;
}

.ac-seg-btn:last-child {
  border-right: none;
  border-radius: 0 9999px 9999px 0;
}

.ac-seg-btn:only-child {
  border-radius: 9999px;
}

@media (any-hover: hover) {
  .ac-seg-btn:hover::before {
    opacity: 0.08;
  }
}

.ac-seg-btn:focus-visible::before,
.ac-seg-btn:active::before {
  opacity: 0.12;
}

.ac-seg-btn.active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 600;
}

.ac-seg-btn.unavailable {
  opacity: 0.45;
  cursor: help;
}

.ac-popover-wrap {
  width: 100%;
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 0.2s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.16s ease,
    margin-top 0.2s cubic-bezier(0.2, 0, 0, 1);
}

.ac-popover-wrap.open {
  grid-template-rows: 1fr;
  opacity: 1;
  margin-top: 6px;
}

.ac-popover-inner {
  overflow: hidden;
  min-height: 0;
}

.ac-layers-add-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  width: 100%;
  padding: 6px 0;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}

/* Aligned inline Layers table */
.ac-layers-scroll {
  width: 100%;
  max-height: min(
    260px,
    calc((100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 110px) / var(--ac-ui-scale, 1))
  );
  overflow-y: auto;
  overflow-x: auto;
  overscroll-behavior: contain;
  padding-top: 5px;
  border-top: 1px solid color-mix(in srgb, var(--md-sys-color-outline-variant) 70%, transparent);
  cursor: default;
  touch-action: pan-y;
}

.ac-layers-scroll.dragging-layer {
  touch-action: none;
  user-select: none;
  cursor: grabbing;
}

.ac-layers-empty {
  padding: 10px 6px;
  text-align: center;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-layers-table {
  width: 100%;
  border-collapse: separate;
  border-spacing: 0 4px;
}

.ac-layer-tr {
  cursor: pointer;
}

.ac-layer-tr:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: -2px;
}

.ac-layer-tr:focus-visible td {
  border-color: var(--md-sys-color-primary);
}

.ac-layer-tr td {
  padding: 4px 2.5px;
  vertical-align: middle;
  white-space: nowrap;
  background: var(--md-sys-color-surface-container-low);
  border-top: 1px solid var(--md-sys-color-outline-variant);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  transition: background 0.14s ease, border-color 0.14s ease;
}

.ac-layer-tr td:first-child {
  padding-left: 7px;
  border-left: 1px solid var(--md-sys-color-outline-variant);
  border-top-left-radius: 9px;
  border-bottom-left-radius: 9px;
}

.ac-layer-tr td:last-child {
  padding-right: 7px;
  border-right: 1px solid var(--md-sys-color-outline-variant);
  border-top-right-radius: 9px;
  border-bottom-right-radius: 9px;
}

.ac-layer-tr.selected td {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 34%, var(--md-sys-color-surface-container-low));
  border-color: var(--md-sys-color-primary);
}

.ac-layer-tr.muted {
  opacity: 0.62;
}

.ac-layer-tr.dragging td {
  opacity: 0.45;
  border-style: dashed;
}

.ac-layer-tr.drop-above td {
  box-shadow: inset 0 2.5px 0 0 var(--md-sys-color-primary);
  border-top-color: var(--md-sys-color-primary);
}

.ac-layer-tr.drop-below td {
  box-shadow: inset 0 -2.5px 0 0 var(--md-sys-color-primary);
  border-bottom-color: var(--md-sys-color-primary);
}

.col-drag {
  width: 1%;
  padding-right: 1px !important;
  cursor: grab;
  touch-action: none;
  color: var(--md-sys-color-on-surface-variant);
  line-height: 0;
  font-size: 0;
}

.ac-layers-scroll.dragging-layer .col-drag {
  cursor: grabbing;
}

.ac-layer-drag-handle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 20px;
  opacity: 0.68;
}

.ac-layer-tr:hover .ac-layer-drag-handle,
.ac-layer-tr.selected .ac-layer-drag-handle {
  opacity: 1;
}

.col-kind {
  width: 1%;
  line-height: 0;
  font-size: 0;
}

.col-name {
  max-width: 132px;
  padding-left: 4px !important;
  padding-right: 6px !important;
}

.col-act {
  width: 1%;
  text-align: center;
  line-height: 0;
  font-size: 0;
}

.ac-layer-kind-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  vertical-align: middle;
}

.ac-layer-kind-icon.kind-grid {
  color: var(--md-sys-color-primary);
}

.ac-layer-kind-icon.kind-image {
  color: var(--md-sys-color-secondary);
}

.ac-layer-kind-icon.kind-screen {
  color: var(--md-sys-color-tertiary);
}

.ac-layer-kind-icon.kind-group {
  color: var(--md-sys-color-primary);
}

.ac-layer-name-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  max-width: 126px;
}

.ac-layer-name {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  height: 24px;
  line-height: 24px;
  font-size: 11px;
  font-weight: 500;
  color: var(--md-sys-color-on-surface);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ac-layer-attach-btn {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
}

.ac-layer-rename-input {
  display: block;
  width: 118px;
  height: 22px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
  font-size: 11px;
  font-weight: 500;
  line-height: 20px;
  outline: none;
  user-select: text;
  -webkit-user-select: text;
}

.ac-layer-rename-input:focus {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--md-sys-color-primary) 42%, transparent);
}
</style>
