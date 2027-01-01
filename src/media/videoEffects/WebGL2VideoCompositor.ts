/**
 * MeetDX v0.10.0 — WebGL2 GPU Video Compositor (LiveKit / Twilio / OBS-inspired, MIT-original)
 *
 * Offloads full-resolution (720p / 360p) per-pixel alpha refinement, edge foreground color
 * decontamination, cached static virtual background blending, and 2-pass mask-weighted
 * background blur onto WebGL2 fragment shaders.
 *
 * Privacy & Resilience Contract:
 *  - Static virtual background texture (`u_bgTex`) is cached on GPU and only re-uploaded when
 *    its source buffer reference or dimensions change.
 *  - Respects `u_exclTex` (ownership hard-exclusion mask for non-primary bystanders) so GPU
 *    bilateral edge refinement NEVER bleeds a bystander's pixels into the primary subject.
 *  - Handles `webglcontextlost` and compilation/link errors gracefully, returning `false` so
 *    `VideoEffectsEngine` transparently falls back to the CPU Canvas2D compositor (strict fail-closed,
 *    NEVER exposing raw camera frames).
 */

import type { CropRectNormalized } from "./types";

const SOFTWARE_WEBGL_RENDERER_PATTERN =
  /swiftshader|llvmpipe|softpipe|software\s+adapter|microsoft\s+basic\s+render|mesa\s+offscreen/i;

export function isSoftwareWebGLRenderer(rendererString: string | null | undefined): boolean {
  if (!rendererString) return false;
  return SOFTWARE_WEBGL_RENDERER_PATTERN.test(rendererString);
}

const FULLSCREEN_VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  // Flip Y so canvas top-left (0,0) maps directly to WebGL texture coordinates
  v_uv = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

/**
 * Pass 1 (Virtual Background & Blur Foreground Preparation):
 *  - RGB-guided joint bilateral alpha refinement on `u_maskTex` guided by `u_fgTex`
 *  - Hard bystander exclusion guard via `u_exclTex` (zero bleed across ownership boundaries)
 *  - Original-background color decontamination on semi-transparent hair/finger edge bands
 *  - Uniform `u_cropRect` UV transform
 *  - Direct virtual background compositing when `u_mode == 0`
 */
const COMPOSITE_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_fgTex;
uniform sampler2D u_bgTex;
uniform sampler2D u_maskTex;
uniform sampler2D u_exclTex;
uniform vec2 u_texelSize;
uniform vec4 u_cropRect;       // (x, y, width, height) in normalized [0..1]
uniform int u_mode;            // 0 = virtual_background, 1 = blur_composite, 2 = blur_zero_passthrough (crop-aligned fgTex)
uniform int u_refineRadius;    // 1..3
uniform float u_decontamStrength;
uniform int u_hasExclusion;

void main() {
  vec2 fgUv = vec2(
    u_cropRect.x + v_uv.x * u_cropRect.z,
    u_cropRect.y + v_uv.y * u_cropRect.w
  );
  vec3 fgRgb = texture(u_fgTex, fgUv).rgb;
  float coarseA = texture(u_maskTex, fgUv).r;

  // Hard bystander exclusion boundary: strictly zero alpha on excluded bystander pixels
  if (u_hasExclusion == 1 && texture(u_exclTex, fgUv).r > 0.5) {
    vec3 bgRgbExcl = texture(u_bgTex, v_uv).rgb;
    outColor = vec4(bgRgbExcl, 1.0);
    return;
  }

  float refinedA = coarseA;
  // Fast interior/exterior skip for solid pixels away from boundaries
  float edgeGrad =
    abs(texture(u_maskTex, fgUv + vec2(u_texelSize.x, 0.0)).r - coarseA) +
    abs(texture(u_maskTex, fgUv - vec2(u_texelSize.x, 0.0)).r - coarseA) +
    abs(texture(u_maskTex, fgUv + vec2(0.0, u_texelSize.y)).r - coarseA) +
    abs(texture(u_maskTex, fgUv - vec2(0.0, u_texelSize.y)).r - coarseA);

  if ((coarseA > 0.02 && coarseA < 0.98) || edgeGrad >= 0.05) {
    int rad = clamp(u_refineRadius, 1, 3);
    float invTwoSpatialSq = 1.0 / (2.0 * float(rad * rad));
    // sigmaColor = 16 / 255 = 0.0627 -> 2*sigma^2 = 0.00787
    float invTwoColorSq = 1.0 / 0.00787;
    float sumA = 0.0;
    float sumW = 0.0;

    for (int ky = -3; ky <= 3; ky++) {
      if (ky < -rad || ky > rad) continue;
      for (int kx = -3; kx <= 3; kx++) {
        if (kx < -rad || kx > rad) continue;
        vec2 nUv = fgUv + vec2(float(kx), float(ky)) * u_texelSize;
        if (u_hasExclusion == 1 && texture(u_exclTex, nUv).r > 0.5) {
          continue;
        }
        vec3 nRgb = texture(u_fgTex, nUv).rgb;
        vec3 d = nRgb - fgRgb;
        float distSq = dot(d, d) * 0.333333;
        float w = exp(-float(kx * kx + ky * ky) * invTwoSpatialSq - distSq * invTwoColorSq);
        sumA += texture(u_maskTex, nUv).r * w;
        sumW += w;
      }
    }
    if (sumW > 1e-5) {
      refinedA = clamp(sumA / sumW, 0.0, 1.0);
    }
  }

  // GPU edge foreground color decontamination on semi-transparent hair/finger edge band
  vec3 finalFg = fgRgb;
  if (u_mode == 0 && u_decontamStrength > 0.01 && refinedA > 0.04 && refinedA < 0.96) {
    vec3 bgSum = vec3(0.0);
    float bgW = 0.0;
    vec3 fgSum = vec3(0.0);
    float fgW = 0.0;
    for (int dy = -3; dy <= 3; dy += 2) {
      for (int dx = -3; dx <= 3; dx += 2) {
        vec2 nUv = fgUv + vec2(float(dx), float(dy)) * u_texelSize;
        float na = texture(u_maskTex, nUv).r;
        float distW = 1.0 / (1.0 + float(dx * dx + dy * dy) * 0.25);
        if (na <= 0.12) {
          float w = (1.0 - na) * distW;
          bgSum += texture(u_fgTex, nUv).rgb * w;
          bgW += w;
        } else if (na >= 0.88) {
          float w = na * distW;
          fgSum += texture(u_fgTex, nUv).rgb * w;
          fgW += w;
        }
      }
    }
    if (bgW >= 0.15) {
      vec3 bOld = bgSum / bgW;
      float invA = 1.0 / max(0.22, refinedA);
      vec3 estFg = clamp((fgRgb - bOld * (1.0 - refinedA)) * invA, 0.0, 1.0);
      if (fgW >= 0.15 && refinedA < 0.35) {
        float pull = ((0.35 - refinedA) / 0.35) * 0.5;
        estFg = mix(estFg, fgSum / fgW, pull);
      }
      float edgeW = sin(3.14159265 * refinedA) * u_decontamStrength;
      finalFg = mix(fgRgb, estFg, edgeW);
    }
  }

  vec3 bgRgb = u_mode == 2 ? texture(u_bgTex, fgUv).rgb : texture(u_bgTex, v_uv).rgb;
  vec3 blended = mix(bgRgb, finalFg, refinedA);
  outColor = vec4(blended, 1.0);
}
`;

/**
 * M106-06 (v0.10.7): Crop-aligned, premultiplied separable mask-weighted GPU blur!
 *  - Pass 0 (horizontal, `u_pass == 0`): Applies `u_cropRect` to BOTH RGB (`u_srcTex`) and `u_maskTex`,
 *    weights every tap by background probability `w = clamp(1.0 - fgA, 0.0, 1.0)`, and outputs
 *    `vec4(rgbAcc / taps, wAcc / taps)` so foreground colors NEVER leak into the intermediate FBO!
 *  - Pass 1 (vertical, `u_pass == 1`): Accumulates premultiplied `s.rgb` and weight `s.a` from Pass 0
 *    and normalizes ONCE (`rgbAcc / wAcc`) at the final output, falling back to cropped `u_fgTex`
 *    only when an entire 2D neighborhood is 100% solid foreground (`wAcc <= 1e-4`).
 */
const BLUR_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform sampler2D u_srcTex;
uniform sampler2D u_fgTex;
uniform sampler2D u_maskTex;
uniform vec2 u_dirTexel; // (1/bw, 0) for pass 0 or (0, 1/bh) for pass 1
uniform vec4 u_cropRect;
uniform int u_radius;
uniform int u_pass; // 0 = horizontal premultiply (crop-aligned), 1 = vertical accumulate & normalize

void main() {
  int rad = clamp(u_radius, 0, 14);
  float taps = float(rad * 2 + 1);
  vec3 acc = vec3(0.0);
  float wSum = 0.0;

  if (u_pass == 0) {
    ivec2 srcSize = textureSize(u_srcTex, 0);
    vec2 srcSizeF = vec2(srcSize);
    ivec2 maxCoord = srcSize - ivec2(1);
    for (int k = -14; k <= 14; k++) {
      if (k < -rad || k > rad) continue;
      vec2 sampleUv = clamp(v_uv + float(k) * u_dirTexel, vec2(0.0), vec2(1.0));
      vec2 srcUv = vec2(
        u_cropRect.x + sampleUv.x * u_cropRect.z,
        u_cropRect.y + sampleUv.y * u_cropRect.w
      );
      // M1011-05 (P3): Premultiply each integer source texel by its own background weight BEFORE
      // bilinear filtering so fractional scales (e.g. blurScale=0.375) NEVER bleed foreground color!
      vec2 fCoord = srcUv * srcSizeF - vec2(0.5);
      ivec2 i0 = clamp(ivec2(floor(fCoord)), ivec2(0), maxCoord);
      ivec2 i1 = clamp(i0 + ivec2(1), ivec2(0), maxCoord);
      vec2 frac = clamp(fCoord - floor(fCoord), vec2(0.0), vec2(1.0));

      vec2 uv00 = (vec2(i0) + vec2(0.5)) / srcSizeF;
      vec2 uv10 = (vec2(i1.x, i0.y) + vec2(0.5)) / srcSizeF;
      vec2 uv01 = (vec2(i0.x, i1.y) + vec2(0.5)) / srcSizeF;
      vec2 uv11 = (vec2(i1) + vec2(0.5)) / srcSizeF;

      float w00 = clamp(1.0 - texture(u_maskTex, uv00).r, 0.0, 1.0);
      float w10 = clamp(1.0 - texture(u_maskTex, uv10).r, 0.0, 1.0);
      float w01 = clamp(1.0 - texture(u_maskTex, uv01).r, 0.0, 1.0);
      float w11 = clamp(1.0 - texture(u_maskTex, uv11).r, 0.0, 1.0);

      vec3 p00 = texelFetch(u_srcTex, i0, 0).rgb * w00;
      vec3 p10 = texelFetch(u_srcTex, ivec2(i1.x, i0.y), 0).rgb * w10;
      vec3 p01 = texelFetch(u_srcTex, ivec2(i0.x, i1.y), 0).rgb * w01;
      vec3 p11 = texelFetch(u_srcTex, i1, 0).rgb * w11;

      vec3 pTop = mix(p00, p10, frac.x);
      vec3 pBot = mix(p01, p11, frac.x);
      float wTop = mix(w00, w10, frac.x);
      float wBot = mix(w01, w11, frac.x);

      acc += mix(pTop, pBot, frac.y);
      wSum += mix(wTop, wBot, frac.y);
    }
    outColor = vec4(acc / taps, wSum / taps);
  } else {
    for (int k = -14; k <= 14; k++) {
      if (k < -rad || k > rad) continue;
      vec2 sampleUv = clamp(v_uv + float(k) * u_dirTexel, vec2(0.0), vec2(1.0));
      vec4 tap = texture(u_srcTex, sampleUv);
      acc += tap.rgb;
      wSum += tap.a;
    }
    if (wSum > 1e-4) {
      outColor = vec4(clamp(acc / wSum, 0.0, 1.0), 1.0);
    } else {
      vec2 fgUv = vec2(
        u_cropRect.x + v_uv.x * u_cropRect.z,
        u_cropRect.y + v_uv.y * u_cropRect.w
      );
      outColor = vec4(texture(u_fgTex, fgUv).rgb, 1.0);
    }
  }
}
`;

export interface WebGL2CompositeFrameParams {
  fgRgba: Uint8ClampedArray;
  width: number;
  height: number;
  maskRgba: Uint8ClampedArray;
  maskWidth: number;
  maskHeight: number;
  hardExclusionMask?: Uint8ClampedArray | null;
  effect: "virtual_background" | "blur";
  backgroundRgba?: Uint8ClampedArray | null;
  backgroundWidth?: number;
  backgroundHeight?: number;
  blurRadius: number;
  /** M106-02: Independent blur FBO resolution scale (default 0.5) so auto tiers reduce blur work without shrinking foreground RGB */
  blurScale?: number;
  edgeRefineRadius: number;
  crop: CropRectNormalized;
  decontaminate: boolean;
}

export class WebGL2VideoCompositor {
  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private compositeProg: WebGLProgram | null = null;
  private blurProg: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;

  private fgTex: WebGLTexture | null = null;
  private bgTex: WebGLTexture | null = null;
  private maskTex: WebGLTexture | null = null;
  private exclTex: WebGLTexture | null = null;
  private blurTexA: WebGLTexture | null = null;
  private blurTexB: WebGLTexture | null = null;
  private blurFboA: WebGLFramebuffer | null = null;
  private blurFboB: WebGLFramebuffer | null = null;

  private cachedBgRef: Uint8ClampedArray | null = null;
  private cachedBgW = 0;
  private cachedBgH = 0;
  private blurW = 0;
  private blurH = 0;
  private initAttempted = false;
  private available = false;
  private unavailableReason: string | null = null;
  private disposed = false;

  public get isAvailable(): boolean {
    return this.available && !this.disposed && this.gl !== null && !this.gl.isContextLost();
  }

  public get lastUnavailableReason(): string | null {
    return this.unavailableReason;
  }

  public get outputCanvas(): HTMLCanvasElement | null {
    return this.canvas;
  }

  public ensureInitialized(): boolean {
    if (this.disposed) return false;
    if (this.initAttempted) return this.isAvailable;
    this.initAttempted = true;

    if (typeof document === "undefined") {
      this.unavailableReason = "no_dom_document";
      return false;
    }

    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2", {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: "high-performance",
      }) as WebGL2RenderingContext | null;
      if (!gl || typeof gl.createShader !== "function") {
        this.unavailableReason = "webgl2_unsupported";
        return false;
      }

      // v0.10.3: Skip CPU-emulated software WebGL2 renderers (e.g. headless Chromium SwiftShader
      // or llvmpipe) where per-pixel bilateral/blur shaders run slower than our LUT Canvas2D path!
      let rendererName = "";
      try {
        const debugExt = gl.getExtension("WEBGL_debug_renderer_info") as {
          UNMASKED_RENDERER_WEBGL?: number;
        } | null;
        if (debugExt && typeof debugExt.UNMASKED_RENDERER_WEBGL === "number") {
          rendererName = String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) ?? "");
        }
        if (!rendererName) {
          rendererName = String(gl.getParameter(gl.RENDERER) ?? "");
        }
      } catch {
        rendererName = "";
      }
      if (isSoftwareWebGLRenderer(rendererName)) {
        this.unavailableReason = "webgl2_software_renderer_skipped";
        return false;
      }

      const compProg = this.buildProgram(gl, FULLSCREEN_VERT_SRC, COMPOSITE_FRAG_SRC);
      const blurProg = this.buildProgram(gl, FULLSCREEN_VERT_SRC, BLUR_FRAG_SRC);
      if (!compProg || !blurProg) {
        this.unavailableReason = "webgl2_shader_compile_failed";
        return false;
      }

      canvas.addEventListener("webglcontextlost", (ev) => {
        ev.preventDefault();
        this.available = false;
        this.unavailableReason = "webgl2_context_lost";
      });

      this.canvas = canvas;
      this.gl = gl;
      this.compositeProg = compProg;
      this.blurProg = blurProg;
      this.vao = gl.createVertexArray();
      this.fgTex = this.createLinearTexture(gl);
      this.bgTex = this.createLinearTexture(gl);
      this.maskTex = this.createLinearTexture(gl);
      this.exclTex = this.createNearestTexture(gl);
      this.blurTexA = this.createLinearTexture(gl);
      this.blurTexB = this.createLinearTexture(gl);
      this.blurFboA = gl.createFramebuffer();
      this.blurFboB = gl.createFramebuffer();
      this.available = true;
      this.unavailableReason = null;
      return true;
    } catch (err) {
      this.available = false;
      this.unavailableReason = err instanceof Error ? err.message : "webgl2_init_failed";
      return false;
    }
  }

  private buildProgram(
    gl: WebGL2RenderingContext,
    vertSrc: string,
    fragSrc: string
  ): WebGLProgram | null {
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!vs || !fs) return null;
    gl.shaderSource(vs, vertSrc);
    gl.compileShader(vs);
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.shaderSource(fs, fragSrc);
    gl.compileShader(fs);
    if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      return null;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  private createLinearTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private createNearestTexture(gl: WebGL2RenderingContext): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private ensureBlurTargets(gl: WebGL2RenderingContext, bw: number, bh: number): void {
    if (this.blurW === bw && this.blurH === bh) return;
    this.blurW = bw;
    this.blurH = bh;

    gl.bindTexture(gl.TEXTURE_2D, this.blurTexA);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFboA);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTexA, 0);

    gl.bindTexture(gl.TEXTURE_2D, this.blurTexB);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFboB);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.blurTexB, 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /**
   * Renders the composited frame onto `this.canvas` at `width x height`.
   * Returns `true` on success; returns `false` on any GPU/context error so caller
   * falls back cleanly to the CPU Canvas2D path.
   */
  public renderFrame(params: WebGL2CompositeFrameParams): boolean {
    if (!this.ensureInitialized()) return false;
    const gl = this.gl;
    const canvas = this.canvas;
    const compProg = this.compositeProg;
    const blurProg = this.blurProg;
    if (!gl || !canvas || !compProg || !blurProg || gl.isContextLost()) {
      this.available = false;
      this.unavailableReason = "webgl2_context_lost";
      return false;
    }

    const { width, height, fgRgba, maskRgba, maskWidth, maskHeight, crop } = params;
    try {
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }

      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      // 1. Upload foreground RGBA
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fgTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, fgRgba);

      // 2. Upload R8 alpha mask
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, maskWidth, maskHeight, 0, gl.RED, gl.UNSIGNED_BYTE, maskRgba);

      // 3. Upload optional R8 hard bystander exclusion mask
      const hasExcl = Boolean(
        params.hardExclusionMask && params.hardExclusionMask.length === maskWidth * maskHeight
      );
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.exclTex);
      if (hasExcl && params.hardExclusionMask) {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.R8,
          maskWidth,
          maskHeight,
          0,
          gl.RED,
          gl.UNSIGNED_BYTE,
          params.hardExclusionMask
        );
      } else {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
      }

      gl.bindVertexArray(this.vao);

      // 4. Prepare background texture (GPU-cached virtual bg, 0% blur passthrough, OR 2-pass premultiplied GPU blur!)
      let activeBgTex: WebGLTexture | null = this.bgTex;
      let compositeMode = 0;
      if (params.effect === "virtual_background") {
        compositeMode = 0;
        const bgBuf = params.backgroundRgba;
        const bgW = params.backgroundWidth ?? width;
        const bgH = params.backgroundHeight ?? height;
        if (!bgBuf || bgBuf.length !== bgW * bgH * 4) {
          return false;
        }
        if (this.cachedBgRef !== bgBuf || this.cachedBgW !== bgW || this.cachedBgH !== bgH) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, this.bgTex);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bgW, bgH, 0, gl.RGBA, gl.UNSIGNED_BYTE, bgBuf);
          this.cachedBgRef = bgBuf;
          this.cachedBgW = bgW;
          this.cachedBgH = bgH;
        }
      } else if (params.blurRadius <= 0) {
        // M106-06: Radius 0 -> zero additional blur, direct crop-aligned fgTex passthrough!
        compositeMode = 2;
        activeBgTex = this.fgTex;
      } else {
        compositeMode = 1;
        const bScale = Math.max(0.25, Math.min(0.5, params.blurScale ?? 0.5));
        const bw = Math.max(16, Math.floor(width * bScale));
        const bh = Math.max(16, Math.floor(height * bScale));
        this.ensureBlurTargets(gl, bw, bh);

        gl.useProgram(blurProg);
        gl.viewport(0, 0, bw, bh);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_fgTex"), 0);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_maskTex"), 2);
        gl.uniform4f(gl.getUniformLocation(blurProg, "u_cropRect"), crop.x, crop.y, crop.width, crop.height);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_radius"), Math.max(1, Math.min(14, params.blurRadius)));

        // Pass 0: Horizontal crop-aligned mask-weighted premultiplied blur (fgTex -> blurFboA)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFboA);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_srcTex"), 0);
        gl.uniform2f(gl.getUniformLocation(blurProg, "u_dirTexel"), 1 / bw, 0);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_pass"), 0);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        // Pass 1: Vertical premultiplied sum & single final normalization (blurTexA -> blurFboB)
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.blurFboB);
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, this.blurTexA);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_srcTex"), 4);
        gl.uniform2f(gl.getUniformLocation(blurProg, "u_dirTexel"), 0, 1 / bh);
        gl.uniform1i(gl.getUniformLocation(blurProg, "u_pass"), 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        activeBgTex = this.blurTexB;
      }

      // 5. Final composite pass onto WebGL canvas
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
      gl.useProgram(compProg);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fgTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, activeBgTex);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, this.exclTex);

      gl.uniform1i(gl.getUniformLocation(compProg, "u_fgTex"), 0);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_bgTex"), 1);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_maskTex"), 2);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_exclTex"), 3);
      gl.uniform2f(gl.getUniformLocation(compProg, "u_texelSize"), 1 / width, 1 / height);
      gl.uniform4f(gl.getUniformLocation(compProg, "u_cropRect"), crop.x, crop.y, crop.width, crop.height);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_mode"), compositeMode);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_refineRadius"), Math.max(1, Math.min(3, params.edgeRefineRadius)));
      gl.uniform1f(gl.getUniformLocation(compProg, "u_decontamStrength"), params.decontaminate ? 0.85 : 0.0);
      gl.uniform1i(gl.getUniformLocation(compProg, "u_hasExclusion"), hasExcl ? 1 : 0);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindVertexArray(null);
      return true;
    } catch (err) {
      this.available = false;
      this.unavailableReason = err instanceof Error ? err.message : "webgl2_render_error";
      return false;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.available = false;
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      for (const tex of [this.fgTex, this.bgTex, this.maskTex, this.exclTex, this.blurTexA, this.blurTexB]) {
        if (tex) gl.deleteTexture(tex);
      }
      if (this.blurFboA) gl.deleteFramebuffer(this.blurFboA);
      if (this.blurFboB) gl.deleteFramebuffer(this.blurFboB);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.compositeProg) gl.deleteProgram(this.compositeProg);
      if (this.blurProg) gl.deleteProgram(this.blurProg);
    }
    this.fgTex = null;
    this.bgTex = null;
    this.maskTex = null;
    this.exclTex = null;
    this.blurTexA = null;
    this.blurTexB = null;
    this.blurFboA = null;
    this.blurFboB = null;
    this.vao = null;
    this.compositeProg = null;
    this.blurProg = null;
    this.cachedBgRef = null;
    this.gl = null;
    this.canvas = null;
  }
}
