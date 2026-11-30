import { detectPlatform } from './platform';
import { invokeTauri } from './sharedHost';

export async function setNativeSurfaceBounds(
  surfaceId: string,
  logicalW: number,
  logicalH: number,
  desktopX?: number,
  desktopY?: number,
): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_surface_bounds', {
      surfaceId,
      desktopX: desktopX === undefined ? null : Math.round(desktopX),
      desktopY: desktopY === undefined ? null : Math.round(desktopY),
      logicalW,
      logicalH,
    });
  } catch (err) {
    console.warn('[PenpaAnywhere] set_surface_bounds failed:', err);
  }
}

export async function setNativeSurfaceVisible(
  surfaceId: string,
  visible: boolean,
): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_surface_visible', { surfaceId, visible });
  } catch (err) {
    console.warn('[PenpaAnywhere] set_surface_visible failed:', err);
  }
}

export async function bringNativeSurfaceToFront(surfaceId: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('bring_surface_to_front', { surfaceId });
  } catch (err) {
    console.warn('[PenpaAnywhere] bring_surface_to_front failed:', err);
  }
}

export async function setNativeSurfaceTitle(surfaceId: string, title: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('set_surface_title', { surfaceId, title });
  } catch (err) {
    console.warn('[PenpaAnywhere] set_surface_title failed:', err);
  }
}

export async function destroyNativeSurfaceWindow(surfaceId: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('destroy_surface_window', { surfaceId });
  } catch (err) {
    console.warn('[PenpaAnywhere] destroy_surface_window failed:', err);
  }
}

export async function startNativeSurfaceDrag(
  surfaceId: string,
  logicalW: number,
  logicalH: number,
): Promise<boolean> {
  if (detectPlatform() !== 'tauri') return false;
  try {
    return Boolean(
      await invokeTauri<boolean>('start_surface_drag', { surfaceId, logicalW, logicalH }),
    );
  } catch (err) {
    console.warn('[PenpaAnywhere] start_surface_drag failed:', err);
    return false;
  }
}

export async function endNativeSurfaceDrag(): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('end_surface_drag');
  } catch (err) {
    console.warn('[PenpaAnywhere] end_surface_drag failed:', err);
  }
}
