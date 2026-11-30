import { computed, type Ref } from 'vue';
import type { Point2D } from '../core/homography';
import {
  isElementPassThrough,
  type SelectableTarget,
  type WorldElement,
} from '../core/canvasItems';
import {
  findOwnerMonitorForDesktopQuad,
  quadIntersectsMonitor,
  worldQuadToViewport,
  type MonitorDescriptor,
  type WorldViewportTransform,
} from '../core/world';

export interface UseViewportProjectionOptions {
  elements: Ref<WorldElement[]>;
  activeLayerTargets: Ref<SelectableTarget[]>;
  selectedTargets: Ref<SelectableTarget[]>;
  hiddenAttachedTargetIds: Ref<ReadonlySet<string>>;
  activeDraggingElementIds?: Ref<ReadonlySet<string>>;
  toolbarHiddenTargetIds?: Ref<ReadonlySet<string>>;
  isDesktopCoordSpace: Ref<boolean>;
  monitor: Ref<MonitorDescriptor | null>;
  monitors: Ref<ReadonlyArray<MonitorDescriptor>>;
  viewportTransform: Ref<WorldViewportTransform>;
}

export function pointInPaddedQuadViewport(
  px: number,
  py: number,
  quad: [Point2D, Point2D, Point2D, Point2D],
  pad = 12,
): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of quad) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return px >= minX - pad && px <= maxX + pad && py >= minY - pad && py <= maxY + pad;
}

/**
 * Shared viewport projection computed properties used by both `App.vue` (main monitor)
 * and `OverlayViewportApp.vue` (secondary monitors) so culling, toolbar ownership, and
 * hover hit-testing have a single source of truth.
 */
export function useViewportProjection(options: UseViewportProjectionOptions) {
  const elementParentGroupId = computed<Map<string, string>>(() => {
    const map = new Map<string, string>();
    for (const t of options.activeLayerTargets.value) {
      if (t.kind === 'group') {
        for (const m of t.members) {
          map.set(m.id, t.id);
        }
      }
    }
    return map;
  });

  function isTargetTemporarilyHidden(targetId: string): boolean {
    return options.hiddenAttachedTargetIds.value.has(targetId);
  }

  function isElementEffectivelyVisible(el: WorldElement): boolean {
    if (!el.visible) return false;
    if (isTargetTemporarilyHidden(el.id)) return false;
    const grpId = elementParentGroupId.value.get(el.id);
    if (grpId && isTargetTemporarilyHidden(grpId)) return false;
    return true;
  }

  const sortedVisibleElementsOnMonitor = computed<WorldElement[]>(() => {
    const mon = options.monitor.value;
    const useDesktop = options.isDesktopCoordSpace.value && !!mon;
    const margin = useDesktop ? 180 * Math.max(0.5, mon!.scale) : 0;
    const draggingIds = options.activeDraggingElementIds?.value;
    return options.elements.value
      .filter((el) => {
        if (!isElementEffectivelyVisible(el)) return false;
        // Never unmount an actively dragged element mid-drag when crossing a monitor seam.
        if (draggingIds?.has(el.id)) return true;
        if (useDesktop && mon) {
          return quadIntersectsMonitor(el.corners, mon, margin);
        }
        return true;
      })
      .sort((a, b) => a.zIndex - b.zIndex);
  });

  const selectedTargetsOnMonitor = computed<SelectableTarget[]>(() => {
    const mon = options.monitor.value;
    const useDesktop = options.isDesktopCoordSpace.value && !!mon;
    const margin = useDesktop ? 180 * Math.max(0.5, mon!.scale) : 0;
    return options.selectedTargets.value.filter((t) => {
      if (isTargetTemporarilyHidden(t.id)) return false;
      if (useDesktop && mon) {
        return quadIntersectsMonitor(t.corners, mon, margin);
      }
      return true;
    });
  });

  const showSelectionToolbarOnMonitor = computed<boolean>(() => {
    const targets = options.selectedTargets.value;
    if (targets.length === 0) return false;
    if (targets.every((t) => isTargetTemporarilyHidden(t.id))) return false;
    const mon = options.monitor.value;
    if (!options.isDesktopCoordSpace.value || !mon || options.monitors.value.length <= 1) {
      return true;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const t of targets) {
      for (const p of t.corners) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (!Number.isFinite(minX)) return true;
    const unionQuad: [Point2D, Point2D, Point2D, Point2D] = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];
    const owner = findOwnerMonitorForDesktopQuad(unionQuad, options.monitors.value);
    return !owner || owner.id === mon.id;
  });

  /**
   * Evaluate whether the local CSS cursor `(x, y)` hovers over a locked/hidden/passthrough
   * target whose quick-action toolbar should appear on this viewport.
   */
  function evaluateHoverLockedTargetAt(
    localX: number,
    localY: number,
    selectedIds: ReadonlySet<string>,
  ): string | null {
    const vt = options.viewportTransform.value;
    const mon = options.monitor.value;
    const useDesktop = options.isDesktopCoordSpace.value && !!mon;
    const margin = useDesktop ? 180 * Math.max(0.5, mon!.scale) : 0;

    const candidates = [...options.activeLayerTargets.value].sort((a, b) => b.zIndex - a.zIndex);
    for (const target of candidates) {
      if (selectedIds.has(target.id)) continue;
      if (isTargetTemporarilyHidden(target.id)) continue;
      const isToolbarHidden =
        !target.visible &&
        (!options.toolbarHiddenTargetIds || options.toolbarHiddenTargetIds.value.has(target.id));
      const isSpecial =
        target.locked ||
        isToolbarHidden ||
        (target.kind !== 'group' && isElementPassThrough(target)) ||
        (target.kind === 'group' && target.passThrough);
      if (!isSpecial) continue;
      if (useDesktop && mon && !quadIntersectsMonitor(target.corners, mon, margin)) {
        continue;
      }
      const vpQuad = worldQuadToViewport(target.corners, vt);
      if (pointInPaddedQuadViewport(localX, localY, vpQuad, 16)) {
        return target.id;
      }
    }
    return null;
  }

  return {
    isTargetTemporarilyHidden,
    isElementEffectivelyVisible,
    sortedVisibleElementsOnMonitor,
    selectedTargetsOnMonitor,
    showSelectionToolbarOnMonitor,
    evaluateHoverLockedTargetAt,
  };
}
