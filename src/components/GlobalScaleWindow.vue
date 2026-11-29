<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { safeAreaInsets } from '../core/safeArea';
import { messages } from '../core/i18n';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';
import MdIcon from './MdIcon.vue';
import MdSlider from './MdSlider.vue';

const props = defineProps<{
  visible: boolean;
  globalScale: number;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'update:globalScale', v: number): void;
  (e: 'bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
}>();

function clampScale(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.max(0.7, Math.min(1.5, Math.round(v * 100) / 100));
}

function formatPercent(v: number): string {
  return `${Math.round(v * 100)}%`;
}

const panelEl = ref<HTMLElement | null>(null);
// Snapshot scale when the popup opens so this window remains unaffected while adjusting globalScale
const frozenScale = ref(clampScale(props.globalScale));
const initSafe = safeAreaInsets.value;
const pos = ref({
  x: Math.max(initSafe.left + 16, Math.round(((window.innerWidth || 1280) - 340 * frozenScale.value) * 0.5)),
  y: initSafe.top + 88,
});
let userPositioned = false;
let keepPreview = false;

const currentPercentLabel = computed(() => formatPercent(props.globalScale));
const frozenPercentLabel = computed(() => formatPercent(frozenScale.value));

const panelStyle = computed(() => ({
  left: `${pos.value.x}px`,
  top: `${pos.value.y}px`,
  transform: `scale(${frozenScale.value})`,
  transformOrigin: 'top left',
  width: `min(340px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 24px) / ${frozenScale.value}))`,
  maxHeight: `calc((100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 24px) / ${frozenScale.value})`,
}));

function getPanelBounds(): { w: number; h: number } {
  const r = panelEl.value?.getBoundingClientRect();
  return {
    w: r && r.width > 1 ? r.width : 340 * frozenScale.value,
    h: r && r.height > 1 ? r.height : 220 * frozenScale.value,
  };
}

function emitBounds() {
  if (!props.visible || !panelEl.value) {
    emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
    return;
  }
  const r = panelEl.value.getBoundingClientRect();
  emit('bounds-change', { x: r.left, y: r.top, w: r.width, h: r.height });
}

function clampPosition() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  const safe = safeAreaInsets.value;
  const { w, h } = getPanelBounds();
  if (!userPositioned) {
    pos.value.x = Math.round(Math.max(safe.left + 8, (vw - safe.left - safe.right - w) * 0.5 + safe.left));
    pos.value.y = Math.round(safe.top + 84);
  }
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, vw - safe.right - w - 4);
  const maxY = Math.max(minY, vh - safe.bottom - Math.min(h, 48) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, pos.value.x));
  pos.value.y = Math.max(minY, Math.min(maxY, pos.value.y));
  emitBounds();
}

function moveBy(dx: number, dy: number) {
  const safe = safeAreaInsets.value;
  const { w, h } = getPanelBounds();
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, window.innerWidth - safe.right - Math.min(w, 120) - 4);
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(h, 48) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, pos.value.x + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, pos.value.y + dy));
  userPositioned = true;
  emitBounds();
}

function onHeaderKeyDown(e: KeyboardEvent) {
  const step = e.shiftKey ? 48 : 12;
  switch (e.key) {
    case 'ArrowLeft':
      e.preventDefault();
      e.stopPropagation();
      moveBy(-step, 0);
      return;
    case 'ArrowRight':
      e.preventDefault();
      e.stopPropagation();
      moveBy(step, 0);
      return;
    case 'ArrowUp':
      e.preventDefault();
      e.stopPropagation();
      moveBy(0, -step);
      return;
    case 'ArrowDown':
      e.preventDefault();
      e.stopPropagation();
      moveBy(0, step);
      return;
  }
}

let dragPointerId: number | null = null;
let dragCapturedEl: Element | null = null;
let dragMoved = false;
let dragStart = { x: 0, y: 0, origX: 0, origY: 0 };

function finishDrag() {
  if (dragPointerId === null) return;
  tryReleasePointer(dragCapturedEl, dragPointerId);
  const wasMoved = dragMoved;
  dragPointerId = null;
  dragCapturedEl = null;
  dragMoved = false;
  if (wasMoved) {
    endGlobalDrag();
    userPositioned = true;
  }
}

function startMove(e: PointerEvent) {
  if ((e.target as HTMLElement | null)?.closest('button')) return;
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (dragPointerId !== null) finishDrag();
  dragPointerId = e.pointerId;
  dragMoved = false;
  dragStart = { x: e.clientX, y: e.clientY, origX: pos.value.x, origY: pos.value.y };
}

function onPointerMove(e: PointerEvent) {
  if (dragPointerId === null || e.pointerId !== dragPointerId) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;
  if (!dragMoved) {
    if (Math.hypot(dx, dy) < 4) return;
    dragMoved = true;
    dragCapturedEl = tryCapturePointer(panelEl.value, e.pointerId);
    beginGlobalDrag();
  }
  e.preventDefault();
  const safe = safeAreaInsets.value;
  const { w, h } = getPanelBounds();
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, window.innerWidth - safe.right - Math.min(w, 120) - 4);
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(h, 48) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, dragStart.origX + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, dragStart.origY + dy));
  emitBounds();
}

function onPointerUp(e: PointerEvent) {
  if (dragPointerId === null || e.pointerId !== dragPointerId) return;
  finishDrag();
}

function closeWindow(confirm = false) {
  keepPreview = confirm;
  emit('update:visible', false);
}

let panelResizeObserver: ResizeObserver | null = null;

watch(
  () => props.visible,
  (vis, prev) => {
    if (!vis) {
      if (!keepPreview && props.globalScale !== frozenScale.value) {
        emit('update:globalScale', frozenScale.value);
      }
      keepPreview = false;
      finishDrag();
      emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
      return;
    }
    if (!prev) {
      frozenScale.value = clampScale(props.globalScale);
      userPositioned = false;
    }
    requestAnimationFrame(clampPosition);
  },
);

watch(safeAreaInsets, () => {
  if (props.visible) requestAnimationFrame(clampPosition);
}, { deep: true });

onMounted(() => {
  if (props.visible) {
    requestAnimationFrame(clampPosition);
  }
  if (typeof ResizeObserver !== 'undefined') {
    panelResizeObserver = new ResizeObserver(emitBounds);
    if (panelEl.value) panelResizeObserver.observe(panelEl.value);
  }
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('blur', finishDrag);
  window.addEventListener('resize', clampPosition);
  window.visualViewport?.addEventListener('resize', clampPosition);
  window.screen?.orientation?.addEventListener?.('change', clampPosition);
});

onBeforeUnmount(() => {
  finishDrag();
  panelResizeObserver?.disconnect();
  panelResizeObserver = null;
  emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerUp);
  window.removeEventListener('blur', finishDrag);
  window.removeEventListener('resize', clampPosition);
  window.visualViewport?.removeEventListener('resize', clampPosition);
  window.screen?.orientation?.removeEventListener?.('change', clampPosition);
});
</script>

<template>
  <section
    v-if="visible"
    ref="panelEl"
    class="ac-scale-window"
    role="dialog"
    aria-modal="false"
    :style="panelStyle"
    :data-frozen-scale="frozenScale"
    :aria-label="messages.scaleWindow.title"
    @pointerdown.stop
  >
    <header
      class="ac-sw-header"
      :title="messages.scaleWindow.dragTitle"
      @pointerdown="startMove"
    >
      <div
        class="ac-sw-title"
        tabindex="0"
        :aria-label="messages.scaleWindow.title"
        @keydown="onHeaderKeyDown"
      >
        <MdIcon name="tune" :size="15" />
        <span>{{ messages.scaleWindow.title }}</span>
      </div>
      <div class="ac-sw-btns">
        <button
          type="button"
          class="ac-icon-btn xs"
          :title="messages.scaleWindow.close"
          :aria-label="messages.scaleWindow.close"
          @click="closeWindow()"
        >
          <MdIcon name="close" :size="16" />
        </button>
      </div>
    </header>

    <div class="ac-sw-body">
      <div class="ac-sw-readout-row">
        <span>{{ frozenPercentLabel }}</span>
        <MdIcon class="ac-sw-arrow" name="arrow_forward" :size="28" />
        <span class="ac-sw-current-val" :style="{ fontSize: `${globalScale / frozenScale}em` }">
          {{ currentPercentLabel }}
        </span>
      </div>

      <div class="ac-sw-slider-wrap">
        <MdSlider
          :model-value="globalScale"
          :min="0.7"
          :max="1.5"
          :step="0.05"
          width="100%"
          :show-value-indicator="false"
          :format-value="formatPercent"
          :aria-label="messages.scaleWindow.title"
          @update:model-value="emit('update:globalScale', $event)"
        />
      </div>

      <div class="ac-sw-actions">
        <button
          type="button"
          class="ac-btn action sm"
          @click="closeWindow()"
        >
          {{ messages.scaleWindow.cancel }}
        </button>
        <button
          type="button"
          class="ac-btn action sm"
          :disabled="Math.abs(globalScale - 1) < 0.001"
          @click="emit('update:globalScale', 1)"
        >
          {{ messages.scaleWindow.reset }}
        </button>
        <button type="button" class="ac-btn action primary sm" @click="closeWindow(true)">
          {{ messages.scaleWindow.done }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ac-scale-window {
  position: fixed;
  z-index: 1165;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  overflow: hidden;
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.52);
  color: var(--md-sys-color-on-surface);
  pointer-events: auto;
}

.ac-sw-header {
  height: 36px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 8px 0 10px;
  background: var(--md-sys-color-surface-container-high);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  cursor: move;
  touch-action: none;
}

.ac-sw-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  color: var(--md-sys-color-on-surface);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-radius: 6px;
}

.ac-sw-title:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.ac-sw-btns {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.ac-sw-body {
  container-type: inline-size;
  padding: 12px 14px 14px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-sw-readout-row {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 8px;
  width: max-content;
  max-width: 100%;
  align-self: center;
  font-size: clamp(24px, 11cqi, 40px);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  line-height: 1.1;
  color: var(--md-sys-color-on-surface-variant);
  text-align: end;
}

.ac-sw-arrow :deep(path) {
  stroke: currentColor;
  /* Material Symbols paths use a 960-unit viewBox. */
  stroke-width: 72;
  stroke-linejoin: round;
}

.ac-sw-current-val {
  min-inline-size: 4ch;
  color: var(--md-sys-color-primary);
  text-align: start;
}

.ac-sw-slider-wrap {
  padding: 2px 0;
}

.ac-sw-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 2px;
}
</style>
