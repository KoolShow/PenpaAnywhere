const DB_NAME = 'penpaanywhere_media_v1';
const DB_VERSION = 1;
const STORE_NAME = 'images';

let dbPromise: Promise<IDBDatabase | null> | null = null;
const pendingWrites = new Set<Promise<boolean>>();

export async function awaitPendingMediaDbWrites(): Promise<void> {
  while (pendingWrites.size > 0) {
    await Promise.allSettled(Array.from(pendingWrites));
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  const attempt: Promise<IDBDatabase | null> = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  dbPromise = attempt;
  // A failed open must not be cached forever: allow the next call to retry.
  void attempt.then((db) => {
    if (!db && dbPromise === attempt) dbPromise = null;
  });
  return attempt;
}

/** Returns true when the blob was durably written. */
export async function saveCanvasImageBlob(id: string, blob: Blob): Promise<boolean> {
  const writePromise = (async () => {
    const db = await openDb();
    if (!db) return false;
    return new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(blob, id);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  })();
  pendingWrites.add(writePromise);
  try {
    return await writePromise;
  } finally {
    pendingWrites.delete(writePromise);
  }
}

/**
 * Resolves with the blob, or `null` when the database is healthy and the key does not exist.
 * REJECTS when the database is unavailable or the read failed, so callers can tell
 * "missing" apart from "could not read" (and avoid destructive clean-up on transient errors).
 */
export async function loadCanvasImageBlob(id: string): Promise<Blob | null> {
  const db = await openDb();
  if (!db) throw new Error('media db unavailable');
  return new Promise<Blob | null>((resolve, reject) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        const val = req.result;
        resolve(val instanceof Blob ? val : null);
      };
      req.onerror = () => reject(req.error ?? new Error('media db read failed'));
    } catch (err) {
      reject(err);
    }
  });
}

export async function deleteCanvasImageBlob(id: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function pruneCanvasImageBlobs(keepIds: ReadonlySet<string>): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAllKeys();
      req.onsuccess = () => {
        const keys = req.result || [];
        for (const key of keys) {
          if (typeof key === 'string' && !keepIds.has(key)) {
            store.delete(key);
          }
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
