<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import PenpaDockWindow from './PenpaDockWindow.vue';
import type { PenpaIframeBridge } from '../core/penpaBridge';
import type { BlendRenderMode } from '../core/webglOverlay';
import type { UnavailableReasonKey } from '../core/unavailable';
import { getIsDebugBuild, toggleOsDevtools } from '../core/platform';
import { matchesHotkey } from '../core/hotkey';
import { setLocale } from '../core/i18n';
import type { PersistedDockState } from '../core/storage';
import { getExpectedWindowLabel, parseCurrentWindowRole } from '../core/windowRole';
import { getOpenerSharedHost } from '../core/sharedHost';
import {
  endNativeSurfaceDrag,
  setNativeSurfaceBounds,
  startNativeSurfaceDrag,
} from '../core/nativeSurface';
import type { SerializedGridElement, WorldStateSnapshot } from '../core/worldSync';

const roleDesc = parseCurrentWindowRole();
const gridId = roleDesc.gridId || 'grid_primary';
const surfaceId = roleDesc.surfaceId || `dock-${gridId}`;
const myWindowLabel = getExpectedWindowLabel();
const openerHost = getOpenerSharedHost();

const snapshot = ref<WorldStateSnapshot | null>(openerHost?.getWorldState() ?? null);
const dockWindowRef = ref<{ cancelNativeDrag?: () => void } | null>(null);
const isDebugBuild = ref(false);
let bridgeRef: PenpaIframeBridge | null = null;
let unsubWorld: (() => void) | null = null;
let unsubDragEnd: (() => void) | null = null;

const grid = computed<SerializedGridElement | null>(() => {
  const el = snapshot.value?.elements.find((e) => e.kind === 'grid' && e.id === gridId);
  return el && el.kind === 'grid' ? el : null;
});

const visibleDockCount = computed<number>(() => {
  const els = snapshot.value?.elements ?? [];
  let count = 0;
  for (const el of els) {
    if (el.kind === 'grid' && el.dockVisible) count += 1;
  }
  return count;
});

const isLinkedHighlight = computed<boolean>(
  () => visibleDockCount.value >= 2 && Boolean(snapshot.value?.selectedTargetIds.includes(gridId)),
);

const effectiveGlobalScale = computed(() => snapshot.value?.globalScale ?? 1);

watch(
  effectiveGlobalScale,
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

function onBridgeReady(bridge: PenpaIframeBridge) {
  bridgeRef = bridge;
  openerHost?.registerDockBridge(gridId, bridge);
}

function handleActivate() {
  openerHost?.dispatchWorldCommand({ type: 'dock-focus', gridId });
}

function handleRename(label: string) {
  openerHost?.dispatchWorldCommand({ type: 'rename-target', targetId: gridId, label });
}

function handleDockStateChange(state: PersistedDockState) {
  openerHost?.dispatchWorldCommand({ type: 'dock-state-change', gridId, state });
}

function handleVisibleChange(visible: boolean) {
  openerHost?.dispatchWorldCommand({ type: 'dock-visible', gridId, visible });
}

function handleBlendModeChange(mode: BlendRenderMode) {
  openerHost?.dispatchWorldCommand({ type: 'set-blend-mode', targetIds: [gridId], mode });
}

function handleOpacityChange(opacity: number) {
  openerHost?.dispatchWorldCommand({ type: 'set-opacity', targetIds: [gridId], opacity });
}

function handleEnhanceOpacityChange() {
  openerHost?.dispatchWorldCommand({ type: 'toggle-enhance-opacity', targetIds: [gridId] });
}

function handleUnavailableClick(key: UnavailableReasonKey) {
  openerHost?.dispatchWorldCommand({ type: 'show-unavailable', key });
}

function handleNativeDragStart(logicalW: number, logicalH: number) {
  void startNativeSurfaceDrag(surfaceId, logicalW, logicalH);
}

function handleNativeDragEnd() {
  void endNativeSurfaceDrag();
}

function handleNativeResizeTo(logicalW: number, logicalH: number) {
  void setNativeSurfaceBounds(surfaceId, logicalW, logicalH);
}

function onWindowFocus() {
  openerHost?.notifyChildFocus(myWindowLabel);
  openerHost?.dispatchWorldCommand({ type: 'dock-focus', gridId });
}

function onWindowBlur() {
  openerHost?.notifyChildBlur(myWindowLabel);
}

function onWindowKeyDown(e: KeyboardEvent) {
  if (e.key === 'F12' && isDebugBuild.value) {
    e.preventDefault();
    void toggleOsDevtools(myWindowLabel);
  }
}

function onContextMenu(e: MouseEvent) {
  if (!isDebugBuild.value) e.preventDefault();
}

onMounted(() => {
  const openerWin = window.opener as Window | null;
  window.__PENPAANYWHERE_IS_DEBUG__ = isDebugBuild.value;
  window.__PENPAANYWHERE_OPEN_EXTERNAL__ = (url: string) => {
    openerWin?.__PENPAANYWHERE_OPEN_EXTERNAL__?.(url);
  };
  window.__PENPAANYWHERE_DOWNLOAD__ = (filename: string, mimeType: string, base64Data: string) => {
    openerWin?.__PENPAANYWHERE_DOWNLOAD__?.(filename, mimeType, base64Data);
  };
  window.__PENPAANYWHERE_PREVIEW_IMAGE__ = (dataUrl: string, filename: string, mimeType: string) => {
    openerWin?.__PENPAANYWHERE_PREVIEW_IMAGE__?.(dataUrl, filename, mimeType);
  };
  window.__PENPAANYWHERE_ON_IFRAME_INTERACT__ = (id?: string) => {
    openerWin?.__PENPAANYWHERE_ON_IFRAME_INTERACT__?.(id);
  };
  window.__PENPAANYWHERE_CLONE_GRID__ = (sourceGridId: string, penpaParam: string) => {
    openerWin?.__PENPAANYWHERE_CLONE_GRID__?.(sourceGridId, penpaParam);
  };
  window.__PENPAANYWHERE_ON_UNAVAILABLE__ = (key: string) => {
    openerHost?.dispatchWorldCommand({ type: 'show-unavailable', key: key as UnavailableReasonKey });
  };
  window.__PENPAANYWHERE_HANDLE_DROP__ = (dt: DataTransfer | null) =>
    Boolean(openerHost?.forwardDrop(dt));
  window.__PENPAANYWHERE_TOGGLE_DEVTOOLS__ = (shouldToggle = true) => {
    if (!isDebugBuild.value) return false;
    if (shouldToggle) {
      void toggleOsDevtools(myWindowLabel);
    }
    return true;
  };
  window.__PENPAANYWHERE_HANDLE_HOTKEY__ = (ev) => {
    const snap = snapshot.value;
    if (
      !snap ||
      snap.workspaceMode === 'canvas' ||
      snap.overlayFullCanvas ||
      snap.settingsOpen ||
      !!snap.unavailableReasonKey ||
      !snap.simpleOverlayResetHotkey ||
      ev.repeat
    ) {
      return false;
    }
    if (!matchesHotkey(ev, snap.simpleOverlayResetHotkey)) return false;
    openerHost?.dispatchWorldCommand({ type: 'reset-simple-overlay-workspace' });
    return true;
  };

  void getIsDebugBuild().then((v) => {
    isDebugBuild.value = v;
    window.__PENPAANYWHERE_IS_DEBUG__ = v;
  });
  if (openerHost) {
    unsubWorld = openerHost.subscribeWorldState((next) => {
      snapshot.value = next;
    });
    unsubDragEnd = openerHost.subscribeSurfaceDragEnded(myWindowLabel, () => {
      dockWindowRef.value?.cancelNativeDrag?.();
    });
  }
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onWindowKeyDown);
  window.addEventListener('contextmenu', onContextMenu);
});

onBeforeUnmount(() => {
  unsubWorld?.();
  unsubDragEnd?.();
  if (bridgeRef) {
    bridgeRef.saveDraftNow?.();
    openerHost?.registerDockBridge(gridId, null);
    bridgeRef = null;
  }
  delete window.__PENPAANYWHERE_IS_DEBUG__;
  delete window.__PENPAANYWHERE_OPEN_EXTERNAL__;
  delete window.__PENPAANYWHERE_DOWNLOAD__;
  delete window.__PENPAANYWHERE_PREVIEW_IMAGE__;
  delete window.__PENPAANYWHERE_ON_IFRAME_INTERACT__;
  delete window.__PENPAANYWHERE_CLONE_GRID__;
  delete window.__PENPAANYWHERE_ON_UNAVAILABLE__;
  delete window.__PENPAANYWHERE_HANDLE_DROP__;
  delete window.__PENPAANYWHERE_TOGGLE_DEVTOOLS__;
  delete window.__PENPAANYWHERE_HANDLE_HOTKEY__;
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('keydown', onWindowKeyDown);
  window.removeEventListener('contextmenu', onContextMenu);
});
</script>

<template>
  <main class="ac-dock-surface-root">
    <PenpaDockWindow
      v-if="grid && snapshot"
      ref="dockWindowRef"
      :grid-id="grid.id"
      :visible="Boolean(grid.visible && grid.dockVisible)"
      :title="grid.label"
      :label="grid.label"
      :dock-z-index="10"
      :dock-index="0"
      :initial-dock-state="snapshot.gridDockStates[grid.id]"
      :is-focused-dock="snapshot.focusedDockId === grid.id"
      :linked-highlight="isLinkedHighlight"
      :backdrop-mode="snapshot.workspaceMode"
      :full-canvas-enabled="snapshot.workspaceMode === 'canvas' || snapshot.overlayFullCanvas"
      :blend-mode="grid.blendMode"
      :board-opacity="grid.opacity"
      :enhance-opacity="grid.enhanceOpacity"
      :show-unavailable-options="snapshot.showUnavailableOptions"
      :global-scale="snapshot.globalScale"
      :penpa-scale="snapshot.penpaScale"
      :blur-opacity="snapshot.penpaBlurOpacity"
      :native-window-mode="true"
      @bridge-ready="onBridgeReady"
      @activate="handleActivate"
      @rename="handleRename"
      @dock-state-change="handleDockStateChange"
      @update:visible="handleVisibleChange"
      @update:blend-mode="handleBlendModeChange"
      @update:board-opacity="handleOpacityChange"
      @update:enhance-opacity="handleEnhanceOpacityChange"
      @unavailable-click="handleUnavailableClick"
      @native-drag-start="handleNativeDragStart"
      @native-drag-end="handleNativeDragEnd"
      @native-resize-to="handleNativeResizeTo"
    />
  </main>
</template>

<style scoped>
.ac-dock-surface-root {
  position: fixed;
  inset: 0;
  overflow: hidden;
  background: transparent;
}
</style>
