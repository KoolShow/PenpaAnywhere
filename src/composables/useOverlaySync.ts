import { ref, type Ref } from 'vue';
import { rectToQuad, type Point2D } from '../core/homography';
import { isElementPassThrough, type CropDraft, type GridElement, type SelectableTarget, type WorldElement } from '../core/canvasItems';
import { worldQuadToViewport, type WorkspaceMode, type WorldViewportTransform } from '../core/world';
import type { AndroidScreenshotCompositeStatus, RuntimePlatform, SystemGestureExclusionRect } from '../core/platform';
import type { OverlayRefHandle } from './useCanvasScene';

export interface UseOverlaySyncOptions {
  platform: RuntimePlatform;
  backdropMode: Ref<WorkspaceMode>;
  isAnyModalOpen: Ref<boolean>;
  gridElements: Ref<GridElement[]>;
  visibleElementsStable: Ref<WorldElement[]>;
  sortedVisibleElements: Ref<WorldElement[]>;
  singleSelectedTarget: Ref<SelectableTarget | null>;
  hoveredToolbarTarget: Ref<SelectableTarget | null>;
  cropDraft: Ref<CropDraft | null>;
  effectiveViewportTransform: Ref<WorldViewportTransform>;
  gridOuterQuads: Ref<Map<string, [Point2D, Point2D, Point2D, Point2D]>>;
  dockRects: Ref<Map<string, { x: number; y: number; w: number; h: number }>>;
  barRect: Ref<{ x: number; y: number; w: number; h: number }>;
  toolbarRect: Ref<{ x: number; y: number; w: number; h: number }>;
  hoverToolbarRect: Ref<{ x: number; y: number; w: number; h: number }>;
  hotkeyWindowRect: Ref<{ x: number; y: number; w: number; h: number }>;
  scaleWindowRect: Ref<{ x: number; y: number; w: number; h: number }>;
  isDockEffectivelyVisible: (grid: GridElement) => boolean;
  overlayRefs: Map<string, OverlayRefHandle>;
}

const EDGE_EXCLUSION_BAND_PX = 48;

function addEdgeExclusionIfNear(
  out: SystemGestureExclusionRect[],
  r: { x: number; y: number; w: number; h: number },
  vw: number,
  vh: number,
) {
  if (r.w <= 0 || r.h <= 0 || vw <= 1 || vh <= 1) return;
  const x0 = Math.max(0, Math.round(r.x));
  const y0 = Math.max(0, Math.round(r.y));
  const x1 = Math.min(vw, Math.round(r.x + r.w));
  const y1 = Math.min(vh, Math.round(r.y + r.h));
  if (x1 <= x0 || y1 <= y0) return;

  if (x0 < EDGE_EXCLUSION_BAND_PX) {
    out.push({ x: x0, y: y0, w: Math.min(x1 - x0, EDGE_EXCLUSION_BAND_PX), h: y1 - y0 });
  }
  if (x1 > vw - EDGE_EXCLUSION_BAND_PX) {
    const startX = Math.max(x0, vw - EDGE_EXCLUSION_BAND_PX);
    out.push({ x: startX, y: y0, w: x1 - startX, h: y1 - y0 });
  }
}

/**
 * Synchronizes OS hit-test regions & Android systemGestureExclusionRects
 * and manages Android screenshot auto-composite status / overlay PNG capture.
 */
export function useOverlaySync(options: UseOverlaySyncOptions) {
  const screenshotPromptOpen = ref(false);
  const screenshotPromptFile = ref('');
  const androidScreenshotStatus = ref<AndroidScreenshotCompositeStatus | null>(null);
  let syncHitRegionsRaf = 0;

  function scheduleSyncOverlayHitRegions() {
    if (syncHitRegionsRaf) return;
    syncHitRegionsRaf = requestAnimationFrame(() => {
      syncHitRegionsRaf = 0;
      void syncOverlayHitRegions();
    });
  }

  function cancelSyncOverlayHitRegions() {
    if (syncHitRegionsRaf) {
      cancelAnimationFrame(syncHitRegionsRaf);
      syncHitRegionsRaf = 0;
    }
  }

  async function syncOverlayHitRegions() {
    const { platform } = options;
    if (
      (platform === 'android-overlay' || platform === 'tauri') &&
      (window.innerWidth <= 1 || window.innerHeight <= 1)
    ) {
      return;
    }

    const modalBlocking = options.isAnyModalOpen.value;
    const visibleDockRects: Array<{ x: number; y: number; w: number; h: number }> = [];
    for (const grid of options.gridElements.value) {
      const dr = options.dockRects.value.get(grid.id);
      if (options.isDockEffectivelyVisible(grid) && dr && dr.w > 0 && dr.h > 0) {
        visibleDockRects.push(dr);
      }
    }
    const primaryDock = visibleDockRects[0] ?? { x: 0, y: 0, w: 0, h: 0 };

    const extraUiRects: Array<{ x: number; y: number; w: number; h: number }> = [];
    if (options.toolbarRect.value.w > 0 && options.toolbarRect.value.h > 0) {
      extraUiRects.push(options.toolbarRect.value);
    }
    if (
      options.hoveredToolbarTarget.value &&
      options.hoverToolbarRect.value.w > 0 &&
      options.hoverToolbarRect.value.h > 0
    ) {
      extraUiRects.push(options.hoverToolbarRect.value);
    }
    if (options.hotkeyWindowRect.value.w > 0 && options.hotkeyWindowRect.value.h > 0) {
      extraUiRects.push(options.hotkeyWindowRect.value);
    }
    if (options.scaleWindowRect.value.w > 0 && options.scaleWindowRect.value.h > 0) {
      extraUiRects.push(options.scaleWindowRect.value);
    }
    for (let i = 1; i < visibleDockRects.length; i++) {
      extraUiRects.push(visibleDockRects[i]);
    }

    const interactiveQuads: Array<[Point2D, Point2D, Point2D, Point2D]> = [];
    for (const el of options.sortedVisibleElements.value) {
      if (isElementPassThrough(el)) continue;
      if (el.kind === 'grid') {
        const q =
          options.gridOuterQuads.value.get(el.id) ??
          worldQuadToViewport(el.corners, options.effectiveViewportTransform.value);
        interactiveQuads.push(q);
      } else {
        interactiveQuads.push(
          worldQuadToViewport(el.corners, options.effectiveViewportTransform.value),
        );
      }
    }

    let gizmoQuad: [Point2D, Point2D, Point2D, Point2D] | null = null;
    if (options.cropDraft.value) {
      gizmoQuad = worldQuadToViewport(
        rectToQuad(options.cropDraft.value.croppedRect),
        options.effectiveViewportTransform.value,
      );
    } else if (
      options.singleSelectedTarget.value &&
      options.singleSelectedTarget.value.visible &&
      !options.singleSelectedTarget.value.locked
    ) {
      gizmoQuad = worldQuadToViewport(
        options.singleSelectedTarget.value.corners,
        options.effectiveViewportTransform.value,
      );
    }

    if (platform === 'tauri') {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('update_hit_regions', {
          enabled: options.backdropMode.value === 'overlay' && !modalBlocking,
          forceClickThrough: false,
          barRect: options.barRect.value,
          dockRect: primaryDock,
          uiRects: extraUiRects,
          quads: interactiveQuads,
          gizmoQuad,
        });
      } catch {
        // Non-fatal in web/dev fallback
      }
      return;
    }

    if (
      (platform === 'android-overlay' || platform === 'android-app') &&
      window.AndroidOverlay?.updateHitRegions
    ) {
      const vw = window.innerWidth || 1;
      const vh = window.innerHeight || 1;
      let boardRect = { x: 0, y: 0, w: 0, h: 0 };
      const androidHandlePts: Point2D[] = [];
      const boundsQuads = gizmoQuad ? [...interactiveQuads, gizmoQuad] : interactiveQuads;
      if (boundsQuads.length > 0) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const q of boundsQuads) {
          for (const p of q) {
            if (p.x < minX) minX = p.x;
            if (p.y < minY) minY = p.y;
            if (p.x > maxX) maxX = p.x;
            if (p.y > maxY) maxY = p.y;
          }
        }
        const pad = gizmoQuad ? 26 : 10;
        if (isFinite(minX) && maxX > minX && maxY > minY) {
          boardRect = {
            x: Math.max(0, minX - pad),
            y: Math.max(0, minY - pad),
            w: maxX - minX + pad * 2,
            h: maxY - minY + pad * 2,
          };
        }
      }
      if (gizmoQuad) {
        androidHandlePts.push(
          ...gizmoQuad,
          { x: (gizmoQuad[0].x + gizmoQuad[1].x) * 0.5, y: (gizmoQuad[0].y + gizmoQuad[1].y) * 0.5 },
          { x: (gizmoQuad[1].x + gizmoQuad[2].x) * 0.5, y: (gizmoQuad[1].y + gizmoQuad[2].y) * 0.5 },
          { x: (gizmoQuad[2].x + gizmoQuad[3].x) * 0.5, y: (gizmoQuad[2].y + gizmoQuad[3].y) * 0.5 },
          { x: (gizmoQuad[3].x + gizmoQuad[0].x) * 0.5, y: (gizmoQuad[3].y + gizmoQuad[0].y) * 0.5 },
        );
      }

      const systemGestureExclusions: SystemGestureExclusionRect[] = [];
      for (const pt of androidHandlePts) {
        addEdgeExclusionIfNear(
          systemGestureExclusions,
          { x: pt.x - 24, y: pt.y - 24, w: 48, h: 48 },
          vw,
          vh,
        );
      }
      addEdgeExclusionIfNear(systemGestureExclusions, options.barRect.value, vw, vh);
      for (const dr of visibleDockRects) {
        addEdgeExclusionIfNear(
          systemGestureExclusions,
          { x: dr.x, y: dr.y, w: dr.w, h: Math.min(dr.h, 40) },
          vw,
          vh,
        );
      }
      if (options.hotkeyWindowRect.value.w > 0) {
        addEdgeExclusionIfNear(
          systemGestureExclusions,
          {
            x: options.hotkeyWindowRect.value.x,
            y: options.hotkeyWindowRect.value.y,
            w: options.hotkeyWindowRect.value.w,
            h: Math.min(options.hotkeyWindowRect.value.h, 40),
          },
          vw,
          vh,
        );
      }
      if (options.scaleWindowRect.value.w > 0) {
        addEdgeExclusionIfNear(
          systemGestureExclusions,
          {
            x: options.scaleWindowRect.value.x,
            y: options.scaleWindowRect.value.y,
            w: options.scaleWindowRect.value.w,
            h: Math.min(options.scaleWindowRect.value.h, 40),
          },
          vw,
          vh,
        );
      }

      const payload =
        platform === 'android-app'
          ? { viewportW: vw, viewportH: vh, systemGestureExclusions }
          : {
              passthroughEnabled: options.backdropMode.value === 'overlay' && !modalBlocking,
              forceClickThrough: false,
              calibrating: androidHandlePts.length > 0,
              viewportW: vw,
              viewportH: vh,
              barRect: options.barRect.value,
              dockRect: primaryDock,
              uiRects: extraUiRects,
              boardRect,
              quads: interactiveQuads,
              gizmoQuad,
              corners: androidHandlePts,
              systemGestureExclusions,
            };
      try {
        window.AndroidOverlay.updateHitRegions(JSON.stringify(payload));
      } catch {
        // ignore bridge errors
      }
    }
  }

  function refreshAndroidScreenshotStatus() {
    if (options.platform !== 'android-overlay') return;
    try {
      const raw = window.AndroidOverlay?.getScreenshotCompositeStatus?.();
      if (raw) {
        androidScreenshotStatus.value = JSON.parse(raw) as AndroidScreenshotCompositeStatus;
      }
    } catch {
      // ignore
    }
  }

  function handleToggleAndroidScreenshotComposite(enabled: boolean) {
    window.AndroidOverlay?.setScreenshotCompositeEnabled?.(enabled);
    refreshAndroidScreenshotStatus();
  }

  function handleRequestAndroidAllFiles() {
    window.AndroidOverlay?.requestAllFilesPermission?.();
  }

  function handleRespondScreenshotPrompt(choice: 'enable' | 'dismiss' | 'later') {
    screenshotPromptOpen.value = false;
    window.AndroidOverlay?.respondScreenshotPrompt?.(choice);
    refreshAndroidScreenshotStatus();
  }

  function captureAllVisibleGridsOverlayPng(): { active: boolean; dataUrl: string } {
    if (options.backdropMode.value !== 'overlay') {
      return { active: false, dataUrl: '' };
    }
    const visGrids = options.visibleElementsStable.value
      .filter((e): e is GridElement => e.kind === 'grid')
      .sort((a, b) => a.zIndex - b.zIndex);
    if (visGrids.length === 0) {
      return { active: false, dataUrl: '' };
    }
    if (visGrids.length === 1) {
      return {
        active: true,
        dataUrl: options.overlayRefs.get(visGrids[0].id)?.captureOverlayPng() ?? '',
      };
    }
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round((window.innerWidth || 1) * dpr));
    const h = Math.max(1, Math.round((window.innerHeight || 1) * dpr));
    const composite = document.createElement('canvas');
    composite.width = w;
    composite.height = h;
    const ctx = composite.getContext('2d');
    if (!ctx) {
      return {
        active: true,
        dataUrl: options.overlayRefs.get(visGrids[0].id)?.captureOverlayPng() ?? '',
      };
    }
    for (const g of visGrids) {
      const glCanvas = options.overlayRefs.get(g.id)?.renderFrameNow();
      if (glCanvas && glCanvas.width > 0 && glCanvas.height > 0) {
        ctx.drawImage(glCanvas, 0, 0, w, h);
      }
    }
    try {
      return { active: true, dataUrl: composite.toDataURL('image/png') };
    } catch {
      return { active: true, dataUrl: '' };
    }
  }

  return {
    screenshotPromptOpen,
    screenshotPromptFile,
    androidScreenshotStatus,
    scheduleSyncOverlayHitRegions,
    cancelSyncOverlayHitRegions,
    syncOverlayHitRegions,
    refreshAndroidScreenshotStatus,
    handleToggleAndroidScreenshotComposite,
    handleRequestAndroidAllFiles,
    handleRespondScreenshotPrompt,
    captureAllVisibleGridsOverlayPng,
  };
}
