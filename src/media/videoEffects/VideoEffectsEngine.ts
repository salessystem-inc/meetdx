import { AutoFramer } from "./AutoFramer";
import { BackgroundSegmenter, type SegmentationBackend } from "./BackgroundSegmenter";
import { findBuiltinBackground } from "./builtinBackgrounds";
import { sampleChromaColorFromPreviewRect, sampleChromaColorFromRgba } from "./ChromaKey";
import { EffectsPerformanceManager } from "./EffectsPerformanceManager";
import { FaceTracker, type FaceTrackerBackend, type TrackedFaceRegion } from "./FaceTracker";
import {
  mapPreviewClickToRawPoint,
  PRIMARY_SUBJECT_BACKEND_ID,
  PrimarySubjectTracker,
  selectPrimaryFaces,
  type NormalizedPoint,
  type PrimarySubjectAnchorGeometry,
  type PrimarySubjectSelectionIntent,
  type PrimarySubjectTrackerSnapshot,
} from "./PrimarySubjectTracker";
import { applyAppearanceEnhancementRgba, type AppearanceRunMetrics } from "./AppearanceEnhancer";
import { LowLightEnhancer } from "./LowLightEnhancer";
import { blurRadiusForIntensity } from "./BackgroundBlur";
import { sharedSegmentationCache } from "./SharedSegmentationCache";
import { WebGL2VideoCompositor } from "./WebGL2VideoCompositor";
import {
  areVideoEffectsSettingsEqual,
  computeVisualSettingsRevisionKey,
  createDefaultVideoEffectsSettings,
  FULL_FRAME_CROP,
  isEffectActive,
  isSolidBackdropChromaActive,
  normalizeVideoEffectsSettings,
  needsAppearanceEnhancement,
  needsAutoFraming,
  needsBackgroundPrivacy,
  needsFaceTracker,
  needsLowLightEnhancement,
  needsPersonSegmenter,
  needsPrimaryMask,
  needsPrimarySelection,
  needsVideoProcessing,
  type AppearanceRuntimeStatus,
  type CropRectNormalized,
  type CustomBackgroundItem,
  type VideoEffectPostProcessor,
  type VideoEffectsEnginePhase,
  type VideoEffectsErrorCode,
  type CompareDisplayFailureInfo,
  type RenderedFrameInfo,
  type SubjectTrackingStatus,
  type VideoEffectsFailureInfo,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "./types";
import {
  compositeVideoFrameRgba,
  downsampleRgbaAreaAverage,
  renderPrivacySafeCanvasFrame,
} from "./VideoCompositor";
import { VirtualBackgroundCache, type DecodedBackgroundRgba } from "./VirtualBackground";

const DEFAULT_OUTPUT_WIDTH = 640;
const DEFAULT_OUTPUT_HEIGHT = 360;
const FRAME_TIMEOUT_MS = 10_000;
const MOTION_REINFER_THRESHOLD = 0.012;
const MAX_STALE_MASK_SOURCE_AGE_MS = 80;
const MAX_STALE_FACE_SOURCE_AGE_MS = 600;
/**
 * M932-02 (P2): Pure typed-array bilinear RGBA upscaler used when `procCanvas` / 2D context
 * is unavailable during dynamically scaled processing, guaranteeing 100% of the `dstW x dstH`
 * output canvas is freshly updated with zero stale pixels on the right/bottom margins.
 */
function upscaleRgbaBilinear(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
) {
  if (srcW === dstW && srcH === dstH) {
    return new Uint8ClampedArray(src);
  }
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const maxSx = srcW - 1;
  const maxSy = srcH - 1;
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.max(0, Math.min(maxSy, (y + 0.5) * scaleY - 0.5));
    const y0 = sy | 0;
    const y1 = y0 < maxSy ? y0 + 1 : maxSy;
    const fy = sy - y0;
    const fyInv = 1 - fy;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.max(0, Math.min(maxSx, (x + 0.5) * scaleX - 0.5));
      const x0 = sx | 0;
      const x1 = x0 < maxSx ? x0 + 1 : maxSx;
      const fx = sx - x0;
      const fxInv = 1 - fx;
      const w00 = fxInv * fyInv;
      const w10 = fx * fyInv;
      const w01 = fxInv * fy;
      const w11 = fx * fy;
      const p00 = (row0 + x0) * 4;
      const p10 = (row0 + x1) * 4;
      const p01 = (row1 + x0) * 4;
      const p11 = (row1 + x1) * 4;
      const dp = (dstRow + x) * 4;
      out[dp] = Math.round(src[p00] * w00 + src[p10] * w10 + src[p01] * w01 + src[p11] * w11);
      out[dp + 1] = Math.round(src[p00 + 1] * w00 + src[p10 + 1] * w10 + src[p01 + 1] * w01 + src[p11 + 1] * w11);
      out[dp + 2] = Math.round(src[p00 + 2] * w00 + src[p10 + 2] * w10 + src[p01 + 2] * w01 + src[p11 + 2] * w11);
      out[dp + 3] = 255;
    }
  }
  return out;
}


/**
 * V87-02 (v0.8.9): Foreground- and contour-band-aware motion detector between current raw RGBA
 * and the raw RGBA from which `cachedAiMask` was computed.
 * Prevents full-frame averaging from diluting local person/contour movement below the re-infer
 * threshold while keeping truly static scenes skippable for CPU savings.
 */
export function computeFrameMotionScore(
  currRgba: Uint8ClampedArray,
  prevRgba: Uint8ClampedArray | null,
  width: number,
  height: number,
  maskInfo?: { mask: Uint8ClampedArray; width: number; height: number } | null
): number {
  if (!prevRgba || prevRgba.length !== currRgba.length || width <= 0 || height <= 0) {
    return 1;
  }
  const hasMask =
    Boolean(
      maskInfo &&
        maskInfo.width > 0 &&
        maskInfo.height > 0 &&
        maskInfo.mask.length === maskInfo.width * maskInfo.height
    );
  const stride = hasMask
    ? Math.max(2, Math.floor(Math.min(width, height) / 60))
    : Math.max(4, Math.floor(Math.min(width, height) / 36));

  const mask = hasMask && maskInfo ? maskInfo.mask : null;
  const mw = hasMask && maskInfo ? maskInfo.width : 0;
  const mh = hasMask && maskInfo ? maskInfo.height : 0;

  // Pass 1 (with mask): estimate background sensor-noise floor from pure background pixels
  // so low-contrast person/contour shifts (e.g. Δ8..Δ12/255) stand out clearly while static
  // sensor noise (+/-2..+/-5/255) stays cleanly below the re-inference threshold!
  let globalSum = 0;
  let globalCount = 0;
  let pureBgSum = 0;
  let pureBgCount = 0;

  if (!mask) {
    for (let y = 0; y < height; y += stride) {
      const row = y * width;
      for (let x = 0; x < width; x += stride) {
        const p = (row + x) * 4;
        const d =
          (Math.abs(currRgba[p] - prevRgba[p]) +
            Math.abs(currRgba[p + 1] - prevRgba[p + 1]) +
            Math.abs(currRgba[p + 2] - prevRgba[p + 2])) /
          (3 * 255);
        globalSum += d;
        globalCount += 1;
      }
    }
    return globalCount > 0 ? globalSum / globalCount : 1;
  }

  for (let y = 0; y < height; y += stride) {
    const row = y * width;
    const my = Math.min(mh - 1, Math.floor((y * mh) / height));
    const myU = Math.max(0, my - 2);
    const myD = Math.min(mh - 1, my + 2);
    const mRow = my * mw;
    const mRowU = myU * mw;
    const mRowD = myD * mw;
    for (let x = 0; x < width; x += stride) {
      const p = (row + x) * 4;
      const d =
        (Math.abs(currRgba[p] - prevRgba[p]) +
          Math.abs(currRgba[p + 1] - prevRgba[p + 1]) +
          Math.abs(currRgba[p + 2] - prevRgba[p + 2])) /
        (3 * 255);
      globalSum += d;
      globalCount += 1;

      const mx = Math.min(mw - 1, Math.floor((x * mw) / width));
      const mVal = mask[mRow + mx];
      if (mVal <= 8) {
        const mxL = Math.max(0, mx - 2);
        const mxR = Math.min(mw - 1, mx + 2);
        const mDiff = Math.max(
          Math.abs(mVal - mask[mRow + mxL]),
          Math.abs(mVal - mask[mRow + mxR]),
          Math.abs(mVal - mask[mRowU + mx]),
          Math.abs(mVal - mask[mRowD + mx])
        );
        if (mDiff < 64) {
          pureBgSum += d;
          pureBgCount += 1;
        }
      }
    }
  }

  const globalMean = globalCount > 0 ? globalSum / globalCount : 1;
  const bgNoiseFloor = pureBgCount > 0 ? Math.min(0.025, pureBgSum / pureBgCount) : 0;
  // Adaptive pixel-change cutoff: cleanly above sensor noise (~2.2x bg noise + 2/255 floor),
  // yet sensitive enough to catch low-contrast Δ8..Δ12/255 silhouette edges!
  const adaptivePixThresh = bgNoiseFloor * 2.2 + 0.008;

  let fgSum = 0;
  let fgChanged = 0;
  let fgCount = 0;
  let edgeSum = 0;
  let edgeChanged = 0;
  let edgeCount = 0;

  for (let y = 0; y < height; y += stride) {
    const row = y * width;
    const my = Math.min(mh - 1, Math.floor((y * mh) / height));
    const myU = Math.max(0, my - 2);
    const myD = Math.min(mh - 1, my + 2);
    const mRow = my * mw;
    const mRowU = myU * mw;
    const mRowD = myD * mw;

    for (let x = 0; x < width; x += stride) {
      const mx = Math.min(mw - 1, Math.floor((x * mw) / width));
      const mVal = mask[mRow + mx];
      const mxL = Math.max(0, mx - 2);
      const mxR = Math.min(mw - 1, mx + 2);
      const mDiff = Math.max(
        Math.abs(mVal - mask[mRow + mxL]),
        Math.abs(mVal - mask[mRow + mxR]),
        Math.abs(mVal - mask[mRowU + mx]),
        Math.abs(mVal - mask[mRowD + mx])
      );
      const isFg = mVal >= 32;
      const isEdge = (mVal >= 10 && mVal <= 245) || mDiff >= 64;
      if (!isFg && !isEdge) continue;

      const p = (row + x) * 4;
      const d =
        (Math.abs(currRgba[p] - prevRgba[p]) +
          Math.abs(currRgba[p + 1] - prevRgba[p + 1]) +
          Math.abs(currRgba[p + 2] - prevRgba[p + 2])) /
        (3 * 255);
      const pixelChanged = d > adaptivePixThresh;

      if (isFg) {
        fgSum += d;
        if (pixelChanged) fgChanged += 1;
        fgCount += 1;
      }
      if (isEdge) {
        edgeSum += d;
        if (pixelChanged) edgeChanged += 1;
        edgeCount += 1;
      }
    }
  }

  const fgExcessMean = fgCount > 0 ? Math.max(0, fgSum / fgCount - bgNoiseFloor * 1.15) : 0;
  const fgChangedRatio = fgCount > 0 ? fgChanged / fgCount : 0;
  const edgeExcessMean = edgeCount > 0 ? Math.max(0, edgeSum / edgeCount - bgNoiseFloor * 1.15) : 0;
  const edgeChangedRatio = edgeCount > 0 ? edgeChanged / edgeCount : 0;
  const globalExcess = Math.max(0, globalMean - bgNoiseFloor * 1.15);

  return Math.max(globalExcess, fgExcessMean, edgeExcessMean, fgChangedRatio, edgeChangedRatio * 4.0);
}

export function computeAspectPreservingDimensions(
  srcWidth: number | undefined,
  srcHeight: number | undefined,
  maxWidth = 1280,
  maxHeight = 720
): { width: number; height: number } {
  if (
    typeof srcWidth !== "number" ||
    typeof srcHeight !== "number" ||
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth < 90 ||
    srcHeight < 90
  ) {
    return { width: DEFAULT_OUTPUT_WIDTH, height: DEFAULT_OUTPUT_HEIGHT };
  }
  const scale = Math.min(1, maxWidth / srcWidth, maxHeight / srcHeight);
  const even = (v: number, maxCap: number): number => {
    const rounded = Math.max(16, Math.round(v / 2) * 2);
    return Math.min(maxCap, rounded);
  };
  return {
    width: even(srcWidth * scale, maxWidth),
    height: even(srcHeight * scale, maxHeight),
  };
}

/**
 * P1-01 (v0.5.4) / v0.8.0: Authoritative Fail-Closed Outbound Stream Resolver.
 * Preserves backwards compatibility with existing callers; prefers `effectiveMicTrack` when provided.
 *
 * Rules:
 *  - When `effectsActive === false`: returns `rawStream` (or composed single-mic stream if `effectiveMicTrack` supplied).
 *  - When `effectsActive === true`:
 *      * If `processedStream` exists and has a live video track -> returns `processedStream`.
 *      * Otherwise -> NEVER leaks raw video tracks! Returns an audio-only MediaStream (effective mic preferred).
 */
export function resolveSafeOutboundCameraStream(params: {
  rawStream: MediaStream | null;
  processedStream: MediaStream | null;
  effectsActive: boolean;
  effectiveMicTrack?: MediaStreamTrack | null;
}): MediaStream | null {
  const { rawStream, processedStream, effectsActive, effectiveMicTrack } = params;
  if (!effectsActive) {
    if (!effectiveMicTrack || typeof MediaStream === "undefined") {
      return rawStream;
    }
    const vTracks = rawStream ? rawStream.getVideoTracks().filter((tr) => tr.readyState === "live") : [];
    return new MediaStream([...vTracks, effectiveMicTrack]);
  }

  const hasLiveProcessedVideo = Boolean(
    processedStream?.getVideoTracks().some((tr) => tr.readyState === "live")
  );
  if (processedStream && hasLiveProcessedVideo) {
    return processedStream;
  }

  if (typeof MediaStream === "undefined") {
    return null;
  }
  const chosenMic =
    effectiveMicTrack && effectiveMicTrack.readyState === "live"
      ? [effectiveMicTrack]
      : (rawStream ? rawStream.getAudioTracks().slice(0, 1) : []);
  return new MediaStream(chosenMic);
}

/**
 * P2-02 (v0.5.4) / v0.8.0: Determines whether switching between `currentSettings` and `nextSettings`
 * is safe while a local camera recording is active.
 * - Any processed -> processed transition (blur <-> virtual_bg <-> beauty <-> lowLight <-> framing): SAFE!
 *   Updates the SAME `outCanvas` & `outputVideoTrack` continuously.
 * - None -> processed or processed -> none during camera recording: BLOCKED to keep MediaRecorder track stable.
 */
export function isCameraRecordingEffectToggleBlocked(params: {
  isRecordingCamera: boolean;
  currentSettings: VideoEffectsSettings;
  nextSettings: VideoEffectsSettings;
}): boolean {
  if (!params.isRecordingCamera) {
    return false;
  }
  return needsVideoProcessing(params.currentSettings) !== needsVideoProcessing(params.nextSettings);
}

export interface CompletedFrameMeta {
  requestId: number;
  settingsKey: string;
  selectionRevision: number;
  handoffNonce: number;
  sourceTrackId: string;
  frameId: number;
  subjectStatus: SubjectTrackingStatus;
  observedSubjectCount: number | null;
  significantObservedSubjectCount?: number | null;
  renderedAtMs: number;
}

export interface VideoEffectsEngineCallbacks {
  onPhaseChange?: (phase: VideoEffectsEnginePhase) => void;
  onFailure?: (failure: VideoEffectsFailureInfo) => void;
  onTelemetry?: (telemetry: VideoEffectsTelemetry) => void;
  onFrameRendered?: (info: RenderedFrameInfo) => void;
  onCompareDisplayFailure?: (info: CompareDisplayFailureInfo) => void;
  onOptionalStageDegraded?: (info: { stage: "appearance" | "face_tracker" | "low_light" | "auto_framing"; reason: string }) => void;
}

export interface VideoEffectsEngineOptions {
  isPreview?: boolean;
  callbacks?: VideoEffectsEngineCallbacks;
  segmenterBackend?: SegmentationBackend;
  faceTrackerBackend?: FaceTrackerBackend;
  faceTrackerBackendFactory?: () => FaceTrackerBackend;
  localModelUrl?: string;
  localFaceModelUrl?: string;
  localWasmDirUrl?: string;
  initTimeoutMs?: number;
  /** M823-04 (v0.8.24): Hard timeout (ms) for internal source video play() and first valid input frame */
  firstFrameTimeoutMs?: number;
  bgCache?: VirtualBackgroundCache;
  postProcessors?: VideoEffectPostProcessor[];
  privacyPausedLabel?: string;
}

export class VideoEffectsEngine {
  private readonly isPreview: boolean;
  private readonly callbacks: VideoEffectsEngineCallbacks;
  private readonly segmenterBackend?: SegmentationBackend;
  private readonly faceTrackerBackend?: FaceTrackerBackend;
  private readonly faceTrackerBackendFactory?: () => FaceTrackerBackend;
  private readonly localModelUrl?: string;
  private readonly localFaceModelUrl?: string;
  private readonly localWasmDirUrl?: string;
  private readonly initTimeoutMs?: number;
  private readonly firstFrameTimeoutMs: number;
  private readonly postProcessors: VideoEffectPostProcessor[];
  private readonly perf: EffectsPerformanceManager;
  private readonly bgCache: VirtualBackgroundCache;
  private readonly lowLightEnhancer: LowLightEnhancer;
  private readonly autoFramer: AutoFramer;
  private readonly primarySubjectTracker: PrimarySubjectTracker;

  private privacyPausedLabel: string;
  private settings: VideoEffectsSettings = createDefaultVideoEffectsSettings();
  private customBackgrounds: ReadonlyArray<CustomBackgroundItem> = [];
  private phase: VideoEffectsEnginePhase = "idle";
  private lastFailure: VideoEffectsFailureInfo | null = null;

  private rawStream: MediaStream | null = null;
  private effectiveMicTrackOverride: MediaStreamTrack | null = null;
  private outputStream: MediaStream | null = null;
  private outputVideoTrack: MediaStreamTrack | null = null;
  private sourceVideoEl: HTMLVideoElement | null = null;
  private readCanvas: HTMLCanvasElement | null = null;
  private readCtx: CanvasRenderingContext2D | null = null;
  private procCanvas: HTMLCanvasElement | null = null;
  private procCtx: CanvasRenderingContext2D | null = null;
  private outCanvas: HTMLCanvasElement | null = null;
  private outCtx: CanvasRenderingContext2D | null = null;

  private segmenter: BackgroundSegmenter | null = null;
  private faceTracker: FaceTracker | null = null;
  private faceTrackerUnavailableReason: string | null = null;
  private activeBgRgba: DecodedBackgroundRgba | null = null;
  private scaledBgCache: { srcRef: Uint8ClampedArray; width: number; height: number; rgba: Uint8ClampedArray } | null = null;
  private lastProcessingW = 0;
  private lastProcessingH = 0;
  private lastCaptureMs = 0;
  private lastAppearanceExecutedThisFrame = false;
  private webglCompositor: WebGL2VideoCompositor | null = null;
  private activeCompositorBackend: "webgl2" | "canvas2d" = "canvas2d";
  private lastGpuFallbackReason: string | null = null;
  private lastGpuSkipReason: string | null = null;
  private lastSharedInferenceHit = false;
  private sharedInferenceHits = 0;
  private lastSharedCacheReason: string | null = null;
  private lastMaskOverlapRatio: number | null = null;
  private lastGpuRenderedFrame = false;
  private lastTargetAcceptedRunEpoch: number | null = null;
  private lastTargetAcceptedResetGen: number | null = null;
  private lastConfigurePath: "fast_noop" | "fast_topology" | "full_configure" | null = null;
  private lastForegroundRgbScale = 1.0;
  private lastDeferredInferMs = 0;
  private lastDeferredCompMs = 0;
  private cachedAiMask: Uint8ClampedArray | null = null;
  private cachedAiMaskW = 0;
  private cachedAiMaskH = 0;
  private cachedAiMaskAtMs = 0;
  private cachedAiMaskSourceCaptureMs = 0;
  private lastSegmentedRgba: Uint8ClampedArray | null = null;
  private motionCooldownFrames = 0;
  private cachedFaces: TrackedFaceRegion[] = [];
  private cachedFacesAtMs = 0;
  private cachedFacesSourceCaptureMs = 0;
  private appearanceAppliedFrames = 0;
  private lastReportedAppearanceStatus: AppearanceRuntimeStatus = "off";
  private lastReportedFaceCount = -1;
  private lastReportedSubjectStatus: SubjectTrackingStatus = "off";
  private lastReportedRetainedCount: number | null = null;
  private lastReportedTierIndex = -1;
  private faceCpuFallbackAttempted = false;
  private facePreferCpu = false;
  private inferenceWindowStartMs = 0;
  private inferenceCountInWindow = 0;
  private inferencesPerSec = 0;
  private lastCaptureToPublishMs = 0;
  private activeCrop: CropRectNormalized = { ...FULL_FRAME_CROP };
  private lastRawRgba: Uint8ClampedArray | null = null;
  private lastRawW = 0;
  private lastRawH = 0;
  private lastSourceTrackId = "";
  private currentRequestId = 0;
  private currentSettingsKey = computeVisualSettingsRevisionKey(createDefaultVideoEffectsSettings());
  private firstValidFrameDeadlineMs = 0;
  private firstRenderedFrameAtMs = 0;
  private lastRenderedFrameAtMs = 0;
  private lastChromaKeyMatchedRatio: number | undefined = undefined;
  private subjectSelectionIntent: PrimarySubjectSelectionIntent | null = null;
  private currentSelectionRevision = 0;
  private currentHandoffNonce = 0;
  private lastPrimarySubjectStatus: SubjectTrackingStatus = "off";
  private lastObservedSubjectCount: number | null = null;
  private lastSignificantObservedSubjectCount: number | null = null;
  private lastRetainedSubjectCount: number | null = null;
  private lastPrimarySubjectMs: number | null = null;
  private lastPrimarySubjectErrorCode: string | null = null;
  private lastPrimaryMaskCoverage: number | null = null;
  private lastSemanticForegroundPx: number | null = null;
  private lastPrimaryForegroundPx: number | null = null;
  private lastPrimaryForegroundGe110Px: number | null = null;
  private lastHardExclusionPx: number | null = null;
  private lastAppearanceBranch: AppearanceRunMetrics["branch"] | null = null;
  private lastAppearanceRoi: { width: number; height: number } | null = null;
  private lastTargetAcceptedFrameId: number | null = null;
  private lastPrimarySubjectAnchor: PrimarySubjectAnchorGeometry | null = null;
  private lastPrimarySubjectColorHist: Float32Array | null = null;
  private lastCompletedFrameMeta: CompletedFrameMeta | null = null;
  private frameCompletedWaiters = new Set<() => void>();
  /** T24 (v0.8.24): Atomic completed raw+processed pair from the EXACT same input frame & settings revision */
  private completedComparePair: {
    rawRgba: Uint8ClampedArray;
    compositedRgba: Uint8ClampedArray;
    width: number;
    height: number;
    outputWidth: number;
    outputHeight: number;
    requestId: number;
    settingsKey: string;
    frameId: number;
    sourceTrackId: string;
    captureTimestampMs: number;
    selectionRevision: number;
    primarySubjectStatus: SubjectTrackingStatus;
    observedSubjectCount: number | null;
    retainedSubjectCount: number | null;
    primaryMaskCoverage: number | null;
    reselectionRequired: boolean;
    hasResolvedTarget: boolean;
  } | null = null;
  /** M826-03 (v0.8.27): Last pair successfully written to BOTH compare canvases for atomic rollback */
  private lastPaintedComparePair: {
    rawRgba: Uint8ClampedArray;
    compositedRgba: Uint8ClampedArray;
    width: number;
    height: number;
  } | null = null;
  private compareBeforeCanvas: HTMLCanvasElement | null = null;
  private compareAfterCanvas: HTMLCanvasElement | null = null;
  private eyedropperRawCanvas: HTMLCanvasElement | null = null;

  private frameCounter = 0;
  private processingInFlight = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private loopSuspended = false;
  private pauseKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private pausedForCameraOff = false;
  private initAbortController: AbortController | null = null;
  private runEpoch = 0;
  private disposed = false;

  constructor(options: VideoEffectsEngineOptions = {}) {
    this.isPreview = Boolean(options.isPreview);
    this.callbacks = options.callbacks ?? {};
    this.segmenterBackend = options.segmenterBackend;
    this.faceTrackerBackend = options.faceTrackerBackend;
    this.faceTrackerBackendFactory = options.faceTrackerBackendFactory;
    this.localModelUrl = options.localModelUrl;
    this.localFaceModelUrl = options.localFaceModelUrl;
    this.localWasmDirUrl = options.localWasmDirUrl;
    this.initTimeoutMs = options.initTimeoutMs;
    this.firstFrameTimeoutMs = Math.max(50, options.firstFrameTimeoutMs ?? 8_000);
    this.bgCache = options.bgCache ?? new VirtualBackgroundCache();
    this.postProcessors = [...(options.postProcessors ?? [])];
    this.perf = new EffectsPerformanceManager("auto");
    this.lowLightEnhancer = new LowLightEnhancer();
    this.autoFramer = new AutoFramer();
    this.primarySubjectTracker = new PrimarySubjectTracker();
    this.privacyPausedLabel = options.privacyPausedLabel ?? "Camera paused for privacy";
  }

  public get currentPhase(): VideoEffectsEnginePhase {
    return this.phase;
  }

  public get currentFailure(): VideoEffectsFailureInfo | null {
    return this.lastFailure;
  }

  public get currentSettings(): VideoEffectsSettings {
    return this.settings;
  }

  public get processedStream(): MediaStream | null {
    return this.outputStream;
  }

  public get isPreviewEngine(): boolean {
    return this.isPreview;
  }

  public get hasActiveSegmenter(): boolean {
    return this.segmenter !== null && this.segmenter.isInitialized;
  }

  public get hasActiveFaceTracker(): boolean {
    return this.faceTracker !== null && this.faceTracker.isInitialized;
  }

  public get isPausedForCameraOff(): boolean {
    return this.pausedForCameraOff;
  }

  public get hasActiveKeepaliveTimer(): boolean {
    return this.pauseKeepaliveTimer !== null;
  }

  public get hasActiveRenderLoop(): boolean {
    return this.loopTimer !== null || this.processingInFlight;
  }

  public get currentCrop(): CropRectNormalized {
    return { ...this.activeCrop };
  }

  public get currentFaceTrackerStatus(): string | null {
    return this.faceTrackerUnavailableReason;
  }

  public get currentAppearanceStatus(): AppearanceRuntimeStatus {
    if (!needsAppearanceEnhancement(this.settings)) return "off";
    if (this.phase === "initializing") return "initializing";
    if (this.faceTrackerUnavailableReason) return "failed";
    if (!this.faceTracker?.isInitialized) return "initializing";
    return this.cachedFaces.length > 0 ? "active" : "no_face";
  }

  public get activeBackgroundDebugInfo(): { width: number; height: number; firstPixel: number[] } | null {
    if (!this.activeBgRgba || this.activeBgRgba.rgba.length < 4) return null;
    return {
      width: this.activeBgRgba.width,
      height: this.activeBgRgba.height,
      firstPixel: [
        this.activeBgRgba.rgba[0],
        this.activeBgRgba.rgba[1],
        this.activeBgRgba.rgba[2],
        this.activeBgRgba.rgba[3],
      ],
    };
  }

  public setPrivacyPausedLabel(label: string): void {
    this.privacyPausedLabel = label;
  }

  public setCustomBackgrounds(items: ReadonlyArray<CustomBackgroundItem>): void {
    this.customBackgrounds = items;
  }

  /**
   * v0.8.0: Sets the authoritative effective microphone track (from MicAudioProcessor)
   * so canvas output & recording snapshots never revert to raw microphone audio!
   */
  public setEffectiveMicTrack(track: MediaStreamTrack | null): void {
    this.effectiveMicTrackOverride = track;
    if (this.outputStream) {
      this.syncAudioTracksFrom(this.rawStream);
    }
  }

  public sampleColorAt(normX: number, normY: number, mirrored = true): string | null {
    if (!this.lastRawRgba || this.lastRawW <= 0 || this.lastRawH <= 0) {
      return null;
    }
    return sampleChromaColorFromRgba(
      this.lastRawRgba,
      this.lastRawW,
      this.lastRawH,
      normX,
      normY,
      mirrored
    );
  }

  /**
   * V-04 (v0.8.0): Inverse-mapped eyedropper handling container aspect/letterbox, mirror flip, and active auto-framing crop!
   */
  private paintLatestCompareAndEyedropperCanvases(): {
    paintedBothCompare: boolean;
    compareAttached: boolean;
    compareError: string | null;
  } {
    const compareAttached = Boolean(this.compareBeforeCanvas && this.compareAfterCanvas);
    if (typeof ImageData === "undefined") {
      return {
        paintedBothCompare: false,
        compareAttached,
        compareError: compareAttached ? "ImageData API is unavailable for comparison view." : null,
      };
    }
    let paintedBothCompare = false;
    let compareError: string | null = null;
    const pair = this.completedComparePair;
    if (
      pair &&
      this.phase === "active" &&
      !this.disposed &&
      !this.lastFailure &&
      this.compareBeforeCanvas &&
      this.compareAfterCanvas
    ) {
      let wroteBefore = false;
      try {
        const beforeCtx = this.compareBeforeCanvas.getContext("2d");
        const afterCtx = this.compareAfterCanvas.getContext("2d");
        if (!beforeCtx || !afterCtx) {
          compareError = "Failed to acquire 2D canvas context for comparison view.";
        } else {
          const { width: pw, height: ph } = pair;
          if (this.compareBeforeCanvas.width !== pw || this.compareBeforeCanvas.height !== ph) {
            this.compareBeforeCanvas.width = pw;
            this.compareBeforeCanvas.height = ph;
          }
          if (this.compareAfterCanvas.width !== pw || this.compareAfterCanvas.height !== ph) {
            this.compareAfterCanvas.width = pw;
            this.compareAfterCanvas.height = ph;
          }
          const beforeImg = new ImageData(new Uint8ClampedArray(pair.rawRgba), pw, ph);
          const afterImg = new ImageData(new Uint8ClampedArray(pair.compositedRgba), pw, ph);
          beforeCtx.putImageData(beforeImg, 0, 0);
          wroteBefore = true;
          afterCtx.putImageData(afterImg, 0, 0);
          this.lastPaintedComparePair = {
            rawRgba: pair.rawRgba,
            compositedRgba: pair.compositedRgba,
            width: pw,
            height: ph,
          };
          paintedBothCompare = true;
        }
      } catch (err) {
        paintedBothCompare = false;
        compareError = err instanceof Error ? err.message : String(err);
        // M826-03 (v0.8.27): Roll back left canvas to last consistent pair so left & right NEVER display mismatched frames!
        if (wroteBefore && this.compareBeforeCanvas) {
          try {
            const rbCtx = this.compareBeforeCanvas.getContext("2d");
            const prev = this.lastPaintedComparePair;
            if (rbCtx && prev) {
              if (
                this.compareBeforeCanvas.width !== prev.width ||
                this.compareBeforeCanvas.height !== prev.height
              ) {
                this.compareBeforeCanvas.width = prev.width;
                this.compareBeforeCanvas.height = prev.height;
              }
              rbCtx.putImageData(
                new ImageData(new Uint8ClampedArray(prev.rawRgba), prev.width, prev.height),
                0,
                0
              );
            }
          } catch {
            // ignore rollback error
          }
        }
      }
    }
    if (
      this.phase === "active" &&
      !this.disposed &&
      !this.lastFailure &&
      this.eyedropperRawCanvas &&
      this.lastRawRgba &&
      this.lastRawW > 0 &&
      this.lastRawH > 0
    ) {
      try {
        const rawCtx = this.eyedropperRawCanvas.getContext("2d");
        if (rawCtx) {
          const rw = this.lastRawW;
          const rh = this.lastRawH;
          if (this.eyedropperRawCanvas.width !== rw || this.eyedropperRawCanvas.height !== rh) {
            this.eyedropperRawCanvas.width = rw;
            this.eyedropperRawCanvas.height = rh;
          }
          rawCtx.putImageData(new ImageData(new Uint8ClampedArray(this.lastRawRgba), rw, rh), 0, 0);
        }
      } catch {
        // ignore eyedropper canvas draw error
      }
    }
    return { paintedBothCompare, compareAttached, compareError };
  }

  public setCompareCanvases(
    beforeCanvas: HTMLCanvasElement | null,
    afterCanvas: HTMLCanvasElement | null
  ): void {
    const changed =
      this.compareBeforeCanvas !== beforeCanvas || this.compareAfterCanvas !== afterCanvas;
    this.compareBeforeCanvas = beforeCanvas;
    this.compareAfterCanvas = afterCanvas;
    if (!beforeCanvas || !afterCanvas || changed) {
      this.lastPaintedComparePair = null;
    }
    // M825-02 (v0.8.26): NEVER republish cached pair as success if engine is not healthy/active!
    if (
      beforeCanvas &&
      afterCanvas &&
      this.phase === "active" &&
      !this.disposed &&
      !this.lastFailure &&
      this.completedComparePair
    ) {
      const pair = this.completedComparePair;
      const paintRes = this.paintLatestCompareAndEyedropperCanvases();
      const matchesCurrent =
        this.phase === "active" &&
        !this.disposed &&
        !this.lastFailure &&
        pair.requestId === this.currentRequestId &&
        pair.settingsKey === this.currentSettingsKey &&
        pair.sourceTrackId === this.lastSourceTrackId;
      if (paintRes.paintedBothCompare && matchesCurrent) {
        this.callbacks.onFrameRendered?.({
          requestId: pair.requestId,
          settingsKey: pair.settingsKey,
          frameId: pair.frameId,
          effect: this.settings.effect,
          detectionMode: this.settings.detectionMode,
          backgroundId: this.settings.backgroundId,
          sourceTrackId: pair.sourceTrackId,
          captureTimestampMs: pair.captureTimestampMs,
          renderedAtMs: Date.now(),
          width: pair.outputWidth,
          height: pair.outputHeight,
          processingWidth: pair.width,
          processingHeight: pair.height,
          chromaKeyMatchedRatio: this.lastChromaKeyMatchedRatio,
          paintedToCompareCanvases: true,
          compareCanvasesAttached: true,
          compareDrawError: null,
          selectionRevision: pair.selectionRevision,
          primarySubjectStatus: pair.primarySubjectStatus,
          observedSubjectCount: pair.observedSubjectCount,
          retainedSubjectCount: pair.retainedSubjectCount,
          primaryMaskCoverage: pair.primaryMaskCoverage,
          reselectionRequired: pair.reselectionRequired,
          hasResolvedTarget: pair.hasResolvedTarget,
        });
      } else if (paintRes.compareError && matchesCurrent) {
        this.callbacks.onCompareDisplayFailure?.({
          requestId: pair.requestId,
          settingsKey: pair.settingsKey,
          frameId: pair.frameId,
          sourceTrackId: pair.sourceTrackId,
          reason: paintRes.compareError,
          occurredAtMs: Date.now(),
        });
      }
    }
  }

  public setEyedropperRawCanvas(canvas: HTMLCanvasElement | null): void {
    this.eyedropperRawCanvas = canvas;
    if (canvas) {
      this.paintLatestCompareAndEyedropperCanvases();
    }
  }

  public get hasRawSampleFrame(): boolean {
    return Boolean(this.lastRawRgba && this.lastRawW > 0 && this.lastRawH > 0);
  }

  public get currentPrimarySubjectStatus(): SubjectTrackingStatus {
    return this.lastPrimarySubjectStatus;
  }

  public get isPrimarySubjectReselectionRequired(): boolean {
    return this.primarySubjectTracker.isReselectionRequired;
  }

  public get currentObservedSubjectCount(): number | null {
    return this.lastObservedSubjectCount;
  }

  public get currentPrimarySubjectAnchor(): PrimarySubjectAnchorGeometry | null {
    return this.lastPrimarySubjectAnchor ? { ...this.lastPrimarySubjectAnchor } : null;
  }

  public get currentPrimarySubjectColorHist(): Float32Array | null {
    return this.lastPrimarySubjectColorHist ? new Float32Array(this.lastPrimarySubjectColorHist) : null;
  }

  public get currentLastFailure(): VideoEffectsFailureInfo | null {
    return this.lastFailure ? { ...this.lastFailure } : null;
  }

  public get currentFrameCounter(): number {
    return this.frameCounter;
  }

  public get isLoopSuspended(): boolean {
    return this.loopSuspended;
  }

  /**
   * v0.9.19: Temporarily suspends or resumes the preview frame timer WITHOUT tearing down
   * streams, canvases, or loaded models so production Apply gets 100% of the main-thread WASM CPU.
   */
  public setLoopSuspended(suspended: boolean): void {
    this.loopSuspended = suspended;
    if (suspended) {
      if (this.loopTimer) {
        clearTimeout(this.loopTimer);
        this.loopTimer = null;
      }
      return;
    }
    if (
      !this.disposed &&
      this.phase === "active" &&
      !this.pausedForCameraOff &&
      !this.processingInFlight &&
      this.loopTimer === null
    ) {
      this.scheduleNextFrame(this.runEpoch, 0);
    }
  }

  public getCompletedFrameMeta(): CompletedFrameMeta | null {
    return this.lastCompletedFrameMeta ? { ...this.lastCompletedFrameMeta } : null;
  }

  private notifyFrameCompletedWaiters(): void {
    if (this.frameCompletedWaiters.size === 0) return;
    for (const cb of Array.from(this.frameCompletedWaiters)) {
      try {
        cb();
      } catch {
        // ignore listener error
      }
    }
  }

  /**
   * v0.9.14 (M910-01): Awaits a rendered frame matching `(requestId, settingsKey)` and, when
   * `requireTracking` is true, waits through the short `acquiring` grace window for transient
   * 1-frame empty masks to resolve to `tracking` (or definitively settle to `lost` / timeout).
   */
  public async waitForRequestConfirmation(options: {
    requestId: number;
    settingsKey: string;
    requireTracking?: boolean;
    timeoutMs?: number;
  }): Promise<CompletedFrameMeta | null> {
    const { requestId, settingsKey, requireTracking = false, timeoutMs = 2_600 } = options;
    const isSettled = (): boolean => {
      if (
        this.disposed ||
        this.phase === "failed_closed" ||
        this.phase === "idle" ||
        this.currentRequestId !== requestId ||
        this.currentSettingsKey !== settingsKey
      ) {
        return true;
      }
      const meta = this.lastCompletedFrameMeta;
      if (
        meta &&
        meta.requestId === requestId &&
        meta.settingsKey === settingsKey &&
        meta.frameId > 0
      ) {
        if (!requireTracking) return true;
        return meta.subjectStatus !== "acquiring";
      }
      return false;
    };

    if (isSettled()) {
      return this.getCompletedFrameMeta();
    }

    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.frameCompletedWaiters.delete(onNotify);
        resolve();
      };
      const onNotify = () => {
        if (isSettled()) finish();
      };
      this.frameCompletedWaiters.add(onNotify);
      timer = setTimeout(finish, Math.max(50, timeoutMs));
    });

    return this.getCompletedFrameMeta();
  }

  public hasCompletedFrameForRequest(requestId: number): boolean {
    return (
      this.lastCompletedFrameMeta !== null &&
      this.lastCompletedFrameMeta.requestId === requestId &&
      this.lastCompletedFrameMeta.settingsKey === this.currentSettingsKey &&
      this.lastCompletedFrameMeta.selectionRevision === this.currentSelectionRevision &&
      this.lastCompletedFrameMeta.handoffNonce === this.currentHandoffNonce &&
      this.lastCompletedFrameMeta.sourceTrackId === this.lastSourceTrackId
    );
  }

  public capturePrimarySubjectSnapshot(): {
    tracker: PrimarySubjectTrackerSnapshot;
    intent: PrimarySubjectSelectionIntent | null;
    selectionRevision: number;
    handoffNonce: number;
    status: SubjectTrackingStatus;
    observedCount: number | null;
    retainedCount: number | null;
    anchor: PrimarySubjectAnchorGeometry | null;
    colorHist: Float32Array | null;
  } {
    return {
      tracker: this.primarySubjectTracker.captureStateSnapshot(),
      intent: this.subjectSelectionIntent
        ? {
            ...this.subjectSelectionIntent,
            rawPoint: this.subjectSelectionIntent.rawPoint
              ? { ...this.subjectSelectionIntent.rawPoint }
              : null,
            anchorGeometry: this.subjectSelectionIntent.anchorGeometry
              ? { ...this.subjectSelectionIntent.anchorGeometry }
              : null,
            colorHist: this.subjectSelectionIntent.colorHist
              ? new Float32Array(this.subjectSelectionIntent.colorHist)
              : null,
          }
        : null,
      selectionRevision: this.currentSelectionRevision,
      handoffNonce: this.currentHandoffNonce,
      status: this.lastPrimarySubjectStatus,
      observedCount: this.lastObservedSubjectCount,
      retainedCount: this.lastRetainedSubjectCount,
      anchor: this.lastPrimarySubjectAnchor ? { ...this.lastPrimarySubjectAnchor } : null,
      colorHist: this.lastPrimarySubjectColorHist
        ? new Float32Array(this.lastPrimarySubjectColorHist)
        : null,
    };
  }

  public restorePrimarySubjectSnapshot(
    snap: ReturnType<VideoEffectsEngine["capturePrimarySubjectSnapshot"]>
  ): void {
    this.primarySubjectTracker.restoreStateSnapshot(snap.tracker);
    this.subjectSelectionIntent = snap.intent
      ? {
          ...snap.intent,
          rawPoint: snap.intent.rawPoint ? { ...snap.intent.rawPoint } : null,
          anchorGeometry: snap.intent.anchorGeometry ? { ...snap.intent.anchorGeometry } : null,
          colorHist: snap.intent.colorHist ? new Float32Array(snap.intent.colorHist) : null,
        }
      : null;
    this.currentSelectionRevision = snap.selectionRevision;
    this.currentHandoffNonce = snap.handoffNonce;
    this.lastPrimarySubjectStatus = snap.status;
    this.lastObservedSubjectCount = snap.observedCount;
    this.lastRetainedSubjectCount = snap.retainedCount;
    this.lastPrimarySubjectAnchor = snap.anchor ? { ...snap.anchor } : null;
    this.lastPrimarySubjectColorHist = snap.colorHist ? new Float32Array(snap.colorHist) : null;
    this.cachedAiMask = null;
  }

  public mapPreviewClickToRaw(params: {
    clickNormX: number;
    clickNormY: number;
    containerWidth: number;
    containerHeight: number;
    mirrored?: boolean;
    objectFit?: "contain" | "cover";
    useUncroppedRaw?: boolean;
  }): NormalizedPoint | null {
    if (this.lastRawW <= 0 || this.lastRawH <= 0) return null;
    return mapPreviewClickToRawPoint({
      clickNormX: params.clickNormX,
      clickNormY: params.clickNormY,
      containerWidth: params.containerWidth,
      containerHeight: params.containerHeight,
      frameWidth: this.lastRawW,
      frameHeight: this.lastRawH,
      mirrored: params.mirrored ?? true,
      crop: params.useUncroppedRaw ? FULL_FRAME_CROP : this.activeCrop,
      objectFit: params.objectFit ?? "cover",
    });
  }

  public setSubjectSelectionIntent(intent: PrimarySubjectSelectionIntent | null): void {
    this.subjectSelectionIntent = intent
      ? {
          ...intent,
          rawPoint: intent.rawPoint ? { ...intent.rawPoint } : null,
          anchorGeometry: intent.anchorGeometry ? { ...intent.anchorGeometry } : null,
          colorHist: intent.colorHist ? new Float32Array(intent.colorHist) : null,
        }
      : null;
    if (intent) {
      const nextNonce = intent.handoffNonce ?? this.currentHandoffNonce;
      const revChanged = intent.selectionRevision !== this.currentSelectionRevision;
      const handoffChanged =
        intent.handoffNonce !== undefined && intent.handoffNonce !== this.currentHandoffNonce;
      this.currentSelectionRevision = intent.selectionRevision;
      this.currentHandoffNonce = nextNonce;
      this.primarySubjectTracker.applySelectionIntent(this.subjectSelectionIntent);
      if (revChanged || handoffChanged) {
        this.cachedAiMask = null;
        this.completedComparePair = null;
        this.lastPaintedComparePair = null;
        this.lastPrimarySubjectStatus = this.primarySubjectTracker.currentStatus;
        this.lastPrimarySubjectAnchor = null;
        this.lastPrimarySubjectColorHist = null;
        this.lastTargetAcceptedFrameId = null;
        this.lastTargetAcceptedRunEpoch = null;
        this.lastTargetAcceptedResetGen = null;
        this.lastCompletedFrameMeta = null;
      }
    }
  }

  public sampleColorAtPreviewRect(params: {
    clickNormX: number;
    clickNormY: number;
    containerWidth: number;
    containerHeight: number;
    mirrored?: boolean;
    objectFit?: "contain" | "cover";
    useUncroppedRaw?: boolean;
  }): string | null {
    if (!this.lastRawRgba || this.lastRawW <= 0 || this.lastRawH <= 0) {
      return null;
    }
    return sampleChromaColorFromPreviewRect({
      rgba: this.lastRawRgba,
      width: this.lastRawW,
      height: this.lastRawH,
      clickNormX: params.clickNormX,
      clickNormY: params.clickNormY,
      containerWidth: params.containerWidth,
      containerHeight: params.containerHeight,
      mirrored: params.mirrored ?? true,
      crop: params.useUncroppedRaw ? FULL_FRAME_CROP : this.activeCrop,
      objectFit: params.objectFit ?? "cover",
    });
  }

  public async configure(
    rawStream: MediaStream | null,
    nextSettings: VideoEffectsSettings,
    customBackgrounds?: ReadonlyArray<CustomBackgroundItem>,
    options?: {
      requestId?: number;
      forceReconfigure?: boolean;
      selectionIntent?: PrimarySubjectSelectionIntent | null;
      awaitRenderedFrame?: boolean;
    }
  ): Promise<MediaStream | null> {
    if (this.disposed) return null;
    if (customBackgrounds) this.customBackgrounds = customBackgrounds;

    const normalizedNext = normalizeVideoEffectsSettings(nextSettings);
    const nextSettingsKey = computeVisualSettingsRevisionKey(normalizedNext);
    const nextRequestId = options?.requestId ?? (this.currentRequestId + 1);
    const forceReconfigure = Boolean(options?.forceReconfigure);
    const hasIncomingIntent = options?.selectionIntent !== undefined;
    const incomingIntent = options?.selectionIntent ?? null;
    const nextSelRev = hasIncomingIntent
      ? (incomingIntent?.selectionRevision ?? 0)
      : this.currentSelectionRevision;
    const nextHandoffNonce = hasIncomingIntent
      ? (incomingIntent?.handoffNonce ?? this.currentHandoffNonce)
      : this.currentHandoffNonce;
    const selectionChanged =
      hasIncomingIntent &&
      (nextSelRev !== this.currentSelectionRevision ||
        (incomingIntent?.handoffNonce !== undefined && nextHandoffNonce !== this.currentHandoffNonce));

    const currentLiveTrackIdForFastPath =
      rawStream
        ?.getVideoTracks()
        .find((t) => t.readyState === "live" && t.enabled)?.id ?? "";

    if (
      !forceReconfigure &&
      !this.pausedForCameraOff &&
      this.phase === "active" &&
      (this.loopTimer !== null || this.processingInFlight) &&
      rawStream !== null &&
      this.rawStream === rawStream &&
      currentLiveTrackIdForFastPath.length > 0 &&
      currentLiveTrackIdForFastPath === this.lastSourceTrackId &&
      this.outputStream !== null &&
      this.outputVideoTrack !== null &&
      this.outputVideoTrack.readyState === "live"
    ) {
      if (hasIncomingIntent) {
        this.setSubjectSelectionIntent(incomingIntent);
      }

      if (
        !selectionChanged &&
        areVideoEffectsSettingsEqual(this.settings, normalizedNext) &&
        (!needsFaceTracker(normalizedNext) || Boolean(this.faceTracker?.isInitialized))
      ) {
        this.lastConfigurePath = "fast_noop";
        if (this.currentRequestId !== nextRequestId) {
          this.lastCompletedFrameMeta = null;
        }
        this.currentRequestId = nextRequestId;
        this.currentSettingsKey = nextSettingsKey;
        this.syncAudioTracksFrom(rawStream);
        if (
          options?.awaitRenderedFrame &&
          !this.processingInFlight &&
          this.sourceVideoEl &&
          this.sourceVideoEl.readyState >= 2 &&
          this.sourceVideoEl.videoWidth > 0 &&
          this.sourceVideoEl.videoHeight > 0
        ) {
          await this.tickFrame(this.runEpoch);
        } else if (!this.processingInFlight) {
          this.scheduleNextFrame(this.runEpoch, 0);
        }
        return this.outputStream;
      }

      const sameEffectOrInPlaceBlurSwitch =
        (this.settings.effect === normalizedNext.effect &&
          this.settings.backgroundId === normalizedNext.backgroundId) ||
        normalizedNext.effect === "blur";
      const samePipelineTopology =
        sameEffectOrInPlaceBlurSwitch &&
        this.settings.detectionMode === normalizedNext.detectionMode &&
        needsPersonSegmenter(this.settings) === needsPersonSegmenter(normalizedNext) &&
        needsFaceTracker(this.settings) === needsFaceTracker(normalizedNext) &&
        (!needsFaceTracker(normalizedNext) || this.faceTracker !== null) &&
        (!needsPersonSegmenter(normalizedNext) || this.segmenter !== null);

      if (samePipelineTopology) {
        this.lastConfigurePath = "fast_topology";
        const effectChanged = this.settings.effect !== normalizedNext.effect;
        const subjectModeChanged =
          this.settings.recognizeOtherPeople !== normalizedNext.recognizeOtherPeople;
        this.currentRequestId = nextRequestId;
        this.currentSettingsKey = nextSettingsKey;
        this.lastCompletedFrameMeta = null;
        this.settings = normalizedNext;
        this.perf.setQualityMode(normalizedNext.quality);
        if (effectChanged) {
          if (normalizedNext.effect === "blur") {
            this.activeBgRgba = null;
            this.scaledBgCache = null;
          }
          this.completedComparePair = null;
          this.lastPaintedComparePair = null;
        }
        if (subjectModeChanged || selectionChanged) {
          this.cachedAiMask = null;
          this.completedComparePair = null;
          this.lastPaintedComparePair = null;
          if (normalizedNext.recognizeOtherPeople) {
            this.lastPrimarySubjectStatus = "off";
            this.lastObservedSubjectCount = null;
            this.lastSignificantObservedSubjectCount = null;
            this.lastRetainedSubjectCount = null;
            this.lastPrimarySubjectMs = null;
            this.lastPrimarySubjectErrorCode = null;
            this.lastPrimaryMaskCoverage = null;
    this.lastSemanticForegroundPx = null;
    this.lastPrimaryForegroundPx = null;
    this.lastPrimaryForegroundGe110Px = null;
    this.lastHardExclusionPx = null;
    this.lastAppearanceBranch = null;
    this.lastAppearanceRoi = null;
            this.lastPrimarySubjectAnchor = null;
            this.lastPrimarySubjectColorHist = null;
          } else if (subjectModeChanged) {
            this.lastTargetAcceptedFrameId = null;
            this.lastTargetAcceptedRunEpoch = null;
            this.lastTargetAcceptedResetGen = null;
            this.primarySubjectTracker.reset(undefined, "subject_mode_toggled_off");
            if (this.subjectSelectionIntent) {
              this.primarySubjectTracker.applySelectionIntent(this.subjectSelectionIntent);
            }
          }
        }
        if (!needsAutoFraming(normalizedNext)) {
          this.autoFramer.reset();
          this.activeCrop = { ...FULL_FRAME_CROP };
        }
        if (!needsLowLightEnhancement(normalizedNext)) {
          this.lowLightEnhancer.reset();
        }
        this.syncAudioTracksFrom(rawStream);
        if (
          (options?.awaitRenderedFrame || selectionChanged) &&
          !this.processingInFlight &&
          this.sourceVideoEl &&
          this.sourceVideoEl.readyState >= 2 &&
          this.sourceVideoEl.videoWidth > 0 &&
          this.sourceVideoEl.videoHeight > 0
        ) {
          if (this.loopTimer) {
            clearTimeout(this.loopTimer);
            this.loopTimer = null;
          }
          await this.tickFrame(this.runEpoch);
        } else if (!this.processingInFlight) {
          this.scheduleNextFrame(this.runEpoch, 0);
        }
        return this.outputStream;
      }
    }

    this.initAbortController?.abort();
    const myInitAbort = new AbortController();
    this.initAbortController = myInitAbort;

    this.pausedForCameraOff = false;
    this.clearPauseKeepalive();
    this.lastConfigurePath = "full_configure";
    const myEpoch = ++this.runEpoch;
    this.currentRequestId = nextRequestId;
    this.currentSettingsKey = nextSettingsKey;
    this.lastCompletedFrameMeta = null;
    this.notifyFrameCompletedWaiters();
    this.firstValidFrameDeadlineMs = 0;
    this.firstRenderedFrameAtMs = 0;
    this.lastRenderedFrameAtMs = 0;
    this.lastChromaKeyMatchedRatio = undefined;
    const prevDetectionMode = this.settings.detectionMode;
    this.settings = normalizedNext;
    this.perf.setQualityMode(normalizedNext.quality);

    const liveVideoTrack = rawStream
      ?.getVideoTracks()
      .find((t) => t.readyState === "live" && t.enabled);

    // Reset temporal histories when switching camera track or resolution
    const nextTrackId = liveVideoTrack?.id ?? "";
    if (nextTrackId !== this.lastSourceTrackId) {
      if (this.lastSourceTrackId) {
        sharedSegmentationCache.invalidateTrack(this.lastSourceTrackId);
      }
      this.lastSourceTrackId = nextTrackId;
      this.segmenter?.resetHistory();
      this.cachedAiMask = null;
      this.cachedAiMaskSourceCaptureMs = 0;
      this.lastSegmentedRgba = null;
      this.motionCooldownFrames = 0;
      this.cachedFaces = [];
      this.cachedFacesSourceCaptureMs = 0;
      this.faceCpuFallbackAttempted = false;
      this.facePreferCpu = false;
      this.primarySubjectTracker.reset(undefined, "camera_track_changed");
      this.lastPrimarySubjectAnchor = null;
      this.lastPrimarySubjectColorHist = null;
      this.lastTargetAcceptedFrameId = null;
      this.lastTargetAcceptedRunEpoch = null;
      this.lastTargetAcceptedResetGen = null;
      this.lowLightEnhancer.reset();
      this.autoFramer.reset();
      this.activeCrop = { ...FULL_FRAME_CROP };
    }

    // v0.9.30: Switching detectionMode (chroma_key <-> ai) in preview resets stale chroma/AI
    // tracker blobs before re-applying any committed/explicit selectionIntent below.
    if (this.isPreview && prevDetectionMode !== normalizedNext.detectionMode) {
      this.primarySubjectTracker.reset(undefined, "preview_detection_mode_changed");
      this.lastPrimarySubjectAnchor = null;
      this.lastPrimarySubjectColorHist = null;
      this.lastTargetAcceptedFrameId = null;
      this.lastTargetAcceptedRunEpoch = null;
      this.lastTargetAcceptedResetGen = null;
    }

    // M092-01-B (v0.9.3): Apply incoming selectionIntent strictly AFTER track-change reset
    // so initial Engine configure() NEVER erases explicit preview subject selection!
    if (hasIncomingIntent) {
      this.setSubjectSelectionIntent(incomingIntent);
    } else if (this.subjectSelectionIntent && !normalizedNext.recognizeOtherPeople) {
      this.primarySubjectTracker.applySelectionIntent(this.subjectSelectionIntent);
    }

    if (!isEffectActive(normalizedNext) || !rawStream || !liveVideoTrack) {
      this.stopProcessingResources();
      this.rawStream = rawStream;
      this.lastFailure = null;
      this.setPhase("idle");
      return null;
    }

    this.lastFailure = null;
    this.setPhase("initializing");

    // Dispose unused heavy models when disabled
    if (!needsPersonSegmenter(normalizedNext) && this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
      this.cachedAiMask = null;
    }
    if (!needsFaceTracker(normalizedNext) && this.faceTracker) {
      this.faceTracker.dispose();
      this.faceTracker = null;
      this.cachedFaces = [];
      this.faceTrackerUnavailableReason = null;
    }
    if (!needsAutoFraming(normalizedNext)) {
      this.autoFramer.reset();
      this.activeCrop = { ...FULL_FRAME_CROP };
    }
    if (!needsLowLightEnhancement(normalizedNext)) {
      this.lowLightEnhancer.reset();
    }

    const trackSettings =
      typeof liveVideoTrack.getSettings === "function" ? liveVideoTrack.getSettings() : {};
    // M930-03 (P2): Cap modal preview engine at 640x360 so opening settings never runs two
    // simultaneous 1280x720 software pipelines on the main thread!
    const maxOutW = this.isPreview ? 640 : 1280;
    const maxOutH = this.isPreview ? 360 : 720;
    const { width: outW, height: outH } = computeAspectPreservingDimensions(
      trackSettings.width,
      trackSettings.height,
      maxOutW,
      maxOutH
    );

    if (!this.ensureCanvasesAndOutputStream(outW, outH, rawStream)) {
      this.enterFailedClosed(
        "CANVAS_UNSUPPORTED",
        "Canvas 2D or captureStream() is not supported in this environment."
      );
      return null;
    }

    if (needsBackgroundPrivacy(normalizedNext) && this.outCtx && this.outCanvas) {
      renderPrivacySafeCanvasFrame(
        this.outCtx,
        this.outCanvas.width,
        this.outCanvas.height,
        this.privacyPausedLabel
      );
      this.requestCapturedFrame();
    }

    try {
      await this.attachSourceVideo(rawStream, myInitAbort.signal, this.firstFrameTimeoutMs);
    } catch (err) {
      if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) return null;
      const msg = err instanceof Error ? err.message : String(err);
      const code: VideoEffectsErrorCode =
        err instanceof Error && err.name === "TimeoutError"
          ? "FIRST_FRAME_TIMEOUT"
          : "PLAYBACK_FAILED";
      this.enterFailedClosed(code, `Failed to start camera video playback: ${msg}`);
      return this.outputStream;
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    // 1. Person segmenter (REQUIRED only when background blur/virtual_background + AI mode is active!)
    if (needsPersonSegmenter(normalizedNext)) {
      try {
        if (!this.segmenter) {
          this.segmenter = new BackgroundSegmenter({
            backend: this.segmenterBackend,
            localModelUrl: this.localModelUrl,
            localWasmDirUrl: this.localWasmDirUrl,
            initTimeoutMs: this.initTimeoutMs,
          });
        }
        await this.segmenter.ensureInitialized(myInitAbort.signal);
      } catch (err) {
        if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) {
          return null;
        }
        this.segmenter?.dispose();
        this.segmenter = null;
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = (err instanceof Error && err.name === "TimeoutError") || msg.includes("timed out");
        this.enterFailedClosed(
          isTimeout ? "PROCESSING_TIMEOUT" : "MODEL_LOAD_FAILED",
          `AI person segmentation initialization failed: ${msg}`
        );
        return this.outputStream;
      }
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    // 2. Shared FaceTracker (OPTIONAL failure isolation — failure NEVER drops background privacy!)
    if (needsFaceTracker(normalizedNext)) {
      try {
        if (!this.faceTracker) {
          this.faceTracker = new FaceTracker({
            backend: this.faceTrackerBackend ?? this.faceTrackerBackendFactory?.(),
            modelAssetPath: this.localFaceModelUrl,
            wasmDirUrl: this.localWasmDirUrl,
          });
        }
        await this.faceTracker.ensureInitialized(myInitAbort.signal, { preferCpu: this.facePreferCpu });
        this.faceTrackerUnavailableReason = null;
      } catch (err) {
        if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) {
          return null;
        }
        const reason = err instanceof Error ? err.message : String(err);
        this.faceTrackerUnavailableReason = reason;
        this.faceTracker?.dispose();
        this.faceTracker = null;
        this.cachedFaces = [];
        this.callbacks.onOptionalStageDegraded?.({
          stage: "face_tracker",
          reason,
        });
      }
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    // 3. Virtual background image
    let nextBgRgba: DecodedBackgroundRgba | null = null;
    if (normalizedNext.effect === "virtual_background") {
      const bgUrl = this.resolveBackgroundUrl(normalizedNext.backgroundId);
      if (!bgUrl) {
        this.enterFailedClosed("BACKGROUND_IMAGE_FAILED", "No valid local background image is selected.");
        return this.outputStream;
      }
      try {
        const decoded = await this.bgCache.loadRgba(bgUrl, outW, outH, { signal: myInitAbort.signal });
        if (this.runEpoch !== myEpoch || this.disposed) {
          return null;
        }
        nextBgRgba = decoded;
      } catch (err) {
        if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) return null;
        this.enterFailedClosed(
          "BACKGROUND_IMAGE_FAILED",
          `Failed to load background image: ${err instanceof Error ? err.message : String(err)}`
        );
        return this.outputStream;
      }
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    this.activeBgRgba = nextBgRgba;
    this.rawStream = rawStream;
    this.frameCounter = 0;
    this.cachedAiMask = null;
    this.firstValidFrameDeadlineMs = Date.now() + this.firstFrameTimeoutMs;
    this.setPhase("active");

    if (
      this.sourceVideoEl &&
      this.sourceVideoEl.readyState >= 2 &&
      this.sourceVideoEl.videoWidth > 0 &&
      this.sourceVideoEl.videoHeight > 0
    ) {
      await this.tickFrame(myEpoch);
      if (this.runEpoch !== myEpoch || this.disposed) return null;
      return this.outputStream;
    }

    this.scheduleNextFrame(myEpoch, 0);
    return this.outputStream;
  }

  private getDesiredAudioTracks(rawStream: MediaStream | null): MediaStreamTrack[] {
    if (this.effectiveMicTrackOverride && this.effectiveMicTrackOverride.readyState === "live") {
      return [this.effectiveMicTrackOverride];
    }
    return rawStream ? rawStream.getAudioTracks().slice(0, 1) : [];
  }

  /**
   * P2-03 (v0.5.8) / v0.8.0: Diff-only audio track sync using AT MOST ONE effective mic track.
   */
  public syncAudioTracksFrom(rawStream: MediaStream | null): void {
    if (!this.outputStream) return;
    const current = this.outputStream.getAudioTracks();
    const desired = this.getDesiredAudioTracks(rawStream);

    if (
      current.length === desired.length &&
      current.every((tr, idx) => tr === desired[idx])
    ) {
      return;
    }

    const desiredSet = new Set(desired);
    for (const oldAudio of current) {
      if (!desiredSet.has(oldAudio)) {
        this.outputStream.removeTrack(oldAudio);
      }
    }
    const afterRemSet = new Set(this.outputStream.getAudioTracks());
    for (const audioTr of desired) {
      if (!afterRemSet.has(audioTr)) {
        this.outputStream.addTrack(audioTr);
      }
    }
  }

  /**
   * P2-03 (v0.5.8) / v0.8.0: Dedicated MediaRecorder snapshot sharing `outputVideoTrack`
   * and using the single authoritative effective microphone track (never duplicating raw + processed!).
   */
  public createRecordingStreamSnapshot(
    rawStream: MediaStream | null,
    effectiveMicTrack?: MediaStreamTrack | null
  ): MediaStream | null {
    if (
      !this.outputVideoTrack ||
      this.outputVideoTrack.readyState !== "live" ||
      typeof MediaStream === "undefined"
    ) {
      return this.outputStream;
    }
    const audioTracks =
      effectiveMicTrack && effectiveMicTrack.readyState === "live"
        ? [effectiveMicTrack]
        : this.getDesiredAudioTracks(rawStream);
    return new MediaStream([this.outputVideoTrack, ...audioTracks]);
  }

  public triggerFailClosed(code: VideoEffectsErrorCode, message: string): void {
    this.runEpoch += 1;
    this.enterFailedClosed(code, message);
  }

  public async processSingleRgbaFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    overrideBackgroundRgba?: Uint8ClampedArray | null,
    expectedEpoch?: number,
    overrideSettings?: VideoEffectsSettings,
    expectedRequest?: {
      requestId: number;
      settingsKey: string;
      selectionRevision: number;
      handoffNonce: number;
      sourceTrackId: string;
      /** M1011-04 (v0.10.12): Outer tickFrame capture start timestamp & deferred output timing */
      captureStartPerfMs?: number;
      deferFrameTiming?: boolean;
    }
  ): Promise<Uint8ClampedArray> {
    if (this.disposed) throw new Error("VideoEffectsEngine is disposed.");
    const activeEpoch = expectedEpoch ?? this.runEpoch;
    const snapSettings = overrideSettings ?? this.settings;
    const isSuperseded = (): boolean =>
      this.disposed ||
      this.runEpoch !== activeEpoch ||
      (expectedRequest !== undefined &&
        (this.currentRequestId !== expectedRequest.requestId ||
          this.currentSettingsKey !== expectedRequest.settingsKey ||
          this.currentSelectionRevision !== expectedRequest.selectionRevision ||
          this.currentHandoffNonce !== expectedRequest.handoffNonce ||
          this.lastSourceTrackId !== expectedRequest.sourceTrackId));
    const snapBgRgba = overrideBackgroundRgba ?? this.activeBgRgba?.rgba ?? null;
    if (!isEffectActive(snapSettings)) return rgba;

    const frameCaptureMs = expectedRequest?.captureStartPerfMs ?? performance.now();

    this.lastRawRgba = rgba;
    this.lastRawW = width;
    this.lastRawH = height;

    const profile = this.perf.profile;
    let aiMask: Uint8ClampedArray | null = null;
    let aiMaskW = 0;
    let aiMaskH = 0;
    let personInferMs = 0;
    let faceInferMs = 0;

    // 1. Person segmentation (V87-02: motion-aware fresh inference prevents stale-mask background leaks!)
    if (needsPersonSegmenter(snapSettings)) {
      const tSeg0 = performance.now();
      if (!this.segmenter) {
        this.segmenter = new BackgroundSegmenter({
          backend: this.segmenterBackend,
          localModelUrl: this.localModelUrl,
          localWasmDirUrl: this.localWasmDirUrl,
        });
      }
      const maskSourceAgeBeforeMs =
        this.cachedAiMaskSourceCaptureMs > 0 ? Math.max(0, frameCaptureMs - this.cachedAiMaskSourceCaptureMs) : Number.POSITIVE_INFINITY;
      const scheduledCadenceHit =
        !this.cachedAiMask ||
        this.cachedAiMaskW !== profile.maskWidth ||
        this.cachedAiMaskH !== profile.maskHeight ||
        this.frameCounter % profile.frameSkip === 0;
      // V87-02 (v0.8.10): Evaluate calibrated motion even on cadence frames so a 2-frame
      // motion cooldown protects deceleration/turning-point frames from stale-mask leaks!
      const frameMotionScore =
        this.lastSegmentedRgba && this.lastSegmentedRgba.length === rgba.length
          ? computeFrameMotionScore(
            rgba,
            this.lastSegmentedRgba,
            width,
            height,
            this.cachedAiMask
              ? { mask: this.cachedAiMask, width: this.cachedAiMaskW, height: this.cachedAiMaskH }
              : null
          )
        : 1;
      const hasDetectedMotion = frameMotionScore > MOTION_REINFER_THRESHOLD;
      if (hasDetectedMotion) {
        this.motionCooldownFrames = 2;
      } else if (this.motionCooldownFrames > 0) {
        this.motionCooldownFrames -= 1;
      }
      const motionTriggered =
        !scheduledCadenceHit &&
        (maskSourceAgeBeforeMs > MAX_STALE_MASK_SOURCE_AGE_MS ||
          hasDetectedMotion ||
          this.motionCooldownFrames > 0);
      const shouldRunInference = scheduledCadenceHit || motionTriggered;

      if (shouldRunInference) {
        const maskSourceDeltaMs =
          this.cachedAiMaskSourceCaptureMs > 0
            ? Math.max(1, frameCaptureMs - this.cachedAiMaskSourceCaptureMs)
            : Math.round(1000 / profile.targetFps);
        const small = downsampleRgbaAreaAverage(rgba, width, height, profile.maskWidth, profile.maskHeight);
        const sharedCacheContext =
          !this.segmenterBackend && this.lastSourceTrackId
            ? {
                sourceTrackId: this.lastSourceTrackId,
                cameraSourceEpoch: this.subjectSelectionIntent?.cameraSourceEpoch ?? 0,
              }
            : null;
        let hitShared = false;
        let cacheReason: string | null = null;
        const mask = await this.withTimeout(
          this.segmenter.segmentFrame(small, profile.maskWidth, profile.maskHeight, {
            temporalAlpha: profile.temporalAlpha,
            frameDeltaMs: maskSourceDeltaMs,
            sharedCacheContext,
            onSharedCacheHit: (hit, reason) => {
              hitShared = hit;
              cacheReason = reason ?? null;
            },
          }),
          FRAME_TIMEOUT_MS
        );
        if (!this.disposed && this.runEpoch === activeEpoch) {
          this.lastSharedInferenceHit = hitShared;
          this.lastSharedCacheReason = cacheReason;
          if (hitShared) {
            this.sharedInferenceHits += 1;
          }
        }
        if (isSuperseded()) {
          return rgba;
        }
        this.cachedAiMask = mask;
        this.cachedAiMaskW = profile.maskWidth;
        this.cachedAiMaskH = profile.maskHeight;
        this.cachedAiMaskSourceCaptureMs = frameCaptureMs;
        this.cachedAiMaskAtMs = performance.now();
        this.lastSegmentedRgba = new Uint8ClampedArray(rgba);

        this.inferenceCountInWindow += 1;
        if (this.inferenceWindowStartMs === 0) {
          this.inferenceWindowStartMs = this.cachedAiMaskAtMs;
        } else {
          const elapsedInfer = this.cachedAiMaskAtMs - this.inferenceWindowStartMs;
          if (elapsedInfer >= 1000) {
            this.inferencesPerSec = Math.round((this.inferenceCountInWindow * 1000) / elapsedInfer);
            this.inferenceCountInWindow = 0;
            this.inferenceWindowStartMs = this.cachedAiMaskAtMs;
          }
        }
      }
      aiMask = this.cachedAiMask;
      aiMaskW = this.cachedAiMaskW;
      aiMaskH = this.cachedAiMaskH;
      personInferMs = performance.now() - tSeg0;
    }

    // 2. Shared FaceTracker detection on UN-CROPPED raw frame (with GPU->CPU runtime fallback!)
    if (needsFaceTracker(snapSettings) && this.faceTracker?.isInitialized) {
      const tFace0 = performance.now();
      try {
        const faceAgeBeforeMs =
          this.cachedFacesSourceCaptureMs > 0
            ? Math.max(0, frameCaptureMs - this.cachedFacesSourceCaptureMs)
            : Number.POSITIVE_INFINITY;
        if (
          this.frameCounter % profile.beautyInterval === 0 ||
          this.cachedFacesAtMs === 0 ||
          faceAgeBeforeMs > MAX_STALE_FACE_SOURCE_AGE_MS
        ) {
          this.cachedFaces = this.faceTracker.detectFaces(rgba, width, height);
          this.cachedFacesSourceCaptureMs = frameCaptureMs;
          this.cachedFacesAtMs = performance.now();
          this.faceTrackerUnavailableReason = null;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.cachedFaces = [];
        this.faceTrackerUnavailableReason = reason;
        this.callbacks.onOptionalStageDegraded?.({ stage: "face_tracker", reason });
        // Attempt one-time automatic CPU fallback if GPU delegate failed mid-stream!
        const canCreateCpuFallback = !this.faceTrackerBackend || Boolean(this.faceTrackerBackendFactory);
        if (!this.faceCpuFallbackAttempted && this.faceTracker.currentDelegate === "GPU" && canCreateCpuFallback) {
          this.faceCpuFallbackAttempted = true;
          this.facePreferCpu = true;
          this.faceTracker.dispose();
          const cpuTracker = new FaceTracker({
            backend: this.faceTrackerBackendFactory?.(),
            modelAssetPath: this.localFaceModelUrl,
            wasmDirUrl: this.localWasmDirUrl,
          });
          this.faceTracker = cpuTracker;
          void cpuTracker
            .ensureInitialized(this.initAbortController?.signal, { preferCpu: true })
            .then(() => {
              if (!this.disposed && this.faceTracker === cpuTracker) {
                this.faceTrackerUnavailableReason = null;
              }
            })
            .catch((cpuErr) => {
              if (!this.disposed && this.faceTracker === cpuTracker) {
                const cpuReason = cpuErr instanceof Error ? cpuErr.message : String(cpuErr);
                this.faceTrackerUnavailableReason = cpuReason;
                this.callbacks.onOptionalStageDegraded?.({ stage: "face_tracker", reason: cpuReason });
              }
            });
        }
      }
      faceInferMs = performance.now() - tFace0;
    }

    // 2b. v0.9.0 Primary Subject Isolation & Tracking (P01..P20)
    let effectiveAiMask: Uint8ClampedArray | null = aiMask;
    let primarySubjectMask: Uint8ClampedArray | null = null;
    let primaryFaceIndices: number[] | null = null;
    const nowWallMs = Date.now();
    const wantsPrimaryMask = needsPrimaryMask(snapSettings);
    const wantsPrimarySelection = needsPrimarySelection(snapSettings);

    let effectiveFaces: TrackedFaceRegion[];

    if (isSuperseded()) {
      return rgba;
    }

    if (wantsPrimaryMask && aiMask && aiMaskW > 0 && aiMaskH > 0) {
      try {
        const subjRes = this.primarySubjectTracker.processFrame({
          semanticMask: aiMask,
          maskWidth: aiMaskW,
          maskHeight: aiMaskH,
          rgba,
          rgbaWidth: width,
          rgbaHeight: height,
          faces: this.cachedFaces,
          nowMs: nowWallMs,
        });
        primarySubjectMask = subjRes.primaryMask;
        effectiveAiMask = subjRes.primaryMask;
        primaryFaceIndices = subjRes.primaryFaceIndices;
        if (!this.disposed && this.runEpoch === activeEpoch) {
          this.lastPrimarySubjectStatus = subjRes.status;
          this.lastObservedSubjectCount = subjRes.observedSubjectCount;
          this.lastSignificantObservedSubjectCount =
            subjRes.significantObservedSubjectCount ?? subjRes.observedSubjectCount;
          this.lastRetainedSubjectCount = subjRes.retainedSubjectCount;
          this.lastPrimarySubjectMs = subjRes.processingMs;
          this.lastPrimaryMaskCoverage = subjRes.primaryMaskCoverage;
          this.lastPrimarySubjectErrorCode = null;
          this.lastPrimarySubjectAnchor = subjRes.anchorGeometry;
          this.lastPrimarySubjectColorHist = subjRes.colorHist;
          this.lastMaskOverlapRatio = subjRes.maskOverlapRatio ?? null;
        }
      } catch (err) {
        if (!this.disposed && this.runEpoch === activeEpoch) {
          this.lastPrimarySubjectStatus = "unsupported";
          this.lastObservedSubjectCount = null;
          this.lastSignificantObservedSubjectCount = null;
          this.lastRetainedSubjectCount = 0;
          this.lastPrimaryMaskCoverage = 0;
          this.lastPrimarySubjectErrorCode = "PRIMARY_SUBJECT_FAILED";
        }
        throw err;
      }
      effectiveFaces = selectPrimaryFaces({
        faces: this.cachedFaces,
        recognizeOtherPeople: snapSettings.recognizeOtherPeople,
        primaryFaceIndices,
        primaryStatus: this.lastPrimarySubjectStatus,
        preferredAnchor:
          this.lastPrimarySubjectAnchor ?? this.subjectSelectionIntent?.anchorGeometry ?? null,
      });
    } else if (wantsPrimarySelection && !wantsPrimaryMask) {
      // M092-04 (v0.9.3): Face-only primary selection for background-OFF Appearance / Auto-Framing
      const faceRes = this.primarySubjectTracker.processFaceOnlyFrame({
        faces: this.cachedFaces,
        nowMs: nowWallMs,
      });
      effectiveFaces = faceRes.selectedFaces;
      if (!this.disposed && this.runEpoch === activeEpoch) {
        this.lastPrimarySubjectStatus = faceRes.status;
        this.lastObservedSubjectCount = faceRes.observedFaceCount > 0 ? faceRes.observedFaceCount : null;
        this.lastSignificantObservedSubjectCount = this.lastObservedSubjectCount;
        this.lastRetainedSubjectCount = faceRes.retainedFaceCount;
        this.lastPrimarySubjectMs = faceRes.processingMs;
        this.lastPrimaryMaskCoverage = null;
        this.lastPrimarySubjectErrorCode = null;
        this.lastPrimarySubjectAnchor = faceRes.anchorGeometry;
        this.lastPrimarySubjectColorHist = null;
      }
    } else {
      if (!this.disposed && this.runEpoch === activeEpoch) {
        this.lastPrimarySubjectStatus = "off";
        this.lastObservedSubjectCount = null;
        this.lastSignificantObservedSubjectCount = null;
        this.lastRetainedSubjectCount = null;
        this.lastPrimarySubjectMs = null;
        this.lastPrimaryMaskCoverage = null;
        this.lastPrimarySubjectErrorCode = null;
        this.lastPrimarySubjectAnchor = null;
        this.lastPrimarySubjectColorHist = null;
      }
      effectiveFaces = [...this.cachedFaces];
    }

    // 3. Auto-framing smooth face-tracking crop (computed on un-cropped raw frame!)
    let crop: CropRectNormalized = FULL_FRAME_CROP;
    if (needsAutoFraming(snapSettings)) {
      try {
        crop = this.autoFramer.update({
          faces: effectiveFaces,
          settings: snapSettings.autoFraming,
          nowMs: nowWallMs,
        });
      } catch (err) {
        crop = FULL_FRAME_CROP;
        this.autoFramer.reset();
        this.callbacks.onOptionalStageDegraded?.({
          stage: "auto_framing",
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.activeCrop = { ...crop };

    // 4. Build bystander hard-exclusion map (`semantic >= 110 && primary === 0`) so edge refinement
    //    NEVER interpolates hair/hand alpha across an excluded bystander's boundary (v0.10.0 Pillar 2)!
    let hardExclusionMask: Uint8ClampedArray | null = null;
    let semFgPx: number | null = null;
    let priFgPx: number | null = null;
    let priFgGe110Px: number | null = null;
    let exclPx: number | null = null;
    if (wantsPrimaryMask && aiMask && primarySubjectMask && aiMask.length === primarySubjectMask.length) {
      let hasExcluded = false;
      let sCnt = 0;
      let pCnt = 0;
      let p110Cnt = 0;
      let eCnt = 0;
      const excl = new Uint8ClampedArray(aiMask.length);
      for (let i = 0; i < aiMask.length; i += 1) {
        const isSemFg = aiMask[i] >= 110;
        if (isSemFg) sCnt += 1;
        if (primarySubjectMask[i] > 0) pCnt += 1;
        if (primarySubjectMask[i] >= 110) p110Cnt += 1;
        if (isSemFg && primarySubjectMask[i] === 0) {
          excl[i] = 255;
          hasExcluded = true;
          eCnt += 1;
        }
      }
      semFgPx = sCnt;
      priFgPx = pCnt;
      priFgGe110Px = p110Cnt;
      exclPx = eCnt;
      if (hasExcluded) {
        hardExclusionMask = excl;
      }
    } else if (aiMask) {
      let sCnt = 0;
      for (let i = 0; i < aiMask.length; i += 1) {
        if (aiMask[i] >= 110) sCnt += 1;
      }
      semFgPx = sCnt;
      priFgPx = sCnt;
      priFgGe110Px = sCnt;
      exclPx = 0;
    }
    if (!this.disposed && this.runEpoch === activeEpoch) {
      this.lastSemanticForegroundPx = semFgPx;
      this.lastPrimaryForegroundPx = priFgPx;
      this.lastPrimaryForegroundGe110Px = priFgGe110Px;
      this.lastHardExclusionPx = exclPx;
    }

    // 4b. v0.10.0 (Pillar 3): Try WebGL2 GPU compositor for full-resolution AI blur/virtual_background
    //     when compare canvases aren't attached and no CPU-only auxiliary filters/postProcessors need RGBA output.
    const tc0 = performance.now();
    const compositeMetrics: {
      chromaKeyMatchedRatio?: number;
      edgeRefineMs?: number;
      appearanceMs?: number;
      lowLightMs?: number;
      cropMs?: number;
      appearanceExecuted?: boolean;
      appearanceBranch?: AppearanceRunMetrics["branch"];
      appearanceRoi?: { width: number; height: number } | null;
    } = {};

    const compareAttachedNow = Boolean(this.compareBeforeCanvas && this.compareAfterCanvas);
    const gpuBlurScale = Math.max(0.25, Math.min(0.5, profile.outputScale * 0.5));
    let gpuSkipReason: string | null = null;
    if (expectedRequest === undefined) gpuSkipReason = "direct_process_frame_call";
    else if (compareAttachedNow) gpuSkipReason = "compare_mode_active";
    else if (this.postProcessors.length > 0) gpuSkipReason = "post_processors_attached";
    else if (snapSettings.detectionMode !== "ai") gpuSkipReason = "non_ai_detection_mode";
    else if (snapSettings.effect !== "virtual_background" && snapSettings.effect !== "blur") gpuSkipReason = "effect_not_bg_or_blur";
    else if (!effectiveAiMask || aiMaskW <= 0 || aiMaskH <= 0) gpuSkipReason = "mask_unavailable";
    else if (snapSettings.effect === "virtual_background" && !snapBgRgba) gpuSkipReason = "bg_rgba_unavailable";

    const canUseGpuFastPath = gpuSkipReason === null;
    this.lastGpuSkipReason = gpuSkipReason;

    let out: Uint8ClampedArray;
    this.lastGpuRenderedFrame = false;
    if (canUseGpuFastPath && effectiveAiMask) {
      if (!this.webglCompositor) {
        this.webglCompositor = new WebGL2VideoCompositor();
      }
      // M106-02 (v0.10.7): Enable WebGL2 GPU compositing EVEN WITH Appearance (美肌) or LowLight ON!
      // Only run ROI-scoped CPU Appearance/LowLight BEFORE GPU upload when WebGL2 is actually available.
      const gpuReady = this.webglCompositor.ensureInitialized();
      if (gpuReady) {
        let gpuFgRgba: Uint8ClampedArray = rgba;
        const runAppearanceOnGpuFg = Boolean(
          needsAppearanceEnhancement(snapSettings) && effectiveFaces.length > 0
        );
        const tAppGpu0 = performance.now();
        const gpuAppMetrics: AppearanceRunMetrics = { branch: "none", roiWidth: 0, roiHeight: 0 };
        if (runAppearanceOnGpuFg) {
          // M1016-03 (P3): Only mutate a single-copy buffer in-place for single-face frames;
          // multi-face scenes read unmodified `rgba` so overlapping face ROIs match CPU 100%!
          const useSingleFaceInPlace = effectiveFaces.length <= 1;
          gpuFgRgba = applyAppearanceEnhancementRgba({
            rgba: useSingleFaceInPlace ? new Uint8ClampedArray(rgba) : rgba,
            width,
            height,
            strength: snapSettings.appearance.strength,
            faces: effectiveFaces,
            inPlace: useSingleFaceInPlace,
            metricsOut: gpuAppMetrics,
          });
        }
        compositeMetrics.appearanceExecuted = runAppearanceOnGpuFg;
        compositeMetrics.appearanceMs = Math.round((performance.now() - tAppGpu0) * 10) / 10;
        compositeMetrics.appearanceBranch = gpuAppMetrics.branch;
        compositeMetrics.appearanceRoi =
          gpuAppMetrics.roiWidth > 0 && gpuAppMetrics.roiHeight > 0
            ? { width: gpuAppMetrics.roiWidth, height: gpuAppMetrics.roiHeight }
            : null;

        const tLowGpu0 = performance.now();
        if (needsLowLightEnhancement(snapSettings)) {
          const upsampledAux = new Uint8ClampedArray(width * height);
          const sx = aiMaskW / width;
          const sy = aiMaskH / height;
          for (let y = 0; y < height; y += 1) {
            const my = Math.min(aiMaskH - 1, Math.floor((y + 0.5) * sy));
            const mRow = my * aiMaskW;
            const dRow = y * width;
            for (let x = 0; x < width; x += 1) {
              upsampledAux[dRow + x] = effectiveAiMask[mRow + Math.min(aiMaskW - 1, Math.floor((x + 0.5) * sx))];
            }
          }
          gpuFgRgba = this.lowLightEnhancer.enhanceFrameRgba({
            rgba: gpuFgRgba === rgba ? new Uint8ClampedArray(rgba) : gpuFgRgba,
            width,
            height,
            settings: snapSettings.lowLight,
            foregroundMask: upsampledAux,
          });
        }
        compositeMetrics.lowLightMs = Math.round((performance.now() - tLowGpu0) * 10) / 10;

        const gpuBlurW = Math.max(16, Math.floor(width * gpuBlurScale));
        const gpuOk = this.webglCompositor.renderFrame({
          fgRgba: gpuFgRgba,
          width,
          height,
          maskRgba: effectiveAiMask,
          maskWidth: aiMaskW,
          maskHeight: aiMaskH,
          hardExclusionMask,
          effect: snapSettings.effect === "virtual_background" ? "virtual_background" : "blur",
          backgroundRgba: snapBgRgba,
          backgroundWidth: width,
          backgroundHeight: height,
          blurRadius: blurRadiusForIntensity(snapSettings.blurIntensity, gpuBlurW),
          blurScale: gpuBlurScale,
          edgeRefineRadius: profile.edgeRefineRadius,
          crop,
          decontaminate: snapSettings.effect === "virtual_background",
        });
        if (gpuOk) {
          this.lastGpuRenderedFrame = true;
          this.activeCompositorBackend = "webgl2";
          this.lastGpuFallbackReason = null;
          out = gpuFgRgba;
        } else {
          this.activeCompositorBackend = "canvas2d";
          this.lastGpuFallbackReason = this.webglCompositor.lastUnavailableReason ?? "webgl2_render_failed";
          out = compositeVideoFrameRgba({
            foregroundRgba: rgba,
            width,
            height,
            settings: snapSettings,
            aiMask: effectiveAiMask,
            aiMaskWidth: aiMaskW,
            aiMaskHeight: aiMaskH,
            primarySubjectMask,
            primarySubjectMaskWidth: aiMaskW,
            primarySubjectMaskHeight: aiMaskH,
            hardExclusionMask,
            backgroundRgba: snapBgRgba,
            faces: effectiveFaces,
            lowLightEnhancer: needsLowLightEnhancement(snapSettings) ? this.lowLightEnhancer : null,
            crop,
            edgeRefineRadius: profile.edgeRefineRadius,
            blurScale: gpuBlurScale,
            applyAppearanceThisFrame:
              needsAppearanceEnhancement(snapSettings) && effectiveFaces.length > 0,
            postProcessors: this.postProcessors,
            metricsOut: compositeMetrics,
          });
        }
      } else {
        this.activeCompositorBackend = "canvas2d";
        this.lastGpuFallbackReason = this.webglCompositor.lastUnavailableReason ?? "webgl2_unavailable";
        out = compositeVideoFrameRgba({
          foregroundRgba: rgba,
          width,
          height,
          settings: snapSettings,
          aiMask: effectiveAiMask,
          aiMaskWidth: aiMaskW,
          aiMaskHeight: aiMaskH,
          primarySubjectMask,
          primarySubjectMaskWidth: aiMaskW,
          primarySubjectMaskHeight: aiMaskH,
          hardExclusionMask,
          backgroundRgba: snapBgRgba,
          faces: effectiveFaces,
          lowLightEnhancer: needsLowLightEnhancement(snapSettings) ? this.lowLightEnhancer : null,
          crop,
          edgeRefineRadius: profile.edgeRefineRadius,
          blurScale: gpuBlurScale,
          applyAppearanceThisFrame:
            needsAppearanceEnhancement(snapSettings) && effectiveFaces.length > 0,
          postProcessors: this.postProcessors,
          metricsOut: compositeMetrics,
        });
      }
    } else {
      this.activeCompositorBackend = "canvas2d";
      this.lastGpuFallbackReason = null;
      out = compositeVideoFrameRgba({
        foregroundRgba: rgba,
        width,
        height,
        settings: snapSettings,
        aiMask: effectiveAiMask,
        aiMaskWidth: aiMaskW,
        aiMaskHeight: aiMaskH,
        primarySubjectMask,
        primarySubjectMaskWidth: aiMaskW,
        primarySubjectMaskHeight: aiMaskH,
        hardExclusionMask,
        backgroundRgba: snapBgRgba,
        faces: effectiveFaces,
        lowLightEnhancer: needsLowLightEnhancement(snapSettings) ? this.lowLightEnhancer : null,
        crop,
        edgeRefineRadius: profile.edgeRefineRadius,
        blurScale: gpuBlurScale,
        applyAppearanceThisFrame:
          needsAppearanceEnhancement(snapSettings) && effectiveFaces.length > 0,
        postProcessors: this.postProcessors,
        metricsOut: compositeMetrics,
      });
    }
    const compMs = performance.now() - tc0;
    if (!this.disposed && this.runEpoch === activeEpoch) {
      this.frameCounter += 1;
      this.lastProcessingW = width;
      this.lastProcessingH = height;
      this.lastAppearanceExecutedThisFrame = Boolean(compositeMetrics.appearanceExecuted);
      this.lastAppearanceBranch = compositeMetrics.appearanceBranch ?? "none";
      this.lastAppearanceRoi = compositeMetrics.appearanceRoi ?? null;
      if (compositeMetrics.appearanceExecuted && !this.faceTrackerUnavailableReason) {
        this.appearanceAppliedFrames += 1;
      }
      this.lastChromaKeyMatchedRatio =
        isSolidBackdropChromaActive(snapSettings) && compositeMetrics.chromaKeyMatchedRatio !== undefined
          ? compositeMetrics.chromaKeyMatchedRatio
          : undefined;
      this.lastDeferredInferMs = personInferMs + faceInferMs;
      this.lastDeferredCompMs = compMs;
      this.perf.recordStageTimings({
        personInferMs: Math.round(personInferMs * 10) / 10,
        faceInferMs: Math.round(faceInferMs * 10) / 10,
        primarySubjectMs: Math.round((this.lastPrimarySubjectMs ?? 0) * 10) / 10,
        edgeRefineMs: compositeMetrics.edgeRefineMs ?? 0,
        appearanceMs: compositeMetrics.appearanceMs ?? 0,
        lowLightMs: compositeMetrics.lowLightMs ?? 0,
        cropMs: compositeMetrics.cropMs ?? 0,
        compositeMs: Math.round(compMs * 10) / 10,
      });
      if (!expectedRequest?.deferFrameTiming) {
        this.lastCaptureToPublishMs = Math.max(0, Math.round((performance.now() - frameCaptureMs) * 10) / 10);
        this.perf.recordFrameTiming(
          this.lastDeferredInferMs,
          this.lastDeferredCompMs,
          Date.now(),
          this.lastCaptureMs + (this.lastPrimarySubjectMs ?? 0)
        );
      }
    }
    return out;
  }

  public updatePendingSettingsWhilePaused(
    nextSettings: VideoEffectsSettings,
    customBackgrounds?: ReadonlyArray<CustomBackgroundItem>
  ): void {
    if (this.disposed) return;
    const normalized = normalizeVideoEffectsSettings(nextSettings);
    this.settings = normalized;
    this.perf.setQualityMode(normalized.quality);
    if (customBackgrounds) {
      this.customBackgrounds = customBackgrounds;
    }
    if (!needsPersonSegmenter(normalized) && this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
      this.cachedAiMask = null;
    }
    if (!needsFaceTracker(normalized) && this.faceTracker) {
      this.faceTracker.dispose();
      this.faceTracker = null;
      this.cachedFaces = [];
    }
  }

  public pauseForCameraOff(label?: string): MediaStream | null {
    if (this.disposed) return null;
    const myPauseEpoch = ++this.runEpoch;
    this.initAbortController?.abort();
    this.initAbortController = null;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.clearPauseKeepalive();
    this.cachedAiMask = null;
    this.cachedFaces = [];
    this.lastRawRgba = null;
    this.completedComparePair = null;
      this.lastPaintedComparePair = null;
    this.firstValidFrameDeadlineMs = 0;

    if (!this.outputStream || !this.outputVideoTrack || this.outputVideoTrack.readyState !== "live") {
      this.pausedForCameraOff = false;
      this.setPhase("idle");
      return null;
    }

    this.pausedForCameraOff = true;
    this.setPhase("paused");

    const displayLabel = label ?? this.privacyPausedLabel;
    const paintSafe = () => {
      if (
        this.disposed ||
        this.runEpoch !== myPauseEpoch ||
        !this.pausedForCameraOff ||
        this.phase !== "paused" ||
        !this.outCtx ||
        !this.outCanvas
      ) {
        return;
      }
      try {
        renderPrivacySafeCanvasFrame(
          this.outCtx,
          this.outCanvas.width,
          this.outCanvas.height,
          displayLabel
        );
        this.requestCapturedFrame();
      } catch {
        // ignore
      }
    };
    paintSafe();
    this.pauseKeepaliveTimer = setInterval(paintSafe, 1_000);
    return this.outputStream;
  }

  private clearPauseKeepalive(): void {
    if (this.pauseKeepaliveTimer) {
      clearInterval(this.pauseKeepaliveTimer);
      this.pauseKeepaliveTimer = null;
    }
  }

  public stop(): void {
    this.runEpoch += 1;
    this.stopProcessingResources();
    this.lastFailure = null;
    this.setPhase("idle");
    this.notifyFrameCompletedWaiters();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runEpoch += 1;
    this.stopProcessingResources();
    this.notifyFrameCompletedWaiters();
    this.bgCache.clear();
    for (const proc of this.postProcessors) proc.dispose?.();
    this.postProcessors.length = 0;
  }

  private resolveBackgroundUrl(backgroundId: string | null): string | null {
    if (!backgroundId) return null;
    const builtin = findBuiltinBackground(backgroundId);
    if (builtin) return builtin.url;
    const custom = this.customBackgrounds.find((b) => b.id === backgroundId);
    return custom ? custom.dataUrl : null;
  }

  private ensureCanvasesAndOutputStream(
    width: number,
    height: number,
    rawStream: MediaStream
  ): boolean {
    if (typeof document === "undefined") return false;
    try {
      if (!this.readCanvas) this.readCanvas = document.createElement("canvas");
      if (this.readCanvas.width !== width || this.readCanvas.height !== height) {
        this.readCanvas.width = width;
        this.readCanvas.height = height;
      }
      if (!this.readCtx) this.readCtx = this.readCanvas.getContext("2d", { willReadFrequently: true });

      if (!this.outCanvas) this.outCanvas = document.createElement("canvas");
      if (this.outCanvas.width !== width || this.outCanvas.height !== height) {
        this.outCanvas.width = width;
        this.outCanvas.height = height;
      }
      if (!this.outCtx) this.outCtx = this.outCanvas.getContext("2d");
      if (!this.readCtx || !this.outCtx) return false;

      if (!this.outputStream || !this.outputVideoTrack || this.outputVideoTrack.readyState !== "live") {
        const captureFn = (
          this.outCanvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }
        ).captureStream;
        if (typeof captureFn !== "function") return false;
        const captured = captureFn.call(this.outCanvas, this.perf.profile.targetFps);
        const vTrack = captured.getVideoTracks()[0];
        if (!vTrack) return false;
        this.outputVideoTrack = vTrack;
        this.outputStream = new MediaStream([vTrack, ...this.getDesiredAudioTracks(rawStream)]);
      } else {
        this.syncAudioTracksFrom(rawStream);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async attachSourceVideo(
    rawStream: MediaStream,
    signal?: AbortSignal,
    timeoutMs = this.firstFrameTimeoutMs
  ): Promise<void> {
    if (typeof document === "undefined") return;
    if (signal?.aborted) {
      const abortErr = new Error("Source video attach aborted.");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (!this.sourceVideoEl) {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.setAttribute("aria-hidden", "true");
      v.style.cssText =
        "position:fixed;width:1px;height:1px;opacity:0.001;pointer-events:none;left:0;top:0;z-index:-1;";
      if (document.body) {
        document.body.appendChild(v);
      }
      this.sourceVideoEl = v;
    } else if (!this.sourceVideoEl.isConnected && document.body) {
      document.body.appendChild(this.sourceVideoEl);
    }
    if (this.sourceVideoEl.srcObject !== rawStream) {
      this.sourceVideoEl.srcObject = rawStream;
    }
    const playPromise = Promise.resolve(this.sourceVideoEl.play());
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error("Source video playback aborted.");
        err.name = "AbortError";
        reject(err);
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error(`Camera source video play() timed out after ${timeoutMs}ms.`);
        err.name = "TimeoutError";
        reject(err);
      }, timeoutMs);
      playPromise.then(
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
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

  private scheduleNextFrame(epoch: number, delayMs?: number): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.disposed || this.loopSuspended || this.runEpoch !== epoch || this.phase !== "active") return;
    const wait = delayMs ?? Math.max(16, Math.round(1000 / this.perf.profile.targetFps));
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tickFrame(epoch);
    }, wait);
  }

  private async tickFrame(epoch: number): Promise<void> {
    if (this.disposed || this.runEpoch !== epoch || this.phase !== "active") return;
    if (this.processingInFlight) {
      this.perf.recordDroppedFrame();
      this.scheduleNextFrame(epoch, 8);
      return;
    }

    const videoEl = this.sourceVideoEl;
    const readCtx = this.readCtx;
    const outCtx = this.outCtx;
    const outCanvas = this.outCanvas;
    if (!videoEl || !readCtx || !outCtx || !outCanvas) {
      this.enterFailedClosed("GPU_CONTEXT_LOST", "Canvas 2D rendering context was lost.");
      return;
    }

    const liveTrack = this.rawStream
      ?.getVideoTracks()
      .find((t) => t.readyState === "live" && t.enabled);
    if (!liveTrack) {
      renderPrivacySafeCanvasFrame(outCtx, outCanvas.width, outCanvas.height, this.privacyPausedLabel);
      this.requestCapturedFrame();
      // C825-01 (v0.8.26): Enforce firstValidFrameDeadlineMs even if the camera track ended/disappeared before first frame!
      if (
        this.frameCounter === 0 &&
        this.firstValidFrameDeadlineMs > 0 &&
        Date.now() >= this.firstValidFrameDeadlineMs
      ) {
        this.enterFailedClosed(
          "FIRST_FRAME_TIMEOUT",
          `Camera video track was unavailable before delivering a first frame within ${this.firstFrameTimeoutMs}ms.`
        );
        return;
      }
      this.scheduleNextFrame(epoch, 120);
      return;
    }

    // C825-02 (v0.8.26): Detect in-place video track replacement on the same MediaStream!
    if (liveTrack.id !== this.lastSourceTrackId) {
      this.lastSourceTrackId = liveTrack.id;
      this.segmenter?.resetHistory();
      this.cachedAiMask = null;
      this.cachedAiMaskSourceCaptureMs = 0;
      this.lastSegmentedRgba = null;
      this.motionCooldownFrames = 0;
      this.cachedFaces = [];
      this.cachedFacesSourceCaptureMs = 0;
      this.completedComparePair = null;
      this.lastPaintedComparePair = null;
      this.lowLightEnhancer.reset();
      this.autoFramer.reset();
      this.activeCrop = { ...FULL_FRAME_CROP };
    }

    if (videoEl.readyState < 2 || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) {
      renderPrivacySafeCanvasFrame(outCtx, outCanvas.width, outCanvas.height, this.privacyPausedLabel);
      this.requestCapturedFrame();
      if (
        this.frameCounter === 0 &&
        this.firstValidFrameDeadlineMs > 0 &&
        Date.now() >= this.firstValidFrameDeadlineMs
      ) {
        this.enterFailedClosed(
          "FIRST_FRAME_TIMEOUT",
          `Camera did not deliver a valid video frame within ${this.firstFrameTimeoutMs}ms.`
        );
        return;
      }
      this.scheduleNextFrame(epoch, 50);
      return;
    }

    this.firstValidFrameDeadlineMs = 0;
    this.processingInFlight = true;
    const tickStartMs = performance.now();
    const capturedRequestId = this.currentRequestId;
    const capturedSettingsKey = this.currentSettingsKey;
    const capturedSettings = this.settings;
    const capturedSourceTrackId = this.lastSourceTrackId;
    const capturedSelectionRevision = this.currentSelectionRevision;
    const capturedHandoffNonce = this.currentHandoffNonce;
    try {
      const w = outCanvas.width;
      const h = outCanvas.height;
      // M106-02 (v0.10.7): NEVER implicitly downscale foreground camera RGB in `auto` or `high_quality`!
      // Full 1280x720 (production) and 640x360 (preview) person RGB detail is preserved at all auto tiers;
      // explicit user-selected `quality === "performance"` may still use `profile.outputScale` (<1.0).
      const outScale =
        capturedSettings.quality === "performance" && w > 320
          ? this.perf.profile.outputScale
          : 1;
      this.lastForegroundRgbScale = outScale;
      const procW = outScale < 1 ? Math.max(160, Math.round((w * outScale) / 2) * 2) : w;
      const procH = outScale < 1 ? Math.max(90, Math.round((h * outScale) / 2) * 2) : h;
      if (this.readCanvas && (this.readCanvas.width !== procW || this.readCanvas.height !== procH)) {
        this.readCanvas.width = procW;
        this.readCanvas.height = procH;
      }
      let scaledBgOverride: Uint8ClampedArray | undefined = undefined;
      if (
        capturedSettings.effect === "virtual_background" &&
        this.activeBgRgba &&
        (procW !== this.activeBgRgba.width || procH !== this.activeBgRgba.height)
      ) {
        if (
          this.scaledBgCache &&
          this.scaledBgCache.srcRef === this.activeBgRgba.rgba &&
          this.scaledBgCache.width === procW &&
          this.scaledBgCache.height === procH
        ) {
          scaledBgOverride = this.scaledBgCache.rgba;
        } else {
          const resizedBg = downsampleRgbaAreaAverage(
            this.activeBgRgba.rgba,
            this.activeBgRgba.width,
            this.activeBgRgba.height,
            procW,
            procH
          );
          this.scaledBgCache = {
            srcRef: this.activeBgRgba.rgba,
            width: procW,
            height: procH,
            rgba: resizedBg,
          };
          scaledBgOverride = resizedBg;
        }
      }

      const tCap0 = performance.now();
      readCtx.drawImage(videoEl, 0, 0, procW, procH);
      const frame = readCtx.getImageData(0, 0, procW, procH);
      const rawSnapshot = new Uint8ClampedArray(frame.data);
      this.lastCaptureMs = Math.round((performance.now() - tCap0) * 10) / 10;
      this.perf.recordStageTimings({ captureMs: this.lastCaptureMs });
      const composited = await this.processSingleRgbaFrame(
        frame.data,
        procW,
        procH,
        scaledBgOverride,
        epoch,
        capturedSettings,
        {
          requestId: capturedRequestId,
          settingsKey: capturedSettingsKey,
          selectionRevision: capturedSelectionRevision,
          handoffNonce: capturedHandoffNonce,
          sourceTrackId: capturedSourceTrackId,
          captureStartPerfMs: tCap0,
          deferFrameTiming: true,
        }
      );
      if (
        this.disposed ||
        this.runEpoch !== epoch ||
        this.phase !== "active" ||
        this.currentRequestId !== capturedRequestId ||
        this.currentSettingsKey !== capturedSettingsKey ||
        this.lastSourceTrackId !== capturedSourceTrackId ||
        this.currentSelectionRevision !== capturedSelectionRevision ||
        this.currentHandoffNonce !== capturedHandoffNonce
      ) {
        if (!this.disposed && this.runEpoch === epoch && this.phase === "active") {
          this.scheduleNextFrame(epoch, 0);
        }
        return;
      }
      // M1011-04 (P2): Measure final output write/blit + requestFrame AND skip unused 3.68 MB copy on GPU frames!
      const tOut0 = performance.now();
      let compositedSnapshot: Uint8ClampedArray | null = null;
      if (this.lastGpuRenderedFrame && this.webglCompositor?.outputCanvas) {
        // v0.10.0 (Pillar 3): Zero-readback GPU canvas blit directly onto output canvas!
        outCtx.drawImage(this.webglCompositor.outputCanvas, 0, 0, w, h);
      } else {
        const cpuSnapshot = new Uint8ClampedArray(composited);
        compositedSnapshot = cpuSnapshot;
        if (procW === w && procH === h) {
          const compositedImageData = new ImageData(cpuSnapshot, w, h);
          outCtx.putImageData(compositedImageData, 0, 0);
        } else {
          let drewFullOutput = false;
          if (!this.procCanvas && typeof document !== "undefined") {
            this.procCanvas = document.createElement("canvas");
          }
          if (this.procCanvas) {
            if (this.procCanvas.width !== procW || this.procCanvas.height !== procH) {
              this.procCanvas.width = procW;
              this.procCanvas.height = procH;
            }
            if (!this.procCtx) {
              this.procCtx = this.procCanvas.getContext("2d");
            }
            if (this.procCtx) {
              const compositedImageData = new ImageData(cpuSnapshot, procW, procH);
              this.procCtx.putImageData(compositedImageData, 0, 0);
              outCtx.drawImage(this.procCanvas, 0, 0, w, h);
              drewFullOutput = true;
            }
          }
          // M932-02 (P2): NEVER write an unscaled `procW x procH` ImageData onto a larger `w x h`
          // output canvas (which would leave 43.75%+ stale pixels on the right/bottom!). Upscale in
          // software so 100% of `w x h` output pixels are freshly updated even if `procCtx` is null.
          if (!drewFullOutput) {
            const upscaledOut = upscaleRgbaBilinear(cpuSnapshot, procW, procH, w, h);
            outCtx.putImageData(new ImageData(upscaledOut, w, h), 0, 0);
          }
        }
      }
      this.requestCapturedFrame();
      const tOutEnd = performance.now();
      const outputPublishMs = Math.max(0, tOutEnd - tOut0);
      this.lastCaptureToPublishMs = Math.max(0, Math.round((tOutEnd - tCap0) * 10) / 10);
      this.perf.recordStageTimings({ outputMs: Math.round(outputPublishMs * 10) / 10 });
      this.perf.recordFrameTiming(
        this.lastDeferredInferMs,
        this.lastDeferredCompMs,
        Date.now(),
        this.lastCaptureMs + (this.lastPrimarySubjectMs ?? 0) + outputPublishMs
      );

      // T24 (v0.8.24), P3 (v0.9.33) & v0.10.3: Publish atomic completed raw+processed pair ONLY
      // when CPU composited RGBA is available (never publish raw `rgba` as `compositedRgba` on GPU frames!).
      const currentHasResolvedTarget = Boolean(
        this.lastPrimarySubjectAnchor || this.subjectSelectionIntent?.anchorGeometry
      );
      if (this.lastGpuRenderedFrame || !compositedSnapshot) {
        this.completedComparePair = null;
      } else {
        this.completedComparePair = {
          rawRgba: rawSnapshot,
          compositedRgba: compositedSnapshot,
          width: procW,
          height: procH,
          outputWidth: w,
          outputHeight: h,
          requestId: capturedRequestId,
          settingsKey: capturedSettingsKey,
          frameId: this.frameCounter,
          sourceTrackId: capturedSourceTrackId,
          captureTimestampMs: tickStartMs,
          selectionRevision: capturedSelectionRevision,
          primarySubjectStatus: this.lastPrimarySubjectStatus,
          observedSubjectCount: this.lastObservedSubjectCount,
          retainedSubjectCount: this.lastRetainedSubjectCount,
          primaryMaskCoverage: this.lastPrimaryMaskCoverage,
          reselectionRequired: this.primarySubjectTracker.isReselectionRequired,
          hasResolvedTarget: currentHasResolvedTarget,
        };
      }
      const paintRes = this.paintLatestCompareAndEyedropperCanvases();

      const renderedAtMs = Date.now();
      if (this.firstRenderedFrameAtMs === 0) {
        this.firstRenderedFrameAtMs = renderedAtMs;
      }
      this.lastRenderedFrameAtMs = renderedAtMs;
      this.lastCompletedFrameMeta = {
        requestId: capturedRequestId,
        settingsKey: capturedSettingsKey,
        selectionRevision: capturedSelectionRevision,
        handoffNonce: capturedHandoffNonce,
        sourceTrackId: capturedSourceTrackId,
        frameId: this.frameCounter,
        subjectStatus: this.lastPrimarySubjectStatus,
        observedSubjectCount: this.lastObservedSubjectCount,
        significantObservedSubjectCount: this.lastSignificantObservedSubjectCount,
        renderedAtMs,
      };
      this.notifyFrameCompletedWaiters();
      if (this.lastPrimarySubjectStatus === "tracking" && this.lastTargetAcceptedFrameId === null) {
        this.lastTargetAcceptedFrameId = this.frameCounter;
        this.lastTargetAcceptedRunEpoch = epoch;
        this.lastTargetAcceptedResetGen = this.primarySubjectTracker.getDiagnosticsSummary().trackerResetGeneration;
      }
      this.callbacks.onFrameRendered?.({
        requestId: capturedRequestId,
        settingsKey: capturedSettingsKey,
        frameId: this.frameCounter,
        effect: capturedSettings.effect,
        detectionMode: capturedSettings.detectionMode,
        backgroundId: capturedSettings.backgroundId,
        sourceTrackId: capturedSourceTrackId,
        captureTimestampMs: tickStartMs,
        renderedAtMs,
        width: w,
        height: h,
        processingWidth: procW,
        processingHeight: procH,
        chromaKeyMatchedRatio: this.lastChromaKeyMatchedRatio,
        paintedToCompareCanvases: paintRes.paintedBothCompare,
        compareCanvasesAttached: paintRes.compareAttached,
        compareDrawError: paintRes.compareError,
        selectionRevision: capturedSelectionRevision,
        primarySubjectStatus: this.lastPrimarySubjectStatus,
        observedSubjectCount: this.lastObservedSubjectCount,
        retainedSubjectCount: this.lastRetainedSubjectCount,
        primaryMaskCoverage: this.lastPrimaryMaskCoverage,
        reselectionRequired: this.primarySubjectTracker.isReselectionRequired,
        hasResolvedTarget: Boolean(
          this.lastPrimarySubjectAnchor || this.subjectSelectionIntent?.anchorGeometry
        ),
      });
      if (paintRes.compareAttached && paintRes.compareError) {
        this.callbacks.onCompareDisplayFailure?.({
          requestId: capturedRequestId,
          settingsKey: capturedSettingsKey,
          frameId: this.frameCounter,
          sourceTrackId: capturedSourceTrackId,
          reason: paintRes.compareError,
          occurredAtMs: renderedAtMs,
        });
      }

      const curAppStatus = this.currentAppearanceStatus;
      const curTierIdx = this.perf.currentTierIndex;
      const statusChanged =
        curAppStatus !== this.lastReportedAppearanceStatus ||
        this.cachedFaces.length !== this.lastReportedFaceCount ||
        this.lastPrimarySubjectStatus !== this.lastReportedSubjectStatus ||
        this.lastRetainedSubjectCount !== this.lastReportedRetainedCount ||
        curTierIdx !== this.lastReportedTierIndex;
      if (this.frameCounter === 1 || this.frameCounter % 15 === 0 || statusChanged) {
        this.lastReportedAppearanceStatus = curAppStatus;
        this.lastReportedFaceCount = this.cachedFaces.length;
        this.lastReportedSubjectStatus = this.lastPrimarySubjectStatus;
        this.lastReportedRetainedCount = this.lastRetainedSubjectCount;
        this.lastReportedTierIndex = curTierIdx;
        const m = this.perf.getMetrics();
        const p = this.perf.profile;
        const nowPerf = performance.now();
        // V87-02: Measure maskSourceAgeMs from SOURCE capture timestamp (not inference completion!)
        const maskSourceAgeMs =
          this.cachedAiMaskSourceCaptureMs > 0 ? Math.max(0, Math.round(nowPerf - this.cachedAiMaskSourceCaptureMs)) : 0;
        const faceSourceAgeMs =
          this.cachedFacesSourceCaptureMs > 0 ? Math.max(0, Math.round(nowPerf - this.cachedFacesSourceCaptureMs)) : 0;
        this.callbacks.onTelemetry?.({
          phase: this.phase,
          detectionMode: this.settings.detectionMode,
          effect: this.settings.effect,
          effectiveFps: m.effectiveFps,
          avgInferenceMs: m.avgInferenceMs,
          avgCompositeMs: m.avgCompositeMs,
          p50FrameMs: m.p50FrameMs,
          p95FrameMs: m.p95FrameMs,
          maskWidth: p.maskWidth,
          maskHeight: p.maskHeight,
          frameSkip: p.frameSkip,
          droppedFrames: m.droppedFrames,
          tierIndex: m.tierIndex,
          degradedReason: m.degradedReason,
          maskAgeMs: maskSourceAgeMs,
          maskSourceAgeMs,
          captureToPublishMs: this.lastCaptureToPublishMs,
          inferencesPerSec: this.inferencesPerSec,
          frameId: this.frameCounter,
          outputWidth: w,
          outputHeight: h,
          faceAgeMs: faceSourceAgeMs,
          faceSourceAgeMs,
          faceDetectedCount: this.cachedFaces.length,
          faceDelegate: this.faceTracker?.currentDelegate ?? null,
          appearanceStatus: curAppStatus,
          appearanceActive: curAppStatus === "active",
          appearanceAppliedFrames: this.appearanceAppliedFrames,
          lastFaceError: this.faceTrackerUnavailableReason,
          lowLightActive: needsLowLightEnhancement(this.settings),
          autoFramingActive: needsAutoFraming(this.settings) && Boolean(this.faceTracker?.isInitialized) && this.cachedFaces.length > 0,
          activeZoom: this.autoFramer.activeZoom,
          requestId: this.currentRequestId,
          renderedBackgroundId: this.settings.effect === "virtual_background" ? this.settings.backgroundId : null,
          firstRenderedFrameAtMs: this.firstRenderedFrameAtMs || undefined,
          lastRenderedFrameAtMs: this.lastRenderedFrameAtMs || undefined,
          chromaKeyMatchedRatio: this.lastChromaKeyMatchedRatio,
          primarySubjectStatus: this.lastPrimarySubjectStatus,
          observedSubjectCount: this.lastObservedSubjectCount,
          retainedSubjectCount: this.lastRetainedSubjectCount,
          primarySubjectBackend: needsPrimaryMask(this.settings) ? PRIMARY_SUBJECT_BACKEND_ID : null,
          primarySubjectMs: this.lastPrimarySubjectMs,
          primarySubjectErrorCode: this.lastPrimarySubjectErrorCode,
          primaryMaskCoverage: this.lastPrimaryMaskCoverage,
          selectionRevision: this.currentSelectionRevision,
          handoffNonce: this.currentHandoffNonce,
          cameraSourceEpoch: this.subjectSelectionIntent?.cameraSourceEpoch ?? undefined,
          targetAcceptedFrameId: this.lastTargetAcceptedFrameId,
          reselectionRequired: this.primarySubjectTracker.isReselectionRequired,
          recognizeOtherPeople: this.settings.recognizeOtherPeople,
          settingsKey: this.currentSettingsKey,
          hasResolvedTarget: Boolean(
            this.lastPrimarySubjectAnchor || this.subjectSelectionIntent?.anchorGeometry
          ),
          backend: this.activeCompositorBackend,
          gpuSkipReason: this.lastGpuSkipReason,
          gpuFallbackReason: this.lastGpuFallbackReason,
          sharedInferenceHit: this.lastSharedInferenceHit,
          sharedInferenceHits: this.sharedInferenceHits,
          sharedCacheLastReason: this.lastSharedCacheReason,
          foregroundRgbScale: this.lastForegroundRgbScale,
          engineRunEpoch: this.runEpoch,
          targetAcceptedRunEpoch: this.lastTargetAcceptedRunEpoch,
          targetAcceptedResetGeneration: this.lastTargetAcceptedResetGen,
          lastConfigurePath: this.lastConfigurePath,
          ...(() => {
            const trDiag = this.primarySubjectTracker.getDiagnosticsSummary();
            return {
              trackerResetGeneration: trDiag.trackerResetGeneration,
              lastResetReason: trDiag.lastResetReason,
              lastTransitionReason: trDiag.lastTransitionReason,
              firstLostLockEvent: trDiag.firstLostLockEvent as unknown as Record<string, unknown> | null,
              firstReselectionLockEvent: trDiag.firstReselectionLockEvent as unknown as Record<string, unknown> | null,
              recentSubjectTransitions: trDiag.recentSubjectTransitions as unknown as ReadonlyArray<Record<string, unknown>>,
              recentBystanderEvents: trDiag.recentBystanderEvents as unknown as ReadonlyArray<Record<string, unknown>>,
              lastMatchDiagnostics: trDiag.lastMatchDiagnostics as unknown as Record<string, unknown> | null,
              semanticForegroundPx: this.lastSemanticForegroundPx,
              primaryForegroundPx: this.lastPrimaryForegroundPx,
              primaryForegroundGe110Px: this.lastPrimaryForegroundGe110Px,
              hardExclusionPx: this.lastHardExclusionPx,
              appearanceBranch: this.lastAppearanceBranch,
              appearanceRoi: this.lastAppearanceRoi,
              pendingAnchorDiag: trDiag.pendingAnchorDiag as unknown as Record<string, unknown> | null,
              maskOverlapRatio: this.lastMaskOverlapRatio,
              confirmedBystanderCount: trDiag.confirmedBystanderCount,
              tentativeBystanderCount: trDiag.tentativeBystanderCount,
            };
          })(),
          stageTimings: m.stageTimings,
          telemetryCapturedAtMs: renderedAtMs,
          processingWidth: this.lastProcessingW || procW,
          processingHeight: this.lastProcessingH || procH,
          beautyInterval: p.beautyInterval,
          appearanceExecutedThisFrame: this.lastAppearanceExecutedThisFrame,
        });
      }
    } catch (err) {
      // T24 (v0.8.24): Never fail-close a newer active request due to an older superseded request's async error!
      if (
        this.disposed ||
        this.runEpoch !== epoch ||
        this.currentRequestId !== capturedRequestId ||
        this.currentSettingsKey !== capturedSettingsKey ||
        this.lastSourceTrackId !== capturedSourceTrackId ||
        this.currentSelectionRevision !== capturedSelectionRevision
      ) {
        if (!this.disposed && this.runEpoch === epoch && this.phase === "active") {
          this.scheduleNextFrame(epoch, 0);
        }
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const code: VideoEffectsErrorCode = msg.includes("timed out")
        ? "PROCESSING_TIMEOUT"
        : msg.includes("mask")
          ? "MASK_UNAVAILABLE"
          : "SEGMENTATION_FAILED";
      this.enterFailedClosed(code, msg);
      return;
    } finally {
      this.processingInFlight = false;
      const supersededWhileInFlight =
        this.runEpoch !== epoch ||
        this.currentRequestId !== capturedRequestId ||
        this.currentSettingsKey !== capturedSettingsKey ||
        this.currentHandoffNonce !== capturedHandoffNonce;
      if (
        supersededWhileInFlight &&
        !this.disposed &&
        !this.loopSuspended &&
        this.phase === "active" &&
        this.loopTimer === null
      ) {
        this.scheduleNextFrame(this.runEpoch, 0);
      }
    }

    // V87-02: Subtract elapsed work duration from target frame period instead of adding full wait after work!
    const targetPeriodMs = Math.round(1000 / this.perf.profile.targetFps);
    const elapsedMs = performance.now() - tickStartMs;
    this.scheduleNextFrame(epoch, Math.max(4, Math.round(targetPeriodMs - elapsedMs)));
  }

  private enterFailedClosed(code: VideoEffectsErrorCode, message: string): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.cachedAiMask = null;
    this.completedComparePair = null;
      this.lastPaintedComparePair = null;
    if (this.outCtx && this.outCanvas && needsBackgroundPrivacy(this.settings)) {
      try {
        renderPrivacySafeCanvasFrame(
          this.outCtx,
          this.outCanvas.width,
          this.outCanvas.height,
          this.privacyPausedLabel
        );
        this.requestCapturedFrame();
      } catch {
        if (this.outputVideoTrack) {
          try {
            this.outputVideoTrack.stop();
          } catch {
            // ignore
          }
          this.outputVideoTrack = null;
        }
        this.outputStream = null;
      }
    }
    const info: VideoEffectsFailureInfo = { code, message, occurredAtMs: Date.now() };
    this.lastFailure = info;
    this.setPhase("failed_closed");
    this.notifyFrameCompletedWaiters();
    this.callbacks.onFailure?.(info);
  }

  private stopProcessingResources(): void {
    this.pausedForCameraOff = false;
    this.loopSuspended = false;
    this.clearPauseKeepalive();
    this.initAbortController?.abort();
    this.initAbortController = null;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.cachedAiMask = null;
    this.cachedAiMaskAtMs = 0;
    this.cachedAiMaskSourceCaptureMs = 0;
    this.lastSegmentedRgba = null;
    this.motionCooldownFrames = 0;
    this.cachedFaces = [];
    this.cachedFacesAtMs = 0;
    this.cachedFacesSourceCaptureMs = 0;
    this.appearanceAppliedFrames = 0;
    this.lastReportedAppearanceStatus = "off";
    this.lastReportedFaceCount = -1;
    this.faceCpuFallbackAttempted = false;
    this.facePreferCpu = false;
    this.inferenceWindowStartMs = 0;
    this.inferenceCountInWindow = 0;
    this.inferencesPerSec = 0;
    this.lastCaptureToPublishMs = 0;
    this.activeBgRgba = null;
    this.lastRawRgba = null;
    this.completedComparePair = null;
      this.lastPaintedComparePair = null;
    this.firstValidFrameDeadlineMs = 0;
    this.lastRawW = 0;
    this.lastRawH = 0;
    this.primarySubjectTracker.reset(undefined, "stop_processing_resources");
    this.lastTargetAcceptedRunEpoch = null;
    this.lastTargetAcceptedResetGen = null;
    this.lastPrimarySubjectStatus = "off";
    this.lastObservedSubjectCount = null;
    this.lastSignificantObservedSubjectCount = null;
    this.lastRetainedSubjectCount = null;
    this.lastPrimarySubjectMs = null;
    this.lastPrimarySubjectErrorCode = null;
    this.lastPrimaryMaskCoverage = null;
    this.lastTargetAcceptedFrameId = null;
    this.lastPrimarySubjectAnchor = null;
    this.lastPrimarySubjectColorHist = null;
    this.lastCompletedFrameMeta = null;
    this.lowLightEnhancer.reset();
    this.autoFramer.reset();
    this.activeCrop = { ...FULL_FRAME_CROP };
    if (this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
    }
    if (this.faceTracker) {
      this.faceTracker.dispose();
      this.faceTracker = null;
    }
    this.faceTrackerUnavailableReason = null;
    if (this.sourceVideoEl) {
      try {
        this.sourceVideoEl.pause();
        this.sourceVideoEl.srcObject = null;
        this.sourceVideoEl.remove();
      } catch {
        // ignore
      }
      this.sourceVideoEl = null;
    }
    if (this.outputVideoTrack) {
      try {
        this.outputVideoTrack.stop();
      } catch {
        // ignore
      }
      this.outputVideoTrack = null;
    }
    this.outputStream = null;
    this.readCtx = null;
    this.readCanvas = null;
    this.procCanvas = null;
    this.procCtx = null;
    this.scaledBgCache = null;
    if (this.webglCompositor) {
      this.webglCompositor.dispose();
      this.webglCompositor = null;
    }
    this.activeCompositorBackend = "canvas2d";
    this.outCtx = null;
    this.outCanvas = null;
    this.perf.reset();
  }

  private requestCapturedFrame(): void {
    const tr = this.outputVideoTrack as (MediaStreamTrack & { requestFrame?: () => void }) | null;
    if (tr && typeof tr.requestFrame === "function") {
      try {
        tr.requestFrame();
      } catch {
        // ignore
      }
    }
  }

  private setPhase(next: VideoEffectsEnginePhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Video effects processing timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}
