import { isLocalOnlyAssetUrl } from "./builtinBackgrounds";
import { DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR, runWithTimeoutAndAbort } from "./BackgroundSegmenter";

export const DEFAULT_LOCAL_FACE_LANDMARKER_MODEL_PATH = "./models/mediapipe/face_landmarker.task";

export interface NormalizedFacePoint {
  x: number;
  y: number;
}

/**
 * Ephemeral in-memory face geometry shared by V-02 (AppearanceEnhancer) and V-04 (AutoFramer).
 * NEVER persisted to disk, NEVER used for identity recognition, NEVER assigned persistent IDs.
 */
export interface TrackedFaceRegion {
  bbox: { x: number; y: number; width: number; height: number };
  center: NormalizedFacePoint;
  confidence: number;
  leftEyePolygon?: NormalizedFacePoint[];
  rightEyePolygon?: NormalizedFacePoint[];
  leftEyebrowPolygon?: NormalizedFacePoint[];
  rightEyebrowPolygon?: NormalizedFacePoint[];
  lipsPolygon?: NormalizedFacePoint[];
  faceOvalPolygon?: NormalizedFacePoint[];
}

export interface FaceTrackerBackend {
  readonly name: string;
  readonly currentDelegate?: "GPU" | "CPU" | null;
  init(signal?: AbortSignal, options?: { preferCpu?: boolean }): Promise<void>;
  detect(rgba: Uint8ClampedArray, width: number, height: number): TrackedFaceRegion[];
  dispose(): void;
}

interface MediaPipeFaceLandmarkerLike {
  detectForVideo(
    image: HTMLCanvasElement | HTMLVideoElement | ImageData,
    timestampMs: number
  ): {
    faceLandmarks?: Array<Array<{ x: number; y: number; z?: number }>>;
  };
  close(): void;
}

interface MediaPipeFaceVisionModule {
  FilesetResolver: {
    forVisionTasks(wasmPath: string): Promise<unknown>;
  };
  FaceLandmarker?: {
    createFromOptions(
      vision: unknown,
      options: {
        baseOptions: {
          modelAssetPath: string;
          delegate?: "GPU" | "CPU";
        };
        runningMode: "VIDEO" | "IMAGE";
        numFaces: number;
        minFaceDetectionConfidence?: number;
        minFacePresenceConfidence?: number;
        minTrackingConfidence?: number;
      }
    ): Promise<MediaPipeFaceLandmarkerLike>;
  };
}

// Standard MediaPipe 468-landmark region index contours (oval, eyes, lips)
const FACE_OVAL_IDX = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const LEFT_EYE_IDX = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const RIGHT_EYE_IDX = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
const LEFT_EYEBROW_IDX = [70, 63, 105, 66, 107, 55, 65, 52, 53, 46];
const RIGHT_EYEBROW_IDX = [300, 293, 334, 296, 336, 285, 295, 282, 283, 276];
const LIPS_IDX = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];

function pickPolygon(landmarks: Array<{ x: number; y: number }>, indices: number[]): NormalizedFacePoint[] | undefined {
  const pts: NormalizedFacePoint[] = [];
  for (const idx of indices) {
    const lm = landmarks[idx];
    if (lm && Number.isFinite(lm.x) && Number.isFinite(lm.y)) {
      pts.push({
        x: Math.max(0, Math.min(1, lm.x)),
        y: Math.max(0, Math.min(1, lm.y)),
      });
    }
  }
  return pts.length >= 3 ? pts : undefined;
}

export class MediaPipeFaceLandmarkerBackend implements FaceTrackerBackend {
  public readonly name = "mediapipe-face-landmarker-local";
  private readonly wasmDirUrl: string;
  private readonly modelAssetPath: string;
  private readonly visionLoader: () => Promise<MediaPipeFaceVisionModule>;
  private landmarker: MediaPipeFaceLandmarkerLike | null = null;
  private activeDelegate: "GPU" | "CPU" | null = null;
  private workCanvas: HTMLCanvasElement | null = null;
  private workCtx: CanvasRenderingContext2D | null = null;
  private lastTimestampMs = 0;
  private initSeq = 0;
  private disposed = false;

  constructor(options?: {
    wasmDirUrl?: string;
    modelAssetPath?: string;
    visionLoader?: () => Promise<MediaPipeFaceVisionModule>;
  }) {
    const wasmRaw = options?.wasmDirUrl ?? DEFAULT_LOCAL_MEDIAPIPE_WASM_DIR;
    const modelRaw = options?.modelAssetPath ?? DEFAULT_LOCAL_FACE_LANDMARKER_MODEL_PATH;
    if (!isLocalOnlyAssetUrl(wasmRaw)) {
      throw new Error(`External FaceLandmarker WASM CDN URL is forbidden: ${wasmRaw}`);
    }
    if (!isLocalOnlyAssetUrl(modelRaw)) {
      throw new Error(`External FaceLandmarker model CDN URL is forbidden: ${modelRaw}`);
    }
    this.wasmDirUrl = wasmRaw;
    this.modelAssetPath = modelRaw;
    this.visionLoader =
      options?.visionLoader ??
      (async () => (await import("@mediapipe/tasks-vision")) as unknown as MediaPipeFaceVisionModule);
  }

  public get currentDelegate(): "GPU" | "CPU" | null {
    return this.activeDelegate;
  }

  public async init(signal?: AbortSignal, options?: { preferCpu?: boolean }): Promise<void> {
    if (this.disposed) throw new Error("FaceLandmarker backend disposed.");
    if (this.landmarker) return;
    const mySeq = ++this.initSeq;
    const isStale = () => this.disposed || Boolean(signal?.aborted) || this.initSeq !== mySeq;

    const visionMod = await runWithTimeoutAndAbort(this.visionLoader(), 10_000, "face-module", signal);
    if (isStale()) throw new Error("FaceLandmarker init aborted");
    if (!visionMod.FaceLandmarker) {
      throw new Error("FaceLandmarker API is unavailable in @mediapipe/tasks-vision runtime.");
    }
    const wasmUrl =
      typeof window !== "undefined" && window.location?.href
        ? new URL(this.wasmDirUrl, window.location.href).href
        : this.wasmDirUrl;
    const modelUrl =
      typeof window !== "undefined" && window.location?.href
        ? new URL(this.modelAssetPath, window.location.href).href
        : this.modelAssetPath;

    const fileset = await runWithTimeoutAndAbort(visionMod.FilesetResolver.forVisionTasks(wasmUrl), 15_000, "face-wasm", signal);
    if (isStale()) throw new Error("FaceLandmarker init aborted");

    let created: MediaPipeFaceLandmarkerLike;
    let chosenDelegate: "GPU" | "CPU" = options?.preferCpu ? "CPU" : "GPU";
    if (options?.preferCpu) {
      created = await runWithTimeoutAndAbort(
        visionMod.FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: modelUrl, delegate: "CPU" },
          runningMode: "VIDEO",
          numFaces: 5,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        }),
        15_000,
        "face-cpu-create",
        signal,
        (late) => { try { late.close(); } catch { /* ignore */ } }
      );
    } else {
      try {
        created = await runWithTimeoutAndAbort(
          visionMod.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: modelUrl, delegate: "GPU" },
            runningMode: "VIDEO",
            numFaces: 5,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          }),
          8_000,
          "face-gpu-create",
          signal,
          (late) => { try { late.close(); } catch { /* ignore */ } }
        );
      } catch {
        if (isStale()) throw new Error("FaceLandmarker init aborted");
        chosenDelegate = "CPU";
        created = await runWithTimeoutAndAbort(
          visionMod.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: modelUrl, delegate: "CPU" },
            runningMode: "VIDEO",
            numFaces: 5,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          }),
          15_000,
          "face-cpu-create",
          signal,
          (late) => { try { late.close(); } catch { /* ignore */ } }
        );
      }
    }

    if (isStale()) {
      try { created.close(); } catch { /* ignore */ }
      throw new Error("FaceLandmarker init aborted");
    }
    this.landmarker = created;
    this.activeDelegate = chosenDelegate;
    this.lastTimestampMs = 0;
  }

  public detect(rgba: Uint8ClampedArray, width: number, height: number): TrackedFaceRegion[] {
    if (this.disposed || !this.landmarker || width <= 0 || height <= 0) return [];
    let input: HTMLCanvasElement | ImageData;
    if (typeof document !== "undefined") {
      if (!this.workCanvas) this.workCanvas = document.createElement("canvas");
      if (this.workCanvas.width !== width || this.workCanvas.height !== height) {
        this.workCanvas.width = width;
        this.workCanvas.height = height;
      }
      if (!this.workCtx) this.workCtx = this.workCanvas.getContext("2d", { willReadFrequently: true });
      if (this.workCtx && typeof ImageData !== "undefined") {
        this.workCtx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
        input = this.workCanvas;
      } else {
        return [];
      }
    } else if (typeof ImageData !== "undefined") {
      input = new ImageData(new Uint8ClampedArray(rgba), width, height);
    } else {
      return [];
    }

    const nowMs = Math.max(this.lastTimestampMs + 1, Math.round(performance.now()));
    this.lastTimestampMs = nowMs;
    const res = this.landmarker.detectForVideo(input, nowMs);
    const allFaces = res.faceLandmarks ?? [];
    const out: TrackedFaceRegion[] = [];
    for (const lms of allFaces) {
      if (!Array.isArray(lms) || lms.length < 10) continue;
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const lm of lms) {
        if (!Number.isFinite(lm.x) || !Number.isFinite(lm.y)) continue;
        if (lm.x < minX) minX = lm.x;
        if (lm.y < minY) minY = lm.y;
        if (lm.x > maxX) maxX = lm.x;
        if (lm.y > maxY) maxY = lm.y;
      }
      minX = Math.max(0, minX);
      minY = Math.max(0, minY);
      maxX = Math.min(1, maxX);
      maxY = Math.min(1, maxY);
      if (maxX <= minX || maxY <= minY) continue;
      out.push({
        bbox: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
        center: { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5 },
        confidence: 0.9,
        leftEyePolygon: pickPolygon(lms, LEFT_EYE_IDX),
        rightEyePolygon: pickPolygon(lms, RIGHT_EYE_IDX),
        leftEyebrowPolygon: pickPolygon(lms, LEFT_EYEBROW_IDX),
        rightEyebrowPolygon: pickPolygon(lms, RIGHT_EYEBROW_IDX),
        lipsPolygon: pickPolygon(lms, LIPS_IDX),
        faceOvalPolygon: pickPolygon(lms, FACE_OVAL_IDX),
      });
    }
    return out;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.landmarker?.close();
    } catch {
      // ignore
    }
    this.landmarker = null;
    this.activeDelegate = null;
    this.workCtx = null;
    this.workCanvas = null;
  }
}

interface ActiveFaceTrackerInit {
  id: number;
  backendAbort: AbortController;
  waiters: Set<symbol>;
  promise: Promise<void>;
}

function makeFaceAbortError(label: string): Error {
  const err = new Error(`FaceTracker initialization aborted (${label})`);
  err.name = "AbortError";
  return err;
}

export class FaceTracker {
  private readonly backend: FaceTrackerBackend;
  private initialized = false;
  private initSeq = 0;
  private activeInit: ActiveFaceTrackerInit | null = null;
  private disposed = false;

  constructor(options?: { backend?: FaceTrackerBackend; modelAssetPath?: string; wasmDirUrl?: string }) {
    this.backend =
      options?.backend ??
      new MediaPipeFaceLandmarkerBackend({
        modelAssetPath: options?.modelAssetPath,
        wasmDirUrl: options?.wasmDirUrl,
      });
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get backendName(): string {
    return this.backend.name;
  }

  public get currentDelegate(): "GPU" | "CPU" | null {
    return this.backend.currentDelegate ?? null;
  }

  public ensureInitialized(signal?: AbortSignal, options?: { preferCpu?: boolean }): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("FaceTracker disposed."));
    if (signal?.aborted) return Promise.reject(makeFaceAbortError("entry"));
    if (this.initialized) return Promise.resolve();

    if (this.activeInit && this.activeInit.backendAbort.signal.aborted) {
      this.activeInit = null;
    }

    if (!this.activeInit) {
      const myId = ++this.initSeq;
      const backendAbort = new AbortController();
      const waiters = new Set<symbol>();
      const rawPromise = this.backend
        .init(backendAbort.signal, options)
        .then(() => {
          if (!this.disposed && !backendAbort.signal.aborted && this.activeInit?.id === myId) {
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

      rawPromise.catch(() => {});

      this.activeInit = {
        id: myId,
        backendAbort,
        waiters,
        promise: rawPromise,
      };
    }

    const currentInit = this.activeInit;
    const waiterToken = Symbol("face-init-waiter");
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
        if (currentInit.waiters.size === 0) {
          if (this.activeInit === currentInit) {
            this.activeInit = null;
          }
          currentInit.backendAbort.abort();
        }
        reject(makeFaceAbortError("caller-aborted"));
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
            reject(new Error("FaceTracker disposed."));
            return;
          }
          if (signal?.aborted) {
            reject(makeFaceAbortError("post-init-aborted"));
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

  public detectFaces(rgba: Uint8ClampedArray, width: number, height: number): TrackedFaceRegion[] {
    if (this.disposed || !this.initialized) return [];
    return this.backend.detect(rgba, width, height);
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
