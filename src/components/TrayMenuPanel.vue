<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { RuntimePlatform } from '../core/platform';
import type { UnavailableReasonKey } from '../core/unavailable';
import { safeAreaInsets } from '../core/safeArea';
import { messages } from '../core/i18n';
import MdIcon from './MdIcon.vue';

const props = defineProps<{
  open: boolean;
  platform: RuntimePlatform;
  anchorPos?: { x: number; y: number } | null;
  canScreenCapture: boolean;
  canPinWindow: boolean;
  alwaysOnTop: boolean;
  fullCanvasEnabled: boolean;
  layersWindowOpen: boolean;
  showUnavailableOptions: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'switch-to-canvas'): void;
  (e: 'update:alwaysOnTop', v: boolean): void;
  (e: 'toggle-layers-window'): void;
  (e: 'unavailable-click', key: UnavailableReasonKey): void;
  (e: 'add-grid'): void;
  (e: 'add-image'): void;
  (e: 'add-screen'): void;
  (e: 'open-settings'): void;
  (e: 'close-overlay'): void;
}>();

const addSubmenuOpen = ref(false);
const menuEl = ref<HTMLElement | null>(null);
const measuredMenuH = ref(200);
const viewportSize = ref({
  w: typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280,
  h: typeof window !== 'undefined' ? window.innerHeight || 800 : 800,
});

function onWindowResize() {
  viewportSize.value = { w: window.innerWidth || 1280, h: window.innerHeight || 800 };
}

onMounted(() => {
  window.addEventListener('resize', onWindowResize);
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize);
});

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      addSubmenuOpen.value = false;
    } else {
      void nextTick(() => {
        const r = menuEl.value?.getBoundingClientRect();
        if (r && r.height > 1) measuredMenuH.value = Math.round(r.height);
      });
    }
  },
);

const isAndroid = computed(
  () => props.platform === 'android-app' || props.platform === 'android-overlay',
);

const menuGeometry = computed(() => {
  const vw = viewportSize.value.w;
  const vh = viewportSize.value.h;
  const safe = safeAreaInsets.value;
  const menuW = 216;
  const estH = measuredMenuH.value;
  const pad = 10;

  const anchor = props.anchorPos;
  let left = vw - safe.right - menuW - pad;
  let top = vh - safe.bottom - estH - pad;

  if (anchor && Number.isFinite(anchor.x) && Number.isFinite(anchor.y)) {
    left = anchor.x - menuW + 18;
    top = anchor.y < vh * 0.5 ? anchor.y + 8 : anchor.y - estH - 8;
  }

  left = Math.max(safe.left + pad, Math.min(vw - safe.right - menuW - pad, left));
  top = Math.max(safe.top + pad, Math.min(vh - safe.bottom - estH - pad, top));

  const subSide: 'left' | 'right' = left > vw * 0.45 ? 'left' : 'right';
  return { left: Math.round(left), top: Math.round(top), subSide };
});

const panelStyle = computed(() => {
  if (isAndroid.value) return {};
  return {
    left: `${menuGeometry.value.left}px`,
    top: `${menuGeometry.value.top}px`,
  };
});

function handleAddGrid() {
  emit('close');
  emit('add-grid');
}

function handleAddImage() {
  emit('close');
  emit('add-image');
}

function handleAddScreen() {
  emit('close');
  if (!props.canScreenCapture) {
    emit('unavailable-click', 'screenUnsupported');
    return;
  }
  emit('add-screen');
}

function handleAddRowClick() {
  if (isAndroid.value) {
    addSubmenuOpen.value = !addSubmenuOpen.value;
  } else {
    addSubmenuOpen.value = true;
  }
}
</script>

<template>
  <div
    v-if="open"
    class="ac-tray-backdrop"
    :class="{ android: isAndroid }"
    @pointerdown.self="emit('close')"
  >
    <div
      ref="menuEl"
      class="ac-tray-menu"
      :class="{ android: isAndroid, [`sub-${menuGeometry.subSide}`]: !isAndroid }"
      :style="panelStyle"
      role="menu"
      :aria-label="messages.tray.title"
      @pointerdown.stop
    >
      <button
        type="button"
        class="ac-tm-item"
        role="menuitem"
        @pointerenter="!isAndroid && (addSubmenuOpen = false)"
        @click="emit('close'); emit('switch-to-canvas')"
      >
        <span class="ac-tm-check"><MdIcon name="grid_on" :size="15" /></span>
        <span class="ac-tm-label">{{ messages.tray.switchToCanvas }}</span>
      </button>

      <button
        v-if="canPinWindow"
        type="button"
        class="ac-tm-item"
        role="menuitemcheckbox"
        :aria-checked="alwaysOnTop"
        @pointerenter="!isAndroid && (addSubmenuOpen = false)"
        @click="emit('update:alwaysOnTop', !alwaysOnTop)"
      >
        <span class="ac-tm-check">
          <MdIcon v-if="alwaysOnTop" name="check" :size="15" />
        </span>
        <span class="ac-tm-label">{{ messages.tray.alwaysOnTop }}</span>
      </button>

      <template v-if="fullCanvasEnabled">
        <div class="ac-tm-divider" role="separator" />

        <div
          class="ac-tm-sub-wrap"
          @pointerenter="!isAndroid && (addSubmenuOpen = true)"
        >
          <button
            type="button"
            class="ac-tm-item"
            :class="{ open: addSubmenuOpen }"
            role="menuitem"
            aria-haspopup="menu"
            :aria-expanded="addSubmenuOpen"
            @click="handleAddRowClick"
          >
            <span class="ac-tm-check"><MdIcon name="add" :size="15" /></span>
            <span class="ac-tm-label">{{ messages.tray.addSection }}</span>
            <MdIcon
              :name="isAndroid && addSubmenuOpen ? 'keyboard_arrow_up' : 'chevron_right'"
              :size="16"
              class="ac-tm-chevron"
            />
          </button>

          <div v-if="addSubmenuOpen" class="ac-tm-submenu" role="menu">
            <button type="button" class="ac-tm-item" role="menuitem" @click="handleAddGrid">
              <span class="ac-tm-check"><MdIcon name="grid_on" :size="15" /></span>
              <span class="ac-tm-label">{{ messages.bar.addGridOption }}</span>
            </button>
            <button type="button" class="ac-tm-item" role="menuitem" @click="handleAddImage">
              <span class="ac-tm-check"><MdIcon name="image" :size="15" /></span>
              <span class="ac-tm-label">{{ messages.bar.addImageOption }}</span>
            </button>
            <button
              v-if="canScreenCapture || showUnavailableOptions"
              type="button"
              class="ac-tm-item"
              :class="{ unavailable: !canScreenCapture }"
              role="menuitem"
              @click="handleAddScreen"
            >
              <span class="ac-tm-check"><MdIcon name="cast" :size="15" /></span>
              <span class="ac-tm-label">{{ messages.bar.addScreenOption }}</span>
            </button>
          </div>
        </div>

        <button
          type="button"
          class="ac-tm-item"
          role="menuitemcheckbox"
          :aria-checked="layersWindowOpen"
          @pointerenter="!isAndroid && (addSubmenuOpen = false)"
          @click="emit('close'); emit('toggle-layers-window')"
        >
          <span class="ac-tm-check">
            <MdIcon :name="layersWindowOpen ? 'check' : 'layers'" :size="15" />
          </span>
          <span class="ac-tm-label">{{ messages.tray.showLayersWindow }}</span>
        </button>
      </template>

      <div class="ac-tm-divider" role="separator" />

      <button
        type="button"
        class="ac-tm-item"
        role="menuitem"
        @pointerenter="!isAndroid && (addSubmenuOpen = false)"
        @click="emit('close'); emit('open-settings')"
      >
        <span class="ac-tm-check"><MdIcon name="settings" :size="15" /></span>
        <span class="ac-tm-label">{{ messages.bar.settings }}</span>
      </button>

      <button
        v-if="platform === 'tauri' || platform === 'android-overlay' || platform === 'android-app'"
        type="button"
        class="ac-tm-item danger"
        role="menuitem"
        @pointerenter="!isAndroid && (addSubmenuOpen = false)"
        @click="emit('close'); emit('close-overlay')"
      >
        <span class="ac-tm-check"><MdIcon name="logout" :size="15" /></span>
        <span class="ac-tm-label">{{ messages.bar.exit }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.ac-tray-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1210;
  pointer-events: auto;
  background: transparent;
}

.ac-tray-backdrop.android {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: calc(14px + var(--ac-safe-top, 0px)) calc(14px + var(--ac-safe-right, 0px))
    calc(14px + var(--ac-safe-bottom, 0px)) calc(14px + var(--ac-safe-left, 0px));
  background: color-mix(in srgb, var(--md-sys-color-scrim) 42%, transparent);
}

.ac-tray-menu {
  position: fixed;
  width: 216px;
  padding: 6px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--md-sys-color-surface-container) 97%, transparent);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.46);
  backdrop-filter: blur(16px);
  color: var(--md-sys-color-on-surface);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ac-tray-menu.android {
  position: relative;
  width: min(300px, 100%);
  max-height: 74vh;
  overflow-y: auto;
  border-radius: 16px;
  padding: 8px;
}

.ac-tm-divider {
  height: 1px;
  margin: 4px 6px;
  background: color-mix(in srgb, var(--md-sys-color-outline-variant) 70%, transparent);
}

.ac-tm-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12.5px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: background 0.1s ease;
}

.ac-tm-item:hover,
.ac-tm-item.open {
  background: color-mix(in srgb, var(--md-sys-color-on-surface) 9%, transparent);
}

.ac-tm-item.unavailable {
  opacity: 0.48;
  cursor: help;
}

.ac-tm-item.danger {
  color: var(--md-sys-color-error);
}

.ac-tm-item.danger:hover {
  background: color-mix(in srgb, var(--md-sys-color-error) 12%, transparent);
}

.ac-tm-check {
  flex: 0 0 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-tm-item.danger .ac-tm-check {
  color: var(--md-sys-color-error);
}

.ac-tm-label {
  flex: 1 1 auto;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ac-tm-chevron {
  flex: 0 0 auto;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-tm-sub-wrap {
  position: relative;
}

.ac-tm-submenu {
  position: absolute;
  top: -6px;
  width: 196px;
  padding: 6px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--md-sys-color-surface-container) 98%, transparent);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 34px rgba(0, 0, 0, 0.46);
  backdrop-filter: blur(16px);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 2;
}

.ac-tray-menu.sub-left .ac-tm-submenu {
  right: calc(100% + 6px);
}

.ac-tray-menu.sub-right .ac-tm-submenu {
  left: calc(100% + 6px);
}

.ac-tray-menu.android .ac-tm-submenu {
  position: static;
  width: 100%;
  margin-top: 2px;
  padding: 4px 4px 4px 12px;
  box-shadow: none;
  border: none;
  background: var(--md-sys-color-surface-container-low);
}
</style>
