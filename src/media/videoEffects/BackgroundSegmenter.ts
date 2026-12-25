import { isLocalOnlyAssetUrl } from "./builtinBackgrounds";

export const DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR = "./models/mediapipe/wasm";
export const DEFAULT_LOCAL_MEDIAPIPE_MODEL_PATH = "./models/mediapipe/selfie_segmenter.tflite";

export interface SegmentationBackend {
  readonly name: string;
  init(): Promise<void>;
  segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): Promise<Uint8ClampedArray | null> | Uint8ClampedArray | null;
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

/**
 * Selects the person/foreground confidence mask index from MediaPipe Selfie Segmenter outputs.
 * - Single-channel models (`selfie_segmenter_landscape.tflite`): index 0 = person confidence [0..1].
 * - Two-channel models (`["background", "person"]` or `["background", "selfie"]`): index 1 = person.
 */
export function selectPersonMaskIndex(
  maskCount: number,
  labels: ReadonlyArray<string> = []
): number {
  if (maskCount <= 1) return 0;
  const idx = labels.findIndex((l) => /person|selfie|foreground/i.test(l));
  if (idx >= 0 && idx < maskCount) {
    return idx;
  }
  return 1;
}

/**
 * Resamples a Float32 confidence mask `(srcW x srcH)` to `(dstW x dstH)` Uint8ClampedArray
 * with gentle temporal EMA smoothing to prevent contour flicker without adding any
 * artificial spatial prior or hallucinated foreground in empty scenes.
 */
export function refineConfidenceMaskToUint8(params: {
  confidence: Float32Array;
  srcW: number;
  srcH: number;
  dstW: number;
  dstH: number;
  prevMask: Float32Array | null;
  temporalAlpha?: number;
}): { mask: Uint8ClampedArray; nextPrev: Float32Array } {
  const { confidence, srcW, srcH, dstW, dstH, prevMask } = params;
  const temporalAlpha = params.temporalAlpha ?? 0.55;
  const total = dstW * dstH;
  const out = new Uint8ClampedArray(total);
  const nextPrev = new Float32Array(total);
  const usePrev = prevMask !== null && prevMask.length === total;

  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * scaleY));
    const sRow = sy * srcW;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * scaleX));
      const rawP = confidence[sRow + sx];
      const clampedP = Number.isFinite(rawP) ? Math.max(0, Math.min(1, rawP)) : 0;

      // Soft confidence S-curve that keeps background noise near 0 and person solid at 1
      const shaped =
        clampedP <= 0.15
          ? 0
          : clampedP >= 0.85
            ? 1
            : (() => {
                const t = (clampedP - 0.15) / 0.7;
                return t * t * (3 - 2 * t);
              })();

      const idx = dRow + x;
      let finalP = shaped;
      if (usePrev && prevMask) {
        const prev = prevMask[idx];
        const motion = Math.abs(shaped - prev);
        const alpha = motion > 0.35 ? Math.min(0.88, temporalAlpha + 0.3) : temporalAlpha;
        finalP = prev * (1 - alpha) + shaped * alpha;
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
}

/**
 * Production Trained Neural-Network Person Segmenter powered by Google MediaPipe Tasks Vision
 * (`@mediapipe/tasks-vision` + locally bundled Apache-2.0 `selfie_segmenter.tflite`).
 *
 * Strictly offline / zero-CDN: loads ONLY from local relative URLs (`./models/mediapipe/...`).
 * Never falls back to heuristic color/ellipse estimation or raw video on failure.
 */
export class MediaPipePersonSegmenterBackend implements SegmentationBackend {
  public readonly name = "mediapipe-selfie-segmenter-tflite";
  private readonly wasmDirUrl: string;
  private readonly modelAssetPath: string;
  private readonly visionLoader: () => Promise<MediaPipeTasksVisionModule>;

  private segmenter: MediaPipeImageSegmenterLike | null = null;
  private labels: string[] = [];
  private workCanvas: HTMLCanvasElement | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private prevMask: Float32Array | null = null;
  private lastTimestampMs = 0;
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
    this.visionLoader =
      options.visionLoader ??
      (async () => (await import("@mediapipe/tasks-vision")) as unknown as MediaPipeTasksVisionModule);
  }

  public async init(): Promise<void> {
    if (this.disposed) {
      throw new Error("MediaPipePersonSegmenterBackend has been disposed.");
    }
    if (this.segmenter) return;

    const resolvedWasm = resolveLocalRuntimeAssetUrl(this.wasmDirUrl);
    const resolvedModel = resolveLocalRuntimeAssetUrl(this.modelAssetPath);

    const visionMod = await this.visionLoader();
    const fileset = await visionMod.FilesetResolver.forVisionTasks(resolvedWasm);

    let created: MediaPipeImageSegmenterLike | null = null;
    try {
      created = await visionMod.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: resolvedModel,
          delegate: "GPU",
        },
        runningMode: "VIDEO",
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
    } catch {
      // Headless / WebGL-restricted environments cleanly use local WASM CPU delegate
      created = await visionMod.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: resolvedModel,
          delegate: "CPU",
        },
        runningMode: "VIDEO",
        outputCategoryMask: false,
        outputConfidenceMasks: true,
      });
    }

    if (this.disposed) {
      try {
        created.close();
      } catch {
        // ignore
      }
      throw new Error("MediaPipePersonSegmenterBackend disposed during initialization.");
    }

    this.segmenter = created;
    this.labels = typeof created.getLabels === "function" ? created.getLabels() : [];
    this.lastTimestampMs = 0;
  }

  public segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): Uint8ClampedArray {
    if (this.disposed || !this.segmenter) {
      throw new Error("MediaPipe ImageSegmenter is not initialized.");
    }
    if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
      throw new Error("Invalid RGBA frame buffer passed to MediaPipe segmenter.");
    }

    const inputSource = this.prepareInputSource(rgba, width, height);
    const nowMs = Math.max(this.lastTimestampMs + 1, Math.round(performance.now()));
    this.lastTimestampMs = nowMs;

    const result = this.segmenter.segmentForVideo(inputSource, nowMs);
    try {
      const masks = result.confidenceMasks;
      if (!masks || masks.length === 0) {
        throw new Error("MediaPipe ImageSegmenter returned no confidence masks.");
      }
      const personIdx = selectPersonMaskIndex(masks.length, this.labels);
      const targetMask = masks[personIdx];
      if (!targetMask) {
        throw new Error("MediaPipe person confidence mask missing.");
      }

      // Copy float32 values before closing native WASM/WebGL result memory
      const rawFloats = targetMask.getAsFloat32Array();
      const copiedFloats = new Float32Array(rawFloats.length);
      copiedFloats.set(rawFloats);

      const { mask, nextPrev } = refineConfidenceMaskToUint8({
        confidence: copiedFloats,
        srcW: targetMask.width || width,
        srcH: targetMask.height || height,
        dstW: width,
        dstH: height,
        prevMask: this.prevMask,
      });
      this.prevMask = nextPrev;
      return mask;
    } finally {
      if (result.confidenceMasks) {
        for (const m of result.confidenceMasks) {
          try {
            m.close?.();
          } catch {
            // ignore
          }
        }
      }
      try {
        result.close?.();
      } catch {
        // ignore
      }
    }
  }

  private prepareInputSource(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): HTMLCanvasElement | ImageData {
    if (typeof document !== "undefined") {
      if (!this.workCanvas) {
        this.workCanvas = document.createElement("canvas");
      }
      if (this.workCanvas.width !== width || this.workCanvas.height !== height) {
        this.workCanvas.width = width;
        this.workCanvas.height = height;
      }
      if (!this.workCtx) {
        this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });
      }
      if (this.workCtx && typeof ImageData !== "undefined") {
        this.workCtx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        return this.workCanvas;
      }
    }
    if (typeof ImageData !== "undefined") {
      return new ImageData(new Uint8ClampedArray(rgba), width, height);
    }
    // Non-DOM test environment with injected mock segmentForVideo
    return { data: rgba, width, height, colorSpace: "srgb" } as ImageData;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.segmenter) {
      try {
        this.segmenter.close();
      } catch {
        // ignore
      }
      this.segmenter = null;
    }
    this.workCtx = null;
    this.workCanvas = null;
    this.prevMask = null;
    this.labels = [];
  }
}

export interface BackgroundSegmenterOptions {
  backend?: SegmentationBackend;
  localModelUrl?: string;
  localWasmDirUrl?: string;
}

/**
 * Manages lazy initialization, strict local-only model URL enforcement, and cleanup of
 * trained AI person segmentation. Never fetches from external CDNs and never silently
 * falls back to unverified heuristics or raw video.
 */
export class BackgroundSegmenter {
  private readonly backend: SegmentationBackend;
  private readonly localModelUrl: string;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: BackgroundSegmenterOptions = {}) {
    const modelUrl = options.localModelUrl ?? DEFAULT_LOCAL_MEDIAPIPE_MODEL_PATH;
    const wasmDirUrl = options.localWasmDirUrl ?? DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR;
    if (!isLocalOnlyAssetUrl(modelUrl)) {
      throw new Error(
        `External CDN model URLs are forbidden for offline/closed-network privacy: ${modelUrl}`
      );
    }
    if (!isLocalOnlyAssetUrl(wasmDirUrl)) {
      throw new Error(
        `External CDN WASM URLs are forbidden for offline/closed-network privacy: ${wasmDirUrl}`
      );
    }
    this.localModelUrl = modelUrl;
    this.backend =
      options.backend ??
      new MediaPipePersonSegmenterBackend({
        modelAssetPath: modelUrl,
        wasmDirUrl,
      });
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get modelUrl(): string {
    return this.localModelUrl;
  }

  public get backendName(): string {
    return this.backend.name;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.disposed) throw new Error("BackgroundSegmenter has been disposed.");
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.backend
        .init()
        .then(() => {
          if (!this.disposed) this.initialized = true;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    await this.initPromise;
  }

  public async segmentFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): Promise<Uint8ClampedArray> {
    await this.ensureInitialized();
    const mask = await this.backend.segment(rgba, width, height);
    if (!mask || mask.length !== width * height) {
      throw new Error("Segmentation mask unavailable or invalid dimensions.");
    }
    return mask;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    this.initPromise = null;
    this.backend.dispose();
  }
}
