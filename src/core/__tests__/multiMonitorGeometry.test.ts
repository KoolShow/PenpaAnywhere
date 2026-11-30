import { describe, expect, it } from 'vitest';
import {
  clampQuadToVisibleMonitors,
  desktopQuadToMonitorCss,
  findMonitorContainingDesktopPoint,
  findOwnerMonitorForDesktopQuad,
  monitorCssQuadToDesktop,
  quadCentroid,
  quadIntersectsMonitor,
  rescaleDesktopQuadForMonitorChange,
  type MonitorDescriptor,
} from '../world';
import type { Point2D } from '../homography';

const LEFT_1X: MonitorDescriptor = {
  id: '\\\\.\\DISPLAY2',
  name: 'DISPLAY2',
  desktopRect: { x: -1920, y: 0, w: 1920, h: 1080 },
  workArea: { x: -1920, y: 0, w: 1920, h: 1040 },
  scale: 1,
  isPrimary: false,
  isLaunch: false,
};

const RIGHT_15X: MonitorDescriptor = {
  id: '\\\\.\\DISPLAY1',
  name: 'DISPLAY1',
  desktopRect: { x: 0, y: 0, w: 3840, h: 2160 },
  workArea: { x: 0, y: 0, w: 3840, h: 2088 },
  scale: 1.5,
  isPrimary: true,
  isLaunch: true,
};

const MONITORS = [LEFT_1X, RIGHT_15X];

describe('multi-monitor desktop geometry', () => {
  it('round-trips monitor CSS <-> desktop coordinates across negative origins and HiDPI scales', () => {
    const cssQuad: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 100, y: 200 },
      { x: 500, y: 200 },
      { x: 500, y: 600 },
      { x: 100, y: 600 },
    ];
    const desktopRight = monitorCssQuadToDesktop(cssQuad, RIGHT_15X);
    expect(desktopRight[0]).toEqual({ x: 150, y: 300 });
    expect(desktopQuadToMonitorCss(desktopRight, RIGHT_15X)).toEqual(cssQuad);

    const desktopLeft = monitorCssQuadToDesktop(cssQuad, LEFT_1X);
    expect(desktopLeft[0]).toEqual({ x: -1820, y: 200 });
    expect(desktopQuadToMonitorCss(desktopLeft, LEFT_1X)).toEqual(cssQuad);
  });

  it('finds containing and nearest monitors across negative coordinates and voids', () => {
    expect(findMonitorContainingDesktopPoint({ x: -500, y: 400 }, MONITORS)?.id).toBe(LEFT_1X.id);
    expect(findMonitorContainingDesktopPoint({ x: 1000, y: 400 }, MONITORS)?.id).toBe(RIGHT_15X.id);
    // Point in void below left monitor resolves to nearest monitor (left)
    expect(findMonitorContainingDesktopPoint({ x: -500, y: 1500 }, MONITORS)?.id).toBe(LEFT_1X.id);
  });

  it('computes quad owner monitor and monitor intersection with margin', () => {
    const q: [Point2D, Point2D, Point2D, Point2D] = [
      { x: -100, y: 100 },
      { x: 100, y: 100 },
      { x: 100, y: 300 },
      { x: -100, y: 300 },
    ];
    expect(quadCentroid(q)).toEqual({ x: 0, y: 200 });
    expect(findOwnerMonitorForDesktopQuad(q, MONITORS)?.id).toBe(RIGHT_15X.id);
    expect(quadIntersectsMonitor(q, LEFT_1X, 0)).toBe(true);
    expect(quadIntersectsMonitor(q, RIGHT_15X, 0)).toBe(true);
  });

  it('rescales quads proportionally around pivot on mixed-DPI monitor transition', () => {
    const q: [Point2D, Point2D, Point2D, Point2D] = [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 200 },
      { x: 0, y: 200 },
    ];
    const scaled = rescaleDesktopQuadForMonitorChange(q, 1.0, 1.5, { x: 100, y: 100 });
    expect(scaled[0]).toEqual({ x: -50, y: -50 });
    expect(scaled[2]).toEqual({ x: 250, y: 250 });
  });

  it('clamps stranded off-screen quads back onto the nearest connected monitor work area', () => {
    const stranded: [Point2D, Point2D, Point2D, Point2D] = [
      { x: -5000, y: 100 },
      { x: -4600, y: 100 },
      { x: -4600, y: 500 },
      { x: -5000, y: 500 },
    ];
    const recovered = clampQuadToVisibleMonitors(stranded, [RIGHT_15X]);
    expect(quadIntersectsMonitor(recovered, RIGHT_15X, 0)).toBe(true);
    const c = quadCentroid(recovered);
    expect(c.x).toBeCloseTo(RIGHT_15X.workArea.x + RIGHT_15X.workArea.w * 0.5, 5);
    expect(c.y).toBeCloseTo(RIGHT_15X.workArea.y + RIGHT_15X.workArea.h * 0.5, 5);
  });
});
