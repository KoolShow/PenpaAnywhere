<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY,
  formatHotkeyLabel,
  keyboardEventToHotkey,
  type HotkeyBinding,
} from '../core/hotkey';
import type { PersistedHotkeyWindowState } from '../core/storage';
import { safeAreaInsets } from '../core/safeArea';
import { messages } from '../core/i18n';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';
import MdIcon from './MdIcon.vue';

const props = defineProps<{
  visible: boolean;
  hotkey: HotkeyBinding | null;
  initialState?: PersistedHotkeyWindowState;
  globalScale: number;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  (e: 'update:hotkey', v: HotkeyBinding | null): void;
  (e: 'state-change', state: PersistedHotkeyWindowState): void;
  (e: 'bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
}>();

const panelEl = ref<HTMLElement | null>(null);
const recording = ref(false);
const collapsed = ref(props.initialState?.collapsed ?? false);

const saved = props.initialState;
const hasSavedPos =
  typeof saved?.xRatio === 'number' &&
  Number.isFinite(saved.xRatio) &&
  typeof saved?.yRatio === 'number' &&
  Number.isFinite(saved.yRatio);

let userPositioned = hasSavedPos;
let appliedSavedRatio = hasSavedPos && window.innerWidth > 1 && window.innerHeight > 1;

const initSafe = safeAreaInsets.value;
const pos = ref({
  x:
    appliedSavedRatio && typeof saved?.xRatio === 'number'
      ? Math.round(saved.xRatio * window.innerWidth)
      : initSafe.left + 24,
  y:
    appliedSavedRatio && typeof saved?.yRatio === 'number'
      ? Math.round(saved.yRatio * window.innerHeight)
      : initSafe.top + 84,
});

const hotkeyDisplayLabel = computed(() =>
  props.hotkey ? formatHotkeyLabel(props.hotkey) : messages.value.hotkeyWindow.unbound,
);

function getPanelBounds(): { w: number; h: number } {
  const r = panelEl.value?.getBoundingClientRect();
  const s = Number.isFinite(props.globalScale) && props.globalScale > 0 ? props.globalScale : 1;
  return {
    w: r && r.width > 1 ? r.width : 330 * s,
    h: r && r.height > 1 ? r.height : (collapsed.value ? 36 : 240) * s,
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

function persistState() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  emit('state-change', {
    xRatio: pos.value.x / vw,
    yRatio: pos.value.y / vh,
    collapsed: collapsed.value,
  });
}

function clampPosition() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  if (hasSavedPos && !appliedSavedRatio) {
    appliedSavedRatio = true;
    if (typeof saved?.xRatio === 'number' && Number.isFinite(saved.xRatio)) {
      pos.value.x = Math.round(saved.xRatio * vw);
    }
    if (typeof saved?.yRatio === 'number' && Number.isFinite(saved.yRatio)) {
      pos.value.y = Math.round(saved.yRatio * vh);
    }
  }
  const safe = safeAreaInsets.value;
  const { w, h } = getPanelBounds();
  if (!userPositioned) {
    pos.value.x = Math.max(safe.left + 8, Math.round(vw - safe.right - w - 24));
    pos.value.y = safe.top + 76;
  }
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, vw - safe.right - Math.min(w, 120) - 4);
  const maxY = Math.max(minY, vh - safe.bottom - Math.min(h, 42) - 4);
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
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(h, 42) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, pos.value.x + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, pos.value.y + dy));
  userPositioned = true;
  persistState();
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

function finishDrag(persist: boolean) {
  if (dragPointerId === null) return;
  tryReleasePointer(dragCapturedEl, dragPointerId);
  const wasMoved = dragMoved;
  dragPointerId = null;
  dragCapturedEl = null;
  dragMoved = false;
  if (wasMoved) {
    endGlobalDrag();
    if (persist) {
      userPositioned = true;
      persistState();
    }
  }
}

function startMove(e: PointerEvent) {
  if ((e.target as HTMLElement | null)?.closest('button')) return;
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  if (dragPointerId !== null) finishDrag(false);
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
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(h, 42) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, dragStart.origX + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, dragStart.origY + dy));
  emitBounds();
}

function onPointerUp(e: PointerEvent) {
  if (dragPointerId === null || e.pointerId !== dragPointerId) return;
  finishDrag(true);
}

function onWindowKeyDownCapture(e: KeyboardEvent) {
  if (!props.visible || !recording.value) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    recording.value = false;
    return;
  }
  const binding = keyboardEventToHotkey(e);
  if (!binding) return;
  recording.value = false;
  emit('update:hotkey', binding);
}

function toggleCollapsed() {
  collapsed.value = !collapsed.value;
  if (collapsed.value) recording.value = false;
  persistState();
  requestAnimationFrame(clampPosition);
}

function toggleRecording() {
  recording.value = !recording.value;
}

function resetDefault() {
  recording.value = false;
  emit('update:hotkey', { ...DEFAULT_SIMPLE_OVERLAY_RESET_HOTKEY });
}

function clearBinding() {
  recording.value = false;
  emit('update:hotkey', null);
}

let panelResizeObserver: ResizeObserver | null = null;

watch(
  [() => props.visible, safeAreaInsets, () => props.globalScale],
  ([vis]) => {
    if (!vis) {
      recording.value = false;
      emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
      return;
    }
    requestAnimationFrame(clampPosition);
  },
  { deep: true },
);

onMounted(() => {
  requestAnimationFrame(clampPosition);
  if (typeof ResizeObserver !== 'undefined') {
    panelResizeObserver = new ResizeObserver(emitBounds);
    if (panelEl.value) panelResizeObserver.observe(panelEl.value);
  }
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
  window.addEventListener('blur', () => {
    recording.value = false;
    finishDrag(true);
  });
  window.addEventListener('keydown', onWindowKeyDownCapture, true);
  window.addEventListener('resize', clampPosition);
  window.visualViewport?.addEventListener('resize', clampPosition);
  window.screen?.orientation?.addEventListener?.('change', clampPosition);
});

onBeforeUnmount(() => {
  finishDrag(false);
  panelResizeObserver?.disconnect();
  panelResizeObserver = null;
  emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  window.removeEventListener('pointercancel', onPointerUp);
  window.removeEventListener('keydown', onWindowKeyDownCapture, true);
  window.removeEventListener('resize', clampPosition);
  window.visualViewport?.removeEventListener('resize', clampPosition);
  window.screen?.orientation?.removeEventListener?.('change', clampPosition);
});
</script>

<template>
  <section
    v-if="visible"
    ref="panelEl"
    class="ac-hotkey-window"
    :class="{ collapsed }"
    :style="{ left: `${pos.x}px`, top: `${pos.y}px` }"
    :aria-label="messages.hotkeyWindow.title"
    @pointerdown.stop
  >
    <header
      class="ac-hk-header"
      :title="messages.hotkeyWindow.dragTitle"
      @pointerdown="startMove"
    >
      <div
        class="ac-hk-title"
        tabindex="0"
        :aria-label="messages.hotkeyWindow.title"
        @keydown="onHeaderKeyDown"
      >
        <MdIcon name="keyboard" :size="15" />
        <span>{{ messages.hotkeyWindow.title }}</span>
      </div>
      <div class="ac-hk-btns">
        <button
          type="button"
          class="ac-icon-btn xs"
          :title="collapsed ? messages.hotkeyWindow.expand : messages.hotkeyWindow.collapse"
          :aria-label="collapsed ? messages.hotkeyWindow.expand : messages.hotkeyWindow.collapse"
          :aria-expanded="!collapsed"
          @click="toggleCollapsed"
        >
          <MdIcon :name="collapsed ? 'keyboard_arrow_down' : 'keyboard_arrow_up'" :size="18" />
        </button>
        <button
          type="button"
          class="ac-icon-btn xs"
          :title="messages.hotkeyWindow.close"
          :aria-label="messages.hotkeyWindow.close"
          @click="emit('update:visible', false)"
        >
          <MdIcon name="close" :size="16" />
        </button>
      </div>
    </header>

    <div v-if="!collapsed" class="ac-hk-body">
      <div class="ac-hk-section">
        <div class="ac-hk-row-head">
          <div class="ac-hk-label">{{ messages.hotkeyWindow.resetAction }}</div>
          <kbd class="ac-hk-keycap" :class="{ recording }">{{
            recording ? messages.hotkeyWindow.pressKeys : hotkeyDisplayLabel
          }}</kbd>
        </div>
        <p class="ac-hk-desc">{{ messages.hotkeyWindow.resetActionDesc }}</p>
        <div class="ac-hk-actions">
          <button
            type="button"
            class="ac-btn action sm"
            :class="{ primary: recording, tonal: !recording }"
            @click="toggleRecording"
          >
            {{ recording ? messages.hotkeyWindow.pressKeys : messages.hotkeyWindow.record }}
          </button>
          <button type="button" class="ac-btn action sm" @click="resetDefault">
            {{ messages.hotkeyWindow.resetDefault }}
          </button>
          <button type="button" class="ac-btn action sm" @click="clearBinding">
            {{ messages.hotkeyWindow.clear }}
          </button>
        </div>
      </div>

      <div class="ac-hk-divider" />

      <div class="ac-hk-section">
        <div class="ac-hk-label">{{ messages.hotkeyWindow.hintsTitle }}</div>
        <ul class="ac-hk-hints">
          <li>{{ messages.hotkeyWindow.hintMove }}</li>
          <li>{{ messages.hotkeyWindow.hintResize }}</li>
          <li>{{ messages.hotkeyWindow.hintViewport }}</li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ac-hotkey-window {
  position: fixed;
  z-index: 1160;
  width: min(340px, calc(100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 16px));
  max-height: calc(100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 16px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  overflow: hidden;
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 36px rgba(0, 0, 0, 0.52);
  color: var(--md-sys-color-on-surface);
  pointer-events: auto;
  zoom: var(--ac-ui-scale, 1);
}

.ac-hotkey-window.collapsed {
  width: min(210px, calc(100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 16px));
}

.ac-hk-header {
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

.ac-hotkey-window.collapsed .ac-hk-header {
  border-bottom: none;
}

.ac-hk-title {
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

.ac-hk-title:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.ac-hk-btns {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.ac-hk-body {
  padding: 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-hk-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ac-hk-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ac-hk-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.ac-hk-desc {
  margin: 0;
  font-size: 11px;
  line-height: 1.45;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-hk-keycap {
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  color: var(--md-sys-color-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.ac-hk-keycap.recording {
  border-color: var(--md-sys-color-primary);
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
}

.ac-hk-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ac-hk-divider {
  height: 1px;
  background: var(--md-sys-color-outline-variant);
  opacity: 0.6;
}

.ac-hk-hints {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--md-sys-color-on-surface-variant);
}
</style>
