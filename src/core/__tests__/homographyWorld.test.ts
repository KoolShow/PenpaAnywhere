import { describe, expect, it } from 'vitest';
import {
  applyHomography,
  computeHomography,
  homographyToCssMatrix3d,
  invertMat3,
  isConvexQuad,
  isPointInQuad,
  quadToBoundingRect,
  rectToQuad,
} from '../homography';
import {
  createRootWorldNode,
  panViewportBy,
  resolveWorldToRoot,
  sanitizeViewportTransform,
  worldToViewport,
  viewportToWorld,
  zoomViewportAt,
} from '../world';

describe('homography & world coordinate transforms', () => {
  it('computes invertible homography for perspective quads', () => {
    const src = rectToQuad({ x: 0, y: 0, w: 400, h: 300 });
    const dst: typeof src = [
      { x: 100, y: 80 },
      { x: 520, y: 95 },
      { x: 540, y: 420 },
      { x: 80, y: 410 },
    ];
    const H = computeHomography(src, dst);
    expect(H).not.toBeNull();
    const invH = invertMat3(H!);
    expect(invH).not.toBeNull();

    for (let i = 0; i < 4; i++) {
      const mapped = applyHomography(H!, src[i].x, src[i].y)!;
      expect(mapped.x).toBeCloseTo(dst[i].x, 4);
      expect(mapped.y).toBeCloseTo(dst[i].y, 4);

      const roundtrip = applyHomography(invH!, dst[i].x, dst[i].y)!;
      expect(roundtrip.x).toBeCloseTo(src[i].x, 4);
      expect(roundtrip.y).toBeCloseTo(src[i].y, 4);
    }

    const css = homographyToCssMatrix3d(H!);
    expect(css.startsWith('matrix3d(')).toBe(true);
  });

  it('rejects concave, bowtie, and degenerate quads', () => {
    // Self-intersecting bowtie
    expect(
      isConvexQuad([
        { x: 0, y: 0 },
        { x: 100, y: 100 },
        { x: 100, y: 0 },
        { x: 0, y: 100 },
      ]),
    ).toBe(false);

    // Concave dart quad
    expect(
      isConvexQuad([
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 35, y: 35 },
        { x: 0, y: 100 },
      ]),
    ).toBe(false);

    // Collinear edge
    expect(
      isConvexQuad([
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 100, y: 0 },
        { x: 50, y: 100 },
      ]),
    ).toBe(false);
  });

  it('tests point-in-quad for both CW and CCW convex quads', () => {
    const cw = rectToQuad({ x: 10, y: 20, w: 100, h: 80 });
    const ccw: typeof cw = [cw[0], cw[3], cw[2], cw[1]];
    expect(isPointInQuad({ x: 50, y: 60 }, cw)).toBe(true);
    expect(isPointInQuad({ x: 50, y: 60 }, ccw)).toBe(true);
    expect(isPointInQuad({ x: 5, y: 60 }, cw)).toBe(false);
    expect(quadToBoundingRect(cw)).toEqual({ x: 10, y: 20, w: 100, h: 80 });
  });

  it('keeps anchor stationary during zoomViewportAt and roundtrips pan/zoom', () => {
    const vp = sanitizeViewportTransform({ offsetX: 50, offsetY: -30, zoom: 1.5 });
    const anchorVp = { x: 320, y: 240 };
    const worldBefore = viewportToWorld(anchorVp, vp);

    const zoomed = zoomViewportAt(vp, 2.75, anchorVp);
    const vpAfter = worldToViewport(worldBefore, zoomed);
    expect(vpAfter.x).toBeCloseTo(anchorVp.x, 6);
    expect(vpAfter.y).toBeCloseTo(anchorVp.y, 6);

    const panned = panViewportBy(zoomed, 55, -27.5);
    const expectedWorld = viewportToWorld({ x: anchorVp.x - 55, y: anchorVp.y + 27.5 }, zoomed);
    expect(viewportToWorld(anchorVp, panned).x).toBeCloseTo(expectedWorld.x, 6);
    expect(viewportToWorld(anchorVp, panned).y).toBeCloseTo(expectedWorld.y, 6);
  });

  it('guards NaN viewport inputs and cyclical world parent chains', () => {
    const clean = sanitizeViewportTransform({ offsetX: Number.NaN, offsetY: Infinity, zoom: -9 });
    expect(clean.offsetX).toBe(0);
    expect(clean.offsetY).toBe(0);
    expect(clean.zoom).toBeGreaterThan(0);

    const worlds = new Map([
      ['root', createRootWorldNode()],
      ['a', { id: 'a', parentId: 'b', offsetX: 10, offsetY: 20, scale: 1 }],
      ['b', { id: 'b', parentId: 'a', offsetX: 5, offsetY: 5, scale: 2 }],
    ]);
    const res = resolveWorldToRoot('a', worlds);
    expect(Number.isFinite(res.offsetX)).toBe(true);
    expect(Number.isFinite(res.scale)).toBe(true);
  });
});
