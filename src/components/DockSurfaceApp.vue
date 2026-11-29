<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import PenpaDockWindow from './PenpaDockWindow.vue';
import type { PenpaIframeBridge } from '../core/penpaBridge';
import type { BlendRenderMode } from '../core/webglOverlay';
import type { UnavailableReasonKey } from '../core/unavailable';
import { getIsDebugBuild, toggleOsDevtools } from '../core/platform';
import { setLocale } from '../core/i18n';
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
const isDebugBuild = ref(false);
let bridgeRef: PenpaIframeBridge | null = null;
let unsubWorld: (() => void) | null = null;

const grid = computed<SerializedGridElement | null>(() => {
  const el = snapshot.value?.elements.find((e) => e.kind === 'grid' && e.id === gridId);
  return el && el.kind === 'grid' ? el : null;
});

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
  void getIsDebugBuild().then((v) => {
    isDebugBuild.value = v;
  });
  if (openerHost) {
    unsubWorld = openerHost.subscribeWorldState((next) => {
      snapshot.value = next;
    });
  }
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('keydown', onWindowKeyDown);
  window.addEventListener('contextmenu', onContextMenu);
});

onBeforeUnmount(() => {
  unsubWorld?.();
  if (bridgeRef) {
    openerHost?.registerDockBridge(gridId, null);
    bridgeRef = null;
  }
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
      :grid-id="grid.id"
      :visible="true"
      :title="grid.label"
      :label="grid.label"
      :dock-z-index="10"
      :dock-index="0"
      :is-focused-dock="snapshot.focusedDockId === grid.id"
      :linked-highlight="snapshot.selectedTargetIds.includes(grid.id)"
      :backdrop-mode="snapshot.workspaceMode"
      :full-canvas-enabled="snapshot.workspaceMode === 'canvas' || snapshot.overlayFullCanvas"
      :blend-mode="grid.blendMode"
      :board-opacity="grid.opacity"
      :enhance-opacity="grid.enhanceOpacity"
      :show-unavailable-options="false"
      :global-scale="snapshot.globalScale"
      :penpa-scale="1"
      :blur-opacity="0.85"
      :native-window-mode="true"
      @bridge-ready="onBridgeReady"
      @activate="handleActivate"
      @rename="handleRename"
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
