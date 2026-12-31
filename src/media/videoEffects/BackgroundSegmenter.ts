import { isLocalOnlyAssetUrl } from "./builtinBackgrounds";
import { isSoftwareWebGLRenderer } from "./WebGL2VideoCompositor";
import {
  computeRgbaFrameSignature,
  sharedSegmentationCache,
  type SharedSegmentationCache,
} from "./SharedSegmentationCache";

export const DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR = "./models/mediapipe/wasm";
export const DEFAULT_LOCAL_MEDIAPIPE_MODEL_PATH = "./models/mediapipe/selfie_segmenter.tflite";

export const DEFAULT_MODULE_LOAD_TIMEOUT_MS = 10_000;
export const DEFAULT_WASM_INIT_TIMEOUT_MS = 15_000;
export const DEFAULT_GPU_CREATE_TIMEOUT_MS = 8_000;
export const DEFAULT_CPU_CREATE_TIMEOUT_MS = 15_000;

/**
 * v0.9.19: Process-wide memo for real browser runtime (never used when custom test `visionLoader` is injected).
 * Once GPU delegate creation fails/times out in this browser session (e.g. headless SwiftShader or broken GPU driver),
 * subsequent engine instances (such as production Apply after preview) skip directly to CPU instead of burning another 8s!
 */
let runtimeSegmenterGpuDelegateUnavailable = false;
let runtimeWebGlProbeChecked = false;
const runtimeVisionFilesetCache = new Map<string, Promise<unknown>>();

function probeRuntimeSoftwareWebGlForSegmenter(): boolean {
  if (runtimeWebGlProbeChecked) return runtimeSegmenterGpuDelegateUnavailable;
  runtimeWebGlProbeChecked = true;
  if (typeof document === "undefined") return false;
  try {
    const c = document.createElement("canvas");
    const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
    if (!gl) {
      runtimeSegmenterGpuDelegateUnavailable = true;
      return true;
    }
    let rendererName = "";
    try {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info") as {
        UNMASKED_RENDERER_WEBGL?: number;
      } | null;
      if (dbg && typeof dbg.UNMASKED_RENDERER_WEBGL === "number") {
        rendererName = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? "");
      }
      if (!rendererName) {
        rendererName = String(gl.getParameter(gl.RENDERER) ?? "");
      }
    } catch {
      rendererName = "";
    }
    if (isSoftwareWebGLRenderer(rendererName)) {
      runtimeSegmenterGpuDelegateUnavailable = true;
      return true;
    }
  } catch {
    // Ignore probe errors and fall back to normal delegate negotiation
  }
  return runtimeSegmenterGpuDelegateUnavailable;
}

export interface SegmentationBackend {
  readonly name: string;
  init(signal?: AbortSignal): Promise<void>;
  segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    options?: {
      temporalAlpha?: number;
      frameDeltaMs?: number;
      sharedCacheContext?: { sourceTrackId: string; cameraSourceEpoch: number; sourceFrameId?: number } | null;
      onSharedCacheHit?: (hit: boolean, reason?: string | null) => void;
    }
  ): Promise<Uint8ClampedArray | null> | Uint8ClampedArray | null;
  resetHistory?(): void;
  dispose(): void;
}

interface MediaPipeConfidenceMaskLike {
  readonly width: number;
  readonly height: number;
  getAsFloat32Array(): Float32Array;
  close?: () => void;
}

interface MediaPipeSegmenterResultLike {
  confidenceMasks?: MediaPipeConfidenceMaskLike[];
  close?: () => void;
}

interface MediaPipeImageSegmenterLike {
  segmentForVideo(
    image: HTMLCanvasElement | HTMLVideoElement | ImageData,
    timestampMs: number
  ): MediaPipeSegmenterResultLike;
  getLabels?: () => string[];
  close(): void;
}

interface MediaPipeTasksVisionModule {
  FilesetResolver: {
    forVisionTasks(wasmPath: string): Promise<unknown>;
  };
  ImageSegmenter: {
    createFromOptions(
      vision: unknown,
      options: {
        baseOptions: {
          modelAssetPath: string;
          delegate?: "GPU" | "CPU";
        };
        runningMode: "VIDEO" | "IMAGE";
        outputCategoryMask: boolean;
        outputConfidenceMasks: boolean;
      }
    ): Promise<MediaPipeImageSegmenterLike>;
  };
}

function makeAbortError(label: string): Error {
  const err = new Error(`Model initialization aborted (${label})`);
  err.name = "AbortError";
  return err;
}

function makeTimeoutError(label: string, timeoutMs: number): Error {
  const err = new Error(`Model initialization timed out after ${timeoutMs}ms (${label})`);
  err.name = "TimeoutError";
  return err;
}

export function runWithTimeoutAndAbort<T>(
  workPromise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal?: AbortSignal,
  onLateResolve?: (value: T) => void
): Promise<T> {
  if (signal?.aborted) {
    void workPromise.then(
      (v) => onLateResolve?.(v),
      () => {}
    );
    return Promise.reject(makeAbortError(label));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeAbortError(label));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(makeTimeoutError(label, timeoutMs));
    }, Math.max(1, timeoutMs));

    workPromise.then(
      (val) => {
        if (settled) {
          onLateResolve?.(val);
          return;
        }
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

function resolveLocalRuntimeAssetUrl(relativePath: string): string {
  if (!isLocalOnlyAssetUrl(relativePath)) {
    throw new Error(
      `External CDN model/WASM URLs are strictly forbidden for offline privacy: ${relativePath}`
    );
  }
  if (typeof window !== "undefined" && window.location?.href) {
    try {
      return new URL(relativePath, window.location.href).href;
    } catch {
      return relativePath;
    }
  }
  return relativePath;
}

export function selectPersonMaskIndex(
  maskCount: number,
  labels: ReadonlyArray<string> = []
): number {
  if (maskCount <= 1) return 0;
  const idx = labels.findIndex((l) => /person|selfie|foreground/i.test(l));
  if (idx >= 0 && idx < maskCount) return idx;
  return 1;
}

/**
 * V-01 (v0.8.0): Bilinear float confidence resampling with gentler hair-preserving alpha curve,
 * motion- and frame-interval-adaptive temporal stabilization, and zero premature hard binarization.
 */
export function refineConfidenceMaskToUint8(params: {
  confidence: Float32Array;
  srcW: number;
  srcH: number;
  dstW: number;
  dstH: number;
  prevMask: Float32Array | null;
  temporalAlpha?: number;
  frameDeltaMs?: number;
  /** v0.10.0 (Pillar 2): Optional RGB-motion-adaptive & illumination-immune stabilization inputs */
  currentRgba?: Uint8ClampedArray | null;
  prevRgba?: Uint8ClampedArray | null;
}): { mask: Uint8ClampedArray; nextPrev: Float32Array } {
  const { confidence, srcW, srcH, dstW, dstH, prevMask, currentRgba, prevRgba } = params;
  const baseAlpha = Math.max(0.15, Math.min(0.95, params.temporalAlpha ?? 0.46));
  // Adapt smoothing strength to real frame interval (longer delta => trust new frame more, reducing ghosting)
  const dtScale =
    typeof params.frameDeltaMs === "number" && Number.isFinite(params.frameDeltaMs) && params.frameDeltaMs > 0
      ? Math.max(0.7, Math.min(1.6, params.frameDeltaMs / 33.3))
      : 1.0;
  const adaptiveBaseAlpha = Math.min(0.92, baseAlpha * dtScale);

  const total = dstW * dstH;
  const out = new Uint8ClampedArray(total);
  const nextPrev = new Float32Array(total);
  const usePrev = prevMask !== null && prevMask.length === total;
  const useRgbMotion = Boolean(
    usePrev &&
      currentRgba &&
      prevRgba &&
      currentRgba.length === total * 4 &&
      prevRgba.length === total * 4
  );

  // v0.10.0 (Pillar 2 — LiveKit / OSS Report 4.3): Subtract global illumination / auto-exposure shift
  // so lighting changes are NOT mistaken for person motion across the entire frame!
  let globalLumaShift = 0;
  if (useRgbMotion && currentRgba && prevRgba) {
    let shiftSum = 0;
    let sampleCount = 0;
    const step = Math.max(1, Math.floor(total / 128));
    for (let i = 0; i < total; i += step) {
      const p = i * 4;
      const curL = currentRgba[p] * 0.299 + currentRgba[p + 1] * 0.587 + currentRgba[p + 2] * 0.114;
      const prevL = prevRgba[p] * 0.299 + prevRgba[p + 1] * 0.587 + prevRgba[p + 2] * 0.114;
      shiftSum += curL - prevL;
      sampleCount += 1;
    }
    if (sampleCount > 0) {
      globalLumaShift = shiftSum / sampleCount;
    }
  }

  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));

      const p00 = confidence[row0 + x0];
      const p10 = confidence[row0 + x1];
      const p01 = confidence[row1 + x0];
      const p11 = confidence[row1 + x1];
      const c00 = Number.isFinite(p00) ? Math.max(0, Math.min(1, p00)) : 0;
      const c10 = Number.isFinite(p10) ? Math.max(0, Math.min(1, p10)) : 0;
      const c01 = Number.isFinite(p01) ? Math.max(0, Math.min(1, p01)) : 0;
      const c11 = Number.isFinite(p11) ? Math.max(0, Math.min(1, p11)) : 0;
      const top = c00 + (c10 - c00) * wx;
      const bot = c01 + (c11 - c01) * wx;
      const clampedP = top + (bot - top) * wy;

      // Preserve soft hair/translucent edges (0.08..0.94) while keeping empty scenes (<=0.08) cleanly 0
      const shaped =
        clampedP <= 0.08
          ? 0
          : clampedP >= 0.94
            ? 1
            : (() => {
                const t = (clampedP - 0.08) / 0.86;
                return t * t * (3 - 2 * t);
              })();

      const idx = dRow + x;
      let finalP = shaped;
      if (usePrev && prevMask) {
        const prev = prevMask[idx];
        const diff = shaped - prev;
        const motion = Math.abs(diff);
        // V87-02 (v0.8.8): Asymmetric background-reveal priority!
        // When a person moves away (prev -> 0), clear stale high alpha immediately so newly
        // revealed background is NEVER left unblurred behind a lingering foreground silhouette.
        if (shaped <= 0.02 && prev - shaped > 0.25) {
          finalP = 0;
        } else if (diff < -0.12) {
          const alpha = Math.min(0.98, Math.max(0.92, adaptiveBaseAlpha + 0.45));
          finalP = prev * (1 - alpha) + shaped * alpha;
        } else {
          let alpha =
            motion > 0.25
              ? Math.min(0.95, Math.max(0.85, adaptiveBaseAlpha + 0.34))
              : motion < 0.08
                ? Math.max(0.22, adaptiveBaseAlpha * 0.7)
                : adaptiveBaseAlpha;

          if (useRgbMotion && currentRgba && prevRgba) {
            const p4 = idx * 4;
            const dR = Math.abs(currentRgba[p4] - prevRgba[p4] - globalLumaShift);
            const dG = Math.abs(currentRgba[p4 + 1] - prevRgba[p4 + 1] - globalLumaShift);
            const dB = Math.abs(currentRgba[p4 + 2] - prevRgba[p4 + 2] - globalLumaShift);
            const adjRgbDiff = (dR + dG + dB) / 765;
            // Confidence uncertainty peaks at 0.5 along fine hair/finger edges, 0 in solid interior/background
            const uncertainty = 1 - Math.abs(2 * shaped - 1);
            if (adjRgbDiff > 0.075) {
              // Genuine head/hand movement in RGB -> snap rapidly to eliminate ghosting/trailing!
              alpha = Math.min(0.96, Math.max(alpha, 0.86));
            } else if (adjRgbDiff < 0.032 && uncertainty > 0.2) {
              // Static RGB on uncertain hair/finger edge -> damp confidence shimmer!
              alpha = Math.min(alpha, Math.max(0.18, adaptiveBaseAlpha * 0.52));
            }
          }
          finalP = prev * (1 - alpha) + shaped * alpha;
        }
      }
      nextPrev[idx] = finalP;
      out[idx] = Math.max(0, Math.min(255, Math.round(finalP * 255)));
    }
  }
  return { mask: out, nextPrev };
}

export interface MediaPipeBackendOptions {
  wasmDirUrl?: string;
  modelAssetPath?: string;
  visionLoader?: () => Promise<MediaPipeTasksVisionModule>;
  moduleTimeoutMs?: number;
  wasmTimeoutMs?: number;
  gpuTimeoutMs?: number;
  cpuTimeoutMs?: number;
}

export class MediaPipePersonSegmenterBackend implements SegmentationBackend {
  public readonly name = "mediapipe-selfie-segmenter-tflite";
  private readonly wasmDirUrl: string;
  private readonly modelAssetPath: string;
  private readonly visionLoader: () => Promise<MediaPipeTasksVisionModule>;
  private readonly hasCustomVisionLoader: boolean;
  private readonly moduleTimeoutMs: number;
  private readonly wasmTimeoutMs: number;
  private readonly gpuTimeoutMs: number;
  private readonly cpuTimeoutMs: number;

  private segmenter: MediaPipeImageSegmenterLike | null = null;
  private labels: string[] = [];
  private workCanvas: HTMLCanvasElement | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private prevMask: Float32Array | null = null;
  private prevRgba: Uint8ClampedArray | null = null;
  private readonly sharedCache: SharedSegmentationCache | null;
  private lastTimestampMs = 0;
  private activeDelegate: "GPU" | "CPU" | null = null;
  private initSeq = 0;
  private disposed = false;

  constructor(options: MediaPipeBackendOptions = {}) {
    const wasmRaw = options.wasmDirUrl ?? DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR;
    const modelRaw = options.modelAssetPath ?? DEFAULT_LOCAL_MEDIAPIPE_MODEL_PATH;
    if (!isLocalOnlyAssetUrl(wasmRaw)) {
      throw new Error(`External MediaPipe WASM CDN URL is forbidden: ${wasmRaw}`);
    }
    if (!isLocalOnlyAssetUrl(modelRaw)) {
      throw new Error(`External MediaPipe model CDN URL is forbidden: ${modelRaw}`);
    }
    this.wasmDirUrl = wasmRaw;
    this.modelAssetPath = modelRaw;
    this.moduleTimeoutMs = options.moduleTimeoutMs ?? DEFAULT_MODULE_LOAD_TIMEOUT_MS;
    this.wasmTimeoutMs = options.wasmTimeoutMs ?? DEFAULT_WASM_INIT_TIMEOUT_MS;
    this.gpuTimeoutMs = options.gpuTimeoutMs ?? DEFAULT_GPU_CREATE_TIMEOUT_MS;
    this.cpuTimeoutMs = options.cpuTimeoutMs ?? DEFAULT_CPU_CREATE_TIMEOUT_MS;
    this.sharedCache = options.visionLoader ? null : sharedSegmentationCache;
    this.hasCustomVisionLoader = Boolean(options.visionLoader);
    this.visionLoader =
      options.visionLoader ??
      (async () => (await import("@mediapipe/tasks-vision")) as unknown as MediaPipeTasksVisionModule);
  }

  public get currentDelegate(): "GPU" | "CPU" | null {
    return this.activeDelegate;
  }

  private closeQuietly(instance: MediaPipeImageSegmenterLike | null | undefined): void {
    if (!instance) return;
    try {
      instance.close();
    } catch {
      // ignore
    }
  }

  public async init(signal?: AbortSignal): Promise<void> {
    if (this.disposed) throw new Error("MediaPipePersonSegmenterBackend has been disposed.");
    if (this.segmenter) return;

    // P2-02 (v0.5.8): Track monotonic init generation so a late-completing superseded init
    // ALWAYS closes its created model and NEVER overwrites a newer initialization!
    const myInitId = ++this.initSeq;
    const isStale = (): boolean =>
      this.disposed || Boolean(signal?.aborted) || this.initSeq !== myInitId;

    const resolvedWasm = resolveLocalRuntimeAssetUrl(this.wasmDirUrl);
    const resolvedModel = resolveLocalRuntimeAssetUrl(this.modelAssetPath);

    const visionMod = await runWithTimeoutAndAbort(
      this.visionLoader(),
      this.moduleTimeoutMs,
      "mediapipe-module-load",
      signal
    );
    if (isStale()) throw makeAbortError("post-module-load");

    const getFilesetPromise = (): Promise<unknown> => {
      if (this.hasCustomVisionLoader) {
        return visionMod.FilesetResolver.forVisionTasks(resolvedWasm);
      }
      const cached = runtimeVisionFilesetCache.get(resolvedWasm);
      if (cached) return cached;
      const fresh = visionMod.FilesetResolver.forVisionTasks(resolvedWasm).catch((err) => {
        if (runtimeVisionFilesetCache.get(resolvedWasm) === fresh) {
          runtimeVisionFilesetCache.delete(resolvedWasm);
        }
        throw err;
      });
      runtimeVisionFilesetCache.set(resolvedWasm, fresh);
      return fresh;
    };

    const fileset = await runWithTimeoutAndAbort(
      getFilesetPromise(),
      this.wasmTimeoutMs,
      "mediapipe-wasm-init",
      signal
    );
    if (isStale()) throw makeAbortError("post-wasm-init");

    let created: MediaPipeImageSegmenterLike | null = null;
    const skipGpuDelegate =
      !this.hasCustomVisionLoader &&
      (runtimeSegmenterGpuDelegateUnavailable || probeRuntimeSoftwareWebGlForSegmenter());
    let chosenDelegate: "GPU" | "CPU" = skipGpuDelegate ? "CPU" : "GPU";

    if (!skipGpuDelegate) {
      try {
        created = await runWithTimeoutAndAbort(
          visionMod.ImageSegmenter.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: resolvedModel, delegate: "GPU" },
            runningMode: "VIDEO",
            outputCategoryMask: false,
            outputConfidenceMasks: true,
          }),
          this.gpuTimeoutMs,
          "mediapipe-gpu-create",
          signal,
          (lateInstance) => this.closeQuietly(lateInstance)
        );
      } catch (gpuErr) {
        if (isStale() || (gpuErr instanceof Error && gpuErr.name === "AbortError")) {
          throw gpuErr;
        }
        if (!this.hasCustomVisionLoader) {
          runtimeSegmenterGpuDelegateUnavailable = true;
        }
        chosenDelegate = "CPU";
      }
    }

    if (!created) {
      chosenDelegate = "CPU";
      created = await runWithTimeoutAndAbort(
        visionMod.ImageSegmenter.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: resolvedModel, delegate: "CPU" },
          runningMode: "VIDEO",
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        }),
        this.cpuTimeoutMs,
        "mediapipe-cpu-create",
        signal,
        (lateInstance) => this.closeQuietly(lateInstance)
      );
    }

    if (isStale()) {
      this.closeQuietly(created);
      throw makeAbortError("post-create");
    }

    if (this.segmenter && this.segmenter !== created) {
      this.closeQuietly(this.segmenter);
    }
    this.segmenter = created;
    this.activeDelegate = chosenDelegate;
    this.labels = typeof created.getLabels === "function" ? created.getLabels() : [];
    this.lastTimestampMs = 0;
  }

  public resetHistory(): void {
    this.prevMask = null;
    this.prevRgba = null;
  }

  public segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    options?: {
      temporalAlpha?: number;
      frameDeltaMs?: number;
      sharedCacheContext?: { sourceTrackId: string; cameraSourceEpoch: number; sourceFrameId?: number } | null;
      onSharedCacheHit?: (hit: boolean, reason?: string | null) => void;
    }
  ): Uint8ClampedArray {
    if (this.disposed || !this.segmenter) throw new Error("MediaPipe ImageSegmenter is not initialized.");
    if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
      throw new Error("Invalid RGBA frame buffer passed to MediaPipe segmenter.");
    }
    const rawNowPerf = performance.now();
    const rawNow = Math.round(rawNowPerf);
    const frameDeltaMs =
      this.lastTimestampMs > 0 ? Math.max(1, rawNow - this.lastTimestampMs) : (options?.frameDeltaMs ?? 33);

    // v0.10.0 (Pillar 3 — OBS-inspired shared raw inference): Check shared raw confidence cache
    // BEFORE running MediaPipe WASM inference! Each engine still applies its OWN independent temporal
    // stabilization and PrimarySubjectTracker state.
    const cacheCtx = options?.sharedCacheContext;
    const cacheKey =
      this.sharedCache && cacheCtx && cacheCtx.sourceTrackId
        ? {
            sourceTrackId: cacheCtx.sourceTrackId,
            cameraSourceEpoch: cacheCtx.cameraSourceEpoch,
            width,
            height,
            modelKey: this.modelAssetPath,
            frameSignature: computeRgbaFrameSignature(rgba, width, height),
            sourceFrameId: cacheCtx.sourceFrameId,
          }
        : null;

    if (cacheKey && this.sharedCache) {
      const cached = this.sharedCache.lookup(cacheKey, rawNowPerf, rgba);
      if (cached) {
        options?.onSharedCacheHit?.(true, this.sharedCache.getStats().lastReason);
        const { mask, nextPrev } = refineConfidenceMaskToUint8({
          confidence: cached.confidence,
          srcW: cached.srcW,
          srcH: cached.srcH,
          dstW: width,
          dstH: height,
          prevMask: this.prevMask,
          temporalAlpha: options?.temporalAlpha,
          frameDeltaMs: options?.frameDeltaMs ?? frameDeltaMs,
          currentRgba: rgba,
          prevRgba: this.prevRgba,
        });
        this.prevMask = nextPrev;
        this.prevRgba = new Uint8ClampedArray(rgba);
        return mask;
      }
    }
    options?.onSharedCacheHit?.(false, this.sharedCache ? this.sharedCache.getStats().lastReason : "cache_disabled");

    const inputSource = this.prepareInputSource(rgba, width, height);
    const nowMs = Math.max(this.lastTimestampMs + 1, rawNow);
    this.lastTimestampMs = nowMs;

    const result = this.segmenter.segmentForVideo(inputSource, nowMs);
    try {
      const masks = result.confidenceMasks;
      if (!masks || masks.length === 0) {
        throw new Error("MediaPipe ImageSegmenter returned no confidence masks.");
      }
      const targetMask = masks[selectPersonMaskIndex(masks.length, this.labels)];
      if (!targetMask) throw new Error("MediaPipe person confidence mask missing.");
      const rawFloats = targetMask.getAsFloat32Array();
      const copiedFloats = new Float32Array(rawFloats.length);
      copiedFloats.set(rawFloats);
      const srcW = targetMask.width || width;
      const srcH = targetMask.height || height;
      if (cacheKey && this.sharedCache) {
        this.sharedCache.store(cacheKey, copiedFloats, srcW, srcH, rawNowPerf, rgba);
      }
      const { mask, nextPrev } = refineConfidenceMaskToUint8({
        confidence: copiedFloats,
        srcW,
        srcH,
        dstW: width,
        dstH: height,
        prevMask: this.prevMask,
        temporalAlpha: options?.temporalAlpha,
        frameDeltaMs: options?.frameDeltaMs ?? frameDeltaMs,
        currentRgba: rgba,
        prevRgba: this.prevRgba,
      });
      this.prevMask = nextPrev;
      this.prevRgba = new Uint8ClampedArray(rgba);
      return mask;
    } finally {
      if (result.confidenceMasks) {
        for (const m of result.confidenceMasks) {
          try { m.close?.(); } catch { /* ignore */ }
        }
      }
      try { result.close?.(); } catch { /* ignore */ }
    }
  }

  private prepareInputSource(rgba: Uint8ClampedArray, width: number, height: number): HTMLCanvasElement | ImageData {
    if (typeof document !== "undefined") {
      if (!this.workCanvas) this.workCanvas = document.createElement("canvas");
      if (this.workCanvas.width !== width || this.workCanvas.height !== height) {
        this.workCanvas.width = width;
        this.workCanvas.height = height;
      }
      if (!this.workCtx) this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });
      if (this.workCtx && typeof ImageData !== "undefined") {
        this.workCtx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        return this.workCanvas;
      }
    }
    if (typeof ImageData !== "undefined") {
      return new ImageData(new Uint8ClampedArray(rgba), width, height);
    }
    return { data: rgba, width, height, colorSpace: "srgb" } as ImageData;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.closeQuietly(this.segmenter);
    this.segmenter = null;
    this.activeDelegate = null;
    this.workCtx = null;
    this.workCanvas = null;
    this.prevMask = null;
    this.prevRgba = null;
    this.labels = [];
  }
}

export interface BackgroundSegmenterOptions {
  backend?: SegmentationBackend;
  localModelUrl?: string;
  localWasmDirUrl?: string;
  initTimeoutMs?: number;
}

interface ActiveSegmenterInit {
  id: number;
  backendAbort: AbortController;
  waiters: Set<symbol>;
  promise: Promise<void>;
}

export class BackgroundSegmenter {
  private readonly backend: SegmentationBackend;
  private readonly localModelUrl: string;
  private readonly initTimeoutMs: number;
  private initialized = false;
  private initSeq = 0;
  private activeInit: ActiveSegmenterInit | null = null;
  private disposed = false;

  constructor(options: BackgroundSegmenterOptions = {}) {
    const modelUrl = options.localModelUrl ?? DEFAULT_LOCAL_MEDIAPIPE_MODEL_PATH;
    const wasmDirUrl = options.localWasmDirUrl ?? DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR;
    if (!isLocalOnlyAssetUrl(modelUrl)) {
      throw new Error(`External CDN model URLs are forbidden for offline/closed-network privacy: ${modelUrl}`);
    }
    if (!isLocalOnlyAssetUrl(wasmDirUrl)) {
      throw new Error(`External CDN WASM URLs are forbidden for offline/closed-network privacy: ${wasmDirUrl}`);
    }
    this.localModelUrl = modelUrl;
    this.initTimeoutMs =
      options.initTimeoutMs ??
      DEFAULT_MODULE_LOAD_TIMEOUT_MS +
        DEFAULT_WASM_INIT_TIMEOUT_MS +
        DEFAULT_GPU_CREATE_TIMEOUT_MS +
        DEFAULT_CPU_CREATE_TIMEOUT_MS;
    this.backend =
      options.backend ??
      new MediaPipePersonSegmenterBackend({ modelAssetPath: modelUrl, wasmDirUrl });
  }

  public get isInitialized(): boolean { return this.initialized; }
  public get modelUrl(): string { return this.localModelUrl; }
  public get backendName(): string { return this.backend.name; }

  /**
   * P2-02 (v0.5.8): Generation- and waiter-managed initialization.
   * - Deduplicates concurrent live callers onto one backend init.
   * - If a caller aborts its AbortSignal, rejects ONLY that caller and synchronously detaches
   *   `activeInit` + aborts the backend when no live waiters remain — so a new initialization
   *   started immediately after cancelling an older one NEVER inherits the old AbortError!
   */
  public ensureInitialized(signal?: AbortSignal): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("BackgroundSegmenter has been disposed."));
    if (signal?.aborted) return Promise.reject(makeAbortError("ensureInitialized-entry"));
    if (this.initialized) return Promise.resolve();

    if (this.activeInit && this.activeInit.backendAbort.signal.aborted) {
      this.activeInit = null;
    }

    if (!this.activeInit) {
      const myId = ++this.initSeq;
      const backendAbort = new AbortController();
      const waiters = new Set<symbol>();
      const rawPromise = runWithTimeoutAndAbort(
        this.backend.init(backendAbort.signal),
        this.initTimeoutMs,
        "segmenter-init",
        backendAbort.signal
      )
        .then(() => {
          if (
            !this.disposed &&
            !backendAbort.signal.aborted &&
            this.activeInit?.id === myId
          ) {
            this.initialized = true;
            this.activeInit = null;
          }
        })
        .catch((err) => {
          if (this.activeInit?.id === myId) {
            this.activeInit = null;
          }
          throw err;
        });

      // Prevent unhandled rejection if all waiters abort before backend promise settles
      rawPromise.catch(() => {});

      this.activeInit = {
        id: myId,
        backendAbort,
        waiters,
        promise: rawPromise,
      };
    }

    const currentInit = this.activeInit;
    const waiterToken = Symbol("init-waiter");
    currentInit.waiters.add(waiterToken);

    return new Promise<void>((resolve, reject) => {
      let settled = false;

      const detachWaiter = () => {
        currentInit.waiters.delete(waiterToken);
        if (signal) {
          signal.removeEventListener("abort", onCallerAbort);
        }
      };

      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        detachWaiter();
        // Synchronously invalidate activeInit when the last live waiter cancels!
        if (currentInit.waiters.size === 0) {
          if (this.activeInit === currentInit) {
            this.activeInit = null;
          }
          currentInit.backendAbort.abort();
        }
        reject(makeAbortError("caller-aborted"));
      };

      if (signal) {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      currentInit.promise.then(
        () => {
          if (settled) return;
          settled = true;
          detachWaiter();
          if (this.disposed) {
            reject(new Error("BackgroundSegmenter has been disposed."));
            return;
          }
          if (signal?.aborted) {
            reject(makeAbortError("post-init-aborted"));
            return;
          }
          resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          detachWaiter();
          reject(err);
        }
      );
    });
  }

  public resetHistory(): void {
    this.backend.resetHistory?.();
  }

  public async segmentFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    signalOrOptions?:
      | AbortSignal
      | {
          signal?: AbortSignal;
          temporalAlpha?: number;
          frameDeltaMs?: number;
          sharedCacheContext?: { sourceTrackId: string; cameraSourceEpoch: number; sourceFrameId?: number } | null;
          onSharedCacheHit?: (hit: boolean, reason?: string | null) => void;
        }
  ): Promise<Uint8ClampedArray> {
    let signal: AbortSignal | undefined;
    let segOptions:
      | {
          temporalAlpha?: number;
          frameDeltaMs?: number;
          sharedCacheContext?: { sourceTrackId: string; cameraSourceEpoch: number; sourceFrameId?: number } | null;
          onSharedCacheHit?: (hit: boolean, reason?: string | null) => void;
        }
      | undefined;
    if (signalOrOptions) {
      if ("aborted" in signalOrOptions) {
        signal = signalOrOptions;
      } else {
        signal = signalOrOptions.signal;
        segOptions = {
          temporalAlpha: signalOrOptions.temporalAlpha,
          frameDeltaMs: signalOrOptions.frameDeltaMs,
          sharedCacheContext: signalOrOptions.sharedCacheContext,
          onSharedCacheHit: signalOrOptions.onSharedCacheHit,
        };
      }
    }
    await this.ensureInitialized(signal);
    const mask = await this.backend.segment(rgba, width, height, segOptions);
    if (!mask || mask.length !== width * height) {
      throw new Error("Segmentation mask unavailable or invalid dimensions.");
    }
    return mask;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    this.initSeq += 1;
    if (this.activeInit) {
      const stale = this.activeInit;
      this.activeInit = null;
      stale.waiters.clear();
      stale.backendAbort.abort();
    }
    this.backend.dispose();
  }
}
