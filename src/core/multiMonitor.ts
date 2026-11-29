import { detectPlatform } from './platform';
import { invokeTauri } from './sharedHost';
import type { MonitorDescriptor } from './world';

export {
  type AppWindowRole,
  type WindowRoleDescriptor,
  sanitizeIdForWindowLabel,
  overlayLabelForMonitor,
  dockLabelForId,
  parseCurrentWindowRole,
  getExpectedWindowLabel,
} from './windowRole';

export {
  type SharedMultiMonitorHost,
  SubscriberRegistry,
  getOpenerSharedHost,
  getSharedMultiMonitorHost,
  invokeTauri,
  openLinkedWindow,
} from './sharedHost';

export {
  setNativeSurfaceBounds,
  setNativeSurfaceVisible,
  bringNativeSurfaceToFront,
  setNativeSurfaceTitle,
  destroyNativeSurfaceWindow,
  startNativeSurfaceDrag,
  endNativeSurfaceDrag,
} from './nativeSurface';

export {
  type AttachedWindowInfo,
  type AttachedWindowMoveDelta,
  type AttachedWindowVisibilityChange,
  type AttachCoordSpace,
  type AttachWindowResult,
  attachTargetToWindowUnderPoint,
  detachTargetWindow,
  detachAllWindowAttachments,
} from './windowAttach';

export async function getOsMonitors(): Promise<MonitorDescriptor[]> {
  if (detectPlatform() !== 'tauri') return [];
  try {
    const res = await invokeTauri<MonitorDescriptor[]>('get_monitors');
    return Array.isArray(res) ? res : [];
  } catch (err) {
    console.warn('[PenpaAnywhere] get_monitors failed:', err);
    return [];
  }
}

export async function setMultiMonitorEnabled(enabled: boolean): Promise<MonitorDescriptor[]> {
  if (detectPlatform() !== 'tauri') return [];
  try {
    const res = await invokeTauri<MonitorDescriptor[]>('set_multi_monitor_enabled', { enabled });
    return Array.isArray(res) ? res : [];
  } catch (err) {
    console.warn('[PenpaAnywhere] set_multi_monitor_enabled failed:', err);
    return [];
  }
}

export async function notifyViewportReady(targetLabel?: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('viewport_ready', targetLabel ? { targetLabel } : {});
  } catch (err) {
    console.warn('[PenpaAnywhere] viewport_ready failed:', err);
  }
}

export async function isAnyAppWindowFocused(): Promise<boolean> {
  if (detectPlatform() !== 'tauri') return true;
  try {
    return Boolean(await invokeTauri<boolean>('is_any_app_window_focused'));
  } catch {
    return true;
  }
}

export async function focusWindow(targetLabel?: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('focus_window', targetLabel ? { targetLabel } : {});
  } catch (err) {
    console.warn('[PenpaAnywhere] focus_window failed:', err);
  }
}
