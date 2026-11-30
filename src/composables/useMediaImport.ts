import { ref, type Ref } from 'vue';
import { rectToQuad } from '../core/homography';
import { safeAreaInsets } from '../core/safeArea';
import { ROOT_WORLD_ID, type WorldViewportTransform } from '../core/world';
import {
  computeInitialItemWorldRect,
  createDefaultCrop,
  generateCanvasItemId,
  type ImageElement,
  type ScreenElement,
  type WorldElement,
} from '../core/canvasItems';
import { saveCanvasImageBlob } from '../core/canvasMediaDb';

export interface UseMediaImportOptions {
  fullCanvasEnabled: Ref<boolean>;
  effectiveViewportTransform: Ref<WorldViewportTransform>;
  getSpawnViewport?: () => { transform: WorldViewportTransform; width: number; height: number } | null;
  elements: Ref<WorldElement[]>;
  screenStreams: Ref<Map<string, MediaStream>>;
  nextZIndex: () => number;
  selectElement: (id: string | null, additive?: boolean) => void;
  updateElement: (id: string, patch: Partial<WorldElement>) => void;
  removeElement: (id: string) => void;
  syncOverlayHitRegions: () => Promise<void>;
  onImageLoadFailed: () => void;
  onImageSaveFailed: () => void;
  onDropRequiresFullCanvas?: () => void;
}

function measureImageDimensions(src: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 800, h: img.naturalHeight || 600 });
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = src;
  });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  if (!header.startsWith('data:')) return null;
  const mimeMatch = header.match(/^data:([^;,]+)/i);
  const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
  try {
    if (/;base64/i.test(header)) {
      const bin = atob(body);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        bytes[i] = bin.charCodeAt(i);
      }
      return new Blob([bytes], { type: mime });
    }
    return new Blob([decodeURIComponent(body)], { type: mime });
  } catch {
    return null;
  }
}

function probeVideoStreamDimensions(
  stream: MediaStream,
  track?: MediaStreamTrack,
): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    let settled = false;

    const finish = (w: number, h: number) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('resize', onMeta);
      video.pause();
      video.srcObject = null;
      resolve({ w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) });
    };

    const onMeta = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        finish(video.videoWidth, video.videoHeight);
      }
    };

    const timer = window.setTimeout(() => {
      const settings = track?.getSettings?.();
      const fw = settings?.width && settings.width > 0 ? settings.width : 1280;
      const fh = settings?.height && settings.height > 0 ? settings.height : 720;
      finish(fw, fh);
    }, 700);

    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('resize', onMeta);
    video.srcObject = stream;
    void video.play().catch(() => {});
  });
}

/**
 * Image import (file picker, drag-drop, clipboard paste, Android bridge)
 * & live screen projection capture composable.
 */
export function useMediaImport(options: UseMediaImportOptions) {
  const fileInputEl = ref<HTMLInputElement | null>(null);
  const screenPickerOpen = ref(false);

  function triggerImagePicker() {
    if (window.AndroidOverlay?.pickImage) {
      window.AndroidOverlay.pickImage();
      return;
    }
    fileInputEl.value?.click();
  }

  async function addImageBlob(blob: Blob, label = '') {
    const id = generateCanvasItemId('img');
    const spawn = options.getSpawnViewport?.();
    const src = URL.createObjectURL(blob);
    let dims: { w: number; h: number };
    try {
      dims = await measureImageDimensions(src);
    } catch {
      URL.revokeObjectURL(src);
      options.onImageLoadFailed();
      return;
    }
    const { w: naturalW, h: naturalH } = dims;
    const safe = safeAreaInsets.value;
    const rect = computeInitialItemWorldRect(
      naturalW,
      naturalH,
      spawn?.transform ?? options.effectiveViewportTransform.value,
      spawn?.width ?? (window.innerWidth || 1280),
      spawn?.height ?? (window.innerHeight || 800),
      safe.top,
      safe.right,
      safe.bottom,
      safe.left,
      options.elements.value.length - 1,
    );
    const item: ImageElement = {
      id,
      kind: 'image',
      worldId: ROOT_WORLD_ID,
      label,
      corners: rectToQuad(rect),
      quadMode: 'rect',
      naturalW,
      naturalH,
      crop: createDefaultCrop(),
      zIndex: options.nextZIndex(),
      visible: true,
      locked: false,
      passThrough: false,
      src,
    };
    options.elements.value = [...options.elements.value, item];
    options.selectElement(id);
    const saved = await saveCanvasImageBlob(id, blob);
    if (!saved) {
      options.onImageSaveFailed();
    }
  }

  async function addImageDataUrl(dataUrl: string, label = '') {
    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      await addImageBlob(blob, label);
      return;
    } catch {
      const decoded = dataUrlToBlob(dataUrl);
      if (decoded) {
        await addImageBlob(decoded, label);
        return;
      }
    }
    let dims: { w: number; h: number };
    try {
      dims = await measureImageDimensions(dataUrl);
    } catch {
      options.onImageLoadFailed();
      return;
    }
    const { w: naturalW, h: naturalH } = dims;
    const id = generateCanvasItemId('img');
    const safe = safeAreaInsets.value;
    const rect = computeInitialItemWorldRect(
      naturalW,
      naturalH,
      options.effectiveViewportTransform.value,
      window.innerWidth || 1280,
      window.innerHeight || 800,
      safe.top,
      safe.right,
      safe.bottom,
      safe.left,
      options.elements.value.length - 1,
    );
    const item: ImageElement = {
      id,
      kind: 'image',
      worldId: ROOT_WORLD_ID,
      label,
      corners: rectToQuad(rect),
      quadMode: 'rect',
      naturalW,
      naturalH,
      crop: createDefaultCrop(),
      zIndex: options.nextZIndex(),
      visible: true,
      locked: false,
      passThrough: false,
      src: dataUrl,
    };
    options.elements.value = [...options.elements.value, item];
    options.selectElement(id);
    options.onImageSaveFailed();
  }

  function importImageFiles(files: Iterable<File>) {
    for (const file of files) {
      if (file.type.startsWith('image/') || !file.type) {
        void addImageBlob(file, file.name);
      }
    }
  }

  function onFileSelected(e: Event) {
    const input = e.target as HTMLInputElement;
    importImageFiles(Array.from(input.files ?? []));
    input.value = '';
  }

  function isLikelyImageFile(file: File): boolean {
    if (file.type.startsWith('image/')) return true;
    if (!file.type) {
      return /\.(png|jpe?g|gif|webp|bmp|svg|avif|ico|tiff?)$/i.test(file.name);
    }
    return false;
  }

  function extractDroppedImages(dt: DataTransfer | null): { files: File[]; dataUrls: string[] } {
    if (!dt) return { files: [], dataUrls: [] };
    const files: File[] = [];
    const seen = new Set<string>();
    const pushFile = (f: File | null | undefined) => {
      if (!f || !isLikelyImageFile(f)) return;
      const key = `${f.name}|${f.size}|${f.lastModified}`;
      if (seen.has(key)) return;
      seen.add(key);
      files.push(f);
    };
    for (const f of Array.from(dt.files ?? [])) {
      pushFile(f);
    }
    if (files.length === 0 && dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') pushFile(item.getAsFile());
      }
    }
    const dataUrls: string[] = [];
    if (files.length === 0) {
      const uriList = dt.getData('text/uri-list') || dt.getData('text/plain') || '';
      for (const line of uriList.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && /^data:image\//i.test(trimmed)) {
          dataUrls.push(trimmed);
        }
      }
    }
    return { files, dataUrls };
  }

  function handleDropTransfer(dt: DataTransfer | null): boolean {
    if (!dt) return false;
    const hasFilePayload =
      Array.from(dt.types ?? []).includes('Files') ||
      (dt.files?.length ?? 0) > 0 ||
      Array.from(dt.items ?? []).some((item) => item.kind === 'file');
    const { files, dataUrls } = extractDroppedImages(dt);
    if (files.length === 0 && dataUrls.length === 0) {
      return hasFilePayload;
    }
    if (!options.fullCanvasEnabled.value) {
      options.onDropRequiresFullCanvas?.();
      return true;
    }
    for (const file of files) {
      void addImageBlob(file, file.name);
    }
    for (const url of dataUrls) {
      void addImageDataUrl(url);
    }
    return true;
  }

  function onDrop(e: DragEvent) {
    if (handleDropTransfer(e.dataTransfer)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onDragOver(e: DragEvent) {
    const dt = e.dataTransfer;
    if (!dt) return;
    const hasFiles =
      Array.from(dt.types ?? []).includes('Files') ||
      Array.from(dt.items ?? []).some((item) => item.kind === 'file');
    if (hasFiles) {
      e.preventDefault();
      dt.dropEffect = options.fullCanvasEnabled.value ? 'copy' : 'none';
    }
  }

  function onPaste(e: ClipboardEvent) {
    if (!options.fullCanvasEnabled.value) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) void addImageBlob(blob);
      }
    }
  }

  function handleMediaNaturalSizeChange(id: string, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    const el = options.elements.value.find((e) => e.id === id);
    if (!el || el.kind !== 'screen') return;
    options.updateElement(id, { naturalW: w, naturalH: h });
  }

  async function attachScreenStream(stream: MediaStream) {
    const spawn = options.getSpawnViewport?.();
    const id = generateCanvasItemId('scr');
    const track = stream.getVideoTracks()[0];
    const { w: naturalW, h: naturalH } = await probeVideoStreamDimensions(stream, track);
    const safe = safeAreaInsets.value;
    const rect = computeInitialItemWorldRect(
      naturalW,
      naturalH,
      spawn?.transform ?? options.effectiveViewportTransform.value,
      spawn?.width ?? (window.innerWidth || 1280),
      spawn?.height ?? (window.innerHeight || 800),
      safe.top,
      safe.right,
      safe.bottom,
      safe.left,
      options.elements.value.length - 1,
    );

    const nextStreams = new Map(options.screenStreams.value);
    nextStreams.set(id, stream);
    options.screenStreams.value = nextStreams;

    const item: ScreenElement = {
      id,
      kind: 'screen',
      worldId: ROOT_WORLD_ID,
      label: track?.label || '',
      streamId: id,
      corners: rectToQuad(rect),
      quadMode: 'rect',
      naturalW,
      naturalH,
      crop: createDefaultCrop(),
      zIndex: options.nextZIndex(),
      visible: true,
      locked: false,
      passThrough: false,
    };
    options.elements.value = [...options.elements.value, item];
    options.selectElement(id);

    track?.addEventListener('ended', () => {
      options.removeElement(id);
    });
  }

  async function addScreenProjection() {
    if (!navigator.mediaDevices?.getDisplayMedia) return;
    try {
      screenPickerOpen.value = true;
      await options.syncOverlayHitRegions();
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 60 } },
        audio: false,
      });
      await attachScreenStream(stream);
    } catch {
      // User cancelled capture dialog
    } finally {
      screenPickerOpen.value = false;
      await options.syncOverlayHitRegions();
    }
  }

  function stopAllScreenStreams() {
    for (const stream of options.screenStreams.value.values()) {
      stream.getTracks().forEach((t) => t.stop());
    }
    options.screenStreams.value = new Map();
  }

  return {
    fileInputEl,
    screenPickerOpen,
    triggerImagePicker,
    addImageBlob,
    addImageDataUrl,
    importImageFiles,
    onFileSelected,
    handleDropTransfer,
    onDrop,
    onDragOver,
    onPaste,
    handleMediaNaturalSizeChange,
    attachScreenStream,
    addScreenProjection,
    stopAllScreenStreams,
  };
}
