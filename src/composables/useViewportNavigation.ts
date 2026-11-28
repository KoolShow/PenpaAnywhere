import { computed, ref, type Ref } from 'vue';
import {
  IDENTITY_VIEWPORT_TRANSFORM,
  panViewportBy,
  sanitizeViewportTransform,
  zoomViewportAt,
  type WorkspaceMode,
  type WorldViewportTransform,
} from '../core/world';
import { beginGlobalDrag, endGlobalDrag, tryCapturePointer, tryReleasePointer } from '../core/dragGuard';

export interface UseViewportNavigationOptions {
  initialViewport: unknown;
  backdropMode: Ref<WorkspaceMode>;
  isAnyModalOpen: Ref<boolean>;
}

export function isUiControlTarget(target: EventTarget | null): boolean {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  return !!el.closest(
    '.ac-control-bar, .ac-dock, .ac-hotkey-window, .ac-element-toolbar, .ac-settings-backdrop, .ac-prompt-backdrop, .ac-viewport-hud',
  );
}

export function canScrollAncestorConsumeWheel(
  target: EventTarget | null,
  boundary: EventTarget | null,
  deltaX: number,
  deltaY: number,
): boolean {
  let el: Element | null = target instanceof Element ? target : null;
  while (el && el !== boundary && el !== document.body && el !== document.documentElement) {
    if (el instanceof HTMLElement) {
      const style = window.getComputedStyle(el);
      const canY =
        (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
        el.scrollHeight > el.clientHeight + 1;
      if (canY && deltaY !== 0) {
        if (deltaY < 0 && el.scrollTop > 0) return true;
        if (deltaY > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
      }
      const canX =
        (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
        el.scrollWidth > el.clientWidth + 1;
      if (canX && deltaX !== 0) {
        if (deltaX < 0 && el.scrollLeft > 0) return true;
        if (deltaX > 0 && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
      }
    }
    el = el.parentElement;
  }
  return false;
}

/**
 * Viewport navigation state & pointer/wheel handlers for Canvas pan & zoom
 * (locked to identity in Overlay mode).
 */
export function useViewportNavigation(options: UseViewportNavigationOptions) {
  const canvasViewport = ref<WorldViewportTransform>(
    sanitizeViewportTransform(options.initialViewport as WorldViewportTransform | undefined),
  );
  const spacePanning = ref(false);

  const effectiveViewportTransform = computed<WorldViewportTransform>(() =>
    options.backdropMode.value === 'canvas' ? canvasViewport.value : IDENTITY_VIEWPORT_TRANSFORM,
  );

  let middlePanSession: {
    pointerId: number;
    captureEl: Element | null;
    startClient: { x: number; y: number };
    baseTransform: WorldViewportTransform;
  } | null = null;

  function endMiddlePan() {
    if (!middlePanSession) return;
    tryReleasePointer(middlePanSession.captureEl, middlePanSession.pointerId);
    middlePanSession = null;
    endGlobalDrag();
  }

  function onRootWheel(e: WheelEvent) {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      return;
    }
    if (
      options.backdropMode.value !== 'canvas' ||
      options.isAnyModalOpen.value ||
      isUiControlTarget(e.target)
    ) {
      if (!canScrollAncestorConsumeWheel(e.target, e.currentTarget, e.deltaX, e.deltaY)) {
        e.preventDefault();
      }
      return;
    }
    e.preventDefault();
    const deltaY = Math.max(-180, Math.min(180, e.deltaY));
    const factor = Math.exp(-deltaY * 0.0014);
    canvasViewport.value = zoomViewportAt(
      canvasViewport.value,
      canvasViewport.value.zoom * factor,
      { x: e.clientX, y: e.clientY },
    );
  }

  function onWindowScrollGuard() {
    if (window.scrollX !== 0 || window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
  }

  function onRootPointerDown(e: PointerEvent) {
    if (options.backdropMode.value !== 'canvas') return;
    if (e.button !== 1) return;
    if (isUiControlTarget(e.target)) return;
    e.preventDefault();
    if (middlePanSession) endMiddlePan();
    const captureEl = tryCapturePointer(e.currentTarget as HTMLElement | null, e.pointerId);
    beginGlobalDrag();
    middlePanSession = {
      pointerId: e.pointerId,
      captureEl,
      startClient: { x: e.clientX, y: e.clientY },
      baseTransform: { ...canvasViewport.value },
    };
  }

  function onWindowMiddlePanMove(e: PointerEvent) {
    if (!middlePanSession || e.pointerId !== middlePanSession.pointerId) return;
    e.preventDefault();
    const dx = e.clientX - middlePanSession.startClient.x;
    const dy = e.clientY - middlePanSession.startClient.y;
    canvasViewport.value = panViewportBy(middlePanSession.baseTransform, dx, dy);
  }

  function onWindowMiddlePanUp(e: PointerEvent) {
    if (!middlePanSession || e.pointerId !== middlePanSession.pointerId) return;
    endMiddlePan();
  }

  return {
    canvasViewport,
    spacePanning,
    effectiveViewportTransform,
    endMiddlePan,
    onRootWheel,
    onWindowScrollGuard,
    onRootPointerDown,
    onWindowMiddlePanMove,
    onWindowMiddlePanUp,
  };
}
