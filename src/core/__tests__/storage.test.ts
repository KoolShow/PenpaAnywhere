import { afterEach, describe, expect, it, vi } from 'vitest';

function createMockWindow(initialRaw?: string) {
  const store = new Map<string, string>();
  if (initialRaw !== undefined) {
    store.set('penpaanywhere:ui_state_v1', initialRaw);
  }
  const events: string[] = [];
  const win = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    dispatchEvent: (ev: { detail?: string }) => {
      events.push(String(ev.detail ?? ''));
    },
    setTimeout,
    clearTimeout,
  };
  return { store, events, win };
}

describe('storage persistence, migration & security sanitization', () => {
  afterEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it('migrates legacy state safely, strips __proto__, and drops deprecated keys once gridItems+gridDocks exist', async () => {
    const legacy =
      '{"worldCorners":[{"x":0,"y":0},{"x":200,"y":0},{"x":200,"y":200},{"x":0,"y":200}],"dock":{"xRatio":0.1,"yRatio":0.1,"w":500,"h":400,"scale":1,"opacity":0.85,"collapsed":false},"__proto__":{"polluted":true}}';
    const { store, win } = createMockWindow(legacy);
    vi.stubGlobal('window', win);
    vi.stubGlobal('CustomEvent', class MockCustomEvent {
      detail: unknown;
      constructor(_type: string, init?: { detail?: unknown }) {
        this.detail = init?.detail;
      }
    });

    const storage = await import('../storage');
    const loaded = storage.loadPersistedState();
    expect(loaded.worldCorners?.[2]).toEqual({ x: 200, y: 200 });
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    storage.patchPersistedState({
      gridItems: [],
      gridDocks: {},
      globalScale: 1,
    });
    storage.flushPersistedStateNow();

    const persisted = JSON.parse(store.get('penpaanywhere:ui_state_v1')!);
    expect(persisted.gridItems).toEqual([]);
    expect('worldCorners' in persisted).toBe(false);
    expect('dock' in persisted).toBe(false);
    expect('calibrating' in persisted).toBe(false);
  });

  it('backs up corrupted JSON without crashing', async () => {
    const { store, win } = createMockWindow('{corrupted json');
    vi.stubGlobal('window', win);
    vi.stubGlobal('CustomEvent', class MockCustomEvent {
      detail: unknown;
      constructor(_type: string, init?: { detail?: unknown }) {
        this.detail = init?.detail;
      }
    });

    const storage = await import('../storage');
    const loaded = storage.loadPersistedState();
    expect(loaded).toEqual({});
    expect(store.get('penpaanywhere:ui_state_v1:corrupted_backup')).toBe('{corrupted json');
    expect(storage.consumePendingStorageError()).toBe('corrupt');
  });
});
