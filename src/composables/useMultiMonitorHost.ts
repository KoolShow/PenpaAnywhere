import { computed, onBeforeUnmount, ref, type Ref } from 'vue';
import type { Point2D } from '../core/homography';
import type { PenpaIframeBridge } from '../core/penpaBridge';
import type { ElementGroup, GridElement, SelectableTarget, WorldElement } from '../core/canvasItems';
import type { RuntimePlatform } from '../core/platform';
import type { SafeAreaInsets } from '../core/safeArea';
import { getCurrentMd3Tokens } from '../core/theme';
import { recordInteractionAnchor } from '../core/notifications';
import {
  loadPersistedState,
  patchPersistedState,
  type PersistedBarState,
  type PersistedDockState,
} from '../core/storage';
import {
  clampQuadToVisibleMonitors,
  desktopQuadToMonitorCss,
  findMonitorContainingDesktopPoint,
  findOwnerMonitorForDesktopQuad,
  monitorCssQuadToDesktop,
  monitorToViewportTransform,
  rescaleDesktopQuadForMonitorChange,
  type MonitorDescriptor,
  type WorkspaceMode,
  type WorldViewportTransform,
} from '../core/world';
import {
  getOsMonitors,
  isAnyAppWindowFocused,
  setMultiMonitorEnabled as setOsMultiMonitorEnabled,
} from '../core/multiMonitor';
import {
  bringNativeSurfaceToFront,
  destroyNativeSurfaceWindow,
  setNativeSurfaceTitle,
  setNativeSurfaceVisible,
} from '../core/nativeSurface';
import {
  openLinkedWindow,
  SubscriberRegistry,
  type SharedMultiMonitorHost,
} from '../core/sharedHost';
import { dockLabelForId, overlayLabelForMonitor } from '../core/windowRole';
import type {
  WorldCommand,
  WorldGeometryDelta,
  WorldStateSnapshot,
} from '../core/worldSync';

export interface UseMultiMonitorHostOptions {
  platform: RuntimePlatform;
  backdropMode: Ref<WorkspaceMode>;
  elements: Ref<WorldElement[]>;
  groups: Ref<ElementGroup[]>;
  gridElements: Ref<GridElement[]>;
  gridDockStates: Ref<Record<string, PersistedDockState>>;
  isAnyModalOpen: Ref<boolean>;
  getTargetById: (id: string) => SelectableTarget | null;
  getMemberElements: (id: string) => WorldElement[];
  isDockEffectivelyVisible: (grid: GridElement) => boolean;
  onDispatchCommand: (cmd: WorldCommand) => void;
  onBuildSnapshot: () => WorldStateSnapshot;
  onElementsGeometryChanged: (movedElements: WorldElement[]) => void;
  onAllWindowsBlurred: () => void;
  onForwardDrop: (dt: DataTransfer | null, monitorId?: string) => boolean;
  onImportImageFiles: (files: File[], monitorId?: string) => void;
  onAddScreenStream: (stream: MediaStream, monitorId?: string) => Promise<void>;
  getScreenStream: (streamId: string) => MediaStream | null;
  onDispatchKeyToActiveBridge?: SharedMultiMonitorHost['dispatchKeyToActiveBridge'];
  onBeforeDockModeSwitch?: () => void;
  onDockBridgeReady?: (gridId: string, bridge: PenpaIframeBridge) => void;
  onPersistScene: () => void;
  onSyncOverlayHitRegions: () => void;
}

export interface SpawnViewport {
  transform: WorldViewportTransform;
  width: number;
  height: number;
}

interface ActiveCrossMonitorUnit {
  el: WorldElement;
  initialCorners: [Point2D, Point2D, Point2D, Point2D];
  initialScale: number;
}

export function useMultiMonitorHost(options: UseMultiMonitorHostOptions) {
  const saved = loadPersistedState();

  const osMonitors = ref<MonitorDescriptor[]>([]);
  const multiMonitorEnabled = ref<boolean>(
    options.platform === 'tauri' ? Boolean(saved.multiMonitorEnabled) : false,
  );
  const elementsInDesktopCoords = ref(false);
  const activeCursorMonitorId = ref<string | null>(null);
  const lockedBarMonitorId = ref<string | null>(null);
  const barInteractionLocked = ref(false);
  const modalMonitorId = ref<string | null>(null);
  const barPositionsByMonitor = ref<Record<string, PersistedBarState>>(
    saved.barByMonitor ? { ...saved.barByMonitor } : {},
  );

  /** Reactive map of live PenpaIframeBridge instances hosted in linked native dock windows. */
  const linkedDockBridges = ref<Map<string, PenpaIframeBridge>>(new Map());

  const mainMonitor = computed<MonitorDescriptor | null>(() => {
    const list = osMonitors.value;
    if (list.length === 0) return null;
    return (
      list.find((m) => m.isLaunch) ??
      list.find((m) => m.isPrimary) ??
      list[0]
    );
  });

  /** True when multi-monitor is enabled on Tauri desktop and 2+ monitors are connected. */
  const multiMonitorActive = computed<boolean>(
    () =>
      options.platform === 'tauri' &&
      multiMonitorEnabled.value &&
      osMonitors.value.length > 1,
  );

  /** True when multi-monitor is active AND we are in Overlay mode. */
  const multiMonitorOverlayActive = computed<boolean>(
    () => multiMonitorActive.value && options.backdropMode.value === 'overlay',
  );

  /**
   * D2: Native OS floating Penpa+ dock windows are used ONLY in Overlay mode when
   * multi-monitor is active. Canvas mode keeps self-contained inline docks.
   */
  const nativeDocksActive = computed<boolean>(() => multiMonitorOverlayActive.value);

  const mainViewportTransform = computed<WorldViewportTransform | null>(() => {
    if (!elementsInDesktopCoords.value || !mainMonitor.value) return null;
    return monitorToViewportTransform(mainMonitor.value);
  });

  const activeControlBarMonitorId = computed<string | null>(() => {
    if (!multiMonitorOverlayActive.value) return mainMonitor.value?.id ?? null;
    if (barInteractionLocked.value && lockedBarMonitorId.value) {
      if (osMonitors.value.some((m) => m.id === lockedBarMonitorId.value)) {
        return lockedBarMonitorId.value;
      }
    }
    const candidate = activeCursorMonitorId.value ?? mainMonitor.value?.id ?? null;
    if (candidate && osMonitors.value.some((m) => m.id === candidate)) {
      return candidate;
    }
    return mainMonitor.value?.id ?? null;
  });

  const showControlBarOnMainViewport = computed<boolean>(() => {
    if (!multiMonitorOverlayActive.value) return true;
    return !activeControlBarMonitorId.value || activeControlBarMonitorId.value === mainMonitor.value?.id;
  });

  const isModalOnMainViewport = computed<boolean>(() => {
    if (!multiMonitorOverlayActive.value) return true;
    const targetMon = modalMonitorId.value ?? activeControlBarMonitorId.value ?? mainMonitor.value?.id;
    return !targetMon || targetMon === mainMonitor.value?.id;
  });

  function setBarInteractionLocked(locked: boolean) {
    if (locked && !barInteractionLocked.value) {
      lockedBarMonitorId.value = activeControlBarMonitorId.value;
    } else if (!locked) {
      lockedBarMonitorId.value = null;
    }
    barInteractionLocked.value = locked;
  }

  function getMonitorById(monitorId: string | null | undefined): MonitorDescriptor | null {
    if (!monitorId) return mainMonitor.value;
    return osMonitors.value.find((m) => m.id === monitorId) ?? mainMonitor.value;
  }

  function getSpawnViewport(monitorId?: string | null): SpawnViewport | null {
    if (!elementsInDesktopCoords.value) return null;
    const mon = getMonitorById(monitorId ?? activeControlBarMonitorId.value);
    if (!mon) return null;
    const scale = Math.max(0.5, mon.scale);
    return {
      transform: monitorToViewportTransform(mon),
      width: Math.max(320, Math.round(mon.desktopRect.w / scale)),
      height: Math.max(240, Math.round(mon.desktopRect.h / scale)),
    };
  }

  function getBarPositionForMonitor(monitorId: string | null): PersistedBarState | null {
    if (monitorId && barPositionsByMonitor.value[monitorId]) {
      return barPositionsByMonitor.value[monitorId];
    }
    return loadPersistedState().bar ?? null;
  }

  function saveBarPositionForMonitor(monitorId: string, state: PersistedBarState) {
    barPositionsByMonitor.value = {
      ...barPositionsByMonitor.value,
      [monitorId]: state,
    };
    // Prune stale entries beyond 12 monitors to avoid unbounded localStorage growth.
    const keys = Object.keys(barPositionsByMonitor.value);
    if (keys.length > 12) {
      const connected = new Set(osMonitors.value.map((m) => m.id));
      const pruned: Record<string, PersistedBarState> = {};
      for (const k of keys) {
        if (connected.has(k) || k === monitorId) {
          pruned[k] = barPositionsByMonitor.value[k];
        }
      }
      barPositionsByMonitor.value = pruned;
    }
    const patch: Parameters<typeof patchPersistedState>[0] = {
      barByMonitor: barPositionsByMonitor.value,
    };
    // Keep main monitor's per-monitor bar state and canonical `bar` in sync so startup
    // (before async monitor enumeration) and post-remount always land at the exact same spot.
    if (monitorId === mainMonitor.value?.id) {
      patch.bar = state;
    }
    patchPersistedState(patch);
  }

  // ---- Coordinate-space conversion (DIP <-> Desktop) & off-screen recovery ----

  function convertAllElementCoordsToDesktop() {
    if (elementsInDesktopCoords.value) return;
    const anchor = mainMonitor.value;
    if (!anchor) return;
    for (const el of options.elements.value) {
      el.corners = monitorCssQuadToDesktop(el.corners, anchor);
    }
    elementsInDesktopCoords.value = true;
  }

  function convertAllElementCoordsToDip() {
    if (!elementsInDesktopCoords.value) return;
    const anchor = mainMonitor.value;
    if (!anchor) {
      elementsInDesktopCoords.value = false;
      return;
    }
    for (const el of options.elements.value) {
      el.corners = desktopQuadToMonitorCss(el.corners, anchor);
    }
    elementsInDesktopCoords.value = false;
  }

  function toCanonicalDip(
    corners: [Point2D, Point2D, Point2D, Point2D],
  ): [Point2D, Point2D, Point2D, Point2D] {
    if (!elementsInDesktopCoords.value || !mainMonitor.value) {
      return [
        { ...corners[0] },
        { ...corners[1] },
        { ...corners[2] },
        { ...corners[3] },
      ];
    }
    return desktopQuadToMonitorCss(corners, mainMonitor.value);
  }

  function recoverOffScreenElements(): boolean {
    if (!elementsInDesktopCoords.value || osMonitors.value.length === 0) return false;
    let recoveredAny = false;
    for (const el of options.elements.value) {
      const clamped = clampQuadToVisibleMonitors(el.corners, osMonitors.value);
      if (clamped !== el.corners) {
        el.corners = clamped;
        recoveredAny = true;
      }
    }
    if (recoveredAny) {
      options.onPersistScene();
      options.onSyncOverlayHitRegions();
    }
    return recoveredAny;
  }

  // ---- Same-renderer SharedMultiMonitorHost ----

  const worldStateSubs = new SubscriberRegistry<[WorldStateSnapshot]>();
  const geomDeltaSubs = new SubscriberRegistry<[WorldGeometryDelta]>();
  const dockBridgeSubs = new SubscriberRegistry<[string, PenpaIframeBridge | null]>();
  const themeSubs = new SubscriberRegistry<[Record<string, string>]>();
  const cursorSubsByLabel = new Map<string, SubscriberRegistry<[number, number]>>();
  const safeAreaSubsByLabel = new Map<string, SubscriberRegistry<[SafeAreaInsets]>>();
  const surfaceDragEndedSubsByLabel = new Map<string, SubscriberRegistry<[]>>();

  let latestSnapshot: WorldStateSnapshot | null = null;
  let broadcastRaf = 0;
  let focusCheckTimer = 0;

  function scheduleFocusCheck() {
    if (focusCheckTimer) window.clearTimeout(focusCheckTimer);
    focusCheckTimer = window.setTimeout(async () => {
      focusCheckTimer = 0;
      const anyFocused = await isAnyAppWindowFocused();
      if (!anyFocused) {
        options.onAllWindowsBlurred();
      }
    }, 50);
  }

  function cancelFocusCheck() {
    if (focusCheckTimer) {
      window.clearTimeout(focusCheckTimer);
      focusCheckTimer = 0;
    }
  }

  function scheduleWorldStateBroadcast() {
    if (!multiMonitorOverlayActive.value && openedViewportWindows.size === 0) return;
    if (broadcastRaf) return;
    broadcastRaf = requestAnimationFrame(() => {
      broadcastRaf = 0;
      latestSnapshot = options.onBuildSnapshot();
      worldStateSubs.emit(latestSnapshot);
    });
  }

  function emitGeometryDelta(movedElements: WorldElement[]) {
    if (movedElements.length === 0) return;
    if (!multiMonitorOverlayActive.value && openedViewportWindows.size === 0) return;
    geomDeltaSubs.emit({
      elements: movedElements.map((el) => ({
        id: el.id,
        corners: [
          { ...el.corners[0] },
          { ...el.corners[1] },
          { ...el.corners[2] },
          { ...el.corners[3] },
        ],
      })),
    });
  }

  const sharedHost: SharedMultiMonitorHost = {
    getWorldState() {
      if (!latestSnapshot) {
        latestSnapshot = options.onBuildSnapshot();
      }
      return latestSnapshot;
    },
    subscribeWorldState(fn) {
      return worldStateSubs.subscribe(fn);
    },
    subscribeGeometryDelta(fn) {
      return geomDeltaSubs.subscribe(fn);
    },
    dispatchWorldCommand(cmd) {
      options.onDispatchCommand(cmd);
    },
    registerDockBridge(gridId, bridge) {
      const next = new Map(linkedDockBridges.value);
      if (bridge) {
        next.set(gridId, bridge);
        options.onDockBridgeReady?.(gridId, bridge);
      } else {
        next.delete(gridId);
      }
      linkedDockBridges.value = next;
      dockBridgeSubs.emit(gridId, bridge);
    },
    getDockBridge(gridId) {
      return linkedDockBridges.value.get(gridId) ?? null;
    },
    subscribeDockBridge(fn) {
      return dockBridgeSubs.subscribe(fn);
    },
    getMd3Tokens() {
      return getCurrentMd3Tokens();
    },
    subscribeThemeTokens(fn) {
      return themeSubs.subscribe(fn);
    },
    async invokeCommand<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const { invoke } = await import('@tauri-apps/api/core');
      return invoke<T>(cmd, args);
    },
    subscribeOverlayCursor(label, fn) {
      let reg = cursorSubsByLabel.get(label);
      if (!reg) {
        reg = new SubscriberRegistry<[number, number]>();
        cursorSubsByLabel.set(label, reg);
      }
      return reg.subscribe(fn);
    },
    subscribeSafeArea(label, fn) {
      let reg = safeAreaSubsByLabel.get(label);
      if (!reg) {
        reg = new SubscriberRegistry<[SafeAreaInsets]>();
        safeAreaSubsByLabel.set(label, reg);
      }
      return reg.subscribe(fn);
    },
    subscribeSurfaceDragEnded(label, fn) {
      let reg = surfaceDragEndedSubsByLabel.get(label);
      if (!reg) {
        reg = new SubscriberRegistry<[]>();
        surfaceDragEndedSubsByLabel.set(label, reg);
      }
      return reg.subscribe(fn);
    },
    notifyChildFocus() {
      cancelFocusCheck();
    },
    notifyChildBlur() {
      scheduleFocusCheck();
    },
    forwardDrop(dt, monitorId) {
      return options.onForwardDrop(dt, monitorId);
    },
    importImageFiles(files, monitorId) {
      options.onImportImageFiles(files, monitorId);
    },
    addScreenStream(stream, monitorId) {
      return options.onAddScreenStream(stream, monitorId);
    },
    getScreenStream(streamId) {
      return options.getScreenStream(streamId);
    },
    recordInteractionAnchor(x, y, monitorId) {
      recordInteractionAnchor(x, y, monitorId);
    },
    dispatchKeyToActiveBridge(type, init) {
      options.onDispatchKeyToActiveBridge?.(type, init);
    },
  };

  if (options.platform === 'tauri' && typeof window !== 'undefined') {
    window.__PENPA_SHARED_HOST__ = sharedHost;
  }

  function onMd3Updated() {
    themeSubs.emit(getCurrentMd3Tokens());
  }

  // ---- Linked secondary viewport & native dock window lifecycle ----

  const openedViewportWindows = new Map<string, Window>();
  const openedDockWindows = new Map<string, Window>();
  const pendingDockHideTimers = new Map<string, number>();

  function cancelPendingDockHide(gridId: string) {
    const timer = pendingDockHideTimers.get(gridId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      pendingDockHideTimers.delete(gridId);
    }
  }

  function reconcileLinkedSecondaryViewports() {
    if (options.platform !== 'tauri') return;

    const desiredMonitors = multiMonitorOverlayActive.value
      ? osMonitors.value.filter((m) => m.id !== mainMonitor.value?.id)
      : [];
    const desiredIds = new Set(desiredMonitors.map((m) => m.id));

    for (const [mid, win] of Array.from(openedViewportWindows.entries())) {
      if (!desiredIds.has(mid) || win.closed) {
        try {
          if (!win.closed) win.close();
        } catch {
          // ignore
        }
        openedViewportWindows.delete(mid);
      }
    }

    for (const mon of desiredMonitors) {
      const existing = openedViewportWindows.get(mon.id);
      if (existing && !existing.closed) continue;
      const label = overlayLabelForMonitor(mon.id);
      const query = new URLSearchParams({
        role: 'viewport',
        monitorId: mon.id,
      }).toString();
      const child = openLinkedWindow(query, label);
      if (child) {
        openedViewportWindows.set(mon.id, child);
      }
    }
  }

  function computeInitialDockDesktopPos(gridIndex: number): { x: number; y: number } {
    const mon = getMonitorById(activeControlBarMonitorId.value);
    if (!mon) return { x: 80 + gridIndex * 32, y: 80 + gridIndex * 32 };
    const wa = mon.workArea;
    return {
      x: Math.round(wa.x + 28 * mon.scale + gridIndex * 28 * mon.scale),
      y: Math.round(wa.y + 72 * mon.scale + gridIndex * 28 * mon.scale),
    };
  }

  function reconcileNativeDockSurfaces() {
    if (options.platform !== 'tauri') return;

    const desiredGrids = nativeDocksActive.value ? options.gridElements.value : [];
    const desiredIds = new Set(desiredGrids.map((g) => g.id));

    for (const [gridId, win] of Array.from(openedDockWindows.entries())) {
      if (!desiredIds.has(gridId) || win.closed) {
        cancelPendingDockHide(gridId);
        try {
          if (!win.closed) win.close();
        } catch {
          // ignore
        }
        openedDockWindows.delete(gridId);
        void destroyNativeSurfaceWindow(`dock-${gridId}`);
        sharedHost.registerDockBridge(gridId, null);
      }
    }

    desiredGrids.forEach((grid, idx) => {
      const existing = openedDockWindows.get(grid.id);
      const visible = options.isDockEffectivelyVisible(grid);
      if (existing && !existing.closed) {
        if (visible) {
          cancelPendingDockHide(grid.id);
          void setNativeSurfaceVisible(`dock-${grid.id}`, true);
        } else if (!pendingDockHideTimers.has(grid.id)) {
          const timer = window.setTimeout(() => {
            pendingDockHideTimers.delete(grid.id);
            const cur = options.gridElements.value.find((g) => g.id === grid.id);
            if (!cur || !options.isDockEffectivelyVisible(cur)) {
              void setNativeSurfaceVisible(`dock-${grid.id}`, false);
            }
          }, 230);
          pendingDockHideTimers.set(grid.id, timer);
        }
        void setNativeSurfaceTitle(`dock-${grid.id}`, grid.label);
        return;
      }
      const pos = computeInitialDockDesktopPos(idx);
      const savedDock = options.gridDockStates.value[grid.id];
      const logicalW = Math.max(268, Math.round((savedDock?.w ?? 660) + 8));
      const logicalH = Math.max(168, Math.round((savedDock?.h ?? 420) + 8));
      const label = dockLabelForId(`dock-${grid.id}`);
      const query = new URLSearchParams({
        role: 'dock',
        gridId: grid.id,
        surfaceId: `dock-${grid.id}`,
        title: grid.label,
        desktopX: String(pos.x),
        desktopY: String(pos.y),
        logicalW: String(logicalW),
        logicalH: String(logicalH),
        visible: visible ? '1' : '0',
      }).toString();
      const child = openLinkedWindow(query, label);
      if (child) {
        openedDockWindows.set(grid.id, child);
      }
    });
  }

  function bringGridDockToFront(gridId: string) {
    if (!nativeDocksActive.value) return;
    void bringNativeSurfaceToFront(`dock-${gridId}`);
  }

  function syncGridDockTitle(gridId: string, label: string) {
    if (!nativeDocksActive.value) return;
    void setNativeSurfaceTitle(`dock-${gridId}`, label);
  }

  // ---- OS-driven cross-monitor drag with mixed-DPI rescaling ----

  let activeMoveUnits: ActiveCrossMonitorUnit[] = [];
  let activeMoveOriginDesktop: Point2D | null = null;

  function startCrossMonitorMove(movingElements: WorldElement[]) {
    if (movingElements.length === 0) return;
    activeMoveOriginDesktop = null;
    // Compute a shared initialScale for members belonging to the same group so groups
    // straddling mixed-DPI monitors do not deform relative to each other.
    const groupScaleByElementId = new Map<string, number>();
    for (const grp of options.groups.value) {
      const members = movingElements.filter((el) => grp.memberIds.includes(el.id));
      if (members.length < 2) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const m of members) {
        for (const p of m.corners) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      }
      const unionQuad: [Point2D, Point2D, Point2D, Point2D] = [
        { x: minX, y: minY },
        { x: maxX, y: minY },
        { x: maxX, y: maxY },
        { x: minX, y: maxY },
      ];
      const owner = findOwnerMonitorForDesktopQuad(unionQuad, osMonitors.value);
      const scale = owner?.scale ?? mainMonitor.value?.scale ?? 1;
      for (const m of members) groupScaleByElementId.set(m.id, scale);
    }
    activeMoveUnits = movingElements.map((el) => {
      const owner = findOwnerMonitorForDesktopQuad(el.corners, osMonitors.value);
      return {
        el,
        initialCorners: [
          { ...el.corners[0] },
          { ...el.corners[1] },
          { ...el.corners[2] },
          { ...el.corners[3] },
        ],
        initialScale:
          groupScaleByElementId.get(el.id) ?? owner?.scale ?? mainMonitor.value?.scale ?? 1,
      };
    });
  }

  function updateCrossMonitorMove(cursorDesktop: Point2D) {
    if (activeMoveUnits.length === 0) return;
    if (!activeMoveOriginDesktop) {
      activeMoveOriginDesktop = { ...cursorDesktop };
      return;
    }
    const dx = cursorDesktop.x - activeMoveOriginDesktop.x;
    const dy = cursorDesktop.y - activeMoveOriginDesktop.y;
    const cursorMon = findMonitorContainingDesktopPoint(cursorDesktop, osMonitors.value);
    const nextScale = cursorMon?.scale ?? 1;
    const moved: WorldElement[] = [];
    for (const unit of activeMoveUnits) {
      let nextCorners: [Point2D, Point2D, Point2D, Point2D] = [
        { x: unit.initialCorners[0].x + dx, y: unit.initialCorners[0].y + dy },
        { x: unit.initialCorners[1].x + dx, y: unit.initialCorners[1].y + dy },
        { x: unit.initialCorners[2].x + dx, y: unit.initialCorners[2].y + dy },
        { x: unit.initialCorners[3].x + dx, y: unit.initialCorners[3].y + dy },
      ];
      if (Math.abs(nextScale - unit.initialScale) > 1e-3) {
        nextCorners = rescaleDesktopQuadForMonitorChange(
          nextCorners,
          unit.initialScale,
          nextScale,
          cursorDesktop,
        );
      }
      unit.el.corners = nextCorners;
      moved.push(unit.el);
    }
    if (moved.length > 0) {
      options.onElementsGeometryChanged(moved);
      emitGeometryDelta(moved);
    }
  }

  function endCrossMonitorMove() {
    if (activeMoveUnits.length === 0) return;
    activeMoveUnits = [];
    activeMoveOriginDesktop = null;
    options.onPersistScene();
    options.onSyncOverlayHitRegions();
    scheduleWorldStateBroadcast();
  }

  // ---- Toggle & OS event listeners ----

  async function toggleMultiMonitorEnabled(enabled: boolean) {
    if (options.platform !== 'tauri') return;
    multiMonitorEnabled.value = enabled;
    patchPersistedState({ multiMonitorEnabled: enabled });
    const latest = await setOsMultiMonitorEnabled(enabled);
    if (latest.length > 0) {
      osMonitors.value = latest;
    }
    syncMultiMonitorState();
  }

  function syncMultiMonitorState() {
    options.onBeforeDockModeSwitch?.();
    if (multiMonitorOverlayActive.value) {
      convertAllElementCoordsToDesktop();
      recoverOffScreenElements();
    } else {
      convertAllElementCoordsToDip();
    }
    reconcileLinkedSecondaryViewports();
    reconcileNativeDockSurfaces();
    scheduleWorldStateBroadcast();
  }

  const unlisteners: Array<() => void> = [];

  async function init() {
    if (options.platform !== 'tauri') return;
    window.addEventListener('penpaanywhere-md3-updated', onMd3Updated);

    try {
      const { listen } = await import('@tauri-apps/api/event');
      const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const curWin = getCurrentWebviewWindow();

      unlisteners.push(
        await listen<MonitorDescriptor[]>('monitors-changed', (ev) => {
          if (Array.isArray(ev.payload)) {
            osMonitors.value = ev.payload;
            syncMultiMonitorState();
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<string>('cursor-monitor-changed', (ev) => {
          if (typeof ev.payload === 'string' && ev.payload) {
            activeCursorMonitorId.value = ev.payload;
            scheduleWorldStateBroadcast();
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<[number, number]>('overlay-global-cursor', (ev) => {
          if (Array.isArray(ev.payload) && ev.payload.length === 2) {
            updateCrossMonitorMove({ x: ev.payload[0], y: ev.payload[1] });
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<[string, number, number]>('overlay-cursor-pos-for', (ev) => {
          if (Array.isArray(ev.payload) && ev.payload.length === 3) {
            cursorSubsByLabel.get(ev.payload[0])?.emit(ev.payload[1], ev.payload[2]);
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<[string, SafeAreaInsets]>('safe-area-insets-for', (ev) => {
          if (Array.isArray(ev.payload) && ev.payload.length === 2) {
            safeAreaSubsByLabel.get(ev.payload[0])?.emit(ev.payload[1]);
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<string>('dock-close-requested', (ev) => {
          if (typeof ev.payload === 'string' && ev.payload) {
            options.onDispatchCommand({
              type: 'dock-visible',
              gridId: ev.payload,
              visible: false,
            });
          }
        }),
      );
      unlisteners.push(
        await curWin.listen<string>('surface-drag-ended', (ev) => {
          if (typeof ev.payload === 'string' && ev.payload) {
            surfaceDragEndedSubsByLabel.get(ev.payload)?.emit();
          }
        }),
      );
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to register multi-monitor listeners:', err);
    }

    const monitors = await getOsMonitors();
    osMonitors.value = monitors;
    if (multiMonitorEnabled.value) {
      const latest = await setOsMultiMonitorEnabled(true);
      if (latest.length > 0) osMonitors.value = latest;
    }
    if (!activeCursorMonitorId.value) {
      activeCursorMonitorId.value = mainMonitor.value?.id ?? null;
    }

    syncMultiMonitorState();
  }

  function cleanup() {
    if (broadcastRaf) {
      cancelAnimationFrame(broadcastRaf);
      broadcastRaf = 0;
    }
    cancelFocusCheck();
    window.removeEventListener('penpaanywhere-md3-updated', onMd3Updated);
    for (const un of unlisteners) un();
    unlisteners.length = 0;
    for (const win of openedViewportWindows.values()) {
      try {
        if (!win.closed) win.close();
      } catch {
        // ignore
      }
    }
    openedViewportWindows.clear();
    for (const timer of pendingDockHideTimers.values()) {
      window.clearTimeout(timer);
    }
    pendingDockHideTimers.clear();
    for (const [gridId, win] of openedDockWindows.entries()) {
      try {
        if (!win.closed) win.close();
      } catch {
        // ignore
      }
      void destroyNativeSurfaceWindow(`dock-${gridId}`);
    }
    openedDockWindows.clear();
    worldStateSubs.clear();
    geomDeltaSubs.clear();
    dockBridgeSubs.clear();
    themeSubs.clear();
    cursorSubsByLabel.clear();
    safeAreaSubsByLabel.clear();
  }

  onBeforeUnmount(cleanup);

  return {
    osMonitors,
    mainMonitor,
    multiMonitorEnabled,
    multiMonitorActive,
    multiMonitorOverlayActive,
    nativeDocksActive,
    elementsInDesktopCoords,
    mainViewportTransform,
    activeCursorMonitorId,
    activeControlBarMonitorId,
    modalMonitorId,
    barInteractionLocked,
    showControlBarOnMainViewport,
    isModalOnMainViewport,
    barPositionsByMonitor,
    linkedDockBridges,
    sharedHost,
    setBarInteractionLocked,
    getMonitorById,
    getSpawnViewport,
    getBarPositionForMonitor,
    saveBarPositionForMonitor,
    toCanonicalDip,
    recoverOffScreenElements,
    toggleMultiMonitorEnabled,
    syncMultiMonitorState,
    reconcileNativeDockSurfaces,
    bringGridDockToFront,
    syncGridDockTitle,
    startCrossMonitorMove,
    endCrossMonitorMove,
    scheduleWorldStateBroadcast,
    emitGeometryDelta,
    scheduleFocusCheck,
    cancelFocusCheck,
    init,
  };
}
