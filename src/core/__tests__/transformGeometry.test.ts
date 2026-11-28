import { describe, expect, it } from 'vitest';
import {
  applyMultiTouchFreeDrag,
  applyMultiTouchRectDrag,
  applySingleFreeDrag,
  applySingleRectDrag,
  MIN_RECT_SIZE,
  nudgeCropHandle,
  nudgeQuadCorner,
  nudgeQuadEdge,
  translateQuad,
  UNBOUNDED_WORLD_BOUNDS,
  type ActiveQuadDrag,
} from '../transformGeometry';
import { isConvexQuad, quadToBoundingRect, rectToQuad } from '../homography';

describe('transformGeometry pure geometry solvers', () => {
  const baseRect = rectToQuad({ x: 100, y: 100, w: 200, h: 160 });

  it('clamps single rect drags to MIN_RECT_SIZE and preserves aspect with Shift', () => {
    const shrinkTooFar: ActiveQuadDrag = {
      pointerId: 1,
      pointerType: 'mouse',
      kind: 'corner',
      index: 2,
      startPointer: { x: 300, y: 260 },
      currentPointer: { x: 50, y: 50 },
      grabOffset: { x: 0, y: 0 },
    };
    const resShrink = applySingleRectDrag(shrinkTooFar, baseRect, UNBOUNDED_WORLD_BOUNDS, {
      shiftPressed: false,
      altPressed: false,
    });
    const box = quadToBoundingRect(resShrink, 1);
    expect(box.w).toBeGreaterThanOrEqual(MIN_RECT_SIZE);
    expect(box.h).toBeGreaterThanOrEqual(MIN_RECT_SIZE);

    const aspectDrag: ActiveQuadDrag = {
      pointerId: 1,
      pointerType: 'mouse',
      kind: 'corner',
      index: 2,
      startPointer: { x: 300, y: 260 },
      currentPointer: { x: 400, y: 310 },
      grabOffset: { x: 0, y: 0 },
    };
    const resAspect = applySingleRectDrag(aspectDrag, baseRect, UNBOUNDED_WORLD_BOUNDS, {
      shiftPressed: true,
      altPressed: false,
    });
    const aspectBox = quadToBoundingRect(resAspect, 1);
    expect(aspectBox.w / aspectBox.h).toBeCloseTo(200 / 160, 4);
  });

  it('prevents free perspective corner drag from inverting or becoming concave', () => {
    const concaveDrag: ActiveQuadDrag = {
      pointerId: 1,
      pointerType: 'mouse',
      kind: 'corner',
      index: 0,
      startPointer: { x: 100, y: 100 },
      currentPointer: { x: 400, y: 400 },
      grabOffset: { x: 0, y: 0 },
    };
    const res = applySingleFreeDrag(concaveDrag, baseRect, UNBOUNDED_WORLD_BOUNDS, {
      shiftPressed: false,
      altPressed: false,
    });
    expect(res).not.toBeNull();
    expect(isConvexQuad(res!)).toBe(true);
  });

  it('handles multi-touch rect and free drags cleanly', () => {
    const drags: ActiveQuadDrag[] = [
      {
        pointerId: 1,
        pointerType: 'touch',
        kind: 'corner',
        index: 0,
        startPointer: { x: 100, y: 100 },
        currentPointer: { x: 80, y: 90 },
        grabOffset: { x: 0, y: 0 },
      },
      {
        pointerId: 2,
        pointerType: 'touch',
        kind: 'corner',
        index: 2,
        startPointer: { x: 300, y: 260 },
        currentPointer: { x: 330, y: 290 },
        grabOffset: { x: 0, y: 0 },
      },
    ];
    const r = applyMultiTouchRectDrag(drags, baseRect, UNBOUNDED_WORLD_BOUNDS);
    expect(quadToBoundingRect(r, 1)).toEqual({ x: 80, y: 90, w: 250, h: 200 });

    const f = applyMultiTouchFreeDrag(drags, baseRect, baseRect, UNBOUNDED_WORLD_BOUNDS);
    expect(f).not.toBeNull();
    expect(isConvexQuad(f!)).toBe(true);
  });

  it('supports keyboard translate, corner/edge nudge, and crop handle nudge', () => {
    const moved = translateQuad(baseRect, 20, -10);
    expect(moved[0]).toEqual({ x: 120, y: 90 });

    const cornerNudged = nudgeQuadCorner(baseRect, 'rect', 1, 20, 0);
    expect(cornerNudged![1].x).toBeCloseTo(320, 5);

    const edgeNudged = nudgeQuadEdge(baseRect, 'free', 1, 15, 0);
    expect(edgeNudged).not.toBeNull();
    expect(isConvexQuad(edgeNudged!)).toBe(true);

    const cropRes = nudgeCropHandle(
      { x: 0, y: 0, w: 200, h: 100 },
      { left: 0, top: 0, right: 1, bottom: 1 },
      'e',
      -40,
      0,
    );
    expect(cropRes.crop.right).toBeCloseTo(0.8, 4);
    expect(cropRes.croppedRect.w).toBeCloseTo(160, 4);
  });
});
