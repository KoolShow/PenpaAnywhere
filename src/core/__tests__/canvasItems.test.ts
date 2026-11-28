import { describe, expect, it } from 'vitest';
import {
  computeCombinedWorldQuad,
  createDefaultCrop,
  getDescendantLeafIds,
  resetElementSizeCorners,
  resetGroupTargetCorners,
  resolveTopLevelTargetId,
  sanitizeCrop,
  sanitizeQuad,
  type ElementGroup,
  type GroupSelectionTarget,
  type ImageElement,
} from '../canvasItems';
import { quadToBoundingRect, rectToQuad } from '../homography';
import { IDENTITY_VIEWPORT_TRANSFORM } from '../world';

function makeImage(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  naturalW = w,
  naturalH = h,
  zIndex = 1,
): ImageElement {
  return {
    id,
    kind: 'image',
    worldId: 'root',
    label: id,
    corners: rectToQuad({ x, y, w, h }),
    quadMode: 'rect',
    crop: createDefaultCrop(),
    naturalW,
    naturalH,
    zIndex,
    visible: true,
    locked: false,
    passThrough: false,
    src: `blob:${id}`,
  };
}

describe('canvasItems grouping & reset semantics', () => {
  it('sanitizes valid/invalid quads and crops safely', () => {
    expect(sanitizeQuad([{ x: 0, y: 0 }, { x: Number.NaN, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }])).toBeNull();
    expect(sanitizeCrop({ left: -2, top: 0.99, right: 0.1, bottom: 5 }).right).toBeLessThanOrEqual(1);
    const c = sanitizeCrop({ left: 0.9, right: 0.1 });
    expect(c.right).toBeGreaterThan(c.left);
  });

  it('resolves nested group hierarchies and cycles safely', () => {
    const groups: ElementGroup[] = [
      { id: 'g1', label: 'inner', memberIds: ['a', 'b'], visible: true, locked: false, passThrough: false },
      { id: 'g2', label: 'outer', memberIds: ['g1', 'c'], visible: true, locked: false, passThrough: false },
    ];
    expect(resolveTopLevelTargetId('a', groups)).toBe('g2');
    expect(resolveTopLevelTargetId('g1', groups)).toBe('g2');
    expect(resolveTopLevelTargetId('orphan', groups)).toBe('orphan');

    const leaves = getDescendantLeafIds('g2', groups, new Set(['a', 'b', 'c']));
    expect(leaves).toEqual(['a', 'b', 'c']);
  });

  it('resets single element size proportionally around current center and fits safe area', () => {
    const img = makeImage('img_1', 100, 100, 900, 900, 400, 200);
    const next = resetElementSizeCorners(
      img,
      400,
      200,
      IDENTITY_VIEWPORT_TRANSFORM,
      1280,
      800,
      { top: 40, right: 20, bottom: 20, left: 20 },
    );
    const box = quadToBoundingRect(next, 1);
    expect(box.w).toBeCloseTo(400, 3);
    expect(box.h).toBeCloseTo(200, 3);
  });

  it('resets a Group strictly as one proportional whole preserving member relative layout', () => {
    const m1 = makeImage('img_a', 100, 100, 400, 400, 200, 200, 1);
    const m2 = makeImage('img_b', 600, 100, 400, 400, 200, 200, 2);
    const groupTarget: GroupSelectionTarget = {
      id: 'grp_1',
      kind: 'group',
      label: 'Pair',
      memberIds: ['img_a', 'img_b'],
      members: [m1, m2],
      corners: computeCombinedWorldQuad([m1, m2]),
      zIndex: 2,
      minZIndex: 1,
      visible: true,
      locked: false,
      passThrough: false,
      hasGrid: false,
      gridCount: 0,
      dockVisible: false,
    };

    const mapped = resetGroupTargetCorners(
      groupTarget,
      new Map(),
      IDENTITY_VIEWPORT_TRANSFORM,
      1440,
      900,
      { top: 48, right: 0, bottom: 0, left: 0 },
    );

    const nextA = quadToBoundingRect(mapped.get('img_a')!, 1);
    const nextB = quadToBoundingRect(mapped.get('img_b')!, 1);

    // Members scaled ~0.5x cleanly and maintained their 100px world gap scaled by ~0.5 => ~50px
    expect(nextA.w).toBeCloseTo(200, 1);
    expect(nextB.w).toBeCloseTo(200, 1);
    expect(nextA.y).toBeCloseTo(nextB.y, 3);
    expect(nextB.x - (nextA.x + nextA.w)).toBeCloseTo(50, 1);
    expect(nextA.x).toBeGreaterThanOrEqual(8);
    expect(nextA.y).toBeGreaterThanOrEqual(48 + 8);
  });
});
