import { ref } from 'vue';

interface NotificationAnchor {
  x: number;
  y: number;
  monitorId?: string | null;
}

export interface HostNotification {
  message: string;
  key: number;
  anchorX: number | null;
  anchorY: number | null;
  monitorId: string | null;
}

const activeNotification = ref<HostNotification | null>(null);
let dismissTimer = 0;
let seq = 0;
let lastAnchor: NotificationAnchor | null = null;
let lastAnchorTs = 0;

const ANCHOR_MAX_AGE_MS = 1800;

export function recordInteractionAnchor(x: number, y: number, monitorId?: string | null): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  lastAnchor = { x, y, monitorId: monitorId ?? null };
  lastAnchorTs = performance.now();
}

export function installInteractionAnchorTracker(getMonitorId?: () => string | null): () => void {
  if (typeof window === 'undefined') return () => {};
  const onPointer = (ev: PointerEvent) => {
    recordInteractionAnchor(ev.clientX, ev.clientY, getMonitorId?.() ?? null);
  };
  window.addEventListener('pointerdown', onPointer, true);
  window.addEventListener('pointerup', onPointer, true);
  return () => {
    window.removeEventListener('pointerdown', onPointer, true);
    window.removeEventListener('pointerup', onPointer, true);
  };
}

export function showNotification(
  message: string,
  opts?: {
    anchorX?: number | null;
    anchorY?: number | null;
    monitorId?: string | null;
    durationMs?: number;
  },
): void {
  if (!message) return;
  const recent =
    lastAnchor && performance.now() - lastAnchorTs <= ANCHOR_MAX_AGE_MS ? lastAnchor : null;
  const anchorX = opts?.anchorX !== undefined ? opts.anchorX : (recent?.x ?? null);
  const anchorY = opts?.anchorY !== undefined ? opts.anchorY : (recent?.y ?? null);
  const monitorId = opts?.monitorId !== undefined ? opts.monitorId : (recent?.monitorId ?? null);

  seq += 1;
  activeNotification.value = {
    message,
    key: seq,
    anchorX,
    anchorY,
    monitorId,
  };
  if (dismissTimer) {
    window.clearTimeout(dismissTimer);
    dismissTimer = 0;
  }
  const duration = Math.max(600, opts?.durationMs ?? 1400);
  dismissTimer = window.setTimeout(() => {
    activeNotification.value = null;
    dismissTimer = 0;
  }, duration);
}

export function dismissNotification(): void {
  if (dismissTimer) {
    window.clearTimeout(dismissTimer);
    dismissTimer = 0;
  }
  activeNotification.value = null;
}

export function useHostNotification() {
  return {
    activeNotification,
    showNotification,
    dismissNotification,
    recordInteractionAnchor,
  };
}
