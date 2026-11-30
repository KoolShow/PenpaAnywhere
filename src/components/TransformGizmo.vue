<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  applyHomography,
  rectToQuad,
  type Point2D,
  type Rect2D,
} from '../core/homography';
import {
  applyRectCropDrag,
  canDeleteSingleTarget,
  cloneQuad,
  createDefaultCrop,
  getCroppedSubRect,
  inspectTargetSet,
  isItemCropped,
  type CropDraft,
  type MediaCrop,
  type QuadMode,
  type ResizeHandle,
  type SelectableTarget,
  type WorldElement,
} from '../core/canvasItems';
import {
  applyMultiTouchFreeDrag,
  applyMultiTouchRectDrag,
  applySingleFreeDrag,
  applySingleRectDrag,
  computeHomography,
  CORNER_HANDLES,
  EDGE_HANDLES,
  EDGE_NAMES,
  nudgeCropHandle,
  nudgeQuadCorner,
  nudgeQuadEdge,
  translateQuad,
  UNBOUNDED_WORLD_BOUNDS,
  type ActiveQuadDrag,
} from '../core/transformGeometry';
import type { GridBoundsNormalized } from '../core/penpaBridge';
import type { ButtonDisplayMode, ElementToolbarItemId } from '../core/storage';
import {
  viewportToWorld,
  worldQuadToViewport,
  type WorldViewportTransform,
} from '../core/world';
import { safeAreaInsets } from '../core/safeArea';
import { formatMessage, messages } from '../core/i18n';
import ElementToolbar, { type ElementToolbarState } from './ElementToolbar.vue';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';

interface ActiveCropDrag {
  pointerId: number;
  elementId: string;
  handle: ResizeHandle;
  startClient: { x: number; y: number };
  fullRect: Rect2D;
  baseCrop: MediaCrop;
}

const props = defineProps<{
  selectedTargets: SelectableTarget[];
  hoveredTarget: SelectableTarget | null;
  linkedHighlightQuad?: [Point2D, Point2D, Point2D, Point2D] | null;
  viewportTransform: WorldViewportTransform;
  showLayerOrderActions: boolean;
  allowDelete: boolean;
  buttonDisplayMode: ButtonDisplayMode;
  elementToolbarOrder?: ElementToolbarItemId[];
  elementToolbarCollapsedItems?: ElementToolbarItemId[];
  cropDraft: CropDraft | null;
  gridBounds?: GridBoundsNormalized;
  showSelectionToolbar?: boolean;
  canAttachWindow?: boolean;
  attachedTargets?: Record<string, string>;
}>();

const emit = defineEmits<{
  (e: 'resize-start', id: string): void;
  (e: 'resize-end'): void;
  (e: 'update-element', id: string, patch: Partial<WorldElement>): void;
  (e: 'update-quad-mode', id: string, mode: QuadMode): void;
  (e: 'reset-size', ids: string[]): void;
  (e: 'start-crop', id: string): void;
  (e: 'update-crop-draft', draft: CropDraft): void;
  (e: 'commit-crop'): void;
  (e: 'cancel-crop'): void;
  (e: 'group-selected'): void;
  (e: 'ungroup-target', id: string): void;
  (e: 'toggle-visible', ids: string[]): void;
  (e: 'toggle-passthrough', id: string): void;
  (e: 'toggle-dock', ids: string[]): void;
  (e: 'toggle-attach', ids: string[]): void;
  (e: 'bring-front', ids: string[]): void;
  (e: 'send-back', ids: string[]): void;
  (e: 'remove-element', ids: string[]): void;
  (e: 'unlock-element', id: string): void;
  (e: 'lock-element', ids: string[]): void;
  (e: 'toolbar-bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
  (e: 'hover-toolbar-bounds-change', rect: { x: number; y: number; w: number; h: number }): void;
}>();

const toolbarEl = ref<HTMLDivElement | null>(null);
const hoverToolbarEl = ref<HTMLDivElement | null>(null);
const toolbarSize = ref({ w: 0, h: 0 });
const hoverToolbarSize = ref({ w: 0, h: 0 });
const viewportSize = ref({ w: window.innerWidth || 1280, h: window.innerHeight || 800 });
const hoveredHandle = ref<string | null>(null);

const activeQuadDrags = new Map<number, ActiveQuadDrag>();
let activeCropDrag: ActiveCropDrag | null = null;
const activeHandleKeys = ref<Set<string>>(new Set());
let dragBaselineCorners: [Point2D, Point2D, Point2D, Point2D] | null = null;
let shiftPressed = false;
let altPressed = false;

const isMultiSelect = computed(() => props.selectedTargets.length >= 2);
const selectedTargetIds = computed(() => props.selectedTargets.map((t) => t.id));
const selectedSetCaps = computed(() => inspectTargetSet(props.selectedTargets, props.allowDelete));
const anySelectedTargetAttached = computed(() =>
  selectedTargetIds.value.some((id) => Boolean(props.attachedTargets?.[id])),
);

function attachTooltipForIds(ids: string[]): string {
  for (const id of ids) {
    const title = props.attachedTargets?.[id];
    if (title) return formatMessage(messages.value.stage.attachedTitle, { title });
  }
  return messages.value.stage.attachTitle;
}
const linkedHighlightPointsSvg = computed(() => {
  if (!props.linkedHighlightQuad) return '';
  const vp = worldQuadToViewport(props.linkedHighlightQuad, props.viewportTransform);
  return vp.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
});
const singleTarget = computed<SelectableTarget | null>(() =>
  props.selectedTargets.length === 1 ? props.selectedTargets[0] : null,
);
const singleElement = computed<WorldElement | null>(() =>
  singleTarget.value && singleTarget.value.kind !== 'group' ? singleTarget.value : null,
);
const isGroupTarget = computed(() => singleTarget.value?.kind === 'group');
const isLocked = computed(() => !!singleTarget.value?.locked);
const activeCropDraft = computed<CropDraft | null>(() =>
  singleElement.value &&
  !isLocked.value &&
  props.cropDraft &&
  props.cropDraft.elementId === singleElement.value.id
    ? props.cropDraft
    : null,
);
const isCropping = computed(() => !!activeCropDraft.value);
const isFreeQuad = computed(
  () => !!singleElement.value && singleElement.value.quadMode === 'free' && !isCropping.value,
);

function targetHasGrid(t: SelectableTarget | null): boolean {
  if (!t) return false;
  return t.kind === 'grid' || (t.kind === 'group' && t.hasGrid);
}

function targetDockVisible(t: SelectableTarget | null): boolean {
  if (!t) return false;
  return (t.kind === 'grid' || t.kind === 'group') && t.dockVisible;
}

const displayWorldCorners = computed<[Point2D, Point2D, Point2D, Point2D] | null>(() => {
  const t = singleTarget.value;
  if (!t) return null;
  if (activeCropDraft.value) {
    return rectToQuad(activeCropDraft.value.croppedRect);
  }
  return t.corners;
});

const viewportCorners = computed<[Point2D, Point2D, Point2D, Point2D] | null>(() => {
  if (!displayWorldCorners.value) return null;
  return worldQuadToViewport(displayWorldCorners.value, props.viewportTransform);
});

const multiSelectPolys = computed(() => {
  if (!isMultiSelect.value) return [];
  return props.selectedTargets.map((t) => {
    const vp = worldQuadToViewport(t.corners, props.viewportTransform);
    return {
      id: t.id,
      locked: t.locked,
      points: vp.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '),
    };
  });
});

const multiSelectViewportQuad = computed<[Point2D, Point2D, Point2D, Point2D] | null>(() => {
  if (!isMultiSelect.value) return null;
  // Anchor multi-select floating toolbar beside the LAST clicked target rather than the combined center
  const lastTarget = props.selectedTargets[props.selectedTargets.length - 1];
  if (!lastTarget) return null;
  return worldQuadToViewport(lastTarget.corners, props.viewportTransform);
});

const quadPointsSvg = computed(() => {
  const c = viewportCorners.value;
  if (!c) return '';
  return c.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
});

const quadCenter = computed<Point2D | null>(() => {
  const c = viewportCorners.value;
  if (!c) return null;
  const unitH = computeHomography(
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    c,
  );
  if (unitH) {
    const pt = applyHomography(unitH, 0.5, 0.5);
    if (pt) return pt;
  }
  return {
    x: (c[0].x + c[1].x + c[2].x + c[3].x) * 0.25,
    y: (c[0].y + c[1].y + c[2].y + c[3].y) * 0.25,
  };
});

function unitVec(ax: number, ay: number, bx: number, by: number): { ux: number; uy: number; len: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return { ux: 1, uy: 0, len: 0 };
  return { ux: dx / len, uy: dy / len, len };
}

const cornerBrackets = computed(() => {
  const c = viewportCorners.value;
  if (!c) return [];
  return c.map((pt, idx) => {
    const prev = c[(idx + 3) % 4];
    const next = c[(idx + 1) % 4];
    const vPrev = unitVec(pt.x, pt.y, prev.x, prev.y);
    const vNext = unitVec(pt.x, pt.y, next.x, next.y);
    const arm = Math.max(10, Math.min(24, vPrev.len * 0.24, vNext.len * 0.24));
    const p1x = pt.x + vPrev.ux * arm;
    const p1y = pt.y + vPrev.uy * arm;
    const p2x = pt.x + vNext.ux * arm;
    const p2y = pt.y + vNext.uy * arm;
    const d = `M ${p1x.toFixed(1)} ${p1y.toFixed(1)} L ${pt.x.toFixed(1)} ${pt.y.toFixed(1)} L ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
    const cursorClass = isFreeQuad.value
      ? 'cur-grab'
      : idx === 0 || idx === 2
        ? 'cur-nwse'
        : 'cur-nesw';
    return { idx, x: pt.x, y: pt.y, d, cursorClass };
  });
});

const edgeBars = computed(() => {
  const c = viewportCorners.value;
  if (!c) return [];
  return EDGE_NAMES.map((edge, idx) => {
    const a = c[idx];
    const b = c[(idx + 1) % 4];
    const { ux, uy, len } = unitVec(a.x, a.y, b.x, b.y);
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    const halfBar = Math.max(8, Math.min(20, len * 0.18));
    const cursorClass = isFreeQuad.value
      ? 'cur-grab'
      : idx === 0 || idx === 2
        ? 'cur-ns'
        : 'cur-ew';
    return {
      idx,
      edge,
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      bx1: mx - ux * halfBar,
      by1: my - uy * halfBar,
      bx2: mx + ux * halfBar,
      by2: my + uy * halfBar,
      cursorClass,
    };
  });
});

function computeFloatingToolbarPos(
  c: [Point2D, Point2D, Point2D, Point2D],
  elRef: HTMLDivElement | null,
  reactiveSize: { w: number; h: number },
  fallbackW = 260,
): { left: string; top: string } {
  const minX = Math.min(c[0].x, c[1].x, c[2].x, c[3].x);
  const maxX = Math.max(c[0].x, c[1].x, c[2].x, c[3].x);
  const minY = Math.min(c[0].y, c[1].y, c[2].y, c[3].y);
  const maxY = Math.max(c[0].y, c[1].y, c[2].y, c[3].y);
  const safe = safeAreaInsets.value;
  const vw = viewportSize.value.w;
  const vh = viewportSize.value.h;
  const cx = (minX + maxX) * 0.5;
  const tbRect = elRef?.getBoundingClientRect();
  const measuredW = reactiveSize.w > 1 ? reactiveSize.w : tbRect && tbRect.width > 1 ? tbRect.width : 0;
  const measuredH = reactiveSize.h > 1 ? reactiveSize.h : tbRect && tbRect.height > 1 ? tbRect.height : 0;
  const maxAvailW = Math.max(120, vw - safe.left - safe.right - 16);
  const tbW = Math.min(measuredW > 1 ? measuredW : fallbackW, maxAvailW);
  const tbH = measuredH > 1 ? measuredH : 36;
  const halfW = tbW * 0.5;
  const minLeft = safe.left + halfW + 8;
  const maxLeft = Math.max(minLeft, vw - safe.right - halfW - 8);
  const left = Math.max(minLeft, Math.min(maxLeft, cx));

  const minTop = safe.top + 8;
  const topClearance = Math.min(Math.max(minTop, vh - safe.bottom - tbH - 8), safe.top + 54);
  const maxTop = Math.max(minTop, vh - safe.bottom - tbH - 8);
  const preferTop = minY - tbH - 10;
  const belowTop = maxY + 12;
  let top: number;
  if (preferTop >= safe.top + 54 && preferTop <= maxTop) {
    top = preferTop;
  } else if (belowTop >= minTop && belowTop <= maxTop) {
    top = belowTop;
  } else if (preferTop < topClearance && belowTop > maxTop) {
    top = maxTop;
  } else {
    top = Math.max(minTop, Math.min(maxTop, preferTop));
  }
  return {
    left: `${left}px`,
    top: `${top}px`,
  };
}

const floatingToolbarStyle = computed(() => {
  const c = isMultiSelect.value ? multiSelectViewportQuad.value : viewportCorners.value;
  if (!c) return null;
  return computeFloatingToolbarPos(c, toolbarEl.value, toolbarSize.value, isMultiSelect.value ? 120 : 320);
});

const distinctHoveredTarget = computed<SelectableTarget | null>(() => {
  const h = props.hoveredTarget;
  if (!h) return null;
  if (h.visible && !h.locked) return null;
  if (singleTarget.value && singleTarget.value.id === h.id && floatingToolbarStyle.value) return null;
  return h;
});

const hoverToolbarStyle = computed(() => {
  const h = distinctHoveredTarget.value;
  if (!h) return null;
  const vp = worldQuadToViewport(h.corners, props.viewportTransform);
  return computeFloatingToolbarPos(vp, hoverToolbarEl.value, hoverToolbarSize.value, 180);
});

function reportToolbarBounds() {
  if (props.selectedTargets.length === 0 || !toolbarEl.value) {
    if (toolbarSize.value.w !== 0 || toolbarSize.value.h !== 0) {
      toolbarSize.value = { w: 0, h: 0 };
    }
    emit('toolbar-bounds-change', { x: 0, y: 0, w: 0, h: 0 });
  } else {
    const r = toolbarEl.value.getBoundingClientRect();
    if (
      Math.abs(r.width - toolbarSize.value.w) > 0.5 ||
      Math.abs(r.height - toolbarSize.value.h) > 0.5
    ) {
      toolbarSize.value = { w: r.width, h: r.height };
    }
    emit('toolbar-bounds-change', { x: r.left, y: r.top, w: r.width, h: r.height });
  }

  if (!distinctHoveredTarget.value || !hoverToolbarEl.value) {
    if (hoverToolbarSize.value.w !== 0 || hoverToolbarSize.value.h !== 0) {
      hoverToolbarSize.value = { w: 0, h: 0 };
    }
    emit('hover-toolbar-bounds-change', { x: 0, y: 0, w: 0, h: 0 });
  } else {
    const r = hoverToolbarEl.value.getBoundingClientRect();
    if (
      Math.abs(r.width - hoverToolbarSize.value.w) > 0.5 ||
      Math.abs(r.height - hoverToolbarSize.value.h) > 0.5
    ) {
      hoverToolbarSize.value = { w: r.width, h: r.height };
    }
    emit('hover-toolbar-bounds-change', { x: r.left, y: r.top, w: r.width, h: r.height });
  }
}

watch(
  [
    () => props.selectedTargets,
    () => props.hoveredTarget,
    () => props.viewportTransform,
    () => props.cropDraft,
    () => props.buttonDisplayMode,
  ],
  () => {
    requestAnimationFrame(reportToolbarBounds);
  },
  { deep: true },
);

watch(
  () =>
    `${props.selectedTargets.map((t) => t.id).join(',')}|${singleElement.value?.quadMode ?? ''}|${isLocked.value}|${isCropping.value}`,
  () => {
    hoveredHandle.value = null;
    clearAllDrags();
  },
);

const capturedGizmoPointers = new Map<number, Element>();
let gizmoGlobalDragHeld = false;

function syncActiveHandleKeys() {
  const next = new Set<string>();
  for (const d of activeQuadDrags.values()) {
    next.add(d.kind === 'corner' ? `c-${d.index}` : `e-${d.index}`);
  }
  if (activeCropDrag) {
    const cIdx = CORNER_HANDLES.indexOf(activeCropDrag.handle);
    if (cIdx >= 0) next.add(`c-${cIdx}`);
    const eIdx = EDGE_HANDLES.indexOf(activeCropDrag.handle);
    if (eIdx >= 0) next.add(`e-${eIdx}`);
  }
  activeHandleKeys.value = next;

  const draggingNow = activeQuadDrags.size > 0 || !!activeCropDrag;
  if (draggingNow && !gizmoGlobalDragHeld) {
    gizmoGlobalDragHeld = true;
    beginGlobalDrag();
  } else if (!draggingNow && gizmoGlobalDragHeld) {
    gizmoGlobalDragHeld = false;
    endGlobalDrag();
  }
}

function captureGizmoPointer(pointerId: number) {
  const el = tryCapturePointer(document.documentElement, pointerId);
  if (el) capturedGizmoPointers.set(pointerId, el);
}

function releaseGizmoPointer(pointerId: number) {
  const el = capturedGizmoPointers.get(pointerId);
  if (el) {
    tryReleasePointer(el, pointerId);
    capturedGizmoPointers.delete(pointerId);
  }
}

function clearAllDrags() {
  const hadQuadDrags = activeQuadDrags.size > 0;
  for (const [pid, el] of capturedGizmoPointers.entries()) {
    tryReleasePointer(el, pid);
  }
  capturedGizmoPointers.clear();
  activeQuadDrags.clear();
  activeCropDrag = null;
  dragBaselineCorners = null;
  syncActiveHandleKeys();
  if (hadQuadDrags) emit('resize-end');
}

function resnapshotQuadDrags(corners: [Point2D, Point2D, Point2D, Point2D]) {
  dragBaselineCorners = cloneQuad(corners);
  for (const d of activeQuadDrags.values()) {
    d.startPointer = { ...d.currentPointer };
    if (d.kind === 'corner') {
      d.grabOffset = {
        x: corners[d.index].x - d.currentPointer.x,
        y: corners[d.index].y - d.currentPointer.y,
      };
    } else {
      d.grabOffset = { x: 0, y: 0 };
    }
  }
}

function getWorldPointer(e: PointerEvent): Point2D {
  return viewportToWorld({ x: e.clientX, y: e.clientY }, props.viewportTransform);
}

function applyActiveQuadDrags() {
  const target = singleTarget.value;
  if (!target || !dragBaselineCorners || activeQuadDrags.size === 0) return;
  const bounds = UNBOUNDED_WORLD_BOUNDS;
  const base = dragBaselineCorners;
  const drags = Array.from(activeQuadDrags.values());
  const modifiers = { shiftPressed, altPressed };

  // Groups ALWAYS resize in axis-aligned rect mode (free perspective disabled on groups!)
  const mode = target.kind === 'group' ? 'rect' : target.quadMode;
  if (mode === 'rect') {
    const next =
      drags.length === 1
        ? applySingleRectDrag(drags[0], base, bounds, modifiers)
        : applyMultiTouchRectDrag(drags, base, bounds);
    emit('update-element', target.id, { corners: next });
    return;
  }

  const next =
    drags.length === 1
      ? applySingleFreeDrag(drags[0], base, bounds, modifiers)
      : applyMultiTouchFreeDrag(drags, base, target.corners, bounds);
  if (next) {
    emit('update-element', target.id, { corners: next });
  }
}

function getKeyboardDeltaWorld(e: KeyboardEvent): { dx: number; dy: number } | null {
  const stepVp = e.shiftKey ? 20 : 4;
  const z = props.viewportTransform.zoom || 1;
  const stepW = stepVp / z;
  switch (e.key) {
    case 'ArrowLeft':
      return { dx: -stepW, dy: 0 };
    case 'ArrowRight':
      return { dx: stepW, dy: 0 };
    case 'ArrowUp':
      return { dx: 0, dy: -stepW };
    case 'ArrowDown':
      return { dx: 0, dy: stepW };
    default:
      return null;
  }
}

function onSelectionFrameKeyDown(e: KeyboardEvent) {
  const target = singleTarget.value;
  if (!target || target.locked || isCropping.value) return;
  const delta = getKeyboardDeltaWorld(e);
  if (!delta) return;
  e.preventDefault();
  e.stopPropagation();
  emit('resize-start', target.id);
  emit('update-element', target.id, {
    corners: translateQuad(target.corners, delta.dx, delta.dy),
  });
  emit('resize-end');
}

function onHandleKeyDown(kind: 'corner' | 'edge', idx: number, e: KeyboardEvent) {
  const target = singleTarget.value;
  if (!target || target.locked) return;
  const delta = getKeyboardDeltaWorld(e);
  if (!delta) return;
  e.preventDefault();
  e.stopPropagation();

  if (activeCropDraft.value) {
    const handle = kind === 'corner' ? CORNER_HANDLES[idx] : EDGE_HANDLES[idx];
    const res = nudgeCropHandle(
      activeCropDraft.value.fullRect,
      activeCropDraft.value.crop,
      handle,
      delta.dx,
      delta.dy,
    );
    emit('update-crop-draft', {
      elementId: activeCropDraft.value.elementId,
      fullRect: { ...activeCropDraft.value.fullRect },
      crop: res.crop,
      croppedRect: res.croppedRect,
    });
    return;
  }

  const mode = target.kind === 'group' ? 'rect' : target.quadMode;
  const next =
    kind === 'corner'
      ? nudgeQuadCorner(target.corners, mode, idx, delta.dx, delta.dy, UNBOUNDED_WORLD_BOUNDS)
      : nudgeQuadEdge(target.corners, mode, idx, delta.dx, delta.dy, UNBOUNDED_WORLD_BOUNDS);
  if (next) {
    emit('resize-start', target.id);
    emit('update-element', target.id, { corners: next });
    emit('resize-end');
  }
}

const cornerHandleAriaLabels = computed<[string, string, string, string]>(() => [
  messages.value.stage.handleNw,
  messages.value.stage.handleNe,
  messages.value.stage.handleSe,
  messages.value.stage.handleSw,
]);

const edgeHandleAriaLabels = computed<[string, string, string, string]>(() => [
  messages.value.stage.handleN,
  messages.value.stage.handleE,
  messages.value.stage.handleS,
  messages.value.stage.handleW,
]);

// --- Unified Handle Drag Starters (ONE path for Grid, Image, Screen, and Group rect resize!) ---
function startHandleDrag(kind: 'corner' | 'edge', idx: number, e: PointerEvent) {
  const target = singleTarget.value;
  if (!target || target.locked) return;
  if (e.button !== 0 && e.pointerType === 'mouse') return;
  e.preventDefault();
  e.stopPropagation();

  if (activeCropDraft.value) {
    activeCropDrag = {
      pointerId: e.pointerId,
      elementId: activeCropDraft.value.elementId,
      handle: kind === 'corner' ? CORNER_HANDLES[idx] : EDGE_HANDLES[idx],
      startClient: { x: e.clientX, y: e.clientY },
      fullRect: { ...activeCropDraft.value.fullRect },
      baseCrop: { ...activeCropDraft.value.crop },
    };
    captureGizmoPointer(e.pointerId);
    syncActiveHandleKeys();
    return;
  }

  const ptr = getWorldPointer(e);
  for (const d of activeQuadDrags.values()) {
    if (d.kind === kind && d.index === idx) return;
  }
  shiftPressed = e.shiftKey;
  altPressed = e.altKey;
  if (activeQuadDrags.size === 0) {
    dragBaselineCorners = cloneQuad(target.corners);
    emit('resize-start', target.id);
  } else {
    resnapshotQuadDrags(target.corners);
    emit('resize-start', target.id);
  }

  activeQuadDrags.set(e.pointerId, {
    pointerId: e.pointerId,
    pointerType: e.pointerType || 'mouse',
    kind,
    index: idx,
    startPointer: { ...ptr },
    currentPointer: { ...ptr },
    grabOffset:
      kind === 'corner'
        ? { x: target.corners[idx].x - ptr.x, y: target.corners[idx].y - ptr.y }
        : { x: 0, y: 0 },
  });
  captureGizmoPointer(e.pointerId);
  syncActiveHandleKeys();
}

function onGizmoPointerMove(e: PointerEvent) {
  if (activeQuadDrags.has(e.pointerId)) {
    const drag = activeQuadDrags.get(e.pointerId)!;
    e.preventDefault();
    drag.currentPointer = getWorldPointer(e);
    shiftPressed = e.shiftKey;
    altPressed = e.altKey;
    applyActiveQuadDrags();
    return;
  }

  if (activeCropDrag && e.pointerId === activeCropDrag.pointerId && singleTarget.value) {
    e.preventDefault();
    const z = props.viewportTransform.zoom || 1;
    const dxWorld = (e.clientX - activeCropDrag.startClient.x) / z;
    const dyWorld = (e.clientY - activeCropDrag.startClient.y) / z;
    const res = applyRectCropDrag(
      activeCropDrag.fullRect,
      activeCropDrag.baseCrop,
      activeCropDrag.handle,
      dxWorld,
      dyWorld,
    );
    emit('update-crop-draft', {
      elementId: activeCropDrag.elementId,
      fullRect: { ...activeCropDrag.fullRect },
      crop: res.crop,
      croppedRect: res.rect,
    });
  }
}

function onGizmoPointerEnd(e: PointerEvent) {
  if (activeQuadDrags.has(e.pointerId)) {
    activeQuadDrags.delete(e.pointerId);
    releaseGizmoPointer(e.pointerId);
    syncActiveHandleKeys();
    if (activeQuadDrags.size === 0) {
      dragBaselineCorners = null;
      emit('resize-end');
    } else if (singleTarget.value) {
      resnapshotQuadDrags(singleTarget.value.corners);
      emit('resize-start', singleTarget.value.id);
    }
    return;
  }

  if (activeCropDrag && e.pointerId === activeCropDrag.pointerId) {
    activeCropDrag = null;
    releaseGizmoPointer(e.pointerId);
    syncActiveHandleKeys();
  }
}

// --- Unified Floating Toolbar Actions ---
function handleResetCrop() {
  const draft = activeCropDraft.value;
  if (!draft) return;
  const crop = createDefaultCrop();
  emit('update-crop-draft', {
    elementId: draft.elementId,
    fullRect: { ...draft.fullRect },
    crop,
    croppedRect: { ...draft.fullRect },
  });
}

function handleCropGridMargins() {
  const draft = activeCropDraft.value;
  const gb = props.gridBounds;
  if (!draft || !gb) return;
  const left = Math.max(0, Math.min(0.95, gb.u0));
  const top = Math.max(0, Math.min(0.95, gb.v0));
  const right = Math.min(1, Math.max(left + 0.05, gb.u1));
  const bottom = Math.min(1, Math.max(top + 0.05, gb.v1));
  const crop: MediaCrop = { left, top, right, bottom };
  emit('update-crop-draft', {
    elementId: draft.elementId,
    fullRect: { ...draft.fullRect },
    crop,
    croppedRect: getCroppedSubRect(draft.fullRect, crop),
  });
}

function handleToggleLockFor(t: SelectableTarget | null) {
  if (!t) return;
  if (t.locked) {
    emit('unlock-element', t.id);
  } else {
    if (isCropping.value) emit('cancel-crop');
    emit('lock-element', [t.id]);
  }
}

function handleTogglePassThroughFor(t: SelectableTarget | null) {
  if (!t || !t.locked || !t.visible) return;
  emit('toggle-passthrough', t.id);
}

function handleToggleVisibleFor(t: SelectableTarget | null) {
  if (!t) return;
  emit('toggle-visible', [t.id]);
}

function handleToggleDockFor(t: SelectableTarget | null) {
  if (!targetHasGrid(t) || !t) return;
  emit('toggle-dock', [t.id]);
}

function handleToggleLock() {
  handleToggleLockFor(singleTarget.value);
}

function handleTogglePassThrough() {
  handleTogglePassThroughFor(singleTarget.value);
}

function handleToggleDock() {
  handleToggleDockFor(singleTarget.value);
}

const primaryToolbarState = computed<ElementToolbarState>(() => {
  if (isMultiSelect.value || (singleTarget.value && isGroupTarget.value && !isLocked.value)) {
    return {
      mode: 'multi',
      isMultiSelect: isMultiSelect.value,
      showLayerOrder: props.showLayerOrderActions,
      canBringFront: selectedSetCaps.value.canBringFront,
      canSendBack: selectedSetCaps.value.canSendBack,
      visible: true,
      hasGrid: selectedSetCaps.value.hasGrid,
      dockVisible: selectedSetCaps.value.anyDockVisible,
      canAttach: Boolean(props.canAttachWindow),
      attached: anySelectedTargetAttached.value,
      attachTooltip: attachTooltipForIds(selectedTargetIds.value),
      canLock: selectedSetCaps.value.canLock,
      canDelete: selectedSetCaps.value.canDelete,
    };
  }
  if (singleTarget.value && isLocked.value) {
    return {
      mode: 'locked',
      locked: true,
      visible: singleTarget.value.visible,
      passThrough: singleTarget.value.passThrough,
      hasGrid: targetHasGrid(singleTarget.value),
      dockVisible: targetDockVisible(singleTarget.value),
      canAttach: Boolean(props.canAttachWindow),
      attached: Boolean(props.attachedTargets?.[singleTarget.value.id]),
      attachTooltip: attachTooltipForIds([singleTarget.value.id]),
    };
  }
  if (singleElement.value && isCropping.value && activeCropDraft.value) {
    return {
      mode: 'crop',
      canCropGridMargins: singleElement.value.kind === 'grid' && Boolean(props.gridBounds),
      isCropped: isItemCropped(activeCropDraft.value.crop),
    };
  }
  if (singleElement.value) {
    return {
      mode: 'single',
      quadMode: singleElement.value.quadMode,
      showLayerOrder: props.showLayerOrderActions,
      visible: true,
      locked: false,
      hasGrid: singleElement.value.kind === 'grid',
      dockVisible: singleElement.value.kind === 'grid' ? singleElement.value.dockVisible : false,
      canAttach: Boolean(props.canAttachWindow),
      attached: Boolean(props.attachedTargets?.[singleElement.value.id]),
      attachTooltip: attachTooltipForIds([singleElement.value.id]),
      canDelete: canDeleteSingleTarget(singleElement.value, props.allowDelete),
    };
  }
  return { mode: 'single' };
});

const hoverToolbarState = computed<ElementToolbarState>(() => {
  const t = distinctHoveredTarget.value;
  if (!t) return { mode: 'locked' };
  return {
    mode: 'locked',
    locked: t.locked,
    visible: t.visible,
    passThrough: t.passThrough,
    hasGrid: targetHasGrid(t),
    dockVisible: targetDockVisible(t),
    canAttach: Boolean(props.canAttachWindow),
    attached: Boolean(props.attachedTargets?.[t.id]),
    attachTooltip: attachTooltipForIds([t.id]),
  };
});

function onToolbarOverflowChange() {
  requestAnimationFrame(reportToolbarBounds);
}

function onModifierKeyChange(e: KeyboardEvent) {
  const changed = shiftPressed !== e.shiftKey || altPressed !== e.altKey;
  shiftPressed = e.shiftKey;
  altPressed = e.altKey;
  if (changed && activeQuadDrags.size === 1) {
    applyActiveQuadDrags();
  }
}

function onWindowBlur() {
  shiftPressed = false;
  altPressed = false;
  clearAllDrags();
}

function onWindowResize() {
  viewportSize.value = { w: window.innerWidth || 1280, h: window.innerHeight || 800 };
  requestAnimationFrame(reportToolbarBounds);
}

let toolbarResizeObserver: ResizeObserver | null = null;

onMounted(() => {
  window.addEventListener('pointermove', onGizmoPointerMove);
  window.addEventListener('pointerup', onGizmoPointerEnd);
  window.addEventListener('pointercancel', onGizmoPointerEnd);
  window.addEventListener('keydown', onModifierKeyChange);
  window.addEventListener('keyup', onModifierKeyChange);
  window.addEventListener('blur', onWindowBlur);
  window.addEventListener('resize', onWindowResize);
  window.visualViewport?.addEventListener('resize', onWindowResize);
  window.screen?.orientation?.addEventListener?.('change', onWindowResize);
  if (typeof ResizeObserver !== 'undefined') {
    toolbarResizeObserver = new ResizeObserver(reportToolbarBounds);
  }
  requestAnimationFrame(reportToolbarBounds);
});

watch(toolbarEl, (el, prev) => {
  if (prev) toolbarResizeObserver?.unobserve(prev);
  if (el) toolbarResizeObserver?.observe(el);
  requestAnimationFrame(reportToolbarBounds);
});

watch(hoverToolbarEl, (el, prev) => {
  if (prev) toolbarResizeObserver?.unobserve(prev);
  if (el) toolbarResizeObserver?.observe(el);
  requestAnimationFrame(reportToolbarBounds);
});

onBeforeUnmount(() => {
  toolbarResizeObserver?.disconnect();
  window.removeEventListener('pointermove', onGizmoPointerMove);
  window.removeEventListener('pointerup', onGizmoPointerEnd);
  window.removeEventListener('pointercancel', onGizmoPointerEnd);
  window.removeEventListener('keydown', onModifierKeyChange);
  window.removeEventListener('keyup', onModifierKeyChange);
  window.removeEventListener('blur', onWindowBlur);
  window.removeEventListener('resize', onWindowResize);
  window.visualViewport?.removeEventListener('resize', onWindowResize);
  window.screen?.orientation?.removeEventListener?.('change', onWindowResize);
  clearAllDrags();
});
</script>

<template>
  <div
    v-if="(singleTarget && viewportCorners) || isMultiSelect || distinctHoveredTarget || linkedHighlightPointsSvg"
    class="ac-gizmo-layer"
  >
    <!-- Passive linked-focus highlight when a Penpa+ dock window is focused (only when >= 2 grids exist) -->
    <svg v-if="linkedHighlightPointsSvg" class="ac-gizmo-svg ac-linked-highlight-svg" aria-hidden="true">
      <polygon :points="linkedHighlightPointsSvg" class="ac-linked-highlight-poly" />
    </svg>

    <!-- Multi-selection outlines (Ctrl/Cmd + click multiple targets) -->
    <svg v-if="isMultiSelect" class="ac-gizmo-svg">
      <polygon
        v-for="mp in multiSelectPolys"
        :key="mp.id"
        :points="mp.points"
        class="ac-main-poly multi-selected"
        :class="{ locked: mp.locked }"
      />
    </svg>

    <!-- Single-target SVG Gizmo (non-blocking visual border + interactive 8 corner/edge handles for elements & groups) -->
    <svg v-else-if="singleTarget && viewportCorners" class="ac-gizmo-svg">
      <!-- Pure visual boundary outline (pointer-events: none so higher-z sibling elements ALWAYS stay clickable!) -->
      <polygon
        :points="quadPointsSvg"
        class="ac-main-poly"
        :class="{ locked: isLocked, cropping: isCropping }"
        :tabindex="!isLocked && !isCropping ? 0 : undefined"
        :aria-label="!isLocked && !isCropping ? messages.stage.selectionFrameAria : undefined"
        @keydown="onSelectionFrameKeyDown"
      />

      <!-- Optical center reticle for unlocked single elements & groups -->
      <g v-if="!isLocked && !isCropping && quadCenter" class="ac-center-reticle" aria-hidden="true">
        <line :x1="quadCenter.x" :y1="quadCenter.y - 16" :x2="quadCenter.x" :y2="quadCenter.y - 5.5" />
        <line :x1="quadCenter.x" :y1="quadCenter.y + 5.5" :x2="quadCenter.x" :y2="quadCenter.y + 16" />
        <line :x1="quadCenter.x - 16" :y1="quadCenter.y" :x2="quadCenter.x - 5.5" :y2="quadCenter.y" />
        <line :x1="quadCenter.x + 5.5" :y1="quadCenter.y" :x2="quadCenter.x + 16" :y2="quadCenter.y" />
        <circle :cx="quadCenter.x" :cy="quadCenter.y" r="7.5" class="ac-reticle-ring" />
        <circle :cx="quadCenter.x" :cy="quadCenter.y" r="1.6" class="ac-reticle-dot" />
      </g>

      <!-- Unified Interactive Edge Midpoint Bars & Corner Handles (ALL unlocked elements & groups!) -->
      <template v-if="!isLocked">
        <g v-for="eb in edgeBars" :key="eb.edge">
          <line
            :x1="eb.bx1"
            :y1="eb.by1"
            :x2="eb.bx2"
            :y2="eb.by2"
            class="ac-gizmo-rim"
            :class="{
              cropping: isCropping,
              active: activeHandleKeys.has(`e-${eb.idx}`) || hoveredHandle === `e-${eb.idx}`,
            }"
          />
          <line
            :x1="eb.bx1"
            :y1="eb.by1"
            :x2="eb.bx2"
            :y2="eb.by2"
            class="ac-gizmo-core"
            :class="{
              cropping: isCropping,
              active: activeHandleKeys.has(`e-${eb.idx}`) || hoveredHandle === `e-${eb.idx}`,
            }"
          />
          <line
            :x1="eb.x1"
            :y1="eb.y1"
            :x2="eb.x2"
            :y2="eb.y2"
            class="ac-edge-hitline"
            :class="[eb.cursorClass, `h-${EDGE_HANDLES[eb.idx]}`]"
            tabindex="0"
            role="button"
            :aria-label="edgeHandleAriaLabels[eb.idx]"
            @pointerenter="hoveredHandle = `e-${eb.idx}`"
            @pointerleave="hoveredHandle === `e-${eb.idx}` && (hoveredHandle = null)"
            @pointerdown="startHandleDrag('edge', eb.idx, $event)"
            @keydown="onHandleKeyDown('edge', eb.idx, $event)"
          />
        </g>

        <!-- Free-quad round vertex dots (ALL elements in 'free' mode!) -->
        <template v-if="isFreeQuad">
          <g v-for="(pt, idx) in viewportCorners" :key="idx">
            <circle
              :cx="pt.x"
              :cy="pt.y"
              :r="activeHandleKeys.has(`c-${idx}`) || hoveredHandle === `c-${idx}` ? 12.5 : 10"
              class="ac-corner-dot"
              :class="{ active: activeHandleKeys.has(`c-${idx}`) || hoveredHandle === `c-${idx}` }"
            />
            <circle :cx="pt.x" :cy="pt.y" r="2.5" class="ac-corner-dot-center" />
            <circle
              :cx="pt.x"
              :cy="pt.y"
              r="20"
              class="ac-corner-hitcircle cur-grab"
              :class="`h-${CORNER_HANDLES[idx]}`"
              tabindex="0"
              role="button"
              :aria-label="cornerHandleAriaLabels[idx]"
              @pointerenter="hoveredHandle = `c-${idx}`"
              @pointerleave="hoveredHandle === `c-${idx}` && (hoveredHandle = null)"
              @pointerdown="startHandleDrag('corner', idx, $event)"
              @keydown="onHandleKeyDown('corner', idx, $event)"
            />
          </g>
        </template>

        <!-- Unified L-shaped MD3 corner brackets (ALL elements in 'rect' & 'crop' modes!) -->
        <template v-else>
          <g v-for="cb in cornerBrackets" :key="cb.idx">
            <path
              :d="cb.d"
              class="ac-gizmo-rim"
              :class="{
                cropping: isCropping,
                active: activeHandleKeys.has(`c-${cb.idx}`) || hoveredHandle === `c-${cb.idx}`,
              }"
            />
            <path
              :d="cb.d"
              class="ac-gizmo-core"
              :class="{
                cropping: isCropping,
                active: activeHandleKeys.has(`c-${cb.idx}`) || hoveredHandle === `c-${cb.idx}`,
              }"
            />
            <path
              :d="cb.d"
              class="ac-corner-hitpath"
              :class="[cb.cursorClass, `h-${CORNER_HANDLES[cb.idx]}`]"
              tabindex="0"
              role="button"
              :aria-label="cornerHandleAriaLabels[cb.idx]"
              @pointerenter="hoveredHandle = `c-${cb.idx}`"
              @pointerleave="hoveredHandle === `c-${cb.idx}` && (hoveredHandle = null)"
              @pointerdown="startHandleDrag('corner', cb.idx, $event)"
              @keydown="onHandleKeyDown('corner', cb.idx, $event)"
            />
          </g>
        </template>
      </template>
    </svg>

    <!-- Unified MD3 Floating Context Toolbar (Multi-Select / Group / Element / Crop / Locked) -->
    <div
      v-if="showSelectionToolbar !== false && (isMultiSelect || singleTarget) && floatingToolbarStyle"
      ref="toolbarEl"
      class="ac-toolbar-anchor"
      :data-element-id="singleTarget ? singleTarget.id : 'multi'"
      :style="floatingToolbarStyle"
      @pointerdown.stop
    >
      <ElementToolbar
        :state="primaryToolbarState"
        :button-display-mode="buttonDisplayMode"
        :item-order="elementToolbarOrder"
        :collapsed-items="elementToolbarCollapsedItems"
        :locked-toolbar="!isMultiSelect && isLocked"
        :target-key="isMultiSelect ? selectedTargetIds.join(',') : (singleTarget?.id ?? '')"
        @update-quad-mode="singleElement && emit('update-quad-mode', singleElement.id, $event)"
        @group="emit('group-selected')"
        @ungroup="singleTarget && emit('ungroup-target', singleTarget.id)"
        @reset-size="emit('reset-size', isMultiSelect || isGroupTarget ? selectedTargetIds : (singleElement ? [singleElement.id] : []))"
        @start-crop="singleElement && emit('start-crop', singleElement.id)"
        @crop-grid-margins="handleCropGridMargins"
        @reset-crop="handleResetCrop"
        @cancel-crop="emit('cancel-crop')"
        @commit-crop="emit('commit-crop')"
        @bring-front="emit('bring-front', isMultiSelect || isGroupTarget ? selectedTargetIds : (singleElement ? [singleElement.id] : []))"
        @send-back="emit('send-back', isMultiSelect || isGroupTarget ? selectedTargetIds : (singleElement ? [singleElement.id] : []))"
        @toggle-passthrough="handleTogglePassThrough"
        @toggle-visible="isMultiSelect || (singleTarget && isGroupTarget && !isLocked) ? emit('toggle-visible', selectedTargetIds) : (singleTarget && handleToggleVisibleFor(singleTarget))"
        @toggle-dock="isMultiSelect || (singleTarget && isGroupTarget && !isLocked) ? emit('toggle-dock', selectedTargetIds) : handleToggleDock()"
        @toggle-attach="emit('toggle-attach', isMultiSelect || isGroupTarget ? selectedTargetIds : (singleTarget ? [singleTarget.id] : []))"
        @toggle-lock="isMultiSelect || (singleTarget && isGroupTarget && !isLocked) ? emit('lock-element', selectedTargetIds) : handleToggleLock()"
        @remove="emit('remove-element', isMultiSelect || isGroupTarget ? selectedTargetIds : (singleElement ? [singleElement.id] : []))"
        @overflow-change="onToolbarOverflowChange"
      />
    </div>

    <!-- Hover-revealed Floating Toolbar for Locked Targets & Toolbar-Hidden Targets -->
    <div
      v-if="distinctHoveredTarget && hoverToolbarStyle"
      ref="hoverToolbarEl"
      class="ac-toolbar-anchor ac-hover-locked-toolbar"
      :data-element-id="distinctHoveredTarget.id"
      :style="hoverToolbarStyle"
      @pointerdown.stop
    >
      <ElementToolbar
        :state="hoverToolbarState"
        :button-display-mode="buttonDisplayMode"
        :item-order="elementToolbarOrder"
        :collapsed-items="elementToolbarCollapsedItems"
        :locked-toolbar="true"
        :target-key="distinctHoveredTarget.id"
        @toggle-passthrough="handleTogglePassThroughFor(distinctHoveredTarget)"
        @toggle-visible="handleToggleVisibleFor(distinctHoveredTarget)"
        @toggle-dock="handleToggleDockFor(distinctHoveredTarget)"
        @toggle-attach="emit('toggle-attach', [distinctHoveredTarget.id])"
        @toggle-lock="handleToggleLockFor(distinctHoveredTarget)"
        @overflow-change="onToolbarOverflowChange"
      />
    </div>
  </div>
</template>

<style scoped>
.ac-gizmo-layer {
  position: absolute;
  inset: 0;
  z-index: 1050;
  pointer-events: none;
  overflow: hidden;
}

.ac-gizmo-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;
  touch-action: none;
}

.ac-main-poly {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-width: 2;
  stroke-dasharray: 6 4;
  pointer-events: none;
}

.ac-main-poly:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.ac-main-poly.cropping {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-dasharray: none;
}

.ac-main-poly.locked {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-width: 1.75;
  stroke-dasharray: 5 4;
  opacity: 0.82;
}

.ac-linked-highlight-poly {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-width: 2;
  stroke-dasharray: 6 4;
  pointer-events: none;
}

.ac-outer-poly {
  fill: none;
  stroke: var(--md-sys-color-tertiary);
  stroke-width: 1.25;
  stroke-dasharray: 3 4;
  opacity: 0.7;
  pointer-events: none;
}

.ac-center-reticle {
  pointer-events: none;
  opacity: 0.88;
  filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.5));
}

.ac-center-reticle line,
.ac-reticle-ring {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-width: 1.25;
  stroke-linecap: round;
}

.ac-reticle-dot {
  fill: var(--md-sys-color-primary);
  stroke: none;
}

.ac-gizmo-rim {
  fill: none;
  stroke: var(--md-sys-color-primary);
  stroke-width: 10;
  stroke-linecap: round;
  stroke-linejoin: round;
  pointer-events: none;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.42));
  transition: stroke-width 0.12s ease, stroke 0.12s ease;
}

.ac-gizmo-rim.active {
  stroke-width: 13.5;
}

.ac-gizmo-core {
  fill: none;
  stroke: color-mix(in srgb, var(--md-sys-color-primary-container) 92%, transparent);
  stroke-width: 6.5;
  stroke-linecap: round;
  stroke-linejoin: round;
  pointer-events: none;
  transition: stroke 0.12s ease, stroke-width 0.12s ease;
}

.ac-gizmo-core.active {
  stroke: var(--md-sys-color-primary);
  stroke-width: 9.5;
}

.ac-edge-hitline {
  fill: none;
  stroke: transparent;
  stroke-width: 28;
  stroke-linecap: round;
  pointer-events: stroke;
  touch-action: none;
}

.ac-edge-hitline:focus-visible,
.ac-corner-hitpath:focus-visible,
.ac-corner-hitcircle:focus-visible {
  outline: 2px solid var(--md-sys-color-primary);
  outline-offset: 2px;
}

.ac-corner-hitpath {
  fill: none;
  stroke: transparent;
  stroke-width: 34;
  stroke-linecap: round;
  stroke-linejoin: round;
  pointer-events: stroke;
  touch-action: none;
}

.ac-corner-dot {
  fill: color-mix(in srgb, var(--md-sys-color-primary-container) 88%, transparent);
  stroke: var(--md-sys-color-primary);
  stroke-width: 2;
  pointer-events: none;
  filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.42));
  transition: fill 0.12s ease, r 0.12s ease, stroke-width 0.12s ease;
}

.ac-corner-dot.active {
  fill: var(--md-sys-color-primary);
  stroke-width: 2.5;
}

.ac-corner-dot-center {
  fill: var(--md-sys-color-on-primary-container);
  pointer-events: none;
}

.ac-corner-hitcircle {
  fill: transparent;
  pointer-events: all;
  touch-action: none;
}

.ac-toolbar-anchor {
  position: absolute;
  width: max-content;
  transform: translateX(-50%) scale(var(--ac-ui-scale, 1));
  transform-origin: top center;
  max-width: calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 16px) / var(--ac-ui-scale, 1));
  pointer-events: auto;
}

.cur-nwse { cursor: nwse-resize; }
.cur-nesw { cursor: nesw-resize; }
.cur-ns { cursor: ns-resize; }
.cur-ew { cursor: ew-resize; }
.cur-grab { cursor: grab; }
</style>
