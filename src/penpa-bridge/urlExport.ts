import { getHostParent, isNativeHostEnv } from './types';

export const OFFICIAL_PENPA_BASE_URL = 'https://swaroopg92.github.io/penpa-edit/';

export function extractPenpaParamString(rawUrl: string): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) return trimmed.slice(hashIdx + 1);
  const qIdx = trimmed.indexOf('?');
  if (qIdx >= 0) return trimmed.slice(qIdx + 1);
  if (trimmed.includes('p=') || trimmed.includes('m=')) return trimmed;
  return '';
}

export function toOfficialPenpaUrl(rawUrl: string): string {
  const param = extractPenpaParamString(rawUrl);
  return param ? `${OFFICIAL_PENPA_BASE_URL}#${param}` : OFFICIAL_PENPA_BASE_URL;
}

export function isAllowedExternalHttpUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 32768 || /[\s\u0000-\u001F\u007F]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = (parsed.hostname || '').toLowerCase();
    if (!host) return false;
    if (parsed.origin === window.location.origin) return false;
    if (
      host === 'tauri.localhost' ||
      host.endsWith('.tauri.localhost') ||
      host === 'appassets.androidplatform.net'
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function cloneGridViaHost(gridId: string, param: string): boolean {
  try {
    const parentWin = getHostParent();
    if (parentWin && typeof parentWin.__PENPAANYWHERE_CLONE_GRID__ === 'function') {
      parentWin.__PENPAANYWHERE_CLONE_GRID__(gridId, param || '');
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function openExternalViaHost(url: string): boolean {
  try {
    const parentWin = getHostParent();
    if (parentWin && typeof parentWin.__PENPAANYWHERE_OPEN_EXTERNAL__ === 'function') {
      parentWin.__PENPAANYWHERE_OPEN_EXTERNAL__(url);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function previewImageViaHost(dataUrl: string, filename: string, mimeType: string): boolean {
  try {
    const parentWin = getHostParent();
    if (parentWin && typeof parentWin.__PENPAANYWHERE_PREVIEW_IMAGE__ === 'function') {
      parentWin.__PENPAANYWHERE_PREVIEW_IMAGE__(
        dataUrl,
        filename || 'penpa-image.png',
        mimeType || 'image/png',
      );
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function downloadViaHost(filename: string, mimeType: string, base64Data: string): boolean {
  try {
    const parentWin = getHostParent();
    if (parentWin && typeof parentWin.__PENPAANYWHERE_DOWNLOAD__ === 'function') {
      parentWin.__PENPAANYWHERE_DOWNLOAD__(filename, mimeType, base64Data);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function getSuggestedImageFilename(mimeType: string): string {
  const ext = mimeType === 'image/svg+xml' ? 'svg' : mimeType === 'image/jpeg' ? 'jpg' : 'png';
  let base = 'penpa-image';
  try {
    const input = document.getElementById('saveimagename') as HTMLInputElement | null;
    if (input && typeof input.value === 'string' && input.value.trim()) {
      base = input.value.trim();
    }
  } catch {
    // ignore
  }
  return base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`;
}

function parseDataUrlParts(dataUrl: string): { mimeType: string; base64Data: string } | null {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const isBase64 = header.toLowerCase().includes(';base64');
  const mime = header.split(';')[0] || 'application/octet-stream';
  if (isBase64) {
    return { mimeType: mime, base64Data: body };
  }
  try {
    const decoded = decodeURIComponent(body);
    const bytes = new TextEncoder().encode(decoded);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return { mimeType: mime, base64Data: btoa(bin) };
  } catch {
    return null;
  }
}

function readBlobUrlAsDataUrl(blobUrl: string): Promise<{ dataUrl: string; mimeType: string }> {
  return fetch(blobUrl)
    .then((resp) => resp.blob())
    .then(
      (blob) =>
        new Promise<{ dataUrl: string; mimeType: string }>((resolve, reject) => {
          const reader = new FileReader();
          reader.onloadend = () => {
            resolve({
              dataUrl: typeof reader.result === 'string' ? reader.result : '',
              mimeType: blob.type || 'application/octet-stream',
            });
          };
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        }),
    );
}

function dispatchAnchorDownloadToHost(anchor: HTMLAnchorElement): boolean {
  if (!anchor) return false;
  const rawHref = anchor.getAttribute('href') || anchor.href || '';
  if (!rawHref) return false;
  const filename = anchor.getAttribute('download') || 'download.bin';
  if (rawHref.startsWith('data:')) {
    const parsed = parseDataUrlParts(rawHref);
    if (parsed) {
      downloadViaHost(filename, parsed.mimeType, parsed.base64Data);
      return true;
    }
    return false;
  }
  if (rawHref.startsWith('blob:')) {
    readBlobUrlAsDataUrl(rawHref)
      .then((res) => {
        const parts = parseDataUrlParts(res.dataUrl);
        if (parts) {
          downloadViaHost(filename, parts.mimeType || res.mimeType, parts.base64Data);
        }
      })
      .catch((err) => {
        console.warn('[PenpaAnywhere] Failed to download blob URL:', err);
      });
    return true;
  }
  return false;
}

function createVirtualImagePreviewWindow() {
  let htmlBuffer = '';
  let delivered = false;
  function tryDeliver() {
    if (delivered || !htmlBuffer) return;
    const match = htmlBuffer.match(/src\s*=\s*(['"])(data:image\/[^'"]+|blob:[^'"]+)\1/i);
    if (!match) return;
    const src = match[2];
    delivered = true;
    if (src.startsWith('data:')) {
      const parts = parseDataUrlParts(src);
      const mime = parts?.mimeType || 'image/png';
      previewImageViaHost(src, getSuggestedImageFilename(mime), mime);
    } else if (src.startsWith('blob:')) {
      readBlobUrlAsDataUrl(src)
        .then((res) => {
          if (res.dataUrl) {
            previewImageViaHost(res.dataUrl, getSuggestedImageFilename(res.mimeType), res.mimeType);
          }
        })
        .catch((err) => {
          console.warn('[PenpaAnywhere] Failed to read virtual preview blob URL:', err);
        });
    }
  }
  return {
    closed: false,
    focus() {},
    close() {
      this.closed = true;
    },
    document: {
      open() {},
      write(chunk: unknown) {
        htmlBuffer += String(chunk == null ? '' : chunk);
        tryDeliver();
      },
      writeln(chunk: unknown) {
        htmlBuffer += `${String(chunk == null ? '' : chunk)}\n`;
        tryDeliver();
      },
      close() {
        tryDeliver();
      },
    },
  };
}

export function installHostNavigationAndExportHooks(
  origAddEventListener: Document['addEventListener'],
): void {
  const origWindowOpen = typeof window.open === 'function' ? window.open.bind(window) : null;

  function handleUnifiedNewTabOpen(rawUrl: unknown, origOpenArgs: IArguments | [string, string]) {
    const urlStr = typeof rawUrl === 'string' ? rawUrl.trim() : '';

    if (!urlStr || urlStr.toLowerCase() === 'about:blank') {
      if (isNativeHostEnv()) {
        return createVirtualImagePreviewWindow();
      }
      return origWindowOpen ? origWindowOpen(...(Array.from(origOpenArgs) as [string?, string?, string?])) : null;
    }

    if (urlStr.startsWith('blob:') || urlStr.startsWith('data:image/')) {
      if (isNativeHostEnv()) {
        if (urlStr.startsWith('data:')) {
          const parts = parseDataUrlParts(urlStr);
          const mime = parts?.mimeType || 'image/png';
          previewImageViaHost(urlStr, getSuggestedImageFilename(mime), mime);
        } else {
          readBlobUrlAsDataUrl(urlStr)
            .then((res) => {
              if (res.dataUrl) {
                previewImageViaHost(res.dataUrl, getSuggestedImageFilename(res.mimeType), res.mimeType);
              }
            })
            .catch((err) => {
              console.warn('[PenpaAnywhere] Failed to preview image blob URL:', err);
            });
        }
        return null;
      }
      return origWindowOpen ? origWindowOpen(...(Array.from(origOpenArgs) as [string?, string?, string?])) : null;
    }

    if (isAllowedExternalHttpUrl(urlStr)) {
      const resolvedExternal = new URL(urlStr, window.location.href).href;
      if (openExternalViaHost(resolvedExternal)) {
        return null;
      }
      return origWindowOpen
        ? origWindowOpen(resolvedExternal, '_blank', 'noopener,noreferrer')
        : null;
    }

    return null;
  }

  try {
    (window as unknown as { open: (...args: unknown[]) => unknown }).open = function (
      rawUrl?: unknown,
    ) {
      return handleUnifiedNewTabOpen(typeof rawUrl === 'string' ? rawUrl : rawUrl ? String(rawUrl) : '', arguments);
    };
  } catch {
    // ignore
  }

  if (isNativeHostEnv() && typeof HTMLAnchorElement !== 'undefined' && HTMLAnchorElement.prototype) {
    const origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
      if (this && typeof this.hasAttribute === 'function' && this.hasAttribute('download')) {
        if (dispatchAnchorDownloadToHost(this)) return;
      }
      return origAnchorClick.apply(this);
    };
  }

  origAddEventListener(
    'click',
    (e: Event) => {
      const target = e.target;
      if (!(target instanceof Element) || typeof target.closest !== 'function') return;
      const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;

      if (anchor.hasAttribute('download')) {
        if (isNativeHostEnv() && dispatchAnchorDownloadToHost(anchor)) {
          e.preventDefault();
          e.stopPropagation();
        }
        return;
      }

      const rawHref = (anchor.getAttribute('href') || '').trim();
      if (!rawHref || rawHref === '#' || rawHref.toLowerCase().startsWith('javascript:')) {
        return;
      }

      let resolvedHref = '';
      try {
        resolvedHref = new URL(rawHref, window.location.href).href;
      } catch {
        return;
      }

      if (isAllowedExternalHttpUrl(resolvedHref)) {
        e.preventDefault();
        e.stopPropagation();
        handleUnifiedNewTabOpen(resolvedHref, [resolvedHref, '_blank']);
      }
    },
    true,
  );
}
