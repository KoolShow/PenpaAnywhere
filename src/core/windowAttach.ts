import { detectPlatform } from './platform';
import { invokeTauri } from './sharedHost';
import type { DesktopRect } from './world';

export interface AttachedWindowInfo {
  handle: number;
  title: string;
  rect: DesktopRect;
}

export interface AttachedWindowMoveDelta {
  targetId: string;
  dxDesktop: number;
  dyDesktop: number;
  dxCss: number;
  dyCss: number;
}

export interface AttachedWindowVisibilityChange {
  targetId: string;
  visible: boolean;
}

export type AttachCoordSpace = 'desktop' | 'main_viewport';

export type AttachWindowResult =
  | { status: 'attached'; info: AttachedWindowInfo }
  | { status: 'not_found' }
  | { status: 'error'; message: string };

export async function attachTargetToWindowUnderPoint(
  targetId: string,
  x: number,
  y: number,
  coordSpace: AttachCoordSpace,
): Promise<AttachWindowResult> {
  if (detectPlatform() !== 'tauri') {
    return { status: 'not_found' };
  }
  try {
    const res = await invokeTauri<AttachedWindowInfo | null>(
      'attach_target_to_window_under_point',
      { targetId, x, y, coordSpace },
    );
    if (!res) {
      return { status: 'not_found' };
    }
    return { status: 'attached', info: res };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[PenpaAnywhere] attach_target_to_window_under_point failed:', message);
    return { status: 'error', message };
  }
}

export async function detachTargetWindow(targetId: string): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('detach_target_window', { targetId });
  } catch (err) {
    console.warn('[PenpaAnywhere] detach_target_window failed:', err);
  }
}

export async function detachAllWindowAttachments(): Promise<void> {
  if (detectPlatform() !== 'tauri') return;
  try {
    await invokeTauri('detach_all_window_attachments');
  } catch (err) {
    console.warn('[PenpaAnywhere] detach_all_window_attachments failed:', err);
  }
}
