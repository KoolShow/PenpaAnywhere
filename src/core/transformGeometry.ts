import {
  computeHomography,
  isConvexQuad,
  quadToBoundingRect,
  rectToQuad,
  type Point2D,
  type Rect2D,
} from './homography';
import {
  applyRectCropDrag,
  cloneQuad,
  type MediaCrop,
  type QuadMode,
  type ResizeHandle,
} from './canvasItems';

export type RectEdge = 'top' | 'right' | 'bottom' | 'left';
export const EDGE_NAMES: [RectEdge, RectEdge, RectEdge, RectEdge] = ['top', 'right', 'bottom', 'left'];
export const CORNER_HANDLES: [ResizeHandle, ResizeHandle, ResizeHandle, ResizeHandle] = ['nw', 'ne', 'se', 'sw'];
export const EDGE_HANDLES: [ResizeHandle, ResizeHandle, ResizeHandle, ResizeHandle] = ['n', 'e', 's', 'w'];

export const MIN_RECT_SIZE = 48;
export const MIN_FREE_EDGE = 24;

export interface ActiveQuadDrag {
  pointerId: number;
  pointerType: string;
  kind: 'corner' | 'edge';
  index: number;
  startPointer: Point2D;
  currentPointer: Point2D;
  grabOffset: Point2D;
}

export interface SafeBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface QuadDragModifiers {
  shiftPressed: boolean;
  altPressed: boolean;
}

export const UNBOUNDED_WORLD_BOUNDS: SafeBounds = {
  minX: -1e6,
  minY: -1e6,
  maxX: 1e6,
  maxY: 1e6,
};

export function clampVal(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export function clampPoint(p: Point2D, b: SafeBounds): Point2D {
  return { x: clampVal(p.x, b.minX, b.maxX), y: clampVal(p.y, b.minY, b.maxY) };
}

export function subPt(a: Point2D, b: Point2D): Point2D {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function lerpPt(a: Point2D, b: Point2D, t: number): Point2D {
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

export function cross2(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

export function intersectLines(p1: Point2D, d1: Point2D, p2: Point2D, d2: Point2D): Point2D | null {
  const denom = cross2(d1.x, d1.y, d2.x, d2.y);
  if (Math.abs(denom) < 1e-6) return null;
  const rx = p2.x - p1.x;
  const ry = p2.y - p1.y;
  const t = cross2(rx, ry, d2.x, d2.y) / denom;
  if (!Number.isFinite(t)) return null;
  return { x: p1.x + t * d1.x, y: p1.y + t * d1.y };
}

export function quadCentroid(c: [Point2D, Point2D, Point2D, Point2D]): Point2D {
  return {
    x: (c[0].x + c[1].x + c[2].x + c[3].x) * 0.25,
    y: (c[0].y + c[1].y + c[2].y + c[3].y) * 0.25,
  };
}

export function sameEdgeDirections(
  base: [Point2D, Point2D, Point2D, Point2D],
  cand: [Point2D, Point2D, Point2D, Point2D],
): boolean {
  for (let i = 0; i < 4; i++) {
    const b0 = base[i];
    const b1 = base[(i + 1) % 4];
    const c0 = cand[i];
    const c1 = cand[(i + 1) % 4];
    const dot = (c1.x - c0.x) * (b1.x - b0.x) + (c1.y - c0.y) * (b1.y - b0.y);
    if (dot <= 0) return false;
  }
  return true;
}

export function isValidQuadInBounds(
  pts: [Point2D, Point2D, Point2D, Point2D],
  bounds: SafeBounds,
): boolean {
  for (let i = 0; i < 4; i++) {
    const p = pts[i];
    if (
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      p.x < bounds.minX - 0.5 ||
      p.x > bounds.maxX + 0.5 ||
      p.y < bounds.minY - 0.5 ||
      p.y > bounds.maxY + 0.5
    ) {
      return false;
    }
    const q = pts[(i + 1) % 4];
    if (Math.hypot(q.x - p.x, q.y - p.y) < MIN_FREE_EDGE) return false;
  }
  return isConvexQuad(pts);
}

export function solveMaxValidAlpha(
  evalAt: (alpha: number) => [Point2D, Point2D, Point2D, Point2D] | null,
  bounds: SafeBounds,
  extraCheck?: (cand: [Point2D, Point2D, Point2D, Point2D]) => boolean,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const isOk = (
    c: [Point2D, Point2D, Point2D, Point2D] | null,
  ): c is [Point2D, Point2D, Point2D, Point2D] =>
    !!c && isValidQuadInBounds(c, bounds) && (!extraCheck || extraCheck(c));

  const full = evalAt(1);
  if (isOk(full)) return full;

  let lo = 0;
  let hi = 1;
  let best: [Point2D, Point2D, Point2D, Point2D] | null = null;
  for (let iter = 0; iter < 18; iter++) {
    const mid = (lo + hi) * 0.5;
    const cand = evalAt(mid);
    if (isOk(cand)) {
      best = cand;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return best;
}

export function makeRectCorners(
  left: number,
  right: number,
  top: number,
  bottom: number,
): [Point2D, Point2D, Point2D, Point2D] {
  return [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
}

export function applySingleRectDrag(
  drag: ActiveQuadDrag,
  base: [Point2D, Point2D, Point2D, Point2D],
  bounds: SafeBounds,
  modifiers: QuadDragModifiers,
): [Point2D, Point2D, Point2D, Point2D] {
  const { shiftPressed, altPressed } = modifiers;
  const L0 = Math.min(base[0].x, base[3].x);
  const R0 = Math.max(base[1].x, base[2].x);
  const T0 = Math.min(base[0].y, base[1].y);
  const B0 = Math.max(base[2].y, base[3].y);
  const W0 = Math.max(MIN_RECT_SIZE, R0 - L0);
  const H0 = Math.max(MIN_RECT_SIZE, B0 - T0);
  const cx0 = (L0 + R0) * 0.5;
  const cy0 = (T0 + B0) * 0.5;

  if (drag.kind === 'corner') {
    const idx = drag.index;
    const sx = idx === 1 || idx === 2 ? 1 : -1;
    const sy = idx === 2 || idx === 3 ? 1 : -1;
    // Touch corner drag defaults to preserving aspect ratio; mouse/pen defaults to free stretch (Shift toggles)
    const keepAspect = drag.pointerType === 'touch' ? !shiftPressed : shiftPressed;
    const target = {
      x: drag.currentPointer.x + drag.grabOffset.x,
      y: drag.currentPointer.y + drag.grabOffset.y,
    };

    if (keepAspect && altPressed) {
      const hw0 = W0 * 0.5;
      const hh0 = H0 * 0.5;
      const vx = sx * (target.x - cx0);
      const vy = sy * (target.y - cy0);
      const maxHw = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cx0 - bounds.minX, bounds.maxX - cx0));
      const maxHh = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cy0 - bounds.minY, bounds.maxY - cy0));
      const sMax = Math.min(maxHw / hw0, maxHh / hh0);
      const sMin = Math.min(sMax, Math.max(MIN_RECT_SIZE / W0, MIN_RECT_SIZE / H0));
      const rawS = (vx * hw0 + vy * hh0) / (hw0 * hw0 + hh0 * hh0);
      const s = clampVal(rawS, sMin, sMax);
      return makeRectCorners(cx0 - hw0 * s, cx0 + hw0 * s, cy0 - hh0 * s, cy0 + hh0 * s);
    }

    if (keepAspect) {
      const ax = sx > 0 ? L0 : R0;
      const ay = sy > 0 ? T0 : B0;
      const vx = sx * (target.x - ax);
      const vy = sy * (target.y - ay);
      const maxW = Math.max(MIN_RECT_SIZE, sx > 0 ? bounds.maxX - ax : ax - bounds.minX);
      const maxH = Math.max(MIN_RECT_SIZE, sy > 0 ? bounds.maxY - ay : ay - bounds.minY);
      const sMax = Math.min(maxW / W0, maxH / H0);
      const sMin = Math.min(sMax, Math.max(MIN_RECT_SIZE / W0, MIN_RECT_SIZE / H0));
      const rawS = (vx * W0 + vy * H0) / (W0 * W0 + H0 * H0);
      const s = clampVal(rawS, sMin, sMax);
      const nw = W0 * s;
      const nh = H0 * s;
      return makeRectCorners(
        sx > 0 ? ax : ax - nw,
        sx > 0 ? ax + nw : ax,
        sy > 0 ? ay : ay - nh,
        sy > 0 ? ay + nh : ay,
      );
    }

    if (altPressed) {
      const maxHw = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cx0 - bounds.minX, bounds.maxX - cx0));
      const maxHh = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cy0 - bounds.minY, bounds.maxY - cy0));
      const hw = clampVal(sx * (target.x - cx0), MIN_RECT_SIZE * 0.5, maxHw);
      const hh = clampVal(sy * (target.y - cy0), MIN_RECT_SIZE * 0.5, maxHh);
      return makeRectCorners(cx0 - hw, cx0 + hw, cy0 - hh, cy0 + hh);
    }

    const nx = clampVal(target.x, bounds.minX, bounds.maxX);
    const ny = clampVal(target.y, bounds.minY, bounds.maxY);
    let left = L0;
    let right = R0;
    let top = T0;
    let bottom = B0;
    if (idx === 0) {
      left = Math.min(nx, R0 - MIN_RECT_SIZE);
      top = Math.min(ny, B0 - MIN_RECT_SIZE);
    } else if (idx === 1) {
      right = Math.max(nx, L0 + MIN_RECT_SIZE);
      top = Math.min(ny, B0 - MIN_RECT_SIZE);
    } else if (idx === 2) {
      right = Math.max(nx, L0 + MIN_RECT_SIZE);
      bottom = Math.max(ny, T0 + MIN_RECT_SIZE);
    } else if (idx === 3) {
      left = Math.min(nx, R0 - MIN_RECT_SIZE);
      bottom = Math.max(ny, T0 + MIN_RECT_SIZE);
    }
    return makeRectCorners(left, right, top, bottom);
  }

  const edge = EDGE_NAMES[drag.index];
  const dx = drag.currentPointer.x - drag.startPointer.x;
  const dy = drag.currentPointer.y - drag.startPointer.y;
  let left = L0;
  let right = R0;
  let top = T0;
  let bottom = B0;

  if (altPressed) {
    const maxHw = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cx0 - bounds.minX, bounds.maxX - cx0));
    const maxHh = Math.max(MIN_RECT_SIZE * 0.5, Math.min(cy0 - bounds.minY, bounds.maxY - cy0));
    if (edge === 'top' || edge === 'bottom') {
      const hh = clampVal(H0 * 0.5 + (edge === 'bottom' ? dy : -dy), MIN_RECT_SIZE * 0.5, maxHh);
      return makeRectCorners(L0, R0, cy0 - hh, cy0 + hh);
    }
    const hw = clampVal(W0 * 0.5 + (edge === 'right' ? dx : -dx), MIN_RECT_SIZE * 0.5, maxHw);
    return makeRectCorners(cx0 - hw, cx0 + hw, T0, B0);
  }

  if (edge === 'top') top = clampVal(T0 + dy, bounds.minY, B0 - MIN_RECT_SIZE);
  else if (edge === 'bottom') bottom = clampVal(B0 + dy, T0 + MIN_RECT_SIZE, bounds.maxY);
  else if (edge === 'left') left = clampVal(L0 + dx, bounds.minX, R0 - MIN_RECT_SIZE);
  else if (edge === 'right') right = clampVal(R0 + dx, L0 + MIN_RECT_SIZE, bounds.maxX);
  return makeRectCorners(left, right, top, bottom);
}

export function applySingleFreeDrag(
  drag: ActiveQuadDrag,
  base: [Point2D, Point2D, Point2D, Point2D],
  bounds: SafeBounds,
  modifiers: QuadDragModifiers,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const { shiftPressed, altPressed } = modifiers;
  if (drag.kind === 'corner') {
    const idx = drag.index;
    const opp = (idx + 2) % 4;
    const adjA = (idx + 3) % 4;
    const adjB = (idx + 1) % 4;
    const target = clampPoint(
      {
        x: drag.currentPointer.x + drag.grabOffset.x,
        y: drag.currentPointer.y + drag.grabOffset.y,
      },
      bounds,
    );

    if (shiftPressed && altPressed) {
      const c0 = quadCentroid(base);
      const v0 = subPt(base[idx], c0);
      const v0Sq = v0.x * v0.x + v0.y * v0.y;
      const vt = subPt(target, c0);
      const rawS = v0Sq > 1e-6 ? (vt.x * v0.x + vt.y * v0.y) / v0Sq : 1;
      return solveMaxValidAlpha(
        (alpha) => {
          const s = 1 + alpha * (rawS - 1);
          if (s <= 0.01) return null;
          return [
            { x: c0.x + (base[0].x - c0.x) * s, y: c0.y + (base[0].y - c0.y) * s },
            { x: c0.x + (base[1].x - c0.x) * s, y: c0.y + (base[1].y - c0.y) * s },
            { x: c0.x + (base[2].x - c0.x) * s, y: c0.y + (base[2].y - c0.y) * s },
            { x: c0.x + (base[3].x - c0.x) * s, y: c0.y + (base[3].y - c0.y) * s },
          ];
        },
        bounds,
        (cand) => sameEdgeDirections(base, cand),
      );
    }

    if (shiftPressed) {
      const O = base[opp];
      const A0 = base[adjA];
      const B0 = base[adjB];
      const C0 = base[idx];
      const dOA = subPt(A0, O);
      const dOB = subPt(B0, O);
      const dCA = subPt(A0, C0);
      const dCB = subPt(B0, C0);
      return solveMaxValidAlpha(
        (alpha) => {
          const Q = lerpPt(C0, target, alpha);
          const nextA = intersectLines(O, dOA, Q, dCA);
          const nextB = intersectLines(O, dOB, Q, dCB);
          if (!nextA || !nextB) return null;
          const cand = cloneQuad(base);
          cand[opp] = { ...O };
          cand[idx] = Q;
          cand[adjA] = nextA;
          cand[adjB] = nextB;
          return cand;
        },
        bounds,
        (cand) => sameEdgeDirections(base, cand),
      );
    }

    if (altPressed) {
      const d = subPt(target, base[idx]);
      return solveMaxValidAlpha((alpha) => {
        const cand = cloneQuad(base);
        cand[idx] = { x: base[idx].x + d.x * alpha, y: base[idx].y + d.y * alpha };
        cand[opp] = { x: base[opp].x - d.x * alpha, y: base[opp].y - d.y * alpha };
        return cand;
      }, bounds);
    }

    const direct = cloneQuad(base);
    direct[idx] = target;
    if (isValidQuadInBounds(direct, bounds)) return direct;
    return solveMaxValidAlpha((alpha) => {
      const cand = cloneQuad(base);
      cand[idx] = lerpPt(base[idx], target, alpha);
      return cand;
    }, bounds);
  }

  const i0 = drag.index;
  const i1 = (i0 + 1) % 4;
  const j0 = (i0 + 2) % 4;
  const j1 = (i0 + 3) % 4;
  const d = subPt(drag.currentPointer, drag.startPointer);

  if (shiftPressed && altPressed) {
    const eDir = subPt(base[i1], base[i0]);
    const oppDir = subPt(base[j1], base[j0]);
    const adj0Dir = subPt(base[i0], base[j1]);
    const adj1Dir = subPt(base[i1], base[j0]);
    return solveMaxValidAlpha(
      (alpha) => {
        const pDrag = { x: base[i0].x + d.x * alpha, y: base[i0].y + d.y * alpha };
        const pOpp = { x: base[j0].x - d.x * alpha, y: base[j0].y - d.y * alpha };
        const newI0 = intersectLines(base[j1], adj0Dir, pDrag, eDir);
        const newI1 = intersectLines(base[j0], adj1Dir, pDrag, eDir);
        const newJ0 = intersectLines(base[j0], adj1Dir, pOpp, oppDir);
        const newJ1 = intersectLines(base[j1], adj0Dir, pOpp, oppDir);
        if (!newI0 || !newI1 || !newJ0 || !newJ1) return null;
        const cand = cloneQuad(base);
        cand[i0] = newI0;
        cand[i1] = newI1;
        cand[j0] = newJ0;
        cand[j1] = newJ1;
        return cand;
      },
      bounds,
      (cand) => sameEdgeDirections(base, cand),
    );
  }

  if (shiftPressed) {
    const eDir = subPt(base[i1], base[i0]);
    const adj0Dir = subPt(base[i0], base[j1]);
    const adj1Dir = subPt(base[i1], base[j0]);
    return solveMaxValidAlpha(
      (alpha) => {
        const pDrag = { x: base[i0].x + d.x * alpha, y: base[i0].y + d.y * alpha };
        const newI0 = intersectLines(base[j1], adj0Dir, pDrag, eDir);
        const newI1 = intersectLines(base[j0], adj1Dir, pDrag, eDir);
        if (!newI0 || !newI1) return null;
        const cand = cloneQuad(base);
        cand[i0] = newI0;
        cand[i1] = newI1;
        cand[j0] = { ...base[j0] };
        cand[j1] = { ...base[j1] };
        return cand;
      },
      bounds,
      (cand) => sameEdgeDirections(base, cand),
    );
  }

  if (altPressed) {
    return solveMaxValidAlpha((alpha) => {
      const cand = cloneQuad(base);
      cand[i0] = { x: base[i0].x + d.x * alpha, y: base[i0].y + d.y * alpha };
      cand[i1] = { x: base[i1].x + d.x * alpha, y: base[i1].y + d.y * alpha };
      cand[j0] = { x: base[j0].x - d.x * alpha, y: base[j0].y - d.y * alpha };
      cand[j1] = { x: base[j1].x - d.x * alpha, y: base[j1].y - d.y * alpha };
      return cand;
    }, bounds);
  }

  return solveMaxValidAlpha((alpha) => {
    const cand = cloneQuad(base);
    cand[i0] = clampPoint({ x: base[i0].x + d.x * alpha, y: base[i0].y + d.y * alpha }, bounds);
    cand[i1] = clampPoint({ x: base[i1].x + d.x * alpha, y: base[i1].y + d.y * alpha }, bounds);
    return cand;
  }, bounds);
}

export function applyMultiTouchRectDrag(
  drags: ActiveQuadDrag[],
  base: [Point2D, Point2D, Point2D, Point2D],
  bounds: SafeBounds,
): [Point2D, Point2D, Point2D, Point2D] {
  const L0 = Math.min(base[0].x, base[3].x);
  const R0 = Math.max(base[1].x, base[2].x);
  const T0 = Math.min(base[0].y, base[1].y);
  const B0 = Math.max(base[2].y, base[3].y);
  const leftVals: number[] = [];
  const rightVals: number[] = [];
  const topVals: number[] = [];
  const bottomVals: number[] = [];

  for (const drag of drags) {
    if (drag.kind === 'corner') {
      const tx = clampVal(drag.currentPointer.x + drag.grabOffset.x, bounds.minX, bounds.maxX);
      const ty = clampVal(drag.currentPointer.y + drag.grabOffset.y, bounds.minY, bounds.maxY);
      if (drag.index === 0 || drag.index === 3) leftVals.push(tx);
      if (drag.index === 1 || drag.index === 2) rightVals.push(tx);
      if (drag.index === 0 || drag.index === 1) topVals.push(ty);
      if (drag.index === 2 || drag.index === 3) bottomVals.push(ty);
    } else {
      const dx = drag.currentPointer.x - drag.startPointer.x;
      const dy = drag.currentPointer.y - drag.startPointer.y;
      const edge = EDGE_NAMES[drag.index];
      if (edge === 'top') topVals.push(clampVal(T0 + dy, bounds.minY, bounds.maxY));
      else if (edge === 'bottom') bottomVals.push(clampVal(B0 + dy, bounds.minY, bounds.maxY));
      else if (edge === 'left') leftVals.push(clampVal(L0 + dx, bounds.minX, bounds.maxX));
      else if (edge === 'right') rightVals.push(clampVal(R0 + dx, bounds.minX, bounds.maxX));
    }
  }

  const avg = (arr: number[], fallback: number) =>
    arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : fallback;

  let left = avg(leftVals, L0);
  let right = avg(rightVals, R0);
  let top = avg(topVals, T0);
  let bottom = avg(bottomVals, B0);

  if (right - left < MIN_RECT_SIZE) {
    if (leftVals.length && rightVals.length) {
      const mid = clampVal(
        (left + right) * 0.5,
        bounds.minX + MIN_RECT_SIZE * 0.5,
        bounds.maxX - MIN_RECT_SIZE * 0.5,
      );
      left = mid - MIN_RECT_SIZE * 0.5;
      right = mid + MIN_RECT_SIZE * 0.5;
    } else if (leftVals.length) {
      left = Math.max(bounds.minX, right - MIN_RECT_SIZE);
    } else {
      right = Math.min(bounds.maxX, left + MIN_RECT_SIZE);
    }
  }

  if (bottom - top < MIN_RECT_SIZE) {
    if (topVals.length && bottomVals.length) {
      const mid = clampVal(
        (top + bottom) * 0.5,
        bounds.minY + MIN_RECT_SIZE * 0.5,
        bounds.maxY - MIN_RECT_SIZE * 0.5,
      );
      top = mid - MIN_RECT_SIZE * 0.5;
      bottom = mid + MIN_RECT_SIZE * 0.5;
    } else if (topVals.length) {
      top = Math.max(bounds.minY, bottom - MIN_RECT_SIZE);
    } else {
      bottom = Math.min(bounds.maxY, top + MIN_RECT_SIZE);
    }
  }

  return makeRectCorners(left, right, top, bottom);
}

export function applyMultiTouchFreeDrag(
  drags: ActiveQuadDrag[],
  base: [Point2D, Point2D, Point2D, Point2D],
  currentCorners: [Point2D, Point2D, Point2D, Point2D],
  bounds: SafeBounds,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const cornerTargets = new Map<number, Point2D>();
  const edgeDeltas = new Map<number, Point2D>();

  for (const drag of drags) {
    if (drag.kind === 'corner') {
      cornerTargets.set(
        drag.index,
        clampPoint(
          {
            x: drag.currentPointer.x + drag.grabOffset.x,
            y: drag.currentPointer.y + drag.grabOffset.y,
          },
          bounds,
        ),
      );
    } else {
      edgeDeltas.set(drag.index, subPt(drag.currentPointer, drag.startPointer));
    }
  }

  const target = cloneQuad(base);
  for (let v = 0; v < 4; v++) {
    const explicit = cornerTargets.get(v);
    if (explicit) {
      target[v] = explicit;
      continue;
    }
    const ePrev = (v + 3) % 4;
    const eNext = v;
    const dPrev = edgeDeltas.get(ePrev);
    const dNext = edgeDeltas.get(eNext);
    if (dPrev && dNext) {
      const prevDir = subPt(base[v], base[ePrev]);
      const nextDir = subPt(base[(v + 1) % 4], base[v]);
      const pPrev = { x: base[v].x + dPrev.x, y: base[v].y + dPrev.y };
      const pNext = { x: base[v].x + dNext.x, y: base[v].y + dNext.y };
      const inter = intersectLines(pPrev, prevDir, pNext, nextDir);
      target[v] = clampPoint(
        inter ?? { x: base[v].x + (dPrev.x + dNext.x) * 0.5, y: base[v].y + (dPrev.y + dNext.y) * 0.5 },
        bounds,
      );
    } else if (dPrev) {
      target[v] = clampPoint({ x: base[v].x + dPrev.x, y: base[v].y + dPrev.y }, bounds);
    } else if (dNext) {
      target[v] = clampPoint({ x: base[v].x + dNext.x, y: base[v].y + dNext.y }, bounds);
    }
  }

  if (isValidQuadInBounds(target, bounds)) return target;

  const startValid = cloneQuad(currentCorners);
  return solveMaxValidAlpha(
    (alpha) => [
      lerpPt(startValid[0], target[0], alpha),
      lerpPt(startValid[1], target[1], alpha),
      lerpPt(startValid[2], target[2], alpha),
      lerpPt(startValid[3], target[3], alpha),
    ],
    bounds,
  );
}

/** Translate every vertex of a quad uniformly in world space. */
export function translateQuad(
  corners: [Point2D, Point2D, Point2D, Point2D],
  dx: number,
  dy: number,
): [Point2D, Point2D, Point2D, Point2D] {
  return [
    { x: corners[0].x + dx, y: corners[0].y + dy },
    { x: corners[1].x + dx, y: corners[1].y + dy },
    { x: corners[2].x + dx, y: corners[2].y + dy },
    { x: corners[3].x + dx, y: corners[3].y + dy },
  ];
}

/** Keyboard spatial nudge for a corner handle in rect or free mode. */
export function nudgeQuadCorner(
  base: [Point2D, Point2D, Point2D, Point2D],
  quadMode: QuadMode,
  cornerIndex: number,
  dx: number,
  dy: number,
  bounds: SafeBounds = UNBOUNDED_WORLD_BOUNDS,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const pt = base[cornerIndex];
  if (!pt) return null;
  const syntheticDrag: ActiveQuadDrag = {
    pointerId: -1,
    pointerType: 'keyboard',
    kind: 'corner',
    index: cornerIndex,
    startPointer: { ...pt },
    currentPointer: { x: pt.x + dx, y: pt.y + dy },
    grabOffset: { x: 0, y: 0 },
  };
  if (quadMode === 'rect') {
    return applySingleRectDrag(syntheticDrag, base, bounds, { shiftPressed: false, altPressed: false });
  }
  return applySingleFreeDrag(syntheticDrag, base, bounds, { shiftPressed: false, altPressed: false });
}

/** Keyboard spatial nudge for an edge handle in rect or free mode. */
export function nudgeQuadEdge(
  base: [Point2D, Point2D, Point2D, Point2D],
  quadMode: QuadMode,
  edgeIndex: number,
  dx: number,
  dy: number,
  bounds: SafeBounds = UNBOUNDED_WORLD_BOUNDS,
): [Point2D, Point2D, Point2D, Point2D] | null {
  const i0 = edgeIndex % 4;
  const i1 = (i0 + 1) % 4;
  const mid = {
    x: (base[i0].x + base[i1].x) * 0.5,
    y: (base[i0].y + base[i1].y) * 0.5,
  };
  const syntheticDrag: ActiveQuadDrag = {
    pointerId: -1,
    pointerType: 'keyboard',
    kind: 'edge',
    index: i0,
    startPointer: { ...mid },
    currentPointer: { x: mid.x + dx, y: mid.y + dy },
    grabOffset: { x: 0, y: 0 },
  };
  if (quadMode === 'rect') {
    return applySingleRectDrag(syntheticDrag, base, bounds, { shiftPressed: false, altPressed: false });
  }
  return applySingleFreeDrag(syntheticDrag, base, bounds, { shiftPressed: false, altPressed: false });
}

/** Keyboard spatial nudge for a crop handle using the shared crop-drag solver. */
export function nudgeCropHandle(
  fullRect: Rect2D,
  baseCrop: MediaCrop,
  handle: ResizeHandle,
  dxWorld: number,
  dyWorld: number,
): { crop: MediaCrop; croppedRect: Rect2D } {
  const res = applyRectCropDrag(fullRect, baseCrop, handle, dxWorld, dyWorld);
  return { crop: res.crop, croppedRect: res.rect };
}

/** Build corner + edge SVG geometry metadata for a viewport quad. */
export function computeHandleOverlayGeometry(
  corners: [Point2D, Point2D, Point2D, Point2D],
  cropFreeCorners?: [Point2D, Point2D, Point2D, Point2D] | null,
) {
  const c = cropFreeCorners ?? corners;
  const bbox = quadToBoundingRect(c, 1);
  return { c, bbox };
}

export { computeHomography, rectToQuad };
