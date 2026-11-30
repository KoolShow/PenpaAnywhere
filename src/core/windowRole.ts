export type AppWindowRole = 'main' | 'viewport' | 'dock';

export interface WindowRoleDescriptor {
  role: AppWindowRole;
  monitorId: string | null;
  gridId: string | null;
  surfaceId: string | null;
}

export function sanitizeIdForWindowLabel(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.length > 0 ? cleaned : 'default';
}

export function overlayLabelForMonitor(monitorId: string): string {
  return `overlay-${sanitizeIdForWindowLabel(monitorId)}`;
}

export function dockLabelForId(surfaceId: string): string {
  const trimmed = surfaceId.startsWith('dock-') ? surfaceId.slice('dock-'.length) : surfaceId;
  return `dock-${sanitizeIdForWindowLabel(trimmed)}`;
}

/**
 * Parse the current window's role from URL query parameters (`?role=viewport|dock`).
 * Accepts an optional `search` string for pure unit testing.
 */
export function parseCurrentWindowRole(search?: string): WindowRoleDescriptor {
  const query = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  if (!query) {
    return { role: 'main', monitorId: null, gridId: null, surfaceId: null };
  }
  const params = new URLSearchParams(query);
  const rawRole = params.get('role');
  if (rawRole === 'viewport') {
    return {
      role: 'viewport',
      monitorId: params.get('monitorId'),
      gridId: null,
      surfaceId: null,
    };
  }
  if (rawRole === 'dock') {
    const gridId = params.get('gridId');
    const surfaceId = params.get('surfaceId') ?? (gridId ? `dock-${gridId}` : null);
    return {
      role: 'dock',
      monitorId: null,
      gridId,
      surfaceId,
    };
  }
  return { role: 'main', monitorId: null, gridId: null, surfaceId: null };
}

/**
 * Compute the deterministic Tauri window label for the current window based on its URL role.
 */
export function getExpectedWindowLabel(search?: string): string {
  const desc = parseCurrentWindowRole(search);
  if (desc.role === 'viewport' && desc.monitorId) {
    return overlayLabelForMonitor(desc.monitorId);
  }
  if (desc.role === 'dock' && desc.surfaceId) {
    return dockLabelForId(desc.surfaceId);
  }
  return 'main';
}
