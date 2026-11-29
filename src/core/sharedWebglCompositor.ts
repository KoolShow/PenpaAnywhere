import { mat3ToColumnMajorFloat32, type Mat3 } from './homography';
import { FRAG_SRC, MODE_TO_INT, VERT_SRC, type BlendRenderMode } from './webglOverlay';

interface CompositorSlot {
  texture: WebGLTexture | null;
  uploadedVersion: number;
  onContextRestored?: () => void;
}

export interface CompositorRenderParams {
  invH: Mat3;
  mode: BlendRenderMode;
  opacity: number;
  whiteThreshold?: number;
  clipRect?: [number, number, number, number];
  outsideOpacity?: number;
  enhanceOpacity?: boolean;
}

/**
 * Single process-wide offscreen WebGL2 compositor shared across all Grid elements.
 * Renders each grid frame into the shared GL surface and blits onto that grid's
 * lightweight 2D presentation `<canvas>` so grids & media keep CSS `zIndex` interleaving
 * and CSS `mix-blend-mode` while holding at most ONE WebGL2 context globally.
 */
class SharedWebglCompositor {
  private compositorCanvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private uTex: WebGLUniformLocation | null = null;
  private uInvH: WebGLUniformLocation | null = null;
  private uResolution: WebGLUniformLocation | null = null;
  private uDpr: WebGLUniformLocation | null = null;
  private uMode: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uWhiteThreshold: WebGLUniformLocation | null = null;
  private uClipRect: WebGLUniformLocation | null = null;
  private uOutsideOpacity: WebGLUniformLocation | null = null;
  private uEnhanceOpacity: WebGLUniformLocation | null = null;
  private slots = new Map<string, CompositorSlot>();
  private viewportW = 0;
  private viewportH = 0;
  private initError: string | null = null;

  private readonly onContextLost = (e: Event) => {
    e.preventDefault();
    this.releaseGlObjects();
    for (const slot of this.slots.values()) {
      slot.texture = null;
      slot.uploadedVersion = -1;
    }
  };

  private readonly onContextRestored = () => {
    try {
      this.initGlContext();
      this.initError = null;
      for (const slot of this.slots.values()) {
        slot.uploadedVersion = -1;
        slot.onContextRestored?.();
      }
    } catch (err) {
      this.initError = err instanceof Error ? err.message : String(err);
    }
  };

  private releaseGlObjects() {
    const gl = this.gl;
    if (gl) {
      for (const slot of this.slots.values()) {
        if (slot.texture) {
          gl.deleteTexture(slot.texture);
          slot.texture = null;
        }
      }
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.program) gl.deleteProgram(this.program);
    }
    this.vao = null;
    this.program = null;
    this.gl = null;
    this.viewportW = 0;
    this.viewportH = 0;
  }

  private compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('Failed to create shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Shader compile error: ${info}`);
    }
    return shader;
  }

  private createProgram(gl: WebGL2RenderingContext): WebGLProgram {
    const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const prog = gl.createProgram();
    if (!prog) throw new Error('Failed to create WebGL program');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`Program link error: ${info}`);
    }
    return prog;
  }

  private ensureInitialized(): WebGL2RenderingContext {
    if (this.gl) return this.gl;
    this.initGlContext();
    if (!this.gl) throw new Error(this.initError || 'WebGL2 initialization failed');
    return this.gl;
  }

  private initGlContext() {
    if (!this.compositorCanvas) {
      const c = document.createElement('canvas');
      c.width = 1;
      c.height = 1;
      c.addEventListener('webglcontextlost', this.onContextLost);
      c.addEventListener('webglcontextrestored', this.onContextRestored);
      this.compositorCanvas = c;
    }
    const gl = this.compositorCanvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser/WebView.');
    }
    const program = this.createProgram(gl);
    const vao = gl.createVertexArray();
    this.gl = gl;
    this.program = program;
    this.vao = vao;
    this.uTex = gl.getUniformLocation(program, 'u_tex');
    this.uInvH = gl.getUniformLocation(program, 'u_invH');
    this.uResolution = gl.getUniformLocation(program, 'u_resolution');
    this.uDpr = gl.getUniformLocation(program, 'u_dpr');
    this.uMode = gl.getUniformLocation(program, 'u_mode');
    this.uOpacity = gl.getUniformLocation(program, 'u_opacity');
    this.uWhiteThreshold = gl.getUniformLocation(program, 'u_whiteThreshold');
    this.uClipRect = gl.getUniformLocation(program, 'u_clipRect');
    this.uOutsideOpacity = gl.getUniformLocation(program, 'u_outsideOpacity');
    this.uEnhanceOpacity = gl.getUniformLocation(program, 'u_enhanceOpacity');
    this.viewportW = 0;
    this.viewportH = 0;
  }

  private ensureSlotTexture(gl: WebGL2RenderingContext, slot: CompositorSlot): WebGLTexture {
    if (slot.texture) return slot.texture;
    const tex = gl.createTexture();
    if (!tex) throw new Error('Failed to create WebGL texture');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    slot.texture = tex;
    slot.uploadedVersion = -1;
    return tex;
  }

  registerSlot(id: string, onContextRestored?: () => void): void {
    const existing = this.slots.get(id);
    if (existing) {
      existing.onContextRestored = onContextRestored;
    } else {
      this.slots.set(id, {
        texture: null,
        uploadedVersion: -1,
        onContextRestored,
      });
    }
    this.ensureInitialized();
  }

  unregisterSlot(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    if (slot.texture && this.gl) {
      this.gl.deleteTexture(slot.texture);
      slot.texture = null;
    }
    this.slots.delete(id);
  }

  invalidateSlot(id: string): void {
    const slot = this.slots.get(id);
    if (slot) {
      slot.uploadedVersion = -1;
    }
  }

  uploadSlotSourceIfNeeded(id: string, sourceCanvas: HTMLCanvasElement, version: number): boolean {
    if (sourceCanvas.width <= 0 || sourceCanvas.height <= 0) return false;
    const slot = this.slots.get(id);
    if (!slot) return false;
    if (slot.texture && version === slot.uploadedVersion) return false;

    const gl = this.ensureInitialized();
    const tex = this.ensureSlotTexture(gl, slot);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
    slot.uploadedVersion = version;
    return true;
  }

  syncTargetCanvasSize(targetCanvas: HTMLCanvasElement, cssW: number, cssH: number, dpr: number): boolean {
    if (!Number.isFinite(cssW) || !Number.isFinite(cssH) || cssW < 1 || cssH < 1) return false;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (targetCanvas.width !== w || targetCanvas.height !== h) {
      targetCanvas.width = w;
      targetCanvas.height = h;
      return true;
    }
    return false;
  }

  clearTargetCanvas(targetCanvas: HTMLCanvasElement): void {
    const ctx = targetCanvas.getContext('2d', { alpha: true });
    if (!ctx || targetCanvas.width <= 0 || targetCanvas.height <= 0) return;
    ctx.clearRect(0, 0, targetCanvas.width, targetCanvas.height);
  }

  renderSlotTo(
    id: string,
    targetCanvas: HTMLCanvasElement,
    cssW: number,
    cssH: number,
    dpr: number,
    params: CompositorRenderParams,
  ): boolean {
    if (!Number.isFinite(cssW) || !Number.isFinite(cssH) || cssW < 1 || cssH < 1) return false;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (targetCanvas.width !== w || targetCanvas.height !== h) {
      targetCanvas.width = w;
      targetCanvas.height = h;
    }
    const slot = this.slots.get(id);
    if (!slot || !slot.texture || slot.uploadedVersion < 0) {
      this.clearTargetCanvas(targetCanvas);
      return false;
    }

    const gl = this.ensureInitialized();
    const cCanvas = this.compositorCanvas!;
    if (cCanvas.width !== w || cCanvas.height !== h) {
      cCanvas.width = w;
      cCanvas.height = h;
    }
    if (this.viewportW !== w || this.viewportH !== h) {
      gl.viewport(0, 0, w, h);
      this.viewportW = w;
      this.viewportH = h;
    }

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, slot.texture);
    gl.uniform1i(this.uTex, 0);
    gl.uniformMatrix3fv(this.uInvH, false, mat3ToColumnMajorFloat32(params.invH));
    gl.uniform2f(this.uResolution, w, h);
    gl.uniform1f(this.uDpr, dpr);
    gl.uniform1i(this.uMode, MODE_TO_INT[params.mode]);
    gl.uniform1f(this.uOpacity, params.opacity);
    gl.uniform1f(this.uWhiteThreshold, params.whiteThreshold ?? 0.99);
    const clip = params.clipRect ?? [0, 0, 1, 1];
    gl.uniform4f(this.uClipRect, clip[0], clip[1], clip[2], clip[3]);
    gl.uniform1f(this.uOutsideOpacity, params.outsideOpacity ?? 0.0);
    gl.uniform1f(this.uEnhanceOpacity, params.enhanceOpacity ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    const ctx2d = targetCanvas.getContext('2d', { alpha: true });
    if (!ctx2d) return false;
    ctx2d.clearRect(0, 0, w, h);
    ctx2d.drawImage(cCanvas, 0, 0, w, h, 0, 0, w, h);
    return true;
  }
}

export const sharedWebglCompositor = new SharedWebglCompositor();
