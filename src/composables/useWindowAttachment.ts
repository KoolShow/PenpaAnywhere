import { computed, onBeforeUnmount, ref, type Ref } from 'vue';
import type { Point2D } from '../core/homography';
import type { SelectableTarget, WorldElement } from '../core/canvasItems';
import type { RuntimePlatform } from '../core/platform';
import {
  findOwnerMonitorForDesktopQuad,
  quadCentroid,
  rescaleDesktopQuadForMonitorChange,
  type MonitorDescriptor,
  type WorkspaceMode,
} from '../core/world';
import {
  attachTargetToWindowUnderPoint,
  detachAllWindowAttachments,
  detachTargetWindow,
  type AttachedWindowMoveDelta,
  type AttachedWindowVisibilityChange,
} from '../core/windowAttach';
import { formatMessage, messages } from '../core/i18n';

export interface UseWindowAttachmentOptions {
  platform: RuntimePlatform;
  backdropMode: Ref<WorkspaceMode>;
  elementsInDesktopCoords: Ref<boolean>;
  osMonitors: Ref<MonitorDescriptor[]>;
  activeDraggingElementIds: Ref<Set<string>>;
  getTargetById: (targetId: string) => SelectableTarget | null;
  getMemberElements: (targetId: string) => WorldElement[];
  onElementsMoved: (movedElements: WorldElement[]) => void;
  onVisibilityChanged: () => void;
  showToast: (msg: string) => void;
}

/**
 * Micro-smoothing time constant (< 12ms per design decision D4).
 * Smooths discrete OS window move steps without introducing noticeable rubber-band lag.
 */
const SMOOTH_TAU_MS = 8;
const SNAP_EPSILON_PX = 0.25;

/**
 * Manages OS window attachment (Windows SetWinEventHook / macOS adaptive tracking),
 * temporary hiding when tracked windows minimize or leave the active Virtual Desktop/Space,
 * and sub-12ms micro-smoothed movement updates.
 */
export function useWindowAttachment(options: UseWindowAttachmentOptions) {
  /** `targetId -> attached OS window title` */
  const attachedTargets = ref<Record<string, string>>({});
  /** `targetId`s temporarily hidden because their attached OS window is minimized/cloaked. */
  const hiddenAttachedTargetIds = ref<Set<string>>(new Set());

  const canAttachWindow = computed(
    () => options.platform === 'tauri' && options.backdropMode.value === 'overlay',
  );

  // Pending micro-smoothing deltas per targetId (applied in world/desktop units).
  const pendingSmoothDeltas = new Map<string, { dx: number; dy: number }>();
  let smoothRaf = 0;
  let lastSmoothTime = 0;

  let unlistenMoved: (() => void) | null = null;
  let unlistenClosed: (() => void) | null = null;
  let unlistenVisibility: (() => void) | null = null;

  function applyDeltaToTarget(targetId: string, dx: number, dy: number): WorldElement[] {
    const members = options.getMemberElements(targetId);
    if (members.length === 0) return [];
    const dragging = options.activeDraggingElementIds.value;
    if (members.some((m) => dragging.has(m.id))) return [];

    const useDesktop = options.elementsInDesktopCoords.value;
    const monitors = options.osMonitors.value;
    const moved: WorldElement[] = [];

    for (const el of members) {
      const prevOwner =
        useDesktop && monitors.length > 1
          ? findOwnerMonitorForDesktopQuad(el.corners, monitors)
          : null;
      let nextCorners: [Point2D, Point2D, Point2D, Point2D] = [
        { x: el.corners[0].x + dx, y: el.corners[0].y + dy },
        { x: el.corners[1].x + dx, y: el.corners[1].y + dy },
        { x: el.corners[2].x + dx, y: el.corners[2].y + dy },
        { x: el.corners[3].x + dx, y: el.corners[3].y + dy },
      ];
      if (useDesktop && monitors.length > 1 && prevOwner) {
        const nextOwner = findOwnerMonitorForDesktopQuad(nextCorners, monitors);
        if (nextOwner && nextOwner.id !== prevOwner.id && nextOwner.scale !== prevOwner.scale) {
          nextCorners = rescaleDesktopQuadForMonitorChange(
            nextCorners,
            prevOwner.scale,
            nextOwner.scale,
          );
        }
      }
      el.corners = nextCorners;
      moved.push(el);
    }
    return moved;
  }

  function stepMicroSmooth(now: number) {
    smoothRaf = 0;
    const dt = lastSmoothTime > 0 ? Math.min(32, Math.max(1, now - lastSmoothTime)) : 8;
    lastSmoothTime = now;
    const alpha = 1 - Math.exp(-dt / SMOOTH_TAU_MS);

    const movedAll: WorldElement[] = [];
    for (const [targetId, rem] of Array.from(pendingSmoothDeltas.entries())) {
      const snapX = Math.abs(rem.dx) <= SNAP_EPSILON_PX;
      const snapY = Math.abs(rem.dy) <= SNAP_EPSILON_PX;
      const stepX = snapX ? rem.dx : rem.dx * alpha;
      const stepY = snapY ? rem.dy : rem.dy * alpha;
      rem.dx -= stepX;
      rem.dy -= stepY;

      const moved = applyDeltaToTarget(targetId, stepX, stepY);
      if (moved.length > 0) movedAll.push(...moved);

      if (Math.abs(rem.dx) <= 1e-3 && Math.abs(rem.dy) <= 1e-3) {
        pendingSmoothDeltas.delete(targetId);
      }
    }

    if (movedAll.length > 0) {
      options.onElementsMoved(movedAll);
    }
    if (pendingSmoothDeltas.size > 0) {
      smoothRaf = requestAnimationFrame(stepMicroSmooth);
    } else {
      lastSmoothTime = 0;
    }
  }

  function enqueueAttachedWindowMoves(deltas: AttachedWindowMoveDelta[]) {
    if (!deltas || deltas.length === 0) return;
    const useDesktop = options.elementsInDesktopCoords.value;
    for (const d of deltas) {
      const dx = useDesktop ? d.dxDesktop : d.dxCss;
      const dy = useDesktop ? d.dyDesktop : d.dyCss;
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) continue;
      const existing = pendingSmoothDeltas.get(d.targetId);
      if (existing) {
        existing.dx += dx;
        existing.dy += dy;
      } else {
        pendingSmoothDeltas.set(d.targetId, { dx, dy });
      }
    }
    if (pendingSmoothDeltas.size > 0 && !smoothRaf) {
      lastSmoothTime = performance.now();
      smoothRaf = requestAnimationFrame(stepMicroSmooth);
    }
  }

  function handleAttachedWindowVisibilityChanges(changes: AttachedWindowVisibilityChange[]) {
    if (!changes || changes.length === 0) return;
    const next = new Set(hiddenAttachedTargetIds.value);
    let mutated = false;
    for (const ch of changes) {
      if (!attachedTargets.value[ch.targetId]) continue;
      if (ch.visible) {
        if (next.delete(ch.targetId)) mutated = true;
      } else {
        if (!next.has(ch.targetId)) {
          next.add(ch.targetId);
          mutated = true;
        }
      }
    }
    if (mutated) {
      hiddenAttachedTargetIds.value = next;
      options.onVisibilityChanged();
    }
  }

  function handleAttachedWindowClosed(closedIds: string[]) {
    if (!closedIds || closedIds.length === 0) return;
    let changed = false;
    let visChanged = false;
    const nextMap = { ...attachedTargets.value };
    const nextHidden = new Set(hiddenAttachedTargetIds.value);
    for (const id of closedIds) {
      pendingSmoothDeltas.delete(id);
      if (id in nextMap) {
        delete nextMap[id];
        changed = true;
      }
      if (nextHidden.delete(id)) {
        visChanged = true;
      }
    }
    if (changed) {
      attachedTargets.value = nextMap;
      options.showToast(messages.value.stage.attachWindowClosed);
    }
    if (visChanged) {
      hiddenAttachedTargetIds.value = nextHidden;
      options.onVisibilityChanged();
    }
  }

  async function initListeners() {
    if (options.platform !== 'tauri') return;
    try {
      const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
      const curWin = getCurrentWebviewWindow();
      unlistenMoved = await curWin.listen<AttachedWindowMoveDelta[]>(
        'attached-window-moved',
        (ev) => {
          if (Array.isArray(ev.payload)) enqueueAttachedWindowMoves(ev.payload);
        },
      );
      unlistenVisibility = await curWin.listen<AttachedWindowVisibilityChange[]>(
        'attached-window-visibility-changed',
        (ev) => {
          if (Array.isArray(ev.payload)) handleAttachedWindowVisibilityChanges(ev.payload);
        },
      );
      unlistenClosed = await curWin.listen<string[]>('attached-window-closed', (ev) => {
        if (Array.isArray(ev.payload)) handleAttachedWindowClosed(ev.payload);
      });
    } catch (err) {
      console.warn('[PenpaAnywhere] Failed to register window attachment listeners:', err);
    }
  }

  function detachTargetIds(ids: string[]) {
    if (ids.length === 0) return;
    const next = { ...attachedTargets.value };
    const nextHidden = new Set(hiddenAttachedTargetIds.value);
    let changed = false;
    let visChanged = false;
    for (const id of ids) {
      pendingSmoothDeltas.delete(id);
      if (id in next) {
        delete next[id];
        changed = true;
        void detachTargetWindow(id);
      }
      if (nextHidden.delete(id)) {
        visChanged = true;
      }
    }
    if (changed) {
      attachedTargets.value = next;
    }
    if (visChanged) {
      hiddenAttachedTargetIds.value = nextHidden;
      options.onVisibilityChanged();
    }
  }

  function clearAllWindowAttachments() {
    if (smoothRaf) {
      cancelAnimationFrame(smoothRaf);
      smoothRaf = 0;
    }
    pendingSmoothDeltas.clear();
    if (Object.keys(attachedTargets.value).length > 0) {
      attachedTargets.value = {};
      void detachAllWindowAttachments();
    }
    if (hiddenAttachedTargetIds.value.size > 0) {
      hiddenAttachedTargetIds.value = new Set();
      options.onVisibilityChanged();
    }
  }

  async function toggleAttachTargets(ids: string[]) {
    if (!canAttachWindow.value || ids.length === 0) return;
    // Consistent mixed-selection rule: if any selected target is attached (matching the active
    // button state), detach them; otherwise attach all selected targets.
    const anyAttached = ids.some((id) => Boolean(attachedTargets.value[id]));
    if (anyAttached) {
      detachTargetIds(ids);
      options.showToast(messages.value.stage.attachDetached);
      return;
    }

    const coordSpace = options.elementsInDesktopCoords.value ? 'desktop' : 'main_viewport';
    const next = { ...attachedTargets.value };
    let attachedTitle: string | null = null;
    let attachedCount = 0;
    let hadError = false;

    for (const id of ids) {
      const target = options.getTargetById(id);
      if (!target) continue;
      const centroid = quadCentroid(target.corners);
      const res = await attachTargetToWindowUnderPoint(id, centroid.x, centroid.y, coordSpace);
      if (res.status === 'attached') {
        next[id] = res.info.title;
        attachedTitle = res.info.title;
        attachedCount += 1;
      } else if (res.status === 'error') {
        hadError = true;
      }
    }

    if (attachedCount > 0) {
      attachedTargets.value = next;
      options.showToast(
        formatMessage(messages.value.stage.attachSuccess, {
          title: attachedTitle ?? 'Window',
        }),
      );
    } else if (hadError) {
      options.showToast(messages.value.stage.attachNotFound);
    } else {
      options.showToast(messages.value.stage.attachNotFound);
    }
  }

  onBeforeUnmount(() => {
    if (smoothRaf) {
      cancelAnimationFrame(smoothRaf);
      smoothRaf = 0;
    }
    unlistenMoved?.();
    unlistenClosed?.();
    unlistenVisibility?.();
    clearAllWindowAttachments();
  });

  return {
    attachedTargets,
    hiddenAttachedTargetIds,
    canAttachWindow,
    initListeners,
    toggleAttachTargets,
    detachTargetIds,
    clearAllWindowAttachments,
  };
}
