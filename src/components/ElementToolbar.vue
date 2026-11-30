<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { messages } from '../core/i18n';
import {
  DEFAULT_ELEMENT_TOOLBAR_ORDER,
  type ButtonDisplayMode,
  type ElementToolbarItemId,
} from '../core/storage';
import MdActionBtn from './MdActionBtn.vue';

export type ElementToolbarMode = 'single' | 'multi' | 'locked' | 'crop' | 'preview';

export interface ElementToolbarState {
  mode: ElementToolbarMode;
  quadMode?: 'rect' | 'free';
  isMultiSelect?: boolean;
  canBringFront?: boolean;
  canSendBack?: boolean;
  showLayerOrder?: boolean;
  visible?: boolean;
  locked?: boolean;
  passThrough?: boolean;
  hasGrid?: boolean;
  dockVisible?: boolean;
  canAttach?: boolean;
  attached?: boolean;
  attachTooltip?: string;
  canLock?: boolean;
  canDelete?: boolean;
  /** Crop mode flags */
  canCropGridMargins?: boolean;
  isCropped?: boolean;
}

interface DragOverState {
  zone: 'bar' | 'overflow';
  targetId?: ElementToolbarItemId;
  side?: 'before' | 'after';
}

const props = withDefaults(
  defineProps<{
    state: ElementToolbarState;
    buttonDisplayMode: ButtonDisplayMode;
    itemOrder?: ElementToolbarItemId[];
    collapsedItems?: ElementToolbarItemId[];
    editMode?: boolean;
    lockedToolbar?: boolean;
    /** Optional unique target key to reset overflowOpen when selection switches */
    targetKey?: string;
  }>(),
  {
    itemOrder: undefined,
    collapsedItems: undefined,
    editMode: false,
    lockedToolbar: false,
    targetKey: '',
  },
);

const emit = defineEmits<{
  (e: 'update-quad-mode', mode: 'rect' | 'free'): void;
  (e: 'group'): void;
  (e: 'ungroup'): void;
  (e: 'reset-size'): void;
  (e: 'start-crop'): void;
  (e: 'crop-grid-margins'): void;
  (e: 'reset-crop'): void;
  (e: 'cancel-crop'): void;
  (e: 'commit-crop'): void;
  (e: 'bring-front'): void;
  (e: 'send-back'): void;
  (e: 'toggle-passthrough'): void;
  (e: 'toggle-visible'): void;
  (e: 'toggle-dock'): void;
  (e: 'toggle-attach'): void;
  (e: 'toggle-lock'): void;
  (e: 'remove'): void;
  (e: 'overflow-change', open: boolean): void;
  (e: 'update:itemOrder', order: ElementToolbarItemId[]): void;
  (e: 'update:collapsedItems', items: ElementToolbarItemId[]): void;
}>();

const overflowOpen = ref(false);
const draggingItem = ref<ElementToolbarItemId | null>(null);
const dragOver = ref<DragOverState | null>(null);

watch(
  () => props.targetKey,
  () => {
    if (overflowOpen.value) {
      overflowOpen.value = false;
      emit('overflow-change', false);
    }
  },
);

const normalizedOrder = computed<ElementToolbarItemId[]>(() => {
  const out: ElementToolbarItemId[] = [];
  const seen = new Set<ElementToolbarItemId>();
  for (const id of props.itemOrder ?? []) {
    if (DEFAULT_ELEMENT_TOOLBAR_ORDER.includes(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of DEFAULT_ELEMENT_TOOLBAR_ORDER) {
    if (!seen.has(id)) out.push(id);
  }
  return out;
});

const collapsedSet = computed(() => {
  const set = new Set<ElementToolbarItemId>();
  for (const id of props.collapsedItems ?? []) {
    if (id !== 'more') set.add(id);
  }
  return set;
});

function isActionApplicable(id: ElementToolbarItemId): boolean {
  if (id === 'more') return false;
  const s = props.state;
  if (props.editMode || s.mode === 'preview') {
    return true;
  }
  if (s.mode === 'crop') return false;
  if (s.mode === 'locked') {
    switch (id) {
      case 'passThrough':
        return Boolean(s.locked);
      case 'visible':
        return true;
      case 'dock':
        return Boolean(s.hasGrid);
      case 'attach':
        return Boolean(s.canAttach);
      case 'lock':
        return true;
      default:
        return false;
    }
  }
  if (s.mode === 'multi') {
    switch (id) {
      case 'group':
        return true;
      case 'bringFront':
        return Boolean(s.showLayerOrder && s.canBringFront);
      case 'sendBack':
        return Boolean(s.showLayerOrder && s.canSendBack);
      case 'visible':
        return true;
      case 'dock':
        return Boolean(s.hasGrid);
      case 'resetSize':
        return true;
      case 'attach':
        return Boolean(s.canAttach);
      case 'lock':
        return Boolean(s.canLock);
      case 'remove':
        return Boolean(s.canDelete);
      default:
        return false;
    }
  }
  // mode === 'single' (unlocked single element)
  switch (id) {
    case 'quadMode':
      return true;
    case 'resetSize':
      return true;
    case 'crop':
      return true;
    case 'bringFront':
      return Boolean(s.showLayerOrder);
    case 'sendBack':
      return Boolean(s.showLayerOrder);
    case 'visible':
      return true;
    case 'dock':
      return Boolean(s.hasGrid);
    case 'attach':
      return Boolean(s.canAttach);
    case 'lock':
      return true;
    case 'remove':
      return Boolean(s.canDelete);
    default:
      return false;
  }
}

const overflowItems = computed<ElementToolbarItemId[]>(() =>
  normalizedOrder.value.filter((id) => isActionApplicable(id) && collapsedSet.value.has(id)),
);

const visibleItems = computed<ElementToolbarItemId[]>(() =>
  normalizedOrder.value.filter((id) => {
    if (id === 'more') {
      return props.editMode || overflowItems.value.length > 0;
    }
    return isActionApplicable(id) && !collapsedSet.value.has(id);
  }),
);

const subrowMounted = ref(props.editMode);
const subrowAnimOpen = ref(props.editMode);
let subrowTimer = 0;

function cancelSubrowTimer() {
  if (subrowTimer) {
    window.clearTimeout(subrowTimer);
    subrowTimer = 0;
  }
}

const subrowWantOpen = computed(
  () => props.editMode || (overflowItems.value.length > 0 && overflowOpen.value),
);

watch(
  subrowWantOpen,
  (open) => {
    cancelSubrowTimer();
    if (props.editMode) {
      subrowMounted.value = true;
      subrowAnimOpen.value = true;
      return;
    }
    if (open) {
      subrowMounted.value = true;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (subrowWantOpen.value) {
            subrowAnimOpen.value = true;
            emit('overflow-change', true);
          }
        });
      });
    } else if (subrowMounted.value) {
      subrowAnimOpen.value = false;
      subrowTimer = window.setTimeout(() => {
        subrowTimer = 0;
        if (!subrowWantOpen.value) {
          subrowMounted.value = false;
          emit('overflow-change', false);
        }
      }, 220);
    }
  },
);

onBeforeUnmount(() => {
  cancelSubrowTimer();
});

const showSubrowShell = computed(() => subrowMounted.value);
const subrowExpanded = computed(() => subrowAnimOpen.value);

watch(
  () => overflowItems.value.length,
  (len) => {
    if (len === 0 && overflowOpen.value) {
      overflowOpen.value = false;
      emit('overflow-change', false);
    }
  },
);

function toggleOverflow() {
  if (props.editMode || overflowItems.value.length === 0) return;
  overflowOpen.value = !overflowOpen.value;
  emit('overflow-change', overflowOpen.value);
}

function moveItem(
  itemId: ElementToolbarItemId,
  targetZone: 'bar' | 'overflow',
  refItemId?: ElementToolbarItemId,
  side: 'before' | 'after' = 'before',
) {
  if (itemId === 'more' && targetZone === 'overflow') return;
  const wasInOverflow = collapsedSet.value.has(itemId);
  const willBeInOverflow = targetZone === 'overflow';
  if (refItemId === itemId && wasInOverflow === willBeInOverflow) return;

  const nextCollapsed = new Set(collapsedSet.value);
  if (willBeInOverflow) nextCollapsed.add(itemId);
  else nextCollapsed.delete(itemId);

  const nextOrder = normalizedOrder.value.filter((id) => id !== itemId);
  if (refItemId && refItemId !== itemId) {
    const idx = nextOrder.indexOf(refItemId);
    if (idx >= 0) {
      nextOrder.splice(side === 'after' ? idx + 1 : idx, 0, itemId);
    } else {
      nextOrder.push(itemId);
    }
  } else {
    nextOrder.push(itemId);
  }
  emit('update:itemOrder', nextOrder);
  emit('update:collapsedItems', Array.from(nextCollapsed));
}

function onDragStart(e: DragEvent, itemId: ElementToolbarItemId) {
  if (!props.editMode) return;
  draggingItem.value = itemId;
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', itemId);
  }
}

function onDragEnd() {
  draggingItem.value = null;
  dragOver.value = null;
}

function onSlotDragOver(e: DragEvent, zone: 'bar' | 'overflow', targetId: ElementToolbarItemId) {
  if (!props.editMode) return;
  if (draggingItem.value === 'more' && zone === 'overflow') return;
  e.preventDefault();
  e.stopPropagation();
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  const side: 'before' | 'after' = e.clientX >= rect.left + rect.width * 0.5 ? 'after' : 'before';
  dragOver.value = { zone, targetId, side };
}

function onZoneDragOver(e: DragEvent, zone: 'bar' | 'overflow') {
  if (!props.editMode) return;
  if (draggingItem.value === 'more' && zone === 'overflow') return;
  e.preventDefault();
  dragOver.value = { zone };
}

function onZoneDragLeave(e: DragEvent, zone: 'bar' | 'overflow') {
  const host = e.currentTarget as HTMLElement | null;
  const related = e.relatedTarget as Node | null;
  if (host && related && host.contains(related)) return;
  if (dragOver.value?.zone === zone) {
    dragOver.value = null;
  }
}

function onDrop(zone: 'bar' | 'overflow', refItemId?: ElementToolbarItemId) {
  if (!props.editMode) return;
  const id = draggingItem.value;
  const side =
    refItemId && dragOver.value?.zone === zone && dragOver.value.targetId === refItemId
      ? (dragOver.value.side ?? 'before')
      : 'before';
  draggingItem.value = null;
  dragOver.value = null;
  if (!id) return;
  moveItem(id, zone, refItemId, side);
}

const isVisibleState = computed(() => props.state.visible !== false);
const isLockedState = computed(() => Boolean(props.state.locked));
const isPassThroughActive = computed(() => isVisibleState.value && Boolean(props.state.passThrough));
</script>

<template>
  <div
    class="ac-element-toolbar"
    :class="{
      'locked-toolbar': lockedToolbar && !editMode,
      'edit-mode': editMode,
    }"
  >
    <!-- State: Cropping Preview (modal sub-workflow, fixed buttons) -->
    <div v-if="state.mode === 'crop' && !editMode" class="ac-toolbar-main">
      <button
        v-if="state.canCropGridMargins"
        type="button"
        class="ac-btn action tonal"
        @click="emit('crop-grid-margins')"
      >
        {{ messages.stage.cropMargins }}
      </button>
      <button
        v-if="state.isCropped"
        type="button"
        class="ac-btn action"
        @click="emit('reset-crop')"
      >
        {{ messages.stage.resetCrop }}
      </button>
      <button type="button" class="ac-btn action" @click="emit('cancel-crop')">
        {{ messages.stage.cropCancel }}
      </button>
      <button type="button" class="ac-btn action primary" @click="emit('commit-crop')">
        {{ messages.stage.cropDone }}
      </button>
    </div>

    <!-- Customizable Element Toolbar (Real + Edit Preview) -->
    <template v-else>
      <div
        class="ac-toolbar-main"
        :class="{ 'ac-etb-drop-active': editMode && dragOver?.zone === 'bar' && !dragOver.targetId }"
        @dragover="onZoneDragOver($event, 'bar')"
        @dragleave="onZoneDragLeave($event, 'bar')"
        @drop.prevent="onDrop('bar')"
      >
        <div
          v-for="itemId in visibleItems"
          :key="`main-${itemId}`"
          class="ac-etb-slot"
          :class="{
            draggable: editMode,
            dragging: draggingItem === itemId,
            'drop-before':
              editMode &&
              dragOver?.zone === 'bar' &&
              dragOver.targetId === itemId &&
              dragOver.side === 'before',
            'drop-after':
              editMode &&
              dragOver?.zone === 'bar' &&
              dragOver.targetId === itemId &&
              dragOver.side === 'after',
          }"
          :draggable="editMode"
          @dragstart="onDragStart($event, itemId)"
          @dragend="onDragEnd"
          @dragover="onSlotDragOver($event, 'bar', itemId)"
          @drop.prevent.stop="onDrop('bar', itemId)"
        >
          <!-- quadMode -->
          <div
            v-if="itemId === 'quadMode'"
            class="ac-segmented"
            role="group"
            :aria-label="messages.bar.geomGroupAria"
            :title="messages.bar.quadModeTitle"
          >
            <button
              type="button"
              class="ac-seg-btn"
              :class="{ active: (state.quadMode ?? 'rect') === 'rect' }"
              :aria-pressed="(state.quadMode ?? 'rect') === 'rect'"
              @click="!editMode && emit('update-quad-mode', 'rect')"
            >
              {{ messages.bar.quadRect }}
            </button>
            <button
              type="button"
              class="ac-seg-btn"
              :class="{ active: state.quadMode === 'free' }"
              :aria-pressed="state.quadMode === 'free'"
              @click="!editMode && emit('update-quad-mode', 'free')"
            >
              {{ messages.bar.quadFree }}
            </button>
          </div>

          <!-- group / ungroup -->
          <MdActionBtn
            v-else-if="itemId === 'group'"
            :icon="state.isMultiSelect !== false ? 'stack_group' : 'stack'"
            :label="state.isMultiSelect !== false ? messages.stage.group : messages.stage.ungroup"
            :title="state.isMultiSelect !== false ? messages.stage.groupTitle : messages.stage.ungroupTitle"
            :mode="buttonDisplayMode"
            variant="trigger"
            :tone="state.isMultiSelect !== false ? 'primary' : 'tonal'"
            size="sm"
            @click="!editMode && (state.isMultiSelect !== false ? emit('group') : emit('ungroup'))"
          />

          <!-- resetSize -->
          <MdActionBtn
            v-else-if="itemId === 'resetSize'"
            icon="restart_alt"
            :label="messages.stage.resetSize"
            :title="messages.stage.resetSizeTitle"
            :mode="buttonDisplayMode"
            variant="trigger"
            size="sm"
            @click="!editMode && emit('reset-size')"
          />

          <!-- crop -->
          <MdActionBtn
            v-else-if="itemId === 'crop'"
            icon="crop"
            :label="messages.stage.crop"
            :mode="buttonDisplayMode"
            variant="trigger"
            size="sm"
            @click="!editMode && emit('start-crop')"
          />

          <!-- bringFront -->
          <MdActionBtn
            v-else-if="itemId === 'bringFront'"
            icon="vertical_align_top"
            :label="messages.stage.bringFront"
            :mode="buttonDisplayMode"
            variant="trigger"
            size="sm"
            @click="!editMode && emit('bring-front')"
          />

          <!-- sendBack -->
          <MdActionBtn
            v-else-if="itemId === 'sendBack'"
            icon="vertical_align_bottom"
            :label="messages.stage.sendBack"
            :mode="buttonDisplayMode"
            variant="trigger"
            size="sm"
            @click="!editMode && emit('send-back')"
          />

          <!-- passThrough -->
          <MdActionBtn
            v-else-if="itemId === 'passThrough'"
            icon="do_not_touch"
            :label="isPassThroughActive ? messages.bar.passthroughOn : messages.bar.passthroughOff"
            :title="messages.bar.passthroughTitle"
            :mode="buttonDisplayMode"
            variant="toggle"
            :tone="isPassThroughActive ? 'danger' : 'default'"
            :active="isPassThroughActive"
            :disabled="!editMode && !isVisibleState"
            size="sm"
            @click="!editMode && emit('toggle-passthrough')"
          />

          <!-- visible -->
          <MdActionBtn
            v-else-if="itemId === 'visible'"
            :icon="isVisibleState ? 'visibility' : 'visibility_off'"
            :label="isVisibleState ? messages.layers.hide : messages.layers.show"
            :title="isVisibleState ? messages.layers.hide : messages.layers.show"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="!isVisibleState"
            size="sm"
            @click="!editMode && emit('toggle-visible')"
          />

          <!-- dock -->
          <MdActionBtn
            v-else-if="itemId === 'dock'"
            icon="build"
            :label="messages.bar.tools"
            :title="messages.bar.toolsTitle"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="Boolean(state.dockVisible)"
            size="sm"
            @click="!editMode && emit('toggle-dock')"
          />

          <!-- attach -->
          <MdActionBtn
            v-else-if="itemId === 'attach'"
            icon="anchor"
            :label="messages.stage.attach"
            :title="state.attachTooltip || messages.stage.attach"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="Boolean(state.attached)"
            size="sm"
            @click="!editMode && emit('toggle-attach')"
          />

          <!-- lock -->
          <MdActionBtn
            v-else-if="itemId === 'lock'"
            :icon="isLockedState ? 'lock' : 'lock_open'"
            :label="isLockedState ? messages.stage.unlock : messages.stage.lock"
            :title="isLockedState ? messages.stage.unlock : messages.stage.lock"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="isLockedState"
            size="sm"
            @click="!editMode && emit('toggle-lock')"
          />

          <!-- remove -->
          <MdActionBtn
            v-else-if="itemId === 'remove'"
            icon="delete"
            :label="messages.stage.remove"
            :mode="buttonDisplayMode"
            variant="trigger"
            tone="danger"
            size="sm"
            @click="!editMode && emit('remove')"
          />

          <!-- more (movable in main bar; hidden in real mode when overflow is empty; disabled in editMode when empty) -->
          <MdActionBtn
            v-else-if="itemId === 'more'"
            icon="more_vert"
            :label="messages.bar.moreActions"
            :title="messages.bar.moreActionsTitle"
            :mode="buttonDisplayMode"
            variant="toggle"
            :active="editMode ? overflowItems.length > 0 : overflowOpen"
            :disabled="editMode && overflowItems.length === 0"
            :aria-expanded="editMode ? true : overflowOpen"
            size="sm"
            @click="toggleOverflow"
          />
        </div>
      </div>

      <!-- Smoothly Animated Expanded "More" Area (identical in real rendering and Settings edit preview) -->
      <div
        v-if="showSubrowShell"
        class="ac-subrow-collapse"
        :class="{ open: subrowExpanded }"
        :inert="!subrowExpanded"
      >
        <div class="ac-subrow-collapse-inner">
          <div
            class="ac-toolbar-subrow"
            :class="{
              'ac-etb-subrow-edit': editMode,
              'ac-etb-subrow-empty': editMode && overflowItems.length === 0,
              'ac-etb-drop-active':
                editMode && dragOver?.zone === 'overflow' && !dragOver.targetId,
            }"
            @dragover="onZoneDragOver($event, 'overflow')"
            @dragleave="onZoneDragLeave($event, 'overflow')"
            @drop.prevent="onDrop('overflow')"
          >
            <div
              v-for="itemId in overflowItems"
              :key="`ov-${itemId}`"
              class="ac-etb-slot"
              :class="{
                draggable: editMode,
                dragging: draggingItem === itemId,
                'drop-before':
                  editMode &&
                  dragOver?.zone === 'overflow' &&
                  dragOver.targetId === itemId &&
                  dragOver.side === 'before',
                'drop-after':
                  editMode &&
                  dragOver?.zone === 'overflow' &&
                  dragOver.targetId === itemId &&
                  dragOver.side === 'after',
              }"
              :draggable="editMode"
              @dragstart="onDragStart($event, itemId)"
              @dragend="onDragEnd"
              @dragover="onSlotDragOver($event, 'overflow', itemId)"
              @drop.prevent.stop="onDrop('overflow', itemId)"
            >
              <div
                v-if="itemId === 'quadMode'"
                class="ac-segmented"
                role="group"
                :aria-label="messages.bar.geomGroupAria"
                :title="messages.bar.quadModeTitle"
              >
                <button
                  type="button"
                  class="ac-seg-btn"
                  :class="{ active: (state.quadMode ?? 'rect') === 'rect' }"
                  :aria-pressed="(state.quadMode ?? 'rect') === 'rect'"
                  @click="!editMode && emit('update-quad-mode', 'rect')"
                >
                  {{ messages.bar.quadRect }}
                </button>
                <button
                  type="button"
                  class="ac-seg-btn"
                  :class="{ active: state.quadMode === 'free' }"
                  :aria-pressed="state.quadMode === 'free'"
                  @click="!editMode && emit('update-quad-mode', 'free')"
                >
                  {{ messages.bar.quadFree }}
                </button>
              </div>

              <MdActionBtn
                v-else-if="itemId === 'group'"
                :icon="state.isMultiSelect !== false ? 'stack_group' : 'stack'"
                :label="state.isMultiSelect !== false ? messages.stage.group : messages.stage.ungroup"
                :title="state.isMultiSelect !== false ? messages.stage.groupTitle : messages.stage.ungroupTitle"
                :mode="buttonDisplayMode"
                variant="trigger"
                :tone="state.isMultiSelect !== false ? 'primary' : 'tonal'"
                size="sm"
                @click="!editMode && (state.isMultiSelect !== false ? emit('group') : emit('ungroup'))"
              />

              <MdActionBtn
                v-else-if="itemId === 'resetSize'"
                icon="restart_alt"
                :label="messages.stage.resetSize"
                :title="messages.stage.resetSizeTitle"
                :mode="buttonDisplayMode"
                variant="trigger"
                size="sm"
                @click="!editMode && emit('reset-size')"
              />

              <MdActionBtn
                v-else-if="itemId === 'crop'"
                icon="crop"
                :label="messages.stage.crop"
                :mode="buttonDisplayMode"
                variant="trigger"
                size="sm"
                @click="!editMode && emit('start-crop')"
              />

              <MdActionBtn
                v-else-if="itemId === 'bringFront'"
                icon="vertical_align_top"
                :label="messages.stage.bringFront"
                :mode="buttonDisplayMode"
                variant="trigger"
                size="sm"
                @click="!editMode && emit('bring-front')"
              />

              <MdActionBtn
                v-else-if="itemId === 'sendBack'"
                icon="vertical_align_bottom"
                :label="messages.stage.sendBack"
                :mode="buttonDisplayMode"
                variant="trigger"
                size="sm"
                @click="!editMode && emit('send-back')"
              />

              <MdActionBtn
                v-else-if="itemId === 'passThrough'"
                icon="do_not_touch"
                :label="isPassThroughActive ? messages.bar.passthroughOn : messages.bar.passthroughOff"
                :title="messages.bar.passthroughTitle"
                :mode="buttonDisplayMode"
                variant="toggle"
                :tone="isPassThroughActive ? 'danger' : 'default'"
                :active="isPassThroughActive"
                :disabled="!editMode && !isVisibleState"
                size="sm"
                @click="!editMode && emit('toggle-passthrough')"
              />

              <MdActionBtn
                v-else-if="itemId === 'visible'"
                :icon="isVisibleState ? 'visibility' : 'visibility_off'"
                :label="isVisibleState ? messages.layers.hide : messages.layers.show"
                :title="isVisibleState ? messages.layers.hide : messages.layers.show"
                :mode="buttonDisplayMode"
                variant="toggle"
                :active="!isVisibleState"
                size="sm"
                @click="!editMode && emit('toggle-visible')"
              />

              <MdActionBtn
                v-else-if="itemId === 'dock'"
                icon="build"
                :label="messages.bar.tools"
                :title="messages.bar.toolsTitle"
                :mode="buttonDisplayMode"
                variant="toggle"
                :active="Boolean(state.dockVisible)"
                size="sm"
                @click="!editMode && emit('toggle-dock')"
              />

              <MdActionBtn
                v-else-if="itemId === 'attach'"
                icon="anchor"
                :label="messages.stage.attach"
                :title="state.attachTooltip || messages.stage.attach"
                :mode="buttonDisplayMode"
                variant="toggle"
                :active="Boolean(state.attached)"
                size="sm"
                @click="!editMode && emit('toggle-attach')"
              />

              <MdActionBtn
                v-else-if="itemId === 'lock'"
                :icon="isLockedState ? 'lock' : 'lock_open'"
                :label="isLockedState ? messages.stage.unlock : messages.stage.lock"
                :title="isLockedState ? messages.stage.unlock : messages.stage.lock"
                :mode="buttonDisplayMode"
                variant="toggle"
                :active="isLockedState"
                size="sm"
                @click="!editMode && emit('toggle-lock')"
              />

              <MdActionBtn
                v-else-if="itemId === 'remove'"
                icon="delete"
                :label="messages.stage.remove"
                :mode="buttonDisplayMode"
                variant="trigger"
                tone="danger"
                size="sm"
                @click="!editMode && emit('remove')"
              />
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.ac-element-toolbar {
  width: max-content;
  max-width: 100%;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 4px 6px;
  border-radius: 18px;
  background: color-mix(in srgb, var(--md-sys-color-surface-container) 94%, transparent);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42);
  backdrop-filter: blur(12px);
}

.ac-element-toolbar.edit-mode {
  width: 100%;
  max-width: 100%;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.22);
}

.ac-element-toolbar.locked-toolbar {
  opacity: 0.3;
  transition: opacity 0.14s ease;
}

.ac-element-toolbar.locked-toolbar:hover,
.ac-element-toolbar.locked-toolbar:focus-within {
  opacity: 1;
}

.ac-toolbar-main {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-height: 26px;
  border-radius: 12px;
  transition: background-color 0.14s ease, box-shadow 0.14s ease;
}

.ac-subrow-collapse {
  width: 100%;
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  margin-top: 0;
  transition:
    grid-template-rows 0.2s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.16s cubic-bezier(0.2, 0, 0, 1),
    margin-top 0.2s cubic-bezier(0.2, 0, 0, 1);
}

.ac-subrow-collapse.open {
  grid-template-rows: 1fr;
  opacity: 1;
  margin-top: 5px;
}

.ac-subrow-collapse-inner {
  overflow: hidden;
  min-height: 0;
}

.ac-toolbar-subrow {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  align-items: center;
  gap: 4px;
  width: 100%;
  max-width: 100%;
  min-height: 30px;
  padding: 5px 2px 1px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
  border-radius: 0 0 12px 12px;
  transition: background-color 0.14s ease, box-shadow 0.14s ease;
}

.ac-toolbar-subrow.ac-etb-subrow-edit {
  min-height: 40px;
  padding: 6px 4px 4px;
}

.ac-toolbar-subrow.ac-etb-subrow-empty {
  border-top-style: dashed;
}

.ac-etb-drop-active {
  background: color-mix(in srgb, var(--md-sys-color-primary-container) 34%, transparent);
  box-shadow: inset 0 0 0 1.5px var(--md-sys-color-primary);
}

.ac-etb-slot {
  display: inline-flex;
  align-items: center;
  border-radius: 10px;
  transition: opacity 0.12s ease, box-shadow 0.12s ease;
}

.ac-etb-slot.draggable {
  cursor: grab;
}

.ac-etb-slot.draggable:active {
  cursor: grabbing;
}

.ac-etb-slot.draggable :deep(button) {
  pointer-events: none;
}

.ac-etb-slot.dragging {
  opacity: 0.42;
}

.ac-etb-slot.drop-before {
  box-shadow: -2.5px 0 0 0 var(--md-sys-color-primary);
}

.ac-etb-slot.drop-after {
  box-shadow: 2.5px 0 0 0 var(--md-sys-color-primary);
}

.ac-element-toolbar :deep(.ac-btn) {
  height: 26px;
  padding: 0 10px;
  font-size: 11px;
}

.ac-segmented {
  display: inline-flex;
  align-items: stretch;
  height: 26px;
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
  padding: 0 9px;
  border: none;
  border-right: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 11px;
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
</style>
