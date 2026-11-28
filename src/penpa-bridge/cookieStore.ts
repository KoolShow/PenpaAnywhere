import { notifyQuotaFailure } from './types';

const COOKIE_STORAGE_KEY = 'penpaanywhere:penpa_cookies_v1';

export type CookieMap = Record<string, string>;

export function readCookieStore(): CookieMap {
  try {
    const raw = window.localStorage.getItem(COOKIE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as CookieMap;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function writeCookieStore(map: CookieMap): void {
  try {
    window.localStorage.setItem(COOKIE_STORAGE_KEY, JSON.stringify(map));
  } catch (err) {
    notifyQuotaFailure('cookies', err);
  }
}

/**
 * Upstream Penpa+ stores UserSettings via document.cookie with an invalid _expDate,
 * making cookies session-only. Back document.cookie with localStorage so settings persist.
 */
export function installPersistentCookieStore(): CookieMap {
  const nativeCookieDesc =
    Object.getOwnPropertyDescriptor(Document.prototype, 'cookie') ||
    (typeof HTMLDocument !== 'undefined'
      ? Object.getOwnPropertyDescriptor(HTMLDocument.prototype, 'cookie')
      : undefined);

  let cookieStore = readCookieStore();

  if (nativeCookieDesc?.get) {
    try {
      const existingCookies = String(nativeCookieDesc.get.call(document) || '');
      if (existingCookies) {
        let seeded = false;
        existingCookies.split(';').forEach((part) => {
          const eq = part.indexOf('=');
          if (eq <= 0) return;
          const k = part.slice(0, eq).trim();
          const v = part.slice(eq + 1).trim();
          if (k && !(k in cookieStore)) {
            cookieStore[k] = v;
            seeded = true;
          }
        });
        if (seeded) writeCookieStore(cookieStore);
      }
    } catch {
      // ignore
    }
  }

  try {
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      enumerable: true,
      get() {
        cookieStore = readCookieStore();
        return Object.keys(cookieStore)
          .map((k) => `${k}=${cookieStore[k]}`)
          .join('; ');
      },
      set(cookieStr: string) {
        if (typeof cookieStr !== 'string') return;
        const parts = cookieStr.split(';');
        const first = parts[0] || '';
        const eq = first.indexOf('=');
        if (eq <= 0) return;
        const name = first.slice(0, eq).trim();
        const value = first.slice(eq + 1).trim();
        if (!name) return;

        let isDelete = false;
        for (let i = 1; i < parts.length; i++) {
          const attr = parts[i].trim();
          const lower = attr.toLowerCase();
          if (lower.startsWith('expires=')) {
            const expMs = Date.parse(attr.slice(8).trim());
            if (!Number.isNaN(expMs) && expMs <= Date.now()) {
              isDelete = true;
            }
          } else if (lower.startsWith('max-age=')) {
            const maxAge = parseInt(attr.slice(8).trim(), 10);
            if (!Number.isNaN(maxAge) && maxAge <= 0) {
              isDelete = true;
            }
          }
        }

        cookieStore = readCookieStore();
        if (isDelete) {
          delete cookieStore[name];
        } else {
          cookieStore[name] = value;
        }
        writeCookieStore(cookieStore);

        if (nativeCookieDesc?.set) {
          try {
            const fixed = isDelete
              ? `${name}=;path=/;SameSite=Lax;max-age=0`
              : `${name}=${value};path=/;SameSite=Lax;max-age=31536000`;
            nativeCookieDesc.set.call(document, fixed);
          } catch {
            // ignore
          }
        }
      },
    });
  } catch {
    // ignore
  }

  return cookieStore;
}
