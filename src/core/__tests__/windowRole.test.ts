import { describe, expect, it } from 'vitest';
import {
  dockLabelForId,
  getExpectedWindowLabel,
  overlayLabelForMonitor,
  parseCurrentWindowRole,
} from '../windowRole';

describe('windowRole', () => {
  it('defaults to main for empty or unknown query roles', () => {
    expect(parseCurrentWindowRole('')).toEqual({
      role: 'main',
      monitorId: null,
      gridId: null,
      surfaceId: null,
    });
    expect(parseCurrentWindowRole('?role=surface')).toEqual({
      role: 'main',
      monitorId: null,
      gridId: null,
      surfaceId: null,
    });
    expect(getExpectedWindowLabel('')).toBe('main');
  });

  it('parses viewport and dock roles and sanitizes labels consistently with Rust', () => {
    expect(parseCurrentWindowRole('?role=viewport&monitorId=%5C%5C.%5CDISPLAY2')).toEqual({
      role: 'viewport',
      monitorId: '\\\\.\\DISPLAY2',
      gridId: null,
      surfaceId: null,
    });
    expect(getExpectedWindowLabel('?role=viewport&monitorId=%5C%5C.%5CDISPLAY2')).toBe(
      'overlay-DISPLAY2',
    );
    expect(overlayLabelForMonitor('\\\\.\\DISPLAY2')).toBe('overlay-DISPLAY2');

    expect(parseCurrentWindowRole('?role=dock&gridId=grid_primary')).toEqual({
      role: 'dock',
      monitorId: null,
      gridId: 'grid_primary',
      surfaceId: 'dock-grid_primary',
    });
    expect(getExpectedWindowLabel('?role=dock&gridId=grid_primary')).toBe('dock-grid_primary');
    expect(dockLabelForId('grid_primary')).toBe('dock-grid_primary');
    expect(dockLabelForId('dock-grid_primary')).toBe('dock-grid_primary');
  });
});
