<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { DEFAULT_PENPA_MD3_CSS } from '../core/defaultPenpaCss';
import { trapModalTabKey, useModalFocus } from '../core/modalFocus';
import HueRingPicker from './HueRingPicker.vue';
import MdIcon from './MdIcon.vue';
import MdSlider from './MdSlider.vue';
import ElementToolbar, { type ElementToolbarState } from './ElementToolbar.vue';
import type { UnavailableReasonKey } from '../core/unavailable';
import {
  getUserscriptServerUrl,
  openExternalLink,
  requestAndroidNotificationPermission,
  setAndroidKeyboardFocusable,
  startUserscriptServer,
  stopUserscriptServer,
  supportsOverlaySwitch,
  TAMPERMONKEY_GUIDE_URL,
  USERSCRIPT_PAGES_URL,
  type RuntimePlatform,
} from '../core/platform';
import {
  customHue,
  dynamicColorEnabled,
  dynamicColorSupported,
  setCustomHue,
  setDynamicColorEnabled,
  setThemeMode,
  themeMode,
} from '../core/theme';
import {
  DEFAULT_ELEMENT_TOOLBAR_ORDER,
  type ButtonDisplayMode,
  type ControlSurfaceMode,
  type ElementToolbarItemId,
  type ThemeMode,
} from '../core/storage';
import {
  currentLocale,
  formatMessage,
  LOCALE_OPTIONS,
  messages,
  setLocale,
  type AppLocale,
} from '../core/i18n';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';

const GITHUB_REPO_URL = 'https://github.com/KoolShow/PenpaAnywhere';
const GITHUB_ISSUES_URL = 'https://github.com/KoolShow/PenpaAnywhere/issues';

const props = defineProps<{
  open: boolean;
  platform: RuntimePlatform;
  customCssEnabled: boolean;
  customCss: string;
  buttonDisplayMode: ButtonDisplayMode;
  elementToolbarOrder: ElementToolbarItemId[];
  elementToolbarCollapsedItems: ElementToolbarItemId[];
  controlSurfaceMode: ControlSurfaceMode;
  globalScale: number;
  penpaScale: number;
  penpaBlurOpacity: number;
  overlayFullCanvas: boolean;
  multiMonitorEnabled: boolean;
  showUnavailableOptions: boolean;
  highlightKey?: 'overlayFullCanvas' | null;
  highlightTick?: number;
}>();

const emit = defineEmits<{
  (e: 'update:open', v: boolean): void;
  (e: 'update:customCssEnabled', v: boolean): void;
  (e: 'update:customCss', v: string): void;
  (e: 'update:buttonDisplayMode', v: ButtonDisplayMode): void;
  (e: 'update:elementToolbarOrder', v: ElementToolbarItemId[]): void;
  (e: 'update:elementToolbarCollapsedItems', v: ElementToolbarItemId[]): void;
  (e: 'update:controlSurfaceMode', v: ControlSurfaceMode): void;
  (e: 'update:penpaScale', v: number): void;
  (e: 'update:penpaBlurOpacity', v: number): void;
  (e: 'update:overlayFullCanvas', v: boolean): void;
  (e: 'update:multiMonitorEnabled', v: boolean): void;
  (e: 'update:showUnavailableOptions', v: boolean): void;
  (e: 'unavailable-click', key: UnavailableReasonKey): void;
  (e: 'open-hotkeys'): void;
  (e: 'open-global-scale'): void;
}>();

function formatPercent(v: number): string {
  return `${Math.round(v * 100)}%`;
}

const canOverlayMode = computed(() => supportsOverlaySwitch(props.platform));
const canMultiMonitor = computed(() => props.platform === 'tauri');
const showDynamicColorRow = computed(() => dynamicColorSupported.value || props.showUnavailableOptions);
const showHueRow = computed(() => !dynamicColorEnabled.value || !dynamicColorSupported.value);
const showOverlayFullCanvasRow = computed(() => canOverlayMode.value || props.showUnavailableOptions);
const showMultiMonitorRow = computed(() => canMultiMonitor.value || props.showUnavailableOptions);
const themeModeOptions = computed<Array<{ value: ThemeMode; label: string }>>(() => [
  { value: 'auto', label: messages.value.settings.themeAuto },
  { value: 'light', label: messages.value.settings.themeLight },
  { value: 'dark', label: messages.value.settings.themeDark },
]);

const buttonDisplayOptions = computed<Array<{ value: ButtonDisplayMode; label: string }>>(() => [
  { value: 'icon-only', label: messages.value.settings.buttonDisplayIconOnly },
  { value: 'icon-text', label: messages.value.settings.buttonDisplayIconText },
  { value: 'text-only', label: messages.value.settings.buttonDisplayTextOnly },
]);

const activeSubPage = ref<'main' | 'bar-customize'>('main');
const userscriptModalOpen = ref(false);
const userscriptServerUrl = ref<string | null>(null);
const userscriptServerBusy = ref(false);

async function openUserscriptModal() {
  userscriptModalOpen.value = true;
  if (props.platform === 'tauri' || isAndroidPlatform.value) {
    userscriptServerUrl.value = await getUserscriptServerUrl();
  }
}

async function handleToggleOfflineServer() {
  if (userscriptServerBusy.value) return;
  userscriptServerBusy.value = true;
  try {
    if (userscriptServerUrl.value) {
      await stopUserscriptServer();
      userscriptServerUrl.value = null;
    } else {
      const url = await startUserscriptServer();
      userscriptServerUrl.value = url;
    }
  } finally {
    userscriptServerBusy.value = false;
  }
}

const isAndroidPlatform = computed(
  () => props.platform === 'android-overlay' || props.platform === 'android-app',
);

const canUseTrayMode = computed(
  () => props.platform === 'tauri' || props.platform === 'android-overlay',
);

const controlSurfaceOptions = computed<Array<{ value: ControlSurfaceMode; label: string }>>(() => [
  { value: 'bar-only', label: messages.value.settings.controlSurfaceBarOnly },
  {
    value: 'both',
    label: isAndroidPlatform.value
      ? messages.value.settings.controlSurfaceBothAndroid
      : messages.value.settings.controlSurfaceBoth,
  },
  {
    value: 'tray-only',
    label: isAndroidPlatform.value
      ? messages.value.settings.controlSurfaceTrayOnlyAndroid
      : messages.value.settings.controlSurfaceTrayOnly,
  },
]);

function handleSelectControlSurfaceMode(mode: ControlSurfaceMode) {
  emit('update:controlSurfaceMode', mode);
  if (isAndroidPlatform.value && (mode === 'both' || mode === 'tray-only')) {
    requestAndroidNotificationPermission();
  }
}

const previewToolbarState: ElementToolbarState = {
  mode: 'preview',
  quadMode: 'rect',
  isMultiSelect: true,
  showLayerOrder: true,
  canBringFront: true,
  canSendBack: true,
  visible: true,
  locked: false,
  passThrough: false,
  hasGrid: true,
  dockVisible: false,
  canAttach: true,
  attached: false,
  canLock: true,
  canDelete: true,
};

function resetBarCustomization() {
  emit('update:elementToolbarOrder', [...DEFAULT_ELEMENT_TOOLBAR_ORDER]);
  emit('update:elementToolbarCollapsedItems', []);
}

function handleDynamicColorToggle() {
  if (!dynamicColorSupported.value) {
    emit('unavailable-click', 'dynamicColorUnavailable');
    return;
  }
  setDynamicColorEnabled(!dynamicColorEnabled.value);
}

function handleOverlayFullCanvasToggle() {
  if (!canOverlayMode.value) {
    emit('unavailable-click', 'overlayWeb');
    return;
  }
  emit('update:overlayFullCanvas', !props.overlayFullCanvas);
}

function handleMultiMonitorToggle() {
  if (!canMultiMonitor.value) {
    emit('unavailable-click', 'multiMonitorUnavailable');
    return;
  }
  emit('update:multiMonitorEnabled', !props.multiMonitorEnabled);
}

function handleOpenExternal(url: string) {
  void openExternalLink(url);
}

const cssDraft = ref(props.customCss);
const cssEditorHeight = ref(220);
const cssResizing = ref(false);
const dialogCardEl = ref<HTMLElement | null>(null);
const overlayFullCanvasRowEl = ref<HTMLElement | null>(null);
const flashingKey = ref<'overlayFullCanvas' | null>(null);
let flashTimer = 0;

useModalFocus(toRef(props, 'open'), dialogCardEl);

function clearHighlightFlash() {
  if (flashTimer) {
    window.clearTimeout(flashTimer);
    flashTimer = 0;
  }
  flashingKey.value = null;
}

function triggerHighlightFlash() {
  if (!props.open || props.highlightKey !== 'overlayFullCanvas') return;
  clearHighlightFlash();
  void nextTick(() => {
    overlayFullCanvasRowEl.value?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestAnimationFrame(() => {
      flashingKey.value = 'overlayFullCanvas';
      flashTimer = window.setTimeout(() => {
        flashTimer = 0;
        flashingKey.value = null;
      }, 1900);
    });
  });
}

watch(
  [() => props.open, () => props.highlightTick],
  ([isOpen]) => {
    if (!isOpen) {
      clearHighlightFlash();
    } else if (props.highlightKey) {
      triggerHighlightFlash();
    }
  },
);

let resizeSession: {
  pointerId: number;
  captureEl: Element | null;
  startY: number;
  startHeight: number;
} | null = null;

function finishCssResize() {
  if (!resizeSession) return;
  tryReleasePointer(resizeSession.captureEl, resizeSession.pointerId);
  resizeSession = null;
  cssResizing.value = false;
  window.removeEventListener('pointermove', onCssResizeMove);
  window.removeEventListener('pointerup', onCssResizeEnd);
  window.removeEventListener('pointercancel', onCssResizeEnd);
  window.removeEventListener('blur', finishCssResize);
  endGlobalDrag();
}

function startCssResize(e: PointerEvent) {
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  e.preventDefault();
  e.stopPropagation();
  if (resizeSession) finishCssResize();
  const captureEl = tryCapturePointer(e.currentTarget as HTMLElement, e.pointerId);
  resizeSession = {
    pointerId: e.pointerId,
    captureEl,
    startY: e.clientY,
    startHeight: cssEditorHeight.value,
  };
  cssResizing.value = true;
  beginGlobalDrag();
  window.addEventListener('pointermove', onCssResizeMove);
  window.addEventListener('pointerup', onCssResizeEnd);
  window.addEventListener('pointercancel', onCssResizeEnd);
  window.addEventListener('blur', finishCssResize);
}

function onCssResizeMove(e: PointerEvent) {
  if (!resizeSession || e.pointerId !== resizeSession.pointerId) return;
  e.preventDefault();
  const uiScale =
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ac-ui-scale')) || 1;
  const nextH = resizeSession.startHeight + (e.clientY - resizeSession.startY) / uiScale;
  cssEditorHeight.value = Math.round(Math.max(120, Math.min(480, nextH)));
}

function onCssResizeEnd(e: PointerEvent) {
  if (!resizeSession || e.pointerId !== resizeSession.pointerId) return;
  finishCssResize();
}

watch(
  () => props.customCss,
  (val) => {
    if (val !== cssDraft.value) {
      cssDraft.value = val;
    }
  },
);

watch(
  () => props.open,
  (isOpen) => {
    if (!isOpen) {
      userscriptModalOpen.value = false;
      activeSubPage.value = 'main';
      finishCssResize();
      setAndroidKeyboardFocusable(false);
    } else {
      cssDraft.value = props.customCss;
    }
  },
);

watch(activeSubPage, () => {
  if (!props.open) return;
  void nextTick(() => {
    dialogCardEl.value?.focus({ preventScroll: true });
  });
});

function selectLanguage(loc: AppLocale) {
  setLocale(loc);
}

function closeDialog() {
  finishCssResize();
  emit('update:open', false);
}

function handleEscapeKey() {
  if (userscriptModalOpen.value) {
    userscriptModalOpen.value = false;
    return;
  }
  if (activeSubPage.value !== 'main') {
    activeSubPage.value = 'main';
    return;
  }
  closeDialog();
}

function onCssInput(e: Event) {
  const val = (e.target as HTMLTextAreaElement).value;
  cssDraft.value = val;
  emit('update:customCss', val);
}

function resetDefaultCss() {
  cssDraft.value = DEFAULT_PENPA_MD3_CSS;
  emit('update:customCss', DEFAULT_PENPA_MD3_CSS);
  if (!props.customCssEnabled) {
    emit('update:customCssEnabled', true);
  }
}

function clearCss() {
  cssDraft.value = '';
  emit('update:customCss', '');
}

const appVersionDisplay = __APP_VERSION_DISPLAY__;

onBeforeUnmount(() => {
  clearHighlightFlash();
  finishCssResize();
});
</script>

<template>
  <Transition name="ac-settings-modal">
    <div v-if="open" class="ac-settings-backdrop" @pointerdown.self="closeDialog">
      <section
        ref="dialogCardEl"
        class="ac-settings-card"
        role="dialog"
        aria-modal="true"
        tabindex="-1"
        :aria-label="messages.settings.ariaLabel"
        @keydown.esc.stop.prevent="handleEscapeKey"
        @keydown="trapModalTabKey($event, dialogCardEl)"
      >
        <header class="ac-settings-header">
          <div class="ac-settings-header-left">
            <button
              v-if="activeSubPage !== 'main'"
              type="button"
              class="ac-icon-btn xs"
              :title="messages.settings.barCustomizeBack"
              :aria-label="messages.settings.barCustomizeBack"
              @click="activeSubPage = 'main'"
            >
              <MdIcon name="chevron_left" :size="18" />
            </button>
            <div class="ac-settings-title">
              {{ activeSubPage === 'bar-customize' ? messages.settings.barCustomizeTitle : messages.settings.title }}
            </div>
          </div>
          <div class="ac-settings-header-right">
            <button
              v-if="activeSubPage === 'bar-customize'"
              type="button"
              class="ac-btn action sm"
              @click="resetBarCustomization"
            >
              {{ messages.settings.barCustomizeReset }}
            </button>
            <button
              type="button"
              class="ac-icon-btn ac-dialog-close-btn"
              :title="messages.settings.close"
              :aria-label="messages.settings.close"
              @click="closeDialog"
            >
              <MdIcon name="close" :size="18" />
            </button>
          </div>
        </header>

        <!-- Sub-page: Live Element Toolbar Customizer (reuses real ElementToolbar component) -->
        <div v-if="activeSubPage === 'bar-customize'" class="ac-settings-body ac-bar-custom-body">
          <ElementToolbar
            :state="previewToolbarState"
            :button-display-mode="buttonDisplayMode"
            :item-order="elementToolbarOrder"
            :collapsed-items="elementToolbarCollapsedItems"
            :edit-mode="true"
            @update:item-order="emit('update:elementToolbarOrder', $event)"
            @update:collapsed-items="emit('update:elementToolbarCollapsedItems', $event)"
          />
        </div>

        <div v-else class="ac-settings-body">
          <!-- Section 0: Interface Language (CN / EN / JP) - Auto one-way syncs to Penpa+ -->
          <div class="ac-setting-section">
            <div class="ac-setting-row">
              <div class="ac-setting-label">{{ messages.settings.languageLabel }}</div>
              <div class="ac-lang-segmented" role="group" :aria-label="messages.settings.languageLabel">
                <button
                  v-for="opt in LOCALE_OPTIONS"
                  :key="opt.value"
                  type="button"
                  class="ac-lang-seg-btn"
                  :class="{ active: currentLocale === opt.value }"
                  :aria-pressed="currentLocale === opt.value"
                  @click="selectLanguage(opt.value)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>
          </div>

          <div class="ac-divider" />

          <!-- Section 0.5: Appearance (Light / Dark / Auto) & Dynamic Color + Hue Ring -->
          <div class="ac-setting-section ac-setting-section-animated">
            <div class="ac-setting-row">
              <div class="ac-setting-label">{{ messages.settings.themeLabel }}</div>
              <div class="ac-lang-segmented" role="group" :aria-label="messages.settings.themeLabel">
                <button
                  v-for="opt in themeModeOptions"
                  :key="opt.value"
                  type="button"
                  class="ac-lang-seg-btn"
                  :class="{ active: themeMode === opt.value }"
                  :aria-pressed="themeMode === opt.value"
                  @click="setThemeMode(opt.value)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>

            <div class="ac-collapse" :class="{ open: showDynamicColorRow }" :inert="!showDynamicColorRow">
              <div class="ac-collapse-inner ac-collapse-pad-top">
                <div class="ac-setting-row">
                  <div class="ac-setting-label">{{ messages.settings.dynamicColorLabel }}</div>
                  <button
                    type="button"
                    role="switch"
                    class="ac-md3-switch"
                    :aria-checked="dynamicColorSupported && dynamicColorEnabled"
                    :aria-disabled="!dynamicColorSupported ? 'true' : undefined"
                    :aria-label="messages.settings.dynamicColorLabel"
                    :class="{
                      checked: dynamicColorSupported && dynamicColorEnabled,
                      unavailable: !dynamicColorSupported,
                    }"
                    @click="handleDynamicColorToggle"
                  >
                    <span class="ac-md3-switch-thumb">
                      <MdIcon
                        v-if="dynamicColorSupported && dynamicColorEnabled"
                        name="check"
                        :size="14"
                        class="ac-md3-switch-check"
                      />
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div class="ac-collapse" :class="{ open: showHueRow }" :inert="!showHueRow">
              <div class="ac-collapse-inner ac-collapse-pad-top">
                <div class="ac-setting-row ac-hue-row">
                  <div class="ac-setting-label">{{ messages.settings.hueLabel }}</div>
                  <HueRingPicker :model-value="customHue" @update:model-value="setCustomHue" />
                </div>
              </div>
            </div>

            <div class="ac-setting-row ac-row-gap-top">
              <div class="ac-setting-label">{{ messages.settings.buttonDisplayLabel }}</div>
              <div class="ac-lang-segmented" role="group" :aria-label="messages.settings.buttonDisplayLabel">
                <button
                  v-for="opt in buttonDisplayOptions"
                  :key="opt.value"
                  type="button"
                  class="ac-lang-seg-btn"
                  :class="{ active: buttonDisplayMode === opt.value }"
                  :aria-pressed="buttonDisplayMode === opt.value"
                  @click="emit('update:buttonDisplayMode', opt.value)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>

            <div v-if="canUseTrayMode" class="ac-setting-row ac-row-gap-top">
              <div class="ac-setting-label">{{ messages.settings.controlSurfaceLabel }}</div>
              <div class="ac-lang-segmented" role="group" :aria-label="messages.settings.controlSurfaceLabel">
                <button
                  v-for="opt in controlSurfaceOptions"
                  :key="opt.value"
                  type="button"
                  class="ac-lang-seg-btn"
                  :class="{ active: controlSurfaceMode === opt.value }"
                  :aria-pressed="controlSurfaceMode === opt.value"
                  @click="handleSelectControlSurfaceMode(opt.value)"
                >
                  {{ opt.label }}
                </button>
              </div>
            </div>

            <div class="ac-setting-row ac-row-gap-top">
              <div class="ac-setting-label">{{ messages.settings.barOverflowLabel }}</div>
              <button
                type="button"
                class="ac-btn action tonal has-icon"
                @click="activeSubPage = 'bar-customize'"
              >
                <MdIcon name="edit" :size="15" />
                <span>{{ messages.settings.barCustomizeBtn }}</span>
              </button>
            </div>

            <div class="ac-setting-row ac-row-gap-top">
              <div>
                <div class="ac-setting-label">{{ messages.settings.globalScaleLabel }}</div>
                <div class="ac-setting-desc">
                  {{ formatMessage(messages.settings.globalScaleDesc, { pct: formatPercent(globalScale) }) }}
                </div>
              </div>
              <button
                type="button"
                class="ac-btn action tonal has-icon"
                @click="emit('open-global-scale')"
              >
                <MdIcon name="tune" :size="15" />
                <span>{{ messages.settings.openGlobalScaleWindow }}</span>
              </button>
            </div>

            <div class="ac-setting-row ac-row-gap-top ac-slider-setting-row">
              <div class="ac-setting-label">{{ messages.settings.penpaScaleLabel }}</div>
              <div class="ac-setting-slider-ctrl">
                <MdSlider
                  :model-value="penpaScale"
                  :min="0.5"
                  :max="1.25"
                  :step="0.05"
                  width="156px"
                  :format-value="formatPercent"
                  :aria-label="messages.settings.penpaScaleLabel"
                  @update:model-value="emit('update:penpaScale', $event)"
                />
                <span class="ac-setting-slider-val">{{ formatPercent(penpaScale) }}</span>
              </div>
            </div>

            <div class="ac-setting-row ac-row-gap-top ac-slider-setting-row">
              <div class="ac-setting-label">{{ messages.settings.penpaBlurOpacityLabel }}</div>
              <div class="ac-setting-slider-ctrl">
                <MdSlider
                  :model-value="penpaBlurOpacity"
                  :min="0.2"
                  :max="1"
                  :step="0.05"
                  width="156px"
                  :format-value="formatPercent"
                  :aria-label="messages.settings.penpaBlurOpacityLabel"
                  @update:model-value="emit('update:penpaBlurOpacity', $event)"
                />
                <span class="ac-setting-slider-val">{{ formatPercent(penpaBlurOpacity) }}</span>
              </div>
            </div>
          </div>

          <div class="ac-divider" />

          <!-- Section 0.8: Workspace & Visibility Options -->
          <div class="ac-setting-section ac-setting-section-animated">
            <div class="ac-collapse" :class="{ open: showOverlayFullCanvasRow }" :inert="!showOverlayFullCanvasRow">
              <div class="ac-collapse-inner ac-collapse-pad-bottom">
                <div
                  ref="overlayFullCanvasRowEl"
                  class="ac-setting-row ac-setting-row-highlightable"
                  :class="{ 'ac-setting-row-flash': flashingKey === 'overlayFullCanvas' }"
                >
                  <div>
                    <div class="ac-setting-label">{{ messages.settings.overlayFullCanvasLabel }}</div>
                    <div class="ac-setting-desc">{{ messages.settings.overlayFullCanvasDesc }}</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    class="ac-md3-switch"
                    :aria-checked="canOverlayMode && overlayFullCanvas"
                    :aria-disabled="!canOverlayMode ? 'true' : undefined"
                    :aria-label="messages.settings.overlayFullCanvasLabel"
                    :class="{
                      checked: canOverlayMode && overlayFullCanvas,
                      unavailable: !canOverlayMode,
                    }"
                    @click="handleOverlayFullCanvasToggle"
                  >
                    <span class="ac-md3-switch-thumb">
                      <MdIcon
                        v-if="canOverlayMode && overlayFullCanvas"
                        name="check"
                        :size="14"
                        class="ac-md3-switch-check"
                      />
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div class="ac-collapse" :class="{ open: showMultiMonitorRow }" :inert="!showMultiMonitorRow">
              <div class="ac-collapse-inner ac-collapse-pad-bottom">
                <div class="ac-setting-row">
                  <div>
                    <div class="ac-setting-label">{{ messages.settings.multiMonitorLabel }}</div>
                    <div class="ac-setting-desc">{{ messages.settings.multiMonitorDesc }}</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    class="ac-md3-switch"
                    :aria-checked="canMultiMonitor && multiMonitorEnabled"
                    :aria-disabled="!canMultiMonitor ? 'true' : undefined"
                    :aria-label="messages.settings.multiMonitorLabel"
                    :class="{
                      checked: canMultiMonitor && multiMonitorEnabled,
                      unavailable: !canMultiMonitor,
                    }"
                    @click="handleMultiMonitorToggle"
                  >
                    <span class="ac-md3-switch-thumb">
                      <MdIcon
                        v-if="canMultiMonitor && multiMonitorEnabled"
                        name="check"
                        :size="14"
                        class="ac-md3-switch-check"
                      />
                    </span>
                  </button>
                </div>
              </div>
            </div>

            <div class="ac-setting-row">
              <div>
                <div class="ac-setting-label">{{ messages.settings.showUnavailableLabel }}</div>
                <div class="ac-setting-desc">{{ messages.settings.showUnavailableDesc }}</div>
              </div>
              <button
                type="button"
                role="switch"
                class="ac-md3-switch"
                :aria-checked="showUnavailableOptions"
                :aria-label="messages.settings.showUnavailableLabel"
                :class="{ checked: showUnavailableOptions }"
                @click="emit('update:showUnavailableOptions', !showUnavailableOptions)"
              >
                <span class="ac-md3-switch-thumb">
                  <MdIcon
                    v-if="showUnavailableOptions"
                    name="check"
                    :size="14"
                    class="ac-md3-switch-check"
                  />
                </span>
              </button>
            </div>

            <div class="ac-setting-row ac-row-gap-top">
              <div>
                <div class="ac-setting-label">{{ messages.settings.hotkeysLabel }}</div>
              </div>
              <button
                type="button"
                class="ac-btn action tonal has-icon"
                @click="emit('open-hotkeys')"
              >
                <MdIcon name="keyboard" :size="15" />
                <span>{{ messages.settings.openHotkeysWindow }}</span>
              </button>
            </div>
          </div>

          <div class="ac-divider" />

          <!-- Section 2: Custom CSS Injection into Penpa+ -->
          <div class="ac-setting-section ac-setting-section-animated">
            <div class="ac-setting-row">
              <div>
                <div class="ac-setting-label">{{ messages.settings.cssLabel }}</div>
                <div class="ac-setting-desc">
                  {{ messages.settings.cssDescBefore }}
                  <code>--md-sys-color-*</code>
                  {{ messages.settings.cssDescAfter }}
                </div>
              </div>
              <button
                type="button"
                role="switch"
                class="ac-md3-switch"
                :aria-checked="customCssEnabled"
                :aria-label="messages.settings.cssLabel"
                :class="{ checked: customCssEnabled }"
                @click="emit('update:customCssEnabled', !customCssEnabled)"
              >
                <span class="ac-md3-switch-thumb">
                  <MdIcon
                    v-if="customCssEnabled"
                    name="check"
                    :size="14"
                    class="ac-md3-switch-check"
                  />
                </span>
              </button>
            </div>

            <div class="ac-collapse" :class="{ open: customCssEnabled }" :inert="!customCssEnabled">
              <div class="ac-collapse-inner ac-collapse-pad-top">
                <div class="ac-css-editor-block">
                  <div class="ac-css-editor-wrap" :class="{ resizing: cssResizing }">
                    <textarea
                      class="ac-css-editor"
                      :style="{ height: `${cssEditorHeight}px` }"
                      :value="cssDraft"
                      spellcheck="false"
                      :aria-label="messages.settings.cssLabel"
                      :placeholder="messages.settings.cssPlaceholder"
                      @input="onCssInput"
                      @focus="setAndroidKeyboardFocusable(true)"
                      @blur="setAndroidKeyboardFocusable(false)"
                    />
                    <div
                      class="ac-css-resize-handle"
                      aria-hidden="true"
                      @pointerdown="startCssResize"
                    />
                  </div>

                  <div class="ac-setting-actions">
                    <button type="button" class="ac-btn action tonal" @click="resetDefaultCss">
                      {{ messages.settings.cssResetDefault }}
                    </button>
                    <button type="button" class="ac-btn action" @click="clearCss">
                      {{ messages.settings.cssClear }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="ac-divider" />

          <!-- Section 3: Browser Enhancement & About Links -->
          <div class="ac-setting-section">
            <div class="ac-setting-row">
              <div>
                <div class="ac-setting-label">{{ messages.settings.userscriptLabel }}</div>
                <div class="ac-setting-desc">{{ messages.settings.userscriptDesc }}</div>
              </div>
              <button
                type="button"
                class="ac-btn action tonal"
                @click="openUserscriptModal"
              >
                <span>{{ messages.settings.userscriptOpenBtn }}</span>
              </button>
            </div>

            <div class="ac-setting-row">
              <div>
                <div class="ac-setting-label">{{ messages.settings.linksLabel }}</div>
                <div class="ac-setting-desc ac-version-text">{{ appVersionDisplay }}</div>
              </div>
              <div class="ac-setting-actions">
                <button type="button" class="ac-btn action tonal" @click="handleOpenExternal(GITHUB_REPO_URL)">
                  <span>{{ messages.settings.githubLink }}</span>
                  <MdIcon name="open_in_new" :size="14" />
                </button>
                <button type="button" class="ac-btn action" @click="handleOpenExternal(GITHUB_ISSUES_URL)">
                  <span>{{ messages.settings.issueLink }}</span>
                  <MdIcon name="open_in_new" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Userscript Install Modal -->
        <Transition name="ac-settings-modal">
          <div
            v-if="userscriptModalOpen"
            class="ac-submodal-backdrop"
            @pointerdown.self="userscriptModalOpen = false"
          >
            <div
              class="ac-submodal-card"
              role="dialog"
              aria-modal="true"
              :aria-label="messages.settings.userscriptModalTitle"
            >
              <div class="ac-submodal-header">
                <div class="ac-settings-title">{{ messages.settings.userscriptModalTitle }}</div>
                <button
                  type="button"
                  class="ac-icon-btn xs"
                  :title="messages.settings.close"
                  :aria-label="messages.settings.close"
                  @click="userscriptModalOpen = false"
                >
                  <MdIcon name="close" :size="17" />
                </button>
              </div>

              <div class="ac-submodal-body">
                <p class="ac-submodal-text">{{ messages.settings.userscriptModalDesc }}</p>
                <div>
                  <button
                    type="button"
                    class="ac-btn action"
                    @click="handleOpenExternal(TAMPERMONKEY_GUIDE_URL)"
                  >
                    <span>{{ messages.settings.userscriptGuideLink }}</span>
                    <MdIcon name="open_in_new" :size="14" />
                  </button>
                </div>

                <div v-if="userscriptServerUrl" class="ac-submodal-server-box">
                  <div class="ac-setting-desc">{{ messages.settings.userscriptServerRunning }}</div>
                  <button
                    type="button"
                    class="ac-submodal-url-btn"
                    @click="handleOpenExternal(userscriptServerUrl)"
                  >
                    <code>{{ userscriptServerUrl }}</code>
                  </button>
                </div>
              </div>

              <div class="ac-submodal-footer">
                <button
                  v-if="platform === 'tauri' || isAndroidPlatform"
                  type="button"
                  class="ac-btn action"
                  :class="userscriptServerUrl ? 'danger' : 'primary'"
                  :disabled="userscriptServerBusy"
                  @click="handleToggleOfflineServer"
                >
                  <span>
                    {{
                      userscriptServerUrl
                        ? messages.settings.userscriptStopServer
                        : messages.settings.userscriptInstallOffline
                    }}
                  </span>
                </button>
                <button
                  type="button"
                  class="ac-btn action"
                  :class="{ primary: platform !== 'tauri', tonal: platform === 'tauri' }"
                  @click="handleOpenExternal(USERSCRIPT_PAGES_URL)"
                >
                  <span>{{ messages.settings.userscriptInstallOnline }}</span>
                  <MdIcon name="open_in_new" :size="14" />
                </button>
              </div>
            </div>
          </div>
        </Transition>
      </section>
    </div>
  </Transition>
</template>

<style scoped>
/* Dialog open / close MD3 emphasized transition */
.ac-settings-modal-enter-active,
.ac-settings-modal-leave-active {
  transition: opacity 0.2s cubic-bezier(0.2, 0, 0, 1);
}

.ac-settings-modal-leave-active {
  pointer-events: none;
}

.ac-settings-modal-enter-active .ac-settings-card,
.ac-settings-modal-leave-active .ac-settings-card {
  transition:
    transform 0.24s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.2s cubic-bezier(0.2, 0, 0, 1);
}

.ac-settings-modal-enter-from,
.ac-settings-modal-leave-to {
  opacity: 0;
}

.ac-settings-modal-enter-from .ac-settings-card,
.ac-settings-modal-leave-to .ac-settings-card {
  transform: scale(calc(var(--ac-ui-scale, 1) * 0.96)) translateY(8px);
  opacity: 0;
}

.ac-settings-backdrop {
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

.ac-settings-card {
  position: relative;
  flex-shrink: 0;
  width: min(560px, calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 32px) / var(--ac-ui-scale, 1)));
  max-height: calc(
    min(84vh, 100vh - var(--ac-safe-top, 0px) - var(--ac-safe-bottom, 0px) - 32px, 680px) / var(--ac-ui-scale, 1)
  );
  transform: scale(var(--ac-ui-scale, 1));
  transform-origin: center center;
  display: flex;
  flex-direction: column;
  border-radius: 20px;
  overflow: hidden;
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.56);
  color: var(--md-sys-color-on-surface);
}

.ac-settings-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  background: var(--md-sys-color-surface-container-high);
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.ac-settings-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.ac-settings-body {
  padding: 14px 16px 16px;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ac-setting-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-setting-section-animated {
  gap: 0;
}

.ac-row-gap-top {
  margin-top: 10px;
}

/* Smooth MD3 height + opacity collapse/expand for dynamic settings rows & sections */
.ac-collapse {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  pointer-events: none;
  transition:
    grid-template-rows 0.24s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.18s cubic-bezier(0.2, 0, 0, 1);
}

.ac-collapse.open {
  grid-template-rows: 1fr;
  opacity: 1;
  pointer-events: auto;
}

.ac-collapse-inner {
  overflow: hidden;
  min-height: 0;
  padding-top: 0;
  padding-bottom: 0;
  padding-inline: 8px;
  margin-inline: -8px;
  transition:
    padding-top 0.24s cubic-bezier(0.2, 0, 0, 1),
    padding-bottom 0.24s cubic-bezier(0.2, 0, 0, 1);
}

.ac-collapse.open > .ac-collapse-inner {
  overflow: visible;
}

.ac-collapse.open > .ac-collapse-pad-top {
  padding-top: 10px;
}

.ac-collapse.open > .ac-collapse-pad-bottom {
  padding-bottom: 10px;
}

.ac-setting-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
}

.ac-setting-row-highlightable {
  padding: 6px 8px;
  margin: -6px -8px;
  border-radius: 12px;
}

.ac-setting-row-flash {
  animation: ac-setting-attention-pulse 0.6s cubic-bezier(0.2, 0, 0, 1) 3;
}

@keyframes ac-setting-attention-pulse {
  0%,
  100% {
    background: transparent;
    box-shadow: inset 0 0 0 1.5px transparent;
  }
  45% {
    background: color-mix(in srgb, var(--md-sys-color-primary-container) 78%, transparent);
    box-shadow: inset 0 0 0 1.5px var(--md-sys-color-primary);
  }
}

.ac-setting-row > div:first-child {
  flex: 1 1 220px;
  min-width: 0;
}

.ac-version-text {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  user-select: text;
  -webkit-user-select: text;
  word-break: break-word;
}

.ac-hue-row {
  padding-top: 2px;
  align-items: center;
}

.ac-slider-setting-row {
  align-items: center;
}

.ac-setting-slider-ctrl {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
}

.ac-setting-slider-val {
  min-width: 40px;
  text-align: right;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-lang-segmented {
  display: inline-flex;
  align-items: stretch;
  height: 30px;
  border-radius: 9999px;
  border: 1px solid var(--md-sys-color-outline);
  background: transparent;
  overflow: hidden;
  flex-shrink: 0;
}

.ac-lang-seg-btn {
  position: relative;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 0 12px;
  border: none;
  border-right: 1px solid var(--md-sys-color-outline);
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 0.16s cubic-bezier(0.2, 0, 0, 1), color 0.16s cubic-bezier(0.2, 0, 0, 1);
}

.ac-lang-seg-btn::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: currentColor;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s cubic-bezier(0.2, 0, 0, 1);
}

.ac-lang-seg-btn:first-child {
  border-radius: 9999px 0 0 9999px;
}

.ac-lang-seg-btn:last-child {
  border-right: none;
  border-radius: 0 9999px 9999px 0;
}

.ac-lang-seg-btn:only-child {
  border-radius: 9999px;
}

@media (any-hover: hover) {
  .ac-lang-seg-btn:hover::before {
    opacity: 0.08;
  }
}

.ac-lang-seg-btn:focus-visible::before,
.ac-lang-seg-btn:active::before {
  opacity: 0.12;
}

.ac-lang-seg-btn.active {
  background: var(--md-sys-color-primary-container);
  color: var(--md-sys-color-on-primary-container);
  font-weight: 600;
}

/* Authentic Material Design 3 Switch */
.ac-md3-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  width: 48px;
  height: 28px;
  padding: 0;
  border-radius: 999px;
  border: 2px solid var(--md-sys-color-outline);
  background: var(--md-sys-color-surface-container-highest);
  cursor: pointer;
  transition:
    background-color 0.18s cubic-bezier(0.2, 0, 0, 1),
    border-color 0.18s cubic-bezier(0.2, 0, 0, 1),
    opacity 0.18s ease;
}

.ac-md3-switch-thumb {
  position: absolute;
  left: 5px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--md-sys-color-outline);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition:
    transform 0.2s cubic-bezier(0.2, 0, 0, 1),
    width 0.18s cubic-bezier(0.2, 0, 0, 1),
    height 0.18s cubic-bezier(0.2, 0, 0, 1),
    background-color 0.18s cubic-bezier(0.2, 0, 0, 1),
    box-shadow 0.15s ease;
}

@media (any-hover: hover) {
  .ac-md3-switch:not(.unavailable):hover .ac-md3-switch-thumb {
    background: var(--md-sys-color-on-surface-variant);
    box-shadow: 0 0 0 7px color-mix(in srgb, var(--md-sys-color-on-surface) 15%, transparent);
  }
}

.ac-md3-switch:not(.unavailable):active .ac-md3-switch-thumb {
  width: 20px;
  height: 20px;
  transform: translateX(-3px);
  background: var(--md-sys-color-on-surface-variant);
  box-shadow: 0 0 0 5px color-mix(in srgb, var(--md-sys-color-on-surface) 16%, transparent);
}

.ac-md3-switch.checked {
  background: var(--md-sys-color-primary);
  border-color: var(--md-sys-color-primary);
}

.ac-md3-switch.checked .ac-md3-switch-thumb {
  width: 20px;
  height: 20px;
  transform: translateX(17px);
  background: var(--md-sys-color-on-primary);
}

@media (any-hover: hover) {
  .ac-md3-switch.checked:not(.unavailable):hover .ac-md3-switch-thumb {
    background: var(--md-sys-color-primary-container);
    box-shadow: 0 0 0 5px color-mix(in srgb, var(--md-sys-color-primary) 22%, transparent);
  }
}

.ac-md3-switch.checked:not(.unavailable):active .ac-md3-switch-thumb {
  width: 22px;
  height: 22px;
  transform: translateX(16px);
  background: var(--md-sys-color-primary-container);
  box-shadow: 0 0 0 6px color-mix(in srgb, var(--md-sys-color-primary) 28%, transparent);
}

.ac-md3-switch-check {
  color: var(--md-sys-color-on-primary-container);
}

.ac-md3-switch.unavailable {
  opacity: 0.45;
  border-style: dashed;
  cursor: help;
}

.ac-setting-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--md-sys-color-on-surface);
}

.ac-setting-desc {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.45;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-setting-desc code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-primary);
}

.ac-setting-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ac-divider {
  height: 1px;
  flex-shrink: 0;
  background: var(--md-sys-color-outline-variant);
}

.ac-css-editor-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-css-editor-wrap {
  position: relative;
  width: 100%;
  border-radius: 12px;
  border: 1px solid var(--md-sys-color-outline-variant);
  background: var(--md-sys-color-surface-container-low);
  overflow: hidden;
  transition: border-color 0.16s ease;
}

.ac-css-editor-wrap:focus-within,
.ac-css-editor-wrap.resizing {
  border-color: var(--md-sys-color-primary);
  box-shadow: 0 0 0 1px var(--md-sys-color-primary);
}

.ac-css-editor {
  display: block;
  width: 100%;
  min-height: 120px;
  max-height: 480px;
  resize: none;
  padding: 10px 12px 16px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--md-sys-color-on-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.5;
  outline: none;
  overscroll-behavior: contain;
  user-select: text;
  -webkit-user-select: text;
  touch-action: pan-y;
}

.ac-css-editor::-webkit-resizer {
  display: none;
}

.ac-css-editor::-webkit-scrollbar-corner {
  background: transparent;
}

.ac-css-editor:disabled {
  opacity: 0.5;
}

/* MD3 themed bottom-right resize grip for multiline CSS editor (works on mouse & touch) */
.ac-css-resize-handle {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 16px;
  height: 16px;
  border-bottom-right-radius: 8px;
  cursor: ns-resize;
  touch-action: none;
  background: linear-gradient(
    135deg,
    transparent 44%,
    var(--md-sys-color-outline) 44%,
    var(--md-sys-color-outline) 54%,
    transparent 54%,
    transparent 70%,
    var(--md-sys-color-outline) 70%,
    var(--md-sys-color-outline) 80%,
    transparent 80%
  );
  opacity: 0.72;
  transition: opacity 0.15s ease, background 0.15s ease;
}

@media (any-hover: hover) {
  .ac-css-resize-handle:hover {
    opacity: 1;
    background: linear-gradient(
      135deg,
      transparent 44%,
      var(--md-sys-color-primary) 44%,
      var(--md-sys-color-primary) 54%,
      transparent 54%,
      transparent 70%,
      var(--md-sys-color-primary) 70%,
      var(--md-sys-color-primary) 80%,
      transparent 80%
    );
  }
}

.ac-css-editor-wrap.resizing .ac-css-resize-handle {
  opacity: 1;
  background: linear-gradient(
    135deg,
    transparent 44%,
    var(--md-sys-color-primary) 44%,
    var(--md-sys-color-primary) 54%,
    transparent 54%,
    transparent 70%,
    var(--md-sys-color-primary) 70%,
    var(--md-sys-color-primary) 80%,
    transparent 80%
  );
}

.ac-css-editor::-webkit-scrollbar,
.ac-settings-body::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.ac-css-editor::-webkit-scrollbar-track,
.ac-settings-body::-webkit-scrollbar-track {
  background: transparent;
}

.ac-css-editor::-webkit-scrollbar-thumb,
.ac-settings-body::-webkit-scrollbar-thumb {
  background: var(--md-sys-color-outline-variant);
  border-radius: 999px;
}

.ac-css-editor::-webkit-scrollbar-thumb:hover,
.ac-settings-body::-webkit-scrollbar-thumb:hover {
  background: var(--md-sys-color-outline);
}

.ac-settings-header-left,
.ac-settings-header-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ac-bar-custom-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 16px;
  padding-bottom: 16px;
}

.ac-submodal-backdrop {
  position: absolute;
  inset: 0;
  z-index: 20;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 52%, transparent);
  backdrop-filter: blur(4px);
}

.ac-submodal-card {
  width: min(390px, 100%);
  border-radius: 18px;
  background: var(--md-sys-color-surface-container-high);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.ac-submodal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px 10px 16px;
  border-bottom: 1px solid var(--md-sys-color-outline-variant);
}

.ac-submodal-body {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ac-submodal-text {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--md-sys-color-on-surface-variant);
}

.ac-submodal-server-box {
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--md-sys-color-surface-container);
  border: 1px solid var(--md-sys-color-outline-variant);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ac-submodal-url-btn {
  padding: 0;
  border: none;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: var(--md-sys-color-primary);
  font-size: 11.5px;
  word-break: break-all;
}

.ac-submodal-url-btn:hover {
  text-decoration: underline;
}

.ac-submodal-footer {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding: 10px 16px 14px;
  border-top: 1px solid var(--md-sys-color-outline-variant);
}
</style>
