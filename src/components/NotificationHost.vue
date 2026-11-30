<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { HostNotification } from '../core/notifications';
import type { RuntimePlatform } from '../core/platform';
import { safeAreaInsets } from '../core/safeArea';

const props = defineProps<{
  notification: HostNotification | null;
  platform: RuntimePlatform;
  fallbackBarRect?: { x: number; y: number; w: number; h: number } | null;
}>();

const bubbleEl = ref<HTMLElement | null>(null);
const bubbleSize = ref({ w: 220, h: 38 });

const isAndroid = computed(
  () => props.platform === 'android-app' || props.platform === 'android-overlay',
);

watch(
  () => props.notification?.key,
  () => {
    void nextTick(() => {
      const r = bubbleEl.value?.getBoundingClientRect();
      if (r && r.width > 1 && r.height > 1) {
        bubbleSize.value = { w: r.width, h: r.height };
      }
    });
  },
);

const bubbleStyle = computed(() => {
  const n = props.notification;
  if (!n || isAndroid.value) return {};
  const vw = typeof window !== 'undefined' ? window.innerWidth || 1280 : 1280;
  const vh = typeof window !== 'undefined' ? window.innerHeight || 800 : 800;
  const safe = safeAreaInsets.value;
  const pad = 12;

  let ax = n.anchorX;
  let ay = n.anchorY;
  let barTop: number | null = null;
  if (ax === null || ay === null) {
    const bar = props.fallbackBarRect;
    if (bar && bar.w > 1 && bar.h > 1) {
      ax = bar.x + bar.w * 0.5;
      ay = bar.y + bar.h;
      barTop = bar.y;
    } else {
      ax = vw * 0.5;
      ay = Math.max(safe.top + 64, vh - safe.bottom - 56);
    }
  }

  const bw = bubbleSize.value.w;
  const bh = bubbleSize.value.h;
  const minX = safe.left + pad;
  const maxX = Math.max(minX, vw - safe.right - bw - pad);
  const left = Math.max(minX, Math.min(maxX, ax - bw * 0.5));

  // Prefer placing below the trigger point; flip above if near bottom edge.
  const offset = barTop !== null ? 10 : 16;
  const belowY = ay + offset;
  const aboveY = (barTop !== null ? barTop : ay) - bh - offset;
  let top = belowY;
  if (belowY + bh > vh - safe.bottom - pad && aboveY >= safe.top + pad) {
    top = aboveY;
  } else {
    top = Math.max(safe.top + pad, Math.min(vh - safe.bottom - bh - pad, belowY));
  }

  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
  };
});
</script>

<template>
  <Transition name="ac-notify-fade" mode="out-in">
    <div
      v-if="notification"
      :key="notification.key"
      ref="bubbleEl"
      :class="isAndroid ? 'ac-android-toast' : 'ac-desktop-bubble'"
      :style="bubbleStyle"
      role="status"
      aria-live="polite"
    >
      {{ notification.message }}
    </div>
  </Transition>
</template>

<style scoped>
.ac-desktop-bubble {
  position: fixed;
  z-index: 1300;
  max-width: min(360px, calc(100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 24px));
  padding: 8px 14px;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  font-size: calc(12.5px * var(--ac-ui-scale, 1));
  font-weight: 500;
  line-height: 1.4;
  letter-spacing: 0.01em;
  box-shadow:
    0 6px 20px color-mix(in srgb, var(--md-sys-color-shadow) 28%, transparent),
    0 1px 4px color-mix(in srgb, var(--md-sys-color-shadow) 20%, transparent);
  pointer-events: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ac-android-toast {
  position: fixed;
  left: 50%;
  bottom: calc(20px + var(--ac-safe-bottom, 0px));
  transform: translateX(-50%) scale(var(--ac-ui-scale, 1));
  transform-origin: bottom center;
  z-index: 1300;
  max-width: min(
    460px,
    calc((100vw - var(--ac-safe-left, 0px) - var(--ac-safe-right, 0px) - 32px) / var(--ac-ui-scale, 1))
  );
  min-height: 40px;
  padding: 10px 16px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  background: var(--md-sys-color-inverse-surface);
  color: var(--md-sys-color-inverse-on-surface);
  font-size: 13px;
  font-weight: 400;
  line-height: 1.4;
  letter-spacing: 0.015em;
  box-shadow:
    0 4px 8px 3px color-mix(in srgb, var(--md-sys-color-shadow) 15%, transparent),
    0 1px 3px color-mix(in srgb, var(--md-sys-color-shadow) 30%, transparent);
  pointer-events: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ac-notify-fade-enter-active,
.ac-notify-fade-leave-active {
  transition: opacity 0.16s ease;
}

.ac-notify-fade-enter-from,
.ac-notify-fade-leave-to {
  opacity: 0;
}
</style>
