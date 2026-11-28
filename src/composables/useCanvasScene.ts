import { computed, ref, watch, type Ref } from 'vue';
import {
  isPointInQuad,
  quadToBoundingRect,
  rectToQuad,
  type Point2D,
  type Rect2D,
} from '../core/homography';
import type { BlendRenderMode } from '../core/webglOverlay';
import type { GridBoundsNormalized, PenpaIframeBridge } from '../core/penpaBridge';
import { safeAreaInsets } from '../core/safeArea';
import {
  IDENTITY_VIEWPORT_TRANSFORM,
  ROOT_WORLD_ID,
  viewportToWorld,
  worldQuadToViewport,
  type WorkspaceMode,
  type WorldViewportTransform,
} from '../core/world';
import {
  cloneQuad,
  computeCombinedWorldQuad,
  convertElementQuadMode,
  createCropDraft,
  createDefaultCrop,
  generateCanvasItemId,
  generateGroupId,
  getDescendantGroupIds,
  getDescendantLeafIds,
  getParentGroup,
  isElementPassThrough,
  isItemCropped,
  resetElementSizeCorners,
  resetGroupTargetCorners,
  resolveTopLevelTargetId,
  sanitizeCrop,
  sanitizeQuad,
  type CropDraft,
  type ElementGroup,
  type GridElement,
  type GroupSelectionTarget,
  type ImageElement,
  type QuadMode,
  type SelectableTarget,
  type WorldElement,
} from '../core/canvasItems';
import {
  deleteCanvasImageBlob,
  loadCanvasImageBlob,
  pruneCanvasImageBlobs,
} from '../core/canvasMediaDb';
import {
  PRIMARY_GRID_ID,
  deletePenpaDraftStorage,
  getPenpaDraftStorageKey,
  patchPersistedState,
  safeLocalStorageSet,
  type PersistedAppState,
  type PersistedDockState,
} from '../core/storage';

const VALID_BLEND_MODES: ReadonlySet<BlendRenderMode> = new Set([
  'multiply',
  'multiply-inv',
  'alpha-luma',
  'alpha-luma-inv',
  'alpha-minrgb',
  'alpha-minrgb-inv',
]);

export interface OverlayRefHandle {
  renderFrameNow(): HTMLCanvasElement | null;
  captureOverlayPng(): string | null;
}

export interface DockRefHandle {
  restoreForWorkspace(): void;
}

export interface UseCanvasSceneOptions {
  savedState: PersistedAppState;
  backdropMode: Ref<WorkspaceMode>;
  fullCanvasEnabled: Ref<boolean>;
  effectiveViewportTransform: Ref<WorldViewportTransform>;
  isBlockingUiAt: (x: number, y: number) => boolean;
  isAnyOverlayModalOpen: Ref<boolean>;
  barRect: Ref<{ x: number; y: number; w: number; h: number }>;
  toolbarRect: Ref<{ x: number; y: number; w: number; h: number }>;
  hoverToolbarRect: Ref<{ x: number; y: number; w: number; h: number }>;
  onQuotaExceeded: () => void;
  onImageLoadFailed: () => void;
  onSyncThemeAndCssForBridge: (bridge: PenpaIframeBridge) => void;
  onOpenSettingsOverlayFullCanvas: () => void;
  onCloseLayersDrawerInSimpleOverlay: () => void;
}

export function resolveValidBlendMode(raw: BlendRenderMode | undefined): BlendRenderMode {
  return raw && VALID_BLEND_MODES.has(raw) ? raw : 'alpha-minrgb';
}

export function useCanvasScene(options: UseCanvasSceneOptions) {
  const { savedState, fullCanvasEnabled, effectiveViewportTransform } = options;

  function makeDefaultCorners(
    vp: WorldViewportTransform = IDENTITY_VIEWPORT_TRANSFORM,
    cascadeIndex = 0,
  ): [Point2D, Point2D, Point2D, Point2D] {
    const safe = safeAreaInsets.value;
    const w = window.innerWidth || 1280;
    const h = window.innerHeight || 800;
    const safeW = Math.max(120, w - safe.left - safe.right);
    const safeH = Math.max(120, h - safe.top - safe.bottom);
    const isPortrait = safeH > safeW;
    const side = isPortrait ? Math.min(safeW, safeH) * 0.72 : Math.min(safeW, safeH) * 0.52;
    const half = side * 0.5;
    const cascade = (cascadeIndex % 6) * 32;
    const rawCx =
      (isPortrait
        ? safe.left + safeW * 0.5
        : safeW >= 1150
          ? Math.min(w - safe.right - side * 0.56, safe.left + safeW * 0.68)
          : safe.left + safeW * 0.5) + cascade;
    const rawCy =
      (isPortrait
        ? Math.max(safe.top + side * 0.5 + 96, safe.top + safeH * 0.39)
        : safe.top + safeH * 0.53) + cascade;
    const minCx = safe.left + half + 8;
    const maxCx = Math.max(minCx, w - safe.right - half - 8);
    const minCy = safe.top + half + 8;
    const maxCy = Math.max(minCy, h - safe.bottom - half - 8);
    const cx = Math.max(minCx, Math.min(maxCx, rawCx));
    const cy = Math.max(minCy, Math.min(maxCy, rawCy));
    return [
      viewportToWorld({ x: cx - half, y: cy - half }, vp),
      viewportToWorld({ x: cx + half, y: cy - half }, vp),
      viewportToWorld({ x: cx + half, y: cy + half }, vp),
      viewportToWorld({ x: cx - half, y: cy + half }, vp),
    ];
  }

  let initialGridLayoutPending =
    !Array.isArray(savedState.gridItems) &&
    !sanitizeQuad(savedState.worldCorners) &&
    (window.innerWidth <= 1 || window.innerHeight <= 1);

  function loadInitialWorldCorners(): [Point2D, Point2D, Point2D, Point2D] {
    const fromWorld = sanitizeQuad(savedState.worldCorners);
    if (fromWorld) return fromWorld;

    const norm = savedState.cornersNorm;
    if (Array.isArray(norm) && norm.length === 4) {
      const w = window.innerWidth || 1280;
      const h = window.innerHeight || 800;
      const safe = safeAreaInsets.value;
      const minX = safe.left + 8;
      const maxX = Math.max(minX + 48, w - safe.right - 8);
      const minY = safe.top + 8;
      const maxY = Math.max(minY + 48, h - safe.bottom - 8);
      const scaled = norm.map((p) => ({
        x: Math.max(minX, Math.min(maxX, p.x * w)),
        y: Math.max(minY, Math.min(maxY, p.y * h)),
      }));
      const valid = sanitizeQuad(scaled);
      if (valid) return valid;
    }
    return makeDefaultCorners();
  }

  function createLegacyPrimaryGridElement(): GridElement {
    const initialLocked =
      typeof savedState.gridLocked === 'boolean'
        ? savedState.gridLocked
        : savedState.calibrating === undefined
          ? false
          : !savedState.calibrating;
    return {
      id: PRIMARY_GRID_ID,
      kind: 'grid',
      worldId: ROOT_WORLD_ID,
      label: typeof savedState.gridLabel === 'string' ? savedState.gridLabel : '',
      corners: loadInitialWorldCorners(),
      quadMode: savedState.quadMode ?? 'rect',
      crop: sanitizeCrop(savedState.gridCrop),
      blendMode: resolveValidBlendMode(savedState.blendMode),
      opacity:
        typeof savedState.opacity === 'number' && savedState.opacity >= 0.1 && savedState.opacity <= 1
          ? savedState.opacity
          : 1.0,
      enhanceOpacity: !!savedState.gridEnhanceOpacity,
      dockVisible: savedState.dockVisible ?? true,
      visible: savedState.canvasVisible ?? true,
      locked: initialLocked,
      passThrough: !!savedState.gridPassThrough,
      zIndex:
        typeof savedState.gridZIndex === 'number' && Number.isFinite(savedState.gridZIndex)
          ? savedState.gridZIndex
          : 10,
    };
  }

  function loadInitialGridElements(): GridElement[] {
    const savedGrids = savedState.gridItems;
    if (Array.isArray(savedGrids)) {
      const restored: GridElement[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < savedGrids.length; i++) {
        const raw = savedGrids[i];
        if (!raw || typeof raw.id !== 'string' || !raw.id || seen.has(raw.id)) continue;
        seen.add(raw.id);
        const corners = sanitizeQuad(raw.corners) ?? makeDefaultCorners(IDENTITY_VIEWPORT_TRANSFORM, i);
        restored.push({
          id: raw.id,
          kind: 'grid',
          worldId: raw.worldId || ROOT_WORLD_ID,
          label: typeof raw.label === 'string' ? raw.label : '',
          corners,
          quadMode: raw.quadMode === 'free' ? 'free' : 'rect',
          crop: sanitizeCrop(raw.crop),
          blendMode: resolveValidBlendMode(raw.blendMode),
          opacity:
            typeof raw.opacity === 'number' && raw.opacity >= 0.1 && raw.opacity <= 1
              ? raw.opacity
              : 1.0,
          enhanceOpacity: !!raw.enhanceOpacity,
          dockVisible: raw.dockVisible !== false,
          visible: raw.visible !== false,
          locked: !!raw.locked,
          passThrough: !!raw.passThrough,
          zIndex:
            typeof raw.zIndex === 'number' && Number.isFinite(raw.zIndex) ? raw.zIndex : 10 + i,
        });
      }
      return restored;
    }
    return [createLegacyPrimaryGridElement()];
  }

  function loadInitialGridDockStates(initialGrids: GridElement[]): Record<string, PersistedDockState> {
    const result: Record<string, PersistedDockState> = {};
    if (savedState.gridDocks && typeof savedState.gridDocks === 'object') {
      for (const g of initialGrids) {
        const st = savedState.gridDocks[g.id];
        if (st && typeof st === 'object') {
          result[g.id] = { ...st };
        }
      }
    }
    if (savedState.dock && initialGrids[0] && !result[initialGrids[0].id]) {
      result[initialGrids[0].id] = { ...savedState.dock };
    }
    return result;
  }

  const initialGrids = loadInitialGridElements();
  const initialFallbackQuadSnapshot =
    initialGridLayoutPending && initialGrids[0] ? JSON.stringify(initialGrids[0].corners) : null;
  let initialFallbackQuad: string | null = initialFallbackQuadSnapshot;

  const elements = ref<WorldElement[]>(initialGrids);
  const groups = ref<ElementGroup[]>([]);
  const screenStreams = ref<Map<string, MediaStream>>(new Map());
  const gridDockStates = ref<Record<string, PersistedDockState>>(loadInitialGridDockStates(initialGrids));
  const dockZOrder = ref<string[]>(initialGrids.map((g) => g.id));
  const focusedDockId = ref<string | null>(null);
  const lastActiveGridId = ref<string>(initialGrids[0]?.id ?? PRIMARY_GRID_ID);
  const itemsHydrated = ref(false);
  const groupsHydrated = ref(false);

  const overlayRefs = new Map<string, OverlayRefHandle>();
  const dockRefs = new Map<string, DockRefHandle>();
  const gridBridges = ref<Map<string, PenpaIframeBridge>>(new Map());
  const gridBoundsMap = ref<Map<string, GridBoundsNormalized>>(new Map());
  const gridOuterQuads = ref<Map<string, [Point2D, Point2D, Point2D, Point2D]>>(new Map());
  const dockRects = ref<Map<string, { x: number; y: number; w: number; h: number }>>(new Map());

  const gridElements = computed<GridElement[]>(() =>
    elements.value.filter((e): e is GridElement => e.kind === 'grid'),
  );
  const primaryGrid = computed<GridElement | null>(() => gridElements.value[0] ?? null);

  const simpleOverlayGrid = computed<GridElement | null>(() => {
    const active = gridElements.value.find((g) => g.id === lastActiveGridId.value);
    return active ?? gridElements.value[0] ?? null;
  });

  function isDockEffectivelyVisible(grid: GridElement): boolean {
    if (!grid.dockVisible) return false;
    return fullCanvasEnabled.value || grid.id === simpleOverlayGrid.value?.id;
  }

  const visibleElementsStable = computed<WorldElement[]>(() => {
    if (fullCanvasEnabled.value) {
      return elements.value.filter((e) => e.visible);
    }
    const active = simpleOverlayGrid.value;
    return active && active.visible ? [active] : [];
  });

  const sortedVisibleElements = computed<WorldElement[]>(() =>
    [...visibleElementsStable.value].sort((a, b) => a.zIndex - b.zIndex),
  );

  function applyInitialGridViewportLayoutIfNeeded() {
    if (!initialFallbackQuad || window.innerWidth <= 1 || window.innerHeight <= 1) return;
    const snapshot = initialFallbackQuad;
    initialFallbackQuad = null;
    elements.value = elements.value.map((el) =>
      el.id === PRIMARY_GRID_ID && JSON.stringify(el.corners) === snapshot
        ? { ...el, corners: loadInitialWorldCorners() }
        : el,
    );
  }

  function getDockZIndex(gridId: string): number {
    const idx = dockZOrder.value.indexOf(gridId);
    const rank = idx >= 0 ? idx : 0;
    return 1100 + Math.min(40, rank);
  }

  function raiseDock(gridId: string, focus = true) {
    if (!gridElements.value.some((g) => g.id === gridId)) return;
    lastActiveGridId.value = gridId;
    if (focus) {
      focusedDockId.value = gridId;
    }
    const list = dockZOrder.value.filter((id) => id !== gridId);
    list.push(gridId);
    dockZOrder.value = list;
  }

  function handleDockStateChange(gridId: string, state: PersistedDockState) {
    gridDockStates.value = {
      ...gridDockStates.value,
      [gridId]: { ...state },
    };
    patchPersistedState({
      gridDocks: { ...gridDockStates.value },
    });
  }

  function getGroupForElement(elementId: string): ElementGroup | null {
    return getParentGroup(elementId, groups.value);
  }

  function resolveTargetId(id: string): string {
    return resolveTopLevelTargetId(id, groups.value);
  }

  function buildGroupTarget(g: ElementGroup): GroupSelectionTarget | null {
    const byId = new Map(elements.value.map((e) => [e.id, e]));
    const elementIdSet = new Set(byId.keys());
    const leafIds = getDescendantLeafIds(g.id, groups.value, elementIdSet);
    const members: WorldElement[] = [];
    for (const lid of leafIds) {
      const el = byId.get(lid);
      if (el) members.push(el);
    }
    if (members.length < 2) return null;
    let maxZ = -Infinity;
    let minZ = Infinity;
    let hasGrid = false;
    let gridCount = 0;
    let dockVisible = false;
    for (const m of members) {
      if (m.zIndex > maxZ) maxZ = m.zIndex;
      if (m.zIndex < minZ) minZ = m.zIndex;
      if (m.kind === 'grid') {
        hasGrid = true;
        gridCount++;
        if (m.dockVisible) dockVisible = true;
      }
    }
    return {
      id: g.id,
      kind: 'group',
      label: g.label,
      memberIds: [...g.memberIds],
      members,
      corners: computeCombinedWorldQuad(members),
      zIndex: maxZ,
      minZIndex: minZ,
      visible: g.visible,
      locked: g.locked,
      passThrough: g.passThrough,
      hasGrid,
      gridCount,
      dockVisible,
    };
  }

  const allLayerTargets = computed<SelectableTarget[]>(() => {
    const childIdSet = new Set<string>();
    for (const g of groups.value) {
      for (const mid of g.memberIds) childIdSet.add(mid);
    }
    const targets: SelectableTarget[] = [];
    for (const g of groups.value) {
      if (childIdSet.has(g.id)) continue;
      const gt = buildGroupTarget(g);
      if (gt) targets.push(gt);
    }
    for (const el of elements.value) {
      if (!childIdSet.has(el.id)) targets.push(el);
    }
    return targets.sort((a, b) => a.zIndex - b.zIndex);
  });

  const activeLayerTargets = computed<SelectableTarget[]>(() => {
    if (fullCanvasEnabled.value) return allLayerTargets.value;
    return simpleOverlayGrid.value ? [simpleOverlayGrid.value] : [];
  });

  const selectedTargetIds = ref<string[]>(
    primaryGrid.value && primaryGrid.value.visible && !primaryGrid.value.locked
      ? [primaryGrid.value.id]
      : [],
  );
  const hoveredLockedId = ref<string | null>(null);
  const toolbarHiddenTargetIds = ref<Set<string>>(new Set());
  const cropDraft = ref<CropDraft | null>(null);

  function markToolbarHidden(ids: Iterable<string>) {
    const next = new Set(toolbarHiddenTargetIds.value);
    let changed = false;
    for (const id of ids) {
      if (!next.has(id)) {
        next.add(id);
        changed = true;
      }
    }
    if (changed) toolbarHiddenTargetIds.value = next;
  }

  function unmarkToolbarHidden(ids: Iterable<string>) {
    const next = new Set(toolbarHiddenTargetIds.value);
    let changed = false;
    for (const id of ids) {
      if (next.delete(id)) changed = true;
    }
    if (changed) toolbarHiddenTargetIds.value = next;
  }

  function startCropMode(id: string) {
    if (fullCanvasEnabled.value && (getGroupForElement(id) || groups.value.some((g) => g.id === id))) {
      return;
    }
    const el = elements.value.find((e) => e.id === id);
    if (!el || el.locked || !el.visible) return;
    selectedTargetIds.value = [el.id];
    cropDraft.value = createCropDraft(el);
  }

  function updateCropDraft(draft: CropDraft) {
    if (!cropDraft.value || cropDraft.value.elementId !== draft.elementId) return;
    cropDraft.value = draft;
  }

  function commitCropDraft() {
    const draft = cropDraft.value;
    if (!draft) return;
    const el = elements.value.find((e) => e.id === draft.elementId);
    cropDraft.value = null;
    if (!el) return;
    if (el.quadMode === 'free') {
      updateElement(el.id, { crop: { ...draft.crop } });
    } else {
      updateElement(el.id, {
        crop: { ...draft.crop },
        corners: rectToQuad(draft.croppedRect),
      });
    }
  }

  function cancelCropDraft() {
    cropDraft.value = null;
  }

  const selectedTargets = computed<SelectableTarget[]>(() => {
    const map = new Map(activeLayerTargets.value.map((t) => [t.id, t]));
    const list: SelectableTarget[] = [];
    for (const id of selectedTargetIds.value) {
      const t = map.get(id);
      if (t && t.visible) list.push(t);
    }
    return list;
  });

  const visibleDockCount = computed(
    () => gridElements.value.filter((g) => isDockEffectivelyVisible(g)).length,
  );

  const selectedGridIdSet = computed<Set<string>>(() => {
    const ids = new Set<string>();
    for (const t of selectedTargets.value) {
      if (t.kind === 'grid') {
        ids.add(t.id);
      } else if (t.kind === 'group') {
        for (const m of t.members) {
          if (m.kind === 'grid') ids.add(m.id);
        }
      }
    }
    return ids;
  });

  const visibleGridCount = computed(
    () => visibleElementsStable.value.filter((e) => e.kind === 'grid').length,
  );

  const linkedHighlightGridQuad = computed<[Point2D, Point2D, Point2D, Point2D] | null>(() => {
    if (visibleGridCount.value < 2 || !focusedDockId.value) return null;
    const grid = visibleElementsStable.value.find(
      (e): e is GridElement => e.kind === 'grid' && e.id === focusedDockId.value,
    );
    return grid ? grid.corners : null;
  });

  const singleSelectedTarget = computed<SelectableTarget | null>(() =>
    selectedTargets.value.length === 1 ? selectedTargets.value[0] : null,
  );
  const selectedElement = computed<WorldElement | null>(() =>
    singleSelectedTarget.value && singleSelectedTarget.value.kind !== 'group'
      ? singleSelectedTarget.value
      : null,
  );
  const selectedElementId = computed<string | null>(() => singleSelectedTarget.value?.id ?? null);

  function isTargetHoverBarEligible(t: SelectableTarget): boolean {
    if (t.visible) return t.locked;
    return toolbarHiddenTargetIds.value.has(t.id);
  }

  const hoveredToolbarTarget = computed<SelectableTarget | null>(() => {
    if (!hoveredLockedId.value) return null;
    const t = activeLayerTargets.value.find((x) => x.id === hoveredLockedId.value) ?? null;
    if (!t || !isTargetHoverBarEligible(t)) return null;
    return t;
  });

  function isElementVisuallySelected(elId: string): boolean {
    const targetId = fullCanvasEnabled.value ? resolveTargetId(elId) : elId;
    return selectedTargetIds.value.includes(targetId);
  }

  function setOverlayRef(gridId: string, inst: OverlayRefHandle | null) {
    if (inst) overlayRefs.set(gridId, inst);
    else overlayRefs.delete(gridId);
  }

  function setDockRef(gridId: string, inst: DockRefHandle | null) {
    if (inst) dockRefs.set(gridId, inst);
    else dockRefs.delete(gridId);
  }

  function setGridBridge(gridId: string, b: PenpaIframeBridge) {
    const next = new Map(gridBridges.value);
    next.set(gridId, b);
    gridBridges.value = next;
    options.onSyncThemeAndCssForBridge(b);
  }

  function setGridBounds(gridId: string, bounds: GridBoundsNormalized) {
    const next = new Map(gridBoundsMap.value);
    next.set(gridId, bounds);
    gridBoundsMap.value = next;
  }

  function setGridOuterQuad(gridId: string, q: [Point2D, Point2D, Point2D, Point2D]) {
    const next = new Map(gridOuterQuads.value);
    next.set(gridId, q);
    gridOuterQuads.value = next;
  }

  function setDockRect(gridId: string, r: { x: number; y: number; w: number; h: number }) {
    const next = new Map(dockRects.value);
    next.set(gridId, r);
    dockRects.value = next;
  }

  const activeBridge = computed<PenpaIframeBridge | null>(() => {
    const sel = singleSelectedTarget.value;
    if (sel) {
      if (sel.kind === 'grid') {
        return gridBridges.value.get(sel.id) ?? null;
      }
      if (sel.kind === 'group') {
        const groupGrids = sel.members.filter((m): m is GridElement => m.kind === 'grid');
        if (groupGrids.length === 0) return null;
        const preferred =
          groupGrids.find((g) => g.id === lastActiveGridId.value && gridBridges.value.has(g.id)) ??
          groupGrids.find((g) => g.visible && gridBridges.value.has(g.id)) ??
          groupGrids[0];
        return gridBridges.value.get(preferred.id) ?? null;
      }
      return null;
    }
    const activeGrid =
      gridElements.value.find(
        (g) => g.id === lastActiveGridId.value && (g.visible || isDockEffectivelyVisible(g)),
      ) ??
      gridElements.value.find((g) => g.visible || isDockEffectivelyVisible(g)) ??
      null;
    return activeGrid ? (gridBridges.value.get(activeGrid.id) ?? null) : null;
  });

  function onGridDrawInteract(gridId: string) {
    lastActiveGridId.value = gridId;
  }

  function nextZIndex(): number {
    let maxZ = 0;
    for (const el of elements.value) {
      if (el.zIndex > maxZ) maxZ = el.zIndex;
    }
    return maxZ + 1;
  }

  function cancelHoverHideTimer() {}
  function clearHoverLocked() {
    hoveredLockedId.value = null;
  }
  function scheduleHoverHide() {
    hoveredLockedId.value = null;
  }

  function selectElement(id: string | null, additive = false) {
    if (id === null) {
      cancelCropDraft();
      selectedTargetIds.value = [];
      return;
    }
    const targetId = fullCanvasEnabled.value ? resolveTargetId(id) : id;
    const clickedGrid = gridElements.value.find((g) => g.id === id);
    if (clickedGrid) {
      lastActiveGridId.value = clickedGrid.id;
    }
    if (!additive) {
      if (cropDraft.value && cropDraft.value.elementId !== targetId) {
        cancelCropDraft();
      }
      selectedTargetIds.value = [targetId];
      return;
    }

    const clickedTarget = activeLayerTargets.value.find((t) => t.id === targetId);
    if (!clickedTarget || clickedTarget.locked) return;

    cancelCropDraft();
    const unlockedSelected = selectedTargetIds.value.filter((sid) => {
      const st = activeLayerTargets.value.find((t) => t.id === sid);
      return !!st && !st.locked;
    });

    if (unlockedSelected.includes(targetId)) {
      if (unlockedSelected.length > 1) {
        selectedTargetIds.value = unlockedSelected.filter((x) => x !== targetId);
      } else {
        selectedTargetIds.value = unlockedSelected;
      }
    } else {
      selectedTargetIds.value = [...unlockedSelected, targetId];
    }
  }

  function pruneInvalidGroups() {
    const validElementIds = new Set(elements.value.map((e) => e.id));
    let curGroups = groups.value.map((g) => ({ ...g, memberIds: [...g.memberIds] }));
    let anyChanged = false;

    for (let pass = 0; pass < 32; pass++) {
      const validGroupIds = new Set(curGroups.map((g) => g.id));
      const dissolvedPromote = new Map<string, string | null>();
      let passChanged = false;

      for (const g of curGroups) {
        const seen = new Set<string>();
        const kept: string[] = [];
        for (const mid of g.memberIds) {
          if (mid === g.id || seen.has(mid)) {
            passChanged = true;
            continue;
          }
          if (validElementIds.has(mid) || validGroupIds.has(mid)) {
            seen.add(mid);
            kept.push(mid);
          } else {
            passChanged = true;
          }
        }
        g.memberIds = kept;
        if (kept.length < 2) {
          dissolvedPromote.set(g.id, kept.length === 1 ? kept[0] : null);
          passChanged = true;
        }
      }

      if (dissolvedPromote.size > 0) {
        curGroups = curGroups
          .filter((g) => !dissolvedPromote.has(g.id))
          .map((g) => {
            const nextIds: string[] = [];
            for (const mid of g.memberIds) {
              if (dissolvedPromote.has(mid)) {
                const promoted = dissolvedPromote.get(mid);
                if (promoted) nextIds.push(promoted);
              } else {
                nextIds.push(mid);
              }
            }
            return { ...g, memberIds: nextIds };
          });
      }

      if (passChanged) anyChanged = true;
      else break;
    }

    if (anyChanged) {
      groups.value = curGroups;
    }
  }

  function applyLayerTargetOrder(orderedTargets: SelectableTarget[]) {
    const zById = new Map<string, number>();
    let nextZ = 1;
    for (const t of orderedTargets) {
      if (t.kind === 'group') {
        const sortedMembers = [...t.members].sort((a, b) => a.zIndex - b.zIndex);
        for (const m of sortedMembers) {
          zById.set(m.id, nextZ++);
        }
      } else {
        zById.set(t.id, nextZ++);
      }
    }
    elements.value = elements.value.map((el) => ({
      ...el,
      zIndex: zById.get(el.id) ?? el.zIndex,
    }));
  }

  function groupSelectedTargets() {
    if (!fullCanvasEnabled.value) return;
    const targets = selectedTargets.value;
    if (targets.length < 2) return;

    const sortedTargets = [...targets].sort((a, b) => a.zIndex - b.zIndex);
    const directMemberIds = sortedTargets.map((t) => t.id);

    cancelCropDraft();

    const newGroup: ElementGroup = {
      id: generateGroupId(),
      label: '',
      memberIds: directMemberIds,
      visible: true,
      locked: false,
      passThrough: false,
    };

    const descendantGroupIds = new Set<string>();
    const descendantLeafIds = new Set<string>();
    for (const t of sortedTargets) {
      if (t.kind === 'group') {
        for (const gid of getDescendantGroupIds(t.id, groups.value)) descendantGroupIds.add(gid);
        for (const m of t.members) descendantLeafIds.add(m.id);
      } else {
        descendantLeafIds.add(t.id);
      }
    }

    elements.value = elements.value.map((el) =>
      descendantLeafIds.has(el.id)
        ? ({ ...el, visible: true, locked: false, passThrough: false } as WorldElement)
        : el,
    );
    groups.value = [
      ...groups.value.map((g) =>
        descendantGroupIds.has(g.id)
          ? { ...g, visible: true, locked: false, passThrough: false }
          : g,
      ),
      newGroup,
    ];

    const ordered = [...allLayerTargets.value];
    applyLayerTargetOrder(ordered);
    unmarkToolbarHidden([...directMemberIds, ...descendantGroupIds, ...descendantLeafIds]);
    clearHoverLocked();
    selectedTargetIds.value = [newGroup.id];
  }

  function ungroupTarget(groupId: string) {
    const grp = groups.value.find((g) => g.id === groupId);
    if (!grp) return;
    if (cropDraft.value?.elementId === groupId) cancelCropDraft();

    const remainingGroups = groups.value.filter((g) => g.id !== groupId);
    groups.value = remainingGroups;

    const validElementIds = new Set(elements.value.map((e) => e.id));
    const validGroupIds = new Set(remainingGroups.map((g) => g.id));
    const released = grp.memberIds.filter(
      (mid) => validElementIds.has(mid) || validGroupIds.has(mid),
    );
    unmarkToolbarHidden([groupId]);
    if (hoveredLockedId.value === groupId) clearHoverLocked();
    selectedTargetIds.value = grp.locked ? [] : released;
  }

  function collectTargetSubtree(ids: ReadonlyArray<string>): {
    targetIds: Set<string>;
    groupIds: Set<string>;
    leafIds: Set<string>;
  } {
    const elIdSet = new Set(elements.value.map((e) => e.id));
    const grpIdSet = new Set(groups.value.map((g) => g.id));
    const targetIds = new Set<string>();
    const groupIds = new Set<string>();
    const leafIds = new Set<string>();
    for (const rawId of ids) {
      const id = fullCanvasEnabled.value ? resolveTargetId(rawId) : rawId;
      targetIds.add(id);
      if (grpIdSet.has(id)) {
        for (const gid of getDescendantGroupIds(id, groups.value)) groupIds.add(gid);
        for (const lid of getDescendantLeafIds(id, groups.value, elIdSet)) leafIds.add(lid);
      } else if (elIdSet.has(id)) {
        leafIds.add(id);
      }
    }
    return { targetIds, groupIds, leafIds };
  }

  function lockTargets(ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
    if (groupIds.size === 0 && leafIds.size === 0) return;

    if (
      cropDraft.value &&
      (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
    ) {
      cancelCropDraft();
    }
    if (groupIds.size > 0) {
      groups.value = groups.value.map((g) => (groupIds.has(g.id) ? { ...g, locked: true } : g));
    }
    if (leafIds.size > 0) {
      elements.value = elements.value.map((el) =>
        leafIds.has(el.id) ? ({ ...el, locked: true } as WorldElement) : el,
      );
    }
    if (selectedTargetIds.value.length > 1) {
      selectedTargetIds.value = selectedTargetIds.value.filter((x) => !targetIds.has(x));
    }
  }

  function handleLockElement(id: string) {
    lockTargets([id]);
  }

  function handleUnlockElement(id: string) {
    const grp = groups.value.find((g) => g.id === id);
    if (grp) {
      const descGroupIds = new Set(getDescendantGroupIds(grp.id, groups.value));
      const descLeafIds = new Set(
        getDescendantLeafIds(grp.id, groups.value, new Set(elements.value.map((e) => e.id))),
      );
      groups.value = groups.value.map((g) =>
        descGroupIds.has(g.id) ? { ...g, locked: false, passThrough: false } : g,
      );
      elements.value = elements.value.map((el) =>
        descLeafIds.has(el.id) ? ({ ...el, locked: false, passThrough: false } as WorldElement) : el,
      );
      if (grp.visible) {
        clearHoverLocked();
        selectedTargetIds.value = [id];
      } else if (toolbarHiddenTargetIds.value.has(id)) {
        hoveredLockedId.value = id;
      } else {
        clearHoverLocked();
      }
      return;
    }
    const el = elements.value.find((e) => e.id === id);
    if (!el) return;
    updateElement(id, { locked: false, passThrough: false });
    if (el.visible) {
      clearHoverLocked();
      selectedTargetIds.value = [id];
    } else if (toolbarHiddenTargetIds.value.has(id)) {
      hoveredLockedId.value = id;
    } else {
      clearHoverLocked();
    }
  }

  function updateElement(id: string, patch: Partial<WorldElement>) {
    elements.value = elements.value.map((el) =>
      el.id === id ? ({ ...el, ...patch } as WorldElement) : el,
    );
  }

  function updateGroup(id: string, patch: Partial<ElementGroup>) {
    groups.value = groups.value.map((g) => (g.id === id ? { ...g, ...patch } : g));
  }

  let activeGroupResizeSnapshot: {
    groupId: string;
    baseRect: Rect2D;
    leafCorners: Map<string, [Point2D, Point2D, Point2D, Point2D]>;
  } | null = null;

  function handleResizeStart(id: string) {
    const grp = groups.value.find((g) => g.id === id);
    if (!grp) {
      activeGroupResizeSnapshot = null;
      return;
    }
    const gt = buildGroupTarget(grp);
    if (!gt) {
      activeGroupResizeSnapshot = null;
      return;
    }
    const leafCorners = new Map<string, [Point2D, Point2D, Point2D, Point2D]>();
    for (const m of gt.members) {
      leafCorners.set(m.id, cloneQuad(m.corners));
    }
    activeGroupResizeSnapshot = {
      groupId: id,
      baseRect: quadToBoundingRect(gt.corners, 1),
      leafCorners,
    };
  }

  function handleResizeEnd() {
    activeGroupResizeSnapshot = null;
  }

  function applyGroupRectScale(groupId: string, nextCorners: [Point2D, Point2D, Point2D, Point2D]) {
    if (!activeGroupResizeSnapshot || activeGroupResizeSnapshot.groupId !== groupId) {
      handleResizeStart(groupId);
    }
    const snap = activeGroupResizeSnapshot;
    if (!snap || snap.leafCorners.size === 0) return;

    const oldRect = snap.baseRect;
    const newRect = quadToBoundingRect(nextCorners, 48);
    const oldW = Math.max(1, oldRect.w);
    const oldH = Math.max(1, oldRect.h);
    const mapPt = (p: Point2D): Point2D => ({
      x: newRect.x + ((p.x - oldRect.x) / oldW) * newRect.w,
      y: newRect.y + ((p.y - oldRect.y) / oldH) * newRect.h,
    });

    elements.value = elements.value.map((el) => {
      const base = snap.leafCorners.get(el.id);
      if (!base) return el;
      return {
        ...el,
        corners: [mapPt(base[0]), mapPt(base[1]), mapPt(base[2]), mapPt(base[3])],
      } as WorldElement;
    });
  }

  function updateTarget(id: string, patch: Partial<WorldElement>) {
    const grp = groups.value.find((g) => g.id === id);
    if (grp) {
      if (patch.corners) {
        applyGroupRectScale(id, patch.corners);
      }
      if (typeof patch.label === 'string') {
        updateGroup(id, { label: patch.label });
      }
      return;
    }
    updateElement(id, patch);
  }

  function focusMultiMember(id: string) {
    const targetId = fullCanvasEnabled.value ? resolveTargetId(id) : id;
    if (!selectedTargetIds.value.includes(targetId)) return;
    if (selectedTargetIds.value[selectedTargetIds.value.length - 1] === targetId) return;
    selectedTargetIds.value = [
      ...selectedTargetIds.value.filter((x) => x !== targetId),
      targetId,
    ];
  }

  function renameTarget(id: string, nextLabel: string) {
    const grp = groups.value.find((g) => g.id === id);
    if (grp) {
      updateGroup(id, { label: nextLabel });
      return;
    }
    updateElement(id, { label: nextLabel });
  }

  let activeMoveSnapshot: Map<string, [Point2D, Point2D, Point2D, Point2D]> | null = null;

  function handleMoveStart(leafId: string) {
    const elMap = new Map<string, [Point2D, Point2D, Point2D, Point2D]>();
    const captureTarget = (t: SelectableTarget) => {
      if (t.locked) return;
      if (t.kind === 'group') {
        for (const m of t.members) {
          if (!m.locked) elMap.set(m.id, cloneQuad(m.corners));
        }
      } else {
        elMap.set(t.id, cloneQuad(t.corners));
      }
    };

    if (selectedTargetIds.value.length >= 2 && isElementVisuallySelected(leafId)) {
      for (const target of selectedTargets.value) {
        captureTarget(target);
      }
    } else {
      const targetId = fullCanvasEnabled.value ? resolveTargetId(leafId) : leafId;
      const target = activeLayerTargets.value.find((t) => t.id === targetId);
      if (target) captureTarget(target);
    }

    activeMoveSnapshot = elMap;
  }

  function handleTranslateBy(leafId: string, dxWorld: number, dyWorld: number) {
    if (!activeMoveSnapshot) handleMoveStart(leafId);
    if (!activeMoveSnapshot || activeMoveSnapshot.size === 0) return;

    const snap = activeMoveSnapshot;
    elements.value = elements.value.map((el) => {
      const b = snap.get(el.id);
      if (!b) return el;
      return {
        ...el,
        corners: [
          { x: b[0].x + dxWorld, y: b[0].y + dyWorld },
          { x: b[1].x + dxWorld, y: b[1].y + dyWorld },
          { x: b[2].x + dxWorld, y: b[2].y + dyWorld },
          { x: b[3].x + dxWorld, y: b[3].y + dyWorld },
        ],
      } as WorldElement;
    });
  }

  function handleMoveEnd() {
    activeMoveSnapshot = null;
  }

  function updateElementCorners(id: string, corners: [Point2D, Point2D, Point2D, Point2D]) {
    updateElement(id, { corners });
  }

  function updateElementQuadMode(id: string, nextMode: QuadMode) {
    const el = elements.value.find((e) => e.id === id);
    if (!el) return;
    updateElement(id, convertElementQuadMode(el, nextMode));
  }

  function getGridNaturalSizeMap(): Map<string, { w: number; h: number }> {
    const out = new Map<string, { w: number; h: number }>();
    for (const [id, gb] of gridBoundsMap.value.entries()) {
      if (gb.canvasCssW > 16 && gb.canvasCssH > 16) {
        out.set(id, { w: gb.canvasCssW, h: gb.canvasCssH });
      }
    }
    return out;
  }

  /**
   * Reset one or more selected targets:
   * - Multi-select ("多选视为分别"): each selected target resets independently at its own position.
   * - Group ("组合视为整体"): descendant leaves reset rigidly as one proportional whole inside safe area.
   */
  function resetTargetsSize(ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const safe = safeAreaInsets.value;
    const vp = effectiveViewportTransform.value;
    const gridNatMap = getGridNaturalSizeMap();
    const targetMap = new Map(activeLayerTargets.value.map((t) => [t.id, t]));
    const updatedCorners = new Map<string, [Point2D, Point2D, Point2D, Point2D]>();
    const seen = new Set<string>();

    for (const rawId of ids) {
      const tid = fullCanvasEnabled.value ? resolveTargetId(rawId) : rawId;
      if (seen.has(tid)) continue;
      seen.add(tid);
      const t = targetMap.get(tid);
      if (!t || t.locked) continue;

      if (t.kind === 'group') {
        const mapped = resetGroupTargetCorners(t, gridNatMap, vp, vw, vh, safe);
        for (const [lid, corners] of mapped.entries()) {
          updatedCorners.set(lid, corners);
        }
      } else {
        let natW = 440;
        let natH = 440;
        if (t.kind === 'grid') {
          const ns = gridNatMap.get(t.id);
          if (ns) {
            natW = ns.w;
            natH = ns.h;
          }
        } else {
          natW = t.naturalW;
          natH = t.naturalH;
        }
        updatedCorners.set(
          t.id,
          resetElementSizeCorners(t, natW, natH, vp, vw, vh, safe),
        );
      }
    }

    if (updatedCorners.size === 0) return;
    if (cropDraft.value && updatedCorners.has(cropDraft.value.elementId)) {
      cancelCropDraft();
    }
    elements.value = elements.value.map((el) => {
      const next = updatedCorners.get(el.id);
      return next ? ({ ...el, corners: next } as WorldElement) : el;
    });
  }

  /**
   * Dedicated recovery for Simple Overlay mode (`!fullCanvasEnabled`):
   * unlocks click-through, restores visible grid & dock window (uncollapsed & clamped),
   * and resets grid into the safe work area.
   */
  function resetSimpleOverlayWorkspace() {
    if (fullCanvasEnabled.value) return;
    cancelCropDraft();
    if (gridElements.value.length === 0) {
      addPenpaGrid();
    }
    const targetGrid = simpleOverlayGrid.value ?? gridElements.value[0];
    if (!targetGrid) return;

    lastActiveGridId.value = targetGrid.id;
    clearHoverLocked();
    unmarkToolbarHidden([targetGrid.id]);

    const gridNatMap = getGridNaturalSizeMap();
    const ns = gridNatMap.get(targetGrid.id);
    const nextCorners = resetElementSizeCorners(
      targetGrid,
      ns?.w ?? 440,
      ns?.h ?? 440,
      IDENTITY_VIEWPORT_TRANSFORM,
      window.innerWidth || 1280,
      window.innerHeight || 800,
      safeAreaInsets.value,
    );

    updateElement(targetGrid.id, {
      corners: nextCorners,
      visible: true,
      dockVisible: true,
      locked: false,
      passThrough: false,
    });
    selectedTargetIds.value = [targetGrid.id];
    dockRefs.get(targetGrid.id)?.restoreForWorkspace();
    raiseDock(targetGrid.id, false);
  }

  function bringTargetsFront(ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const { targetIds } = collectTargetSubtree(ids);
    const ordered = [...allLayerTargets.value];
    const rest: SelectableTarget[] = [];
    const moving: SelectableTarget[] = [];
    for (const t of ordered) {
      if (targetIds.has(t.id)) moving.push(t);
      else rest.push(t);
    }
    if (moving.length === 0) return;
    applyLayerTargetOrder([...rest, ...moving]);
  }

  function sendTargetsBack(ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const { targetIds } = collectTargetSubtree(ids);
    const ordered = [...allLayerTargets.value];
    const rest: SelectableTarget[] = [];
    const moving: SelectableTarget[] = [];
    for (const t of ordered) {
      if (targetIds.has(t.id)) moving.push(t);
      else rest.push(t);
    }
    if (moving.length === 0) return;
    applyLayerTargetOrder([...moving, ...rest]);
  }

  function normalizeZIndices() {
    applyLayerTargetOrder([...allLayerTargets.value]);
  }

  function moveElementLayerOrder(id: string, dir: 'up' | 'down') {
    const targetId = resolveTargetId(id);
    const ordered = [...allLayerTargets.value];
    const idx = ordered.findIndex((t) => t.id === targetId);
    if (idx < 0) return;
    const swapIdx = dir === 'up' ? idx + 1 : idx - 1;
    if (swapIdx < 0 || swapIdx >= ordered.length) return;
    const [moved] = ordered.splice(idx, 1);
    ordered.splice(swapIdx, 0, moved);
    applyLayerTargetOrder(ordered);
  }

  function reorderElementLayerOrder(id: string, targetDisplayIndex: number) {
    const targetId = resolveTargetId(id);
    // displayElements lists layers in descending zIndex order (top layer = index 0)
    const desc = [...allLayerTargets.value].reverse();
    const fromIdx = desc.findIndex((t) => t.id === targetId);
    if (fromIdx < 0) return;
    const clampedIdx = Math.max(0, Math.min(desc.length - 1, Math.round(targetDisplayIndex)));
    if (fromIdx === clampedIdx) return;
    const [moved] = desc.splice(fromIdx, 1);
    desc.splice(clampedIdx, 0, moved);
    applyLayerTargetOrder(desc.reverse());
  }

  function toggleTargetsVisible(ids: ReadonlyArray<string>, source: 'toolbar' | 'layers') {
    if (ids.length === 0) return;
    const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
    if (groupIds.size === 0 && leafIds.size === 0) return;

    const targetMap = new Map(allLayerTargets.value.map((t) => [t.id, t]));
    let anyVisible = false;
    for (const tid of targetIds) {
      if (targetMap.get(tid)?.visible) {
        anyVisible = true;
        break;
      }
    }
    const nextVis = !anyVisible;

    if (groupIds.size > 0) {
      groups.value = groups.value.map((g) =>
        groupIds.has(g.id) ? { ...g, visible: nextVis } : g,
      );
    }
    if (leafIds.size > 0) {
      elements.value = elements.value.map((el) =>
        leafIds.has(el.id) ? ({ ...el, visible: nextVis } as WorldElement) : el,
      );
    }

    if (!nextVis) {
      if (
        cropDraft.value &&
        (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
      ) {
        cancelCropDraft();
      }
      selectedTargetIds.value = selectedTargetIds.value.filter(
        (x) => !targetIds.has(x) && !groupIds.has(x) && !leafIds.has(x),
      );
      if (source === 'toolbar') {
        markToolbarHidden(targetIds);
        if (targetIds.size === 1) {
          const [onlyId] = targetIds;
          hoveredLockedId.value = onlyId;
        } else if (hoveredLockedId.value && targetIds.has(hoveredLockedId.value)) {
          clearHoverLocked();
        }
      } else {
        unmarkToolbarHidden(targetIds);
        if (hoveredLockedId.value && targetIds.has(hoveredLockedId.value)) {
          clearHoverLocked();
        }
      }
    } else {
      unmarkToolbarHidden(targetIds);
      if (source === 'toolbar' && targetIds.size === 1) {
        const [onlyId] = targetIds;
        const refreshed = activeLayerTargets.value.find((t) => t.id === onlyId);
        if (refreshed && !refreshed.locked) {
          clearHoverLocked();
          selectedTargetIds.value = [onlyId];
        }
      }
    }
  }

  function toggleElementLock(id: string) {
    const grp = groups.value.find((g) => g.id === id);
    if (grp) {
      if (grp.locked) handleUnlockElement(id);
      else handleLockElement(id);
      return;
    }
    const el = elements.value.find((e) => e.id === id);
    if (!el) return;
    if (el.locked) {
      handleUnlockElement(id);
    } else {
      handleLockElement(id);
    }
  }

  function toggleElementPassThrough(id: string) {
    const grp = groups.value.find((g) => g.id === id);
    if (grp) {
      if (!grp.locked || !grp.visible) return;
      const nextPt = !grp.passThrough;
      const descGroupIds = new Set(getDescendantGroupIds(grp.id, groups.value));
      const descLeafIds = new Set(
        getDescendantLeafIds(grp.id, groups.value, new Set(elements.value.map((e) => e.id))),
      );
      groups.value = groups.value.map((g) =>
        descGroupIds.has(g.id) ? { ...g, passThrough: nextPt } : g,
      );
      elements.value = elements.value.map((el) =>
        descLeafIds.has(el.id) ? ({ ...el, passThrough: nextPt } as WorldElement) : el,
      );
      return;
    }
    const el = elements.value.find((e) => e.id === id);
    if (!el || !el.locked || !el.visible) return;
    updateElement(id, { passThrough: !el.passThrough });
  }

  function toggleTargetsDock(ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const { leafIds } = collectTargetSubtree(ids);
    const grids = elements.value.filter(
      (e): e is GridElement => e.kind === 'grid' && leafIds.has(e.id),
    );
    if (grids.length === 0) return;
    const nextDock = !grids.some((g) => g.dockVisible);
    const gridIdSet = new Set(grids.map((g) => g.id));
    elements.value = elements.value.map((el) =>
      gridIdSet.has(el.id) ? ({ ...el, dockVisible: nextDock } as WorldElement) : el,
    );
  }

  function toggleGridDock(id: string) {
    toggleTargetsDock([id]);
  }

  function disposeGridResources(gridId: string) {
    gridBridges.value.get(gridId)?.suppressDraftSave?.();
    overlayRefs.delete(gridId);
    dockRefs.delete(gridId);
    if (gridBridges.value.has(gridId)) {
      const next = new Map(gridBridges.value);
      next.delete(gridId);
      gridBridges.value = next;
    }
    if (gridBoundsMap.value.has(gridId)) {
      const next = new Map(gridBoundsMap.value);
      next.delete(gridId);
      gridBoundsMap.value = next;
    }
    if (gridOuterQuads.value.has(gridId)) {
      const next = new Map(gridOuterQuads.value);
      next.delete(gridId);
      gridOuterQuads.value = next;
    }
    if (dockRects.value.has(gridId)) {
      const next = new Map(dockRects.value);
      next.delete(gridId);
      dockRects.value = next;
    }
    dockZOrder.value = dockZOrder.value.filter((id) => id !== gridId);
    if (focusedDockId.value === gridId) {
      focusedDockId.value = null;
    }
    if (gridDockStates.value[gridId]) {
      const nextDocks = { ...gridDockStates.value };
      delete nextDocks[gridId];
      gridDockStates.value = nextDocks;
    }
    deletePenpaDraftStorage(gridId);
  }

  function disposeElementResources(el: WorldElement) {
    if (el.kind === 'grid') {
      disposeGridResources(el.id);
    } else if (el.kind === 'image') {
      if (el.src.startsWith('blob:')) URL.revokeObjectURL(el.src);
      void deleteCanvasImageBlob(el.id);
    } else if (el.kind === 'screen') {
      const stream = screenStreams.value.get(el.streamId);
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
        const nextStreams = new Map(screenStreams.value);
        nextStreams.delete(el.streamId);
        screenStreams.value = nextStreams;
      }
    }
  }

  function removeTargets(ids: ReadonlyArray<string>) {
    if (!fullCanvasEnabled.value || ids.length === 0) return;
    const { targetIds, groupIds, leafIds } = collectTargetSubtree(ids);
    if (groupIds.size === 0 && leafIds.size === 0) return;

    if (
      cropDraft.value &&
      (groupIds.has(cropDraft.value.elementId) || leafIds.has(cropDraft.value.elementId))
    ) {
      cancelCropDraft();
    }
    for (const el of elements.value) {
      if (leafIds.has(el.id)) {
        disposeElementResources(el);
      }
    }
    if (groupIds.size > 0) {
      groups.value = groups.value.filter((g) => !groupIds.has(g.id));
    }
    if (leafIds.size > 0) {
      elements.value = elements.value.filter((e) => !leafIds.has(e.id));
    }
    pruneInvalidGroups();
    unmarkToolbarHidden([...targetIds, ...groupIds, ...leafIds]);
    if (
      hoveredLockedId.value &&
      (targetIds.has(hoveredLockedId.value) ||
        groupIds.has(hoveredLockedId.value) ||
        leafIds.has(hoveredLockedId.value))
    ) {
      clearHoverLocked();
    }
    selectedTargetIds.value = selectedTargetIds.value.filter(
      (x) => !targetIds.has(x) && !groupIds.has(x) && !leafIds.has(x),
    );
    if (!gridElements.value.some((g) => g.id === lastActiveGridId.value)) {
      lastActiveGridId.value = gridElements.value[0]?.id ?? PRIMARY_GRID_ID;
    }
  }

  function removeElement(id: string) {
    removeTargets([id]);
  }

  function addPenpaGrid(opts?: { cloneFromId?: string; initialPenpaParam?: string }) {
    const id = generateCanvasItemId('grid');
    const sourceGrid = opts?.cloneFromId
      ? gridElements.value.find((g) => g.id === opts.cloneFromId)
      : undefined;

    if (opts?.initialPenpaParam && opts.initialPenpaParam.includes('p=')) {
      if (!safeLocalStorageSet(getPenpaDraftStorageKey(id), opts.initialPenpaParam)) {
        options.onQuotaExceeded();
      }
    }

    const vp = effectiveViewportTransform.value;
    const shiftWorld = 36 / Math.max(0.1, vp.zoom || 1);
    const corners: [Point2D, Point2D, Point2D, Point2D] = sourceGrid
      ? [
          { x: sourceGrid.corners[0].x + shiftWorld, y: sourceGrid.corners[0].y + shiftWorld },
          { x: sourceGrid.corners[1].x + shiftWorld, y: sourceGrid.corners[1].y + shiftWorld },
          { x: sourceGrid.corners[2].x + shiftWorld, y: sourceGrid.corners[2].y + shiftWorld },
          { x: sourceGrid.corners[3].x + shiftWorld, y: sourceGrid.corners[3].y + shiftWorld },
        ]
      : makeDefaultCorners(vp, gridElements.value.length);

    if (sourceGrid && gridDockStates.value[sourceGrid.id]) {
      const srcDock = gridDockStates.value[sourceGrid.id];
      const vw = Math.max(1, window.innerWidth || 1280);
      const vh = Math.max(1, window.innerHeight || 800);
      gridDockStates.value = {
        ...gridDockStates.value,
        [id]: {
          ...srcDock,
          xRatio: Math.min(0.82, srcDock.xRatio + 28 / vw),
          yRatio: Math.min(0.82, srcDock.yRatio + 28 / vh),
          collapsed: false,
        },
      };
    }

    const newGrid: GridElement = {
      id,
      kind: 'grid',
      worldId: ROOT_WORLD_ID,
      label: sourceGrid ? sourceGrid.label : '',
      corners,
      quadMode: sourceGrid ? sourceGrid.quadMode : 'rect',
      crop: sourceGrid ? { ...sourceGrid.crop } : createDefaultCrop(),
      blendMode: resolveValidBlendMode(sourceGrid?.blendMode ?? primaryGrid.value?.blendMode),
      opacity: sourceGrid ? sourceGrid.opacity : 1.0,
      enhanceOpacity: sourceGrid ? sourceGrid.enhanceOpacity : false,
      dockVisible: true,
      visible: true,
      locked: false,
      passThrough: false,
      zIndex: nextZIndex(),
    };

    elements.value = [...elements.value, newGrid];
    raiseDock(id, false);
    selectElement(id);
  }

  watch(
    fullCanvasEnabled,
    (enabled) => {
      if (!enabled) {
        options.onCloseLayersDrawerInSimpleOverlay();
        if (gridElements.value.length === 0) {
          addPenpaGrid();
        }
        const active = simpleOverlayGrid.value;
        if (active) {
          lastActiveGridId.value = active.id;
          if (!active.visible) {
            updateElement(active.id, { visible: true });
            unmarkToolbarHidden([active.id]);
          }
          if (cropDraft.value && cropDraft.value.elementId !== active.id) {
            cancelCropDraft();
          }
          const filtered = selectedTargetIds.value.filter((id) => id === active.id);
          if (filtered.length !== selectedTargetIds.value.length) {
            selectedTargetIds.value = filtered;
          }
          if (hoveredLockedId.value && hoveredLockedId.value !== active.id) {
            clearHoverLocked();
          }
          if (focusedDockId.value && focusedDockId.value !== active.id) {
            focusedDockId.value = null;
          }
        }
      }
    },
    { immediate: true },
  );

  function restorePersistedGroups() {
    const savedGroups = savedState.elementGroups;
    if (!Array.isArray(savedGroups) || savedGroups.length === 0) return;

    const elById = new Map(elements.value.map((e) => [e.id, e]));
    const rawById = new Map<string, (typeof savedGroups)[number]>();
    for (const rawG of savedGroups) {
      if (rawG && typeof rawG.id === 'string' && Array.isArray(rawG.memberIds)) {
        rawById.set(rawG.id, rawG);
      }
    }

    const usedChildren = new Set<string>();
    const restoredMap = new Map<string, ElementGroup>();
    const visiting = new Set<string>();

    const restoreGroupRec = (gid: string): ElementGroup | null => {
      if (restoredMap.has(gid)) return restoredMap.get(gid)!;
      if (visiting.has(gid)) return null;
      const rawG = rawById.get(gid);
      if (!rawG) return null;
      visiting.add(gid);

      const memberIds: string[] = [];
      for (const mid of rawG.memberIds) {
        if (typeof mid !== 'string' || mid === gid || usedChildren.has(mid)) continue;
        if (elById.has(mid)) {
          memberIds.push(mid);
        } else if (rawById.has(mid)) {
          const childGrp = restoreGroupRec(mid);
          if (childGrp) memberIds.push(mid);
        }
      }
      visiting.delete(gid);
      if (memberIds.length < 2) return null;
      memberIds.forEach((mid) => usedChildren.add(mid));

      const grp: ElementGroup = {
        id: rawG.id,
        label: typeof rawG.label === 'string' ? rawG.label : '',
        memberIds,
        visible: rawG.visible !== false,
        locked: !!rawG.locked,
        passThrough: !!rawG.passThrough,
      };
      restoredMap.set(gid, grp);
      return grp;
    };

    for (const rawG of savedGroups) {
      if (rawG && typeof rawG.id === 'string') {
        restoreGroupRec(rawG.id);
      }
    }

    const restoredGroups = Array.from(restoredMap.values());
    if (restoredGroups.length > 0) {
      const childIds = new Set<string>();
      for (const grp of restoredGroups) {
        for (const mid of grp.memberIds) childIds.add(mid);
      }
      const elementIdSet = new Set(elById.keys());
      const leafOverride = new Map<string, { visible: boolean; locked: boolean; passThrough: boolean }>();
      const groupOverride = new Map<string, { visible: boolean; locked: boolean; passThrough: boolean }>();
      for (const grp of restoredGroups) {
        if (childIds.has(grp.id)) continue;
        const st = { visible: grp.visible, locked: grp.locked, passThrough: grp.passThrough };
        for (const gid of getDescendantGroupIds(grp.id, restoredGroups)) groupOverride.set(gid, st);
        for (const lid of getDescendantLeafIds(grp.id, restoredGroups, elementIdSet)) {
          leafOverride.set(lid, st);
        }
      }
      groups.value = restoredGroups.map((g) => {
        const st = groupOverride.get(g.id);
        return st ? { ...g, ...st } : g;
      });
      elements.value = elements.value.map((el) => {
        const st = leafOverride.get(el.id);
        return st ? ({ ...el, ...st } as WorldElement) : el;
      });
    }
  }

  async function hydratePersistedImages() {
    const metas = savedState.canvasItems;
    if (!Array.isArray(metas) || metas.length === 0) {
      restorePersistedGroups();
      itemsHydrated.value = true;
      groupsHydrated.value = true;
      void pruneCanvasImageBlobs(new Set());
      return;
    }

    const restored: ImageElement[] = [];
    const keepIds = new Set<string>();
    let dbReadFailed = false;
    for (const meta of metas) {
      if (!meta || meta.kind !== 'image' || typeof meta.id !== 'string') continue;
      let blob: Blob | null = null;
      try {
        blob = await loadCanvasImageBlob(meta.id);
      } catch {
        dbReadFailed = true;
        continue;
      }
      if (!blob) continue;
      keepIds.add(meta.id);
      const src = URL.createObjectURL(blob);
      const fallbackRect = {
        x: typeof meta.x === 'number' && Number.isFinite(meta.x) ? meta.x : 120,
        y: typeof meta.y === 'number' && Number.isFinite(meta.y) ? meta.y : 120,
        w: typeof meta.w === 'number' && Number.isFinite(meta.w) ? meta.w : 480,
        h: typeof meta.h === 'number' && Number.isFinite(meta.h) ? meta.h : 360,
      };
      const corners = sanitizeQuad(meta.corners, fallbackRect) ?? rectToQuad(fallbackRect);
      restored.push({
        id: meta.id,
        kind: 'image',
        worldId: meta.worldId || ROOT_WORLD_ID,
        label: typeof meta.label === 'string' ? meta.label : '',
        corners,
        quadMode: meta.quadMode === 'free' ? 'free' : 'rect',
        naturalW: typeof meta.naturalW === 'number' && meta.naturalW > 0 ? meta.naturalW : 480,
        naturalH: typeof meta.naturalH === 'number' && meta.naturalH > 0 ? meta.naturalH : 360,
        crop: sanitizeCrop(meta.crop),
        zIndex: typeof meta.zIndex === 'number' && Number.isFinite(meta.zIndex) ? meta.zIndex : restored.length + 1,
        visible: meta.visible !== false,
        locked: !!meta.locked,
        passThrough: !!meta.passThrough,
        src,
      });
    }

    if (restored.length > 0) {
      elements.value = [...elements.value, ...restored];
    }
    restorePersistedGroups();
    normalizeZIndices();
    if (dbReadFailed) {
      options.onImageLoadFailed();
      return;
    }
    itemsHydrated.value = true;
    groupsHydrated.value = true;
    void pruneCanvasImageBlobs(
      new Set([
        ...keepIds,
        ...elements.value.filter((e): e is ImageElement => e.kind === 'image').map((e) => e.id),
      ]),
    );
  }

  function pointInPaddedRect(
    x: number,
    y: number,
    r: { x: number; y: number; w: number; h: number },
    pad: number,
  ): boolean {
    return (
      r.w > 0 &&
      r.h > 0 &&
      x >= r.x - pad &&
      x <= r.x + r.w + pad &&
      y >= r.y - pad &&
      y <= r.y + r.h + pad
    );
  }

  function evaluateLockedHoverAt(x: number, y: number) {
    if (options.isAnyOverlayModalOpen.value) {
      clearHoverLocked();
      return;
    }

    const cur = hoveredToolbarTarget.value;
    if (cur) {
      const usePrimaryTb = singleSelectedTarget.value?.id === cur.id;
      const tbRect = usePrimaryTb ? options.toolbarRect.value : options.hoverToolbarRect.value;
      if (pointInPaddedRect(x, y, tbRect, 6)) {
        return;
      }
      if (tbRect.w > 0 && tbRect.h > 0 && !options.isBlockingUiAt(x, y)) {
        const vp = worldQuadToViewport(cur.corners, effectiveViewportTransform.value);
        const elMinX = Math.min(vp[0].x, vp[1].x, vp[2].x, vp[3].x);
        const elMaxX = Math.max(vp[0].x, vp[1].x, vp[2].x, vp[3].x);
        const elMinY = Math.min(vp[0].y, vp[1].y, vp[2].y, vp[3].y);
        const elMaxY = Math.max(vp[0].y, vp[1].y, vp[2].y, vp[3].y);
        const tbAbove = tbRect.y + tbRect.h <= elMinY + 6;
        const tbBelow = tbRect.y >= elMaxY - 6;
        if (tbAbove && y >= tbRect.y + tbRect.h - 4 && y <= elMinY + 4) {
          const span = Math.max(1, elMinY - (tbRect.y + tbRect.h));
          const t = Math.max(0, Math.min(1, (elMinY - y) / span));
          const baseL = Math.max(elMinX, tbRect.x - 44);
          const baseR = Math.min(elMaxX, tbRect.x + tbRect.w + 44);
          const corrL = baseL + (tbRect.x - 6 - baseL) * t;
          const corrR = baseR + (tbRect.x + tbRect.w + 6 - baseR) * t;
          if (x >= corrL && x <= corrR) return;
        } else if (tbBelow && y >= elMaxY - 4 && y <= tbRect.y + 4) {
          const span = Math.max(1, tbRect.y - elMaxY);
          const t = Math.max(0, Math.min(1, (y - elMaxY) / span));
          const baseL = Math.max(elMinX, tbRect.x - 44);
          const baseR = Math.min(elMaxX, tbRect.x + tbRect.w + 44);
          const corrL = baseL + (tbRect.x - 6 - baseL) * t;
          const corrR = baseR + (tbRect.x + tbRect.w + 6 - baseR) * t;
          if (x >= corrL && x <= corrR) return;
        }
      }
    }

    if (options.isBlockingUiAt(x, y)) {
      scheduleHoverHide();
      return;
    }

    const modeElements = fullCanvasEnabled.value
      ? elements.value
      : simpleOverlayGrid.value
        ? [simpleOverlayGrid.value]
        : [];
    const hoverCandidates = modeElements.filter((el) => {
      if (el.visible) return true;
      const tid = fullCanvasEnabled.value ? resolveTargetId(el.id) : el.id;
      return toolbarHiddenTargetIds.value.has(tid);
    });
    const desc = [...hoverCandidates].sort((a, b) => b.zIndex - a.zIndex);
    let hitHoverable: WorldElement | null = null;
    for (const el of desc) {
      const vpQuad =
        el.visible && el.kind === 'grid' && el.locked && !isItemCropped(el.crop)
          ? (gridOuterQuads.value.get(el.id) ??
            worldQuadToViewport(el.corners, effectiveViewportTransform.value))
          : worldQuadToViewport(el.corners, effectiveViewportTransform.value);
      if (!isPointInQuad({ x, y }, vpQuad)) continue;

      if (!el.visible || isElementPassThrough(el)) {
        hitHoverable = el;
        break;
      }
      if (el.locked) {
        hitHoverable = el;
      }
      break;
    }

    if (hitHoverable) {
      cancelHoverHideTimer();
      hoveredLockedId.value = fullCanvasEnabled.value
        ? resolveTargetId(hitHoverable.id)
        : hitHoverable.id;
    } else {
      scheduleHoverHide();
    }
  }

  function onWindowPointerMoveForHover(e: PointerEvent) {
    if (e.pointerType === 'touch') return;
    evaluateLockedHoverAt(e.clientX, e.clientY);
  }

  function onWindowPointerLeave() {
    scheduleHoverHide();
  }

  function handleWindowFocusLostScene() {
    focusedDockId.value = null;
    cancelCropDraft();
    if (selectedTargetIds.value.length > 0) {
      selectElement(null);
    }
    clearHoverLocked();
  }

  function applyAndroidClickThroughCallback(enabled: boolean) {
    const gridIdSet = new Set(gridElements.value.map((g) => g.id));
    elements.value = elements.value.map((el) =>
      gridIdSet.has(el.id)
        ? ({ ...el, locked: true, passThrough: enabled } as WorldElement)
        : el,
    );
    const elIdSet = new Set(elements.value.map((e) => e.id));
    groups.value = groups.value.map((g) => {
      const leaves = getDescendantLeafIds(g.id, groups.value, elIdSet);
      return leaves.some((lid) => gridIdSet.has(lid))
        ? { ...g, locked: true, passThrough: enabled }
        : g;
    });
  }

  function cloneGridFromIframe(sourceGridId: string, penpaParam: string) {
    if (!fullCanvasEnabled.value) {
      options.onOpenSettingsOverlayFullCanvas();
      return;
    }
    addPenpaGrid({ cloneFromId: sourceGridId, initialPenpaParam: penpaParam });
  }

  function notifyIframeInteract(gridId?: string) {
    const targetGridId =
      gridId && gridElements.value.some((g) => g.id === gridId)
        ? gridId
        : (gridElements.value[0]?.id ?? PRIMARY_GRID_ID);
    raiseDock(targetGridId, true);
    if (selectedTargetIds.value.length > 0 || cropDraft.value) {
      selectElement(null);
    }
  }

  return {
    elements,
    groups,
    screenStreams,
    gridDockStates,
    dockZOrder,
    focusedDockId,
    lastActiveGridId,
    itemsHydrated,
    groupsHydrated,
    overlayRefs,
    dockRefs,
    gridBridges,
    gridBoundsMap,
    gridOuterQuads,
    dockRects,
    gridElements,
    primaryGrid,
    simpleOverlayGrid,
    isDockEffectivelyVisible,
    visibleElementsStable,
    sortedVisibleElements,
    allLayerTargets,
    activeLayerTargets,
    selectedTargetIds,
    selectedTargets,
    singleSelectedTarget,
    selectedElement,
    selectedElementId,
    hoveredLockedId,
    hoveredToolbarTarget,
    toolbarHiddenTargetIds,
    cropDraft,
    visibleDockCount,
    selectedGridIdSet,
    visibleGridCount,
    linkedHighlightGridQuad,
    activeBridge,
    applyInitialGridViewportLayoutIfNeeded,
    getDockZIndex,
    raiseDock,
    handleDockStateChange,
    getGroupForElement,
    resolveTargetId,
    isElementVisuallySelected,
    setOverlayRef,
    setDockRef,
    setGridBridge,
    setGridBounds,
    setGridOuterQuad,
    setDockRect,
    onGridDrawInteract,
    nextZIndex,
    clearHoverLocked,
    cancelHoverHideTimer,
    selectElement,
    startCropMode,
    updateCropDraft,
    commitCropDraft,
    cancelCropDraft,
    groupSelectedTargets,
    ungroupTarget,
    lockTargets,
    handleLockElement,
    handleUnlockElement,
    updateElement,
    handleResizeStart,
    handleResizeEnd,
    updateTarget,
    focusMultiMember,
    renameTarget,
    handleMoveStart,
    handleTranslateBy,
    handleMoveEnd,
    updateElementCorners,
    updateElementQuadMode,
    resetTargetsSize,
    resetSimpleOverlayWorkspace,
    bringTargetsFront,
    sendTargetsBack,
    moveElementLayerOrder,
    reorderElementLayerOrder,
    toggleTargetsVisible,
    toggleElementLock,
    toggleElementPassThrough,
    toggleTargetsDock,
    toggleGridDock,
    removeTargets,
    removeElement,
    addPenpaGrid,
    hydratePersistedImages,
    evaluateLockedHoverAt,
    onWindowPointerMoveForHover,
    onWindowPointerLeave,
    handleWindowFocusLostScene,
    applyAndroidClickThroughCallback,
    cloneGridFromIframe,
    notifyIframeInteract,
  };
}
