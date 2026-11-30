<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { WorkspaceMode } from '../core/world';
import { canDeleteSingleTarget, type SelectableTarget } from '../core/canvasItems';
import type { ButtonDisplayMode } from '../core/storage';
import type { UnavailableReasonKey } from '../core/unavailable';
import { setAndroidKeyboardFocusable } from '../core/platform';
import { safeAreaInsets } from '../core/safeArea';
import { formatMessage, messages } from '../core/i18n';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';
import MdIcon, { type MdIconName } from './MdIcon.vue';
import MdActionBtn from './MdActionBtn.vue';

const props = defineProps<{
  visible: boolean;
  canScreenCapture: boolean;
  fullCanvasEnabled: boolean;
  backdropMode: WorkspaceMode;
  elements: SelectableTarget[];
  selectedIds: string[];
  buttonDisplayMode: ButtonDisplayMode;
  globalScale: number;
  showUnavailableOptions: boolean;
  attachedTargets?: Record<string, string>;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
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
  (e: 'reorder-element', id: string, targetDisplayIndex: number): void;
  (e: 'remove-element', id: string): void;
  (e: 'rename-element', id: string, label: string): void;
  (e: 'bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
}>();

const winEl = ref<HTMLElement | null>(null);
const collapsed = ref(false);
const editingId = ref<string | null>(null);
const editDraft = ref('');

const initSafe = safeAreaInsets.value;
const pos = ref({
  x: Math.max(initSafe.left + 16, (window.innerWidth || 1280) - initSafe.right - 360),
  y: initSafe.top + 72,
});
let userPositioned = false;

const displayElements = computed(() =>
  [...props.elements].sort((a, b) => b.zIndex - a.zIndex),
);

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

function handleAddScreen() {
  if (!props.canScreenCapture) {
    emit('unavailable-click', 'screenUnsupported');
    return;
  }
  emit('add-screen');
}

function startRename(el: SelectableTarget) {
  editingId.value = el.id;
  editDraft.value = el.label || '';
  void nextTick(() => {
    const input = winEl.value?.querySelector<HTMLInputElement>('.ac-lw-rename-input');
    input?.focus();
    input?.select();
  });
}

function commitRename() {
  if (!editingId.value) return;
  const id = editingId.value;
  const trimmed = editDraft.value.trim();
  editingId.value = null;
  setAndroidKeyboardFocusable(false);
  emit('rename-element', id, trimmed);
}

function cancelRename() {
  if (!editingId.value) return;
  editingId.value = null;
  setAndroidKeyboardFocusable(false);
}

function emitBounds() {
  if (!props.visible || !winEl.value) {
    emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
    return;
  }
  const r = winEl.value.getBoundingClientRect();
  emit('bounds-change', { x: pos.value.x, y: pos.value.y, w: r.width, h: r.height });
}

function clampPosition() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 1 || vh <= 1) return;
  const safe = safeAreaInsets.value;
  const r = winEl.value?.getBoundingClientRect();
  const w = r && r.width > 1 ? r.width : 332;
  const h = r && r.height > 1 ? r.height : 240;
  if (!userPositioned) {
    pos.value.x = Math.max(safe.left + 12, vw - safe.right - w - 16);
    pos.value.y = safe.top + 72;
  }
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, vw - safe.right - Math.min(w, 120) - 4);
  const maxY = Math.max(minY, vh - safe.bottom - Math.min(h, 44) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, pos.value.x));
  pos.value.y = Math.max(minY, Math.min(maxY, pos.value.y));
  emitBounds();
  void nextTick(emitBounds);
}

// Header window dragging
let dragPid: number | null = null;
let dragCapturedEl: Element | null = null;
let dragMoved = false;
let dragStart = { x: 0, y: 0, ox: 0, oy: 0 };

function finishDrag() {
  if (dragPid === null) return;
  tryReleasePointer(dragCapturedEl, dragPid);
  const wasMoved = dragMoved;
  dragPid = null;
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
  if (dragPid !== null) finishDrag();
  dragPid = e.pointerId;
  dragMoved = false;
  dragStart = { x: e.clientX, y: e.clientY, ox: pos.value.x, oy: pos.value.y };
}

// Layer row drag-to-reorder
const draggingLayerId = ref<string | null>(null);
const dragOverLayerIdx = ref(-1);

function onLayerDragStart(e: DragEvent, id: string) {
  draggingLayerId.value = id;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', id);
  }
}

function onLayerDrop(targetIdx: number) {
  const id = draggingLayerId.value;
  draggingLayerId.value = null;
  dragOverLayerIdx.value = -1;
  if (!id) return;
  emit('reorder-element', id, targetIdx);
}

function onWindowPointerMove(e: PointerEvent) {
  if (dragPid === null || e.pointerId !== dragPid) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;
  if (!dragMoved) {
    if (Math.hypot(dx, dy) < 4) return;
    dragMoved = true;
    dragCapturedEl = tryCapturePointer(winEl.value, e.pointerId);
    beginGlobalDrag();
  }
  e.preventDefault();
  const safe = safeAreaInsets.value;
  const r = winEl.value?.getBoundingClientRect();
  const w = r && r.width > 1 ? r.width : 332;
  const h = r && r.height > 1 ? r.height : 44;
  const minX = safe.left + 4;
  const minY = safe.top + 4;
  const maxX = Math.max(minX, window.innerWidth - safe.right - Math.min(w, 120) - 4);
  const maxY = Math.max(minY, window.innerHeight - safe.bottom - Math.min(h, 44) - 4);
  pos.value.x = Math.max(minX, Math.min(maxX, dragStart.ox + dx));
  pos.value.y = Math.max(minY, Math.min(maxY, dragStart.oy + dy));
  emitBounds();
}

function onWindowPointerUp(e: PointerEvent) {
  if (dragPid !== null && e.pointerId === dragPid) {
    finishDrag();
  }
}

let ro: ResizeObserver | null = null;
let collapseBoundsTimer = 0;

watch(
  winEl,
  (el, prev) => {
    if (prev) ro?.unobserve(prev);
    if (el) ro?.observe(el);
  },
);

watch(
  () => props.visible,
  (vis) => {
    if (!vis) {
      cancelRename();
      finishDrag();
      emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
      return;
    }
    requestAnimationFrame(clampPosition);
  },
);

watch([collapsed, () => props.elements.length, () => props.globalScale, safeAreaInsets], () => {
  if (!props.visible) return;
  requestAnimationFrame(clampPosition);
  if (collapseBoundsTimer) window.clearTimeout(collapseBoundsTimer);
  collapseBoundsTimer = window.setTimeout(() => {
    collapseBoundsTimer = 0;
    if (props.visible) emitBounds();
  }, 240);
}, { deep: true });

onMounted(() => {
  if (props.visible) requestAnimationFrame(clampPosition);
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(emitBounds);
    if (winEl.value) ro.observe(winEl.value);
  }
  window.addEventListener('pointermove', onWindowPointerMove);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerUp);
  window.addEventListener('blur', finishDrag);
  window.addEventListener('resize', clampPosition);
});

onBeforeUnmount(() => {
  if (collapseBoundsTimer) {
    window.clearTimeout(collapseBoundsTimer);
    collapseBoundsTimer = 0;
  }
  finishDrag();
  cancelRename();
  ro?.disconnect();
  ro = null;
  emit('bounds-change', { x: -100, y: -100, w: 0, h: 0 });
  window.removeEventListener('pointermove', onWindowPointerMove);
  window.removeEventListener('pointerup', onWindowPointerUp);
  window.removeEventListener('pointercancel', onWindowPointerUp);
  window.removeEventListener('blur', finishDrag);
  window.removeEventListener('resize', clampPosition);
});
</script>

<template>
  <Transition name="ac-lw-pop" @after-enter="emitBounds" @after-leave="emitBounds">
    <section
      v-if="visible"
      ref="winEl"
      class="ac-layers-window"
      :class="{ collapsed }"
      :style="{ left: `${pos.x}px`, top: `${pos.y}px` }"
      role="dialog"
      aria-modal="false"
      :aria-label="messages.layers.title"
      @pointerdown.stop
    >
    <header class="ac-lw-header" @pointerdown="startMove">
      <div class="ac-lw-title">
        <MdIcon name="layers" :size="15" />
        <span>{{ messages.layers.title }}</span>
      </div>
      <div class="ac-lw-btns">
        <button
          type="button"
          class="ac-icon-btn xs"
          :title="collapsed ? messages.dock.expand : messages.dock.collapse"
          :aria-label="collapsed ? messages.dock.expand : messages.dock.collapse"
          @click="collapsed = !collapsed"
        >
          <MdIcon :name="collapsed ? 'keyboard_arrow_down' : 'keyboard_arrow_up'" :size="17" />
        </button>
        <button
          type="button"
          class="ac-icon-btn xs"
          :title="messages.layers.close"
          :aria-label="messages.layers.close"
          @click="emit('update:visible', false)"
        >
          <MdIcon name="close" :size="16" />
        </button>
      </div>
    </header>

    <div class="ac-lw-collapse" :class="{ open: !collapsed }" :inert="collapsed">
      <div class="ac-lw-collapse-inner">
        <div class="ac-lw-body">
      <div class="ac-lw-add-row">
        <MdActionBtn
          icon="grid_on"
          :label="messages.bar.addGridOption"
          :mode="buttonDisplayMode"
          variant="trigger"
          tone="tonal"
          size="sm"
          @click="emit('add-grid')"
        />
        <MdActionBtn
          icon="image"
          :label="messages.bar.addImageOption"
          :mode="buttonDisplayMode"
          variant="trigger"
          tone="tonal"
          size="sm"
          @click="emit('add-image')"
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
          @click="handleAddScreen"
        />
      </div>

      <div class="ac-lw-scroll">
        <div v-if="displayElements.length === 0" class="ac-lw-empty">
          {{ messages.layers.empty }}
        </div>
        <div
          v-for="(el, idx) in displayElements"
          :key="el.id"
          class="ac-lw-row"
          :class="{
            selected: selectedIds.includes(el.id),
            dimmed: !el.visible,
            'drop-before': dragOverLayerIdx === idx,
          }"
          draggable="true"
          @dragstart="onLayerDragStart($event, el.id)"
          @dragover.prevent="dragOverLayerIdx = idx"
          @dragleave="dragOverLayerIdx === idx && (dragOverLayerIdx = -1)"
          @drop.prevent="onLayerDrop(idx)"
          @dragend="draggingLayerId = null; dragOverLayerIdx = -1"
          @click="emit('select-element', el.id, $event.ctrlKey || $event.metaKey)"
        >
          <span class="ac-lw-grip" :title="messages.layers.dragReorderTitle">
            <MdIcon name="drag_indicator" :size="14" />
          </span>
          <MdIcon :name="kindIconName(el)" :size="15" class="ac-lw-kind" />
          <div class="ac-lw-name-wrap" @dblclick.stop="startRename(el)">
            <input
              v-if="editingId === el.id"
              v-model="editDraft"
              type="text"
              class="ac-lw-rename-input"
              :aria-label="messages.layers.renameLabel"
              @click.stop
              @pointerdown.stop
              @keydown.stop
              @keydown.enter.prevent="commitRename()"
              @keydown.esc.prevent="cancelRename()"
              @focus="setAndroidKeyboardFocusable(true)"
              @blur="commitRename()"
            />
            <span v-else class="ac-lw-name">{{ displayLabel(el) }}</span>
            <button
              v-if="attachedTargets?.[el.id]"
              type="button"
              class="ac-icon-btn xs attached"
              :title="formatMessage(messages.stage.attachedTitle, { title: attachedTargets[el.id] })"
              @click.stop="emit('detach-element', el.id)"
            >
              <MdIcon name="anchor" :size="13" />
            </button>
          </div>

          <div class="ac-lw-ops" @click.stop>
            <button
              type="button"
              class="ac-icon-btn xs"
              :class="{ active: el.visible }"
              :title="el.visible ? messages.layers.hide : messages.layers.show"
              @click="emit('toggle-visible', el.id)"
            >
              <MdIcon :name="el.visible ? 'visibility' : 'visibility_off'" :size="14" />
            </button>
            <button
              type="button"
              class="ac-icon-btn xs"
              :class="{ active: el.locked }"
              :title="el.locked ? messages.layers.unlock : messages.layers.lock"
              @click="emit('toggle-lock', el.id)"
            >
              <MdIcon :name="el.locked ? 'lock' : 'lock_open'" :size="14" />
            </button>
            <button
              v-if="backdropMode === 'overlay'"
              type="button"
              class="ac-icon-btn xs"
              :class="{ active: el.passThrough }"
              :title="messages.layers.passThrough"
              @click="emit('toggle-passthrough', el.id)"
            >
              <MdIcon name="do_not_touch" :size="14" />
            </button>
            <button
              v-if="targetHasGrid(el)"
              type="button"
              class="ac-icon-btn xs"
              :class="{ active: targetDockVisible(el) }"
              :title="messages.layers.tools"
              @click="emit('toggle-dock', el.id)"
            >
              <MdIcon name="build" :size="14" />
            </button>
            <button
              v-if="canDeleteSingleTarget(el, fullCanvasEnabled)"
              type="button"
              class="ac-icon-btn xs danger"
              :title="messages.layers.remove"
              @click="emit('remove-element', el.id)"
            >
              <MdIcon name="delete" :size="14" />
            </button>
          </div>
        </div>
      </div>
        </div>
      </div>
    </div>
    </section>
  </Transition>
</template>

<style scoped>
.ac-layers-window {
  position: fixed;
  z-index: 1150;
  width: min(352px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 24px) / var(--ac-ui-scale, 1)));
  transform: scale(var(--ac-ui-scale, 1));
  transform-origin: top left;
  border-radius: 14px;
  overflow: hidden;
  background: color-mix(in srgb, var(--md-sys-color-surface-container) 95%, transparent);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.48);
  backdrop-filter: blur(14px);
  color: var(--md-sys-color-on-surface);
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  transition: width 0.22s cubic-bezier(0.2, 0, 0, 1);
}

.ac-lw-pop-enter-active,
.ac-lw-pop-leave-active {
  transition:
    opacity 0.2s cubic-bezier(0.2, 0, 0, 1),
    transform 0.22s cubic-bezier(0.2, 0, 0, 1);
}

.ac-lw-pop-enter-from,
.ac-lw-pop-leave-to {
  opacity: 0;
  transform: scale(calc(var(--ac-ui-scale, 1) * 0.94));
}

.ac-lw-collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition:
    grid-template-rows 0.22s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.16s cubic-bezier(0.2, 0, 0, 1);
}

.ac-lw-collapse.open {
  grid-template-rows: 1fr;
  opacity: 1;
}

.ac-lw-collapse-inner {
  overflow: hidden;
  min-height: 0;
}

.ac-layers-window.collapsed {
  width: 184px;
}

.ac-lw-header {
  height: 36px;
  padding: 0 8px 0 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background: var(--md-sys-color-surface-container-high);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
  cursor: move;
  touch-action: none;
}

.ac-layers-window.collapsed .ac-lw-header {
  border-bottom: none;
}

.ac-lw-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
}

.ac-lw-btns {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.ac-lw-body {
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ac-lw-add-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ac-lw-scroll {
  max-height: 260px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ac-lw-empty {
  padding: 14px 8px;
  text-align: center;
  font-size: 12px;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-lw-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 8px;
  background: var(--md-sys-color-surface-container-low);
  cursor: pointer;
}

.ac-lw-row.selected {
  background: color-mix(in srgb, var(--md-sys-color-primary) 16%, var(--md-sys-color-surface-container-low));
}

.ac-lw-row.dimmed .ac-lw-name {
  opacity: 0.55;
}

.ac-lw-row.drop-before {
  box-shadow: 0 -2px 0 0 var(--md-sys-color-primary);
}

.ac-lw-grip {
  display: inline-flex;
  color: var(--md-sys-color-on-surface-variant);
  opacity: 0.65;
  cursor: grab;
}

.ac-lw-kind {
  flex: 0 0 auto;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-lw-name-wrap {
  flex: 1 1 auto;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ac-lw-name {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ac-lw-name-wrap .ac-icon-btn.attached {
  flex-shrink: 0;
  color: var(--md-sys-color-primary);
}

.ac-lw-rename-input {
  width: 100%;
  height: 22px;
  padding: 0 6px;
  border-radius: 6px;
  border: 1px solid var(--md-sys-color-primary);
  background: var(--md-sys-color-surface-container-highest);
  color: var(--md-sys-color-on-surface);
  font-size: 11px;
  outline: none;
  user-select: text;
}

.ac-lw-ops {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
</style>
