<script setup lang="ts">
import { computed, ref } from 'vue';
import { trapModalTabKey, useModalFocus } from '../core/modalFocus';
import { messages } from '../core/i18n';
import type { UnavailableReasonKey } from '../core/unavailable';

const props = defineProps<{
  reasonKey: UnavailableReasonKey | null;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const dialogCardEl = ref<HTMLElement | null>(null);
const isOpen = computed(() => props.reasonKey !== null);

useModalFocus(isOpen, dialogCardEl);

const info = computed<{ title: string; body: string } | null>(() => {
  const key = props.reasonKey;
  if (!key) return null;
  const u = messages.value.unavailable;
  switch (key) {
    case 'multiplyOverlay':
      return { title: u.multiplyOverlayTitle, body: u.multiplyOverlayBody };
    case 'overlayWeb':
      return { title: u.overlayWebTitle, body: u.overlayWebBody };
    case 'screenUnsupported':
      return { title: u.screenUnsupportedTitle, body: u.screenUnsupportedBody };
    case 'clickThroughUnavailable':
      return { title: u.clickThroughUnavailableTitle, body: u.clickThroughUnavailableBody };
    case 'dynamicColorUnavailable':
      return { title: u.dynamicColorUnavailableTitle, body: u.dynamicColorUnavailableBody };
    case 'penpaCloneUnsupported':
      return { title: u.penpaCloneUnsupportedTitle, body: u.penpaCloneUnsupportedBody };
    case 'multiMonitorUnavailable':
      return { title: u.multiMonitorUnavailableTitle, body: u.multiMonitorUnavailableBody };
  }
});

function onKeyDown(ev: KeyboardEvent) {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    emit('close');
    return;
  }
  if (ev.key === 'Tab') {
    trapModalTabKey(ev, dialogCardEl.value);
  }
}
</script>

<template>
  <Transition name="ac-prompt-modal">
    <div
      v-if="info"
      class="ac-prompt-backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="info.title"
      @pointerdown.stop
      @mousedown.stop
      @click.self="emit('close')"
      @keydown="onKeyDown"
    >
      <div ref="dialogCardEl" class="ac-prompt-card" tabindex="-1">
        <div class="ac-prompt-title">{{ info.title }}</div>
        <div class="ac-prompt-body">{{ info.body }}</div>
        <div class="ac-prompt-actions">
          <button
            type="button"
            class="ac-prompt-btn ac-prompt-btn-primary"
            @click="emit('close')"
          >
            {{ messages.unavailable.ok }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.ac-prompt-backdrop {
  position: fixed;
  inset: 0;
  z-index: 420;
  background: color-mix(in srgb, var(--md-sys-color-scrim) 56%, transparent);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: calc(16px * var(--ac-ui-scale, 1));
  pointer-events: auto;
}

.ac-prompt-card {
  width: min(calc(380px * var(--ac-ui-scale, 1)), 92vw);
  border-radius: calc(20px * var(--ac-ui-scale, 1));
  background: var(--md-sys-color-surface-container-high);
  color: var(--md-sys-color-on-surface);
  border: 1px solid var(--md-sys-color-outline-variant);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.36);
  padding: calc(20px * var(--ac-ui-scale, 1));
  display: flex;
  flex-direction: column;
  gap: calc(12px * var(--ac-ui-scale, 1));
  outline: none;
}

.ac-prompt-title {
  font-size: calc(16px * var(--ac-ui-scale, 1));
  font-weight: 600;
  line-height: 1.3;
}

.ac-prompt-body {
  font-size: calc(13px * var(--ac-ui-scale, 1));
  line-height: 1.5;
  color: var(--md-sys-color-on-surface-variant);
  white-space: pre-line;
}

.ac-prompt-actions {
  display: flex;
  justify-content: flex-end;
  gap: calc(8px * var(--ac-ui-scale, 1));
  margin-top: calc(4px * var(--ac-ui-scale, 1));
}

.ac-prompt-btn {
  border: none;
  border-radius: 999px;
  padding: calc(8px * var(--ac-ui-scale, 1)) calc(18px * var(--ac-ui-scale, 1));
  font-size: calc(13px * var(--ac-ui-scale, 1));
  font-weight: 500;
  cursor: pointer;
}

.ac-prompt-btn-primary {
  background: var(--md-sys-color-primary);
  color: var(--md-sys-color-on-primary);
}

.ac-prompt-modal-enter-active,
.ac-prompt-modal-leave-active {
  transition: opacity 140ms ease;
}

.ac-prompt-modal-enter-from,
.ac-prompt-modal-leave-to {
  opacity: 0;
}

.ac-prompt-modal-leave-active {
  pointer-events: none;
}
</style>
