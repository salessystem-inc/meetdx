export type VideoEffectKind = "none" | "blur" | "virtual_background";
export type BlurPreset = "light" | "standard" | "strong";
export type BackgroundDetectionMode = "ai" | "chroma_key";
export type ChromaKeyColorPreset = "green" | "blue" | "custom";
export type ProcessingQualityMode = "auto" | "performance" | "high_quality";
export type LowLightMode = "off" | "auto" | "manual";
export type AppearanceRuntimeStatus = "off" | "initializing" | "no_face" | "active" | "failed";
export type CustomBackgroundsLoadStatus = "loading" | "ready" | "failed";
export type PreviewRenderStatus = "no_camera" | "off" | "preparing" | "applied" | "failed";
export type SubjectTrackingStatus = "off" | "acquiring" | "tracking" | "lost" | "unsupported";

export interface ChromaKeySettings {
  colorPreset: ChromaKeyColorPreset;
  customColor: string;
  tolerance: number;
  edgeSoftness: number;
  spillRemoval: number;
}

/** V-02 (v0.8.0): On-device natural skin appearance smoothing (OFF by default, strength 30 when enabled) */
export interface AppearanceEnhancementSettings {
  enabled: boolean;
  /** 0..100 (0 = strict no-op) */
  strength: number;
}

/** V-03 (v0.8.0): On-device low-light tone/gamma enhancement (OFF by default) */
export interface LowLightEnhancementSettings {
  mode: LowLightMode;
  /** 0..100 used in manual mode (0 = strict no-op) */
  strength: number;
}

/** V-04 (v0.8.0): On-device smooth face-tracking auto framing (OFF by default, max zoom <= 1.5x) */
export interface AutoFramingSettings {
  enabled: boolean;
  maxZoom: number;
}

export interface VideoEffectsSettings {
  schemaVersion: 1 | 2 | 3;
  effect: VideoEffectKind;
  blurPreset: BlurPreset;
  blurIntensity: number;
  backgroundId: string | null;
  detectionMode: BackgroundDetectionMode;
  chromaKey: ChromaKeySettings;
  quality: ProcessingQualityMode;
  rememberSettings: boolean;
  recognizeOtherPeople: boolean;
  appearance: AppearanceEnhancementSettings;
  lowLight: LowLightEnhancementSettings;
  autoFraming: AutoFramingSettings;
}

export type BuiltinBackgroundCategory = "business" | "home" | "simple" | "gradient";

export type BuiltinBackgroundSubcategory =
  | "corporate_office"
  | "dev_research"
  | "meeting_reception"
  | "lounge_training"
  | "home_remote";

export interface BuiltinBackgroundItem {
  id: string;
  category: BuiltinBackgroundCategory;
  subcategory?: BuiltinBackgroundSubcategory;
  collectionId?: string;
  labelKey: string;
  url: string;
  thumbnailUrl?: string;
  /** True when the still background artwork contains fictional background people (never live participants) */
  containsPeople?: boolean;
  /** Explicitly identifies still image assets (future video backgrounds require separate verified media assets) */
  mediaType?: "image";
  builtin: true;
}

export interface CustomBackgroundItem {
  id: string;
  name: string;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  createdAtMs: number;
  dataUrl: string;
  builtin: false;
}

export type BackgroundOptionItem = BuiltinBackgroundItem | CustomBackgroundItem;

export type VideoEffectsEnginePhase =
  | "idle"
  | "initializing"
  | "active"
  | "paused"
  | "failed_closed";

export type VideoEffectsErrorCode =
  | "MODEL_LOAD_FAILED"
  | "WASM_INIT_FAILED"
  | "GPU_CONTEXT_LOST"
  | "SEGMENTATION_FAILED"
  | "MASK_UNAVAILABLE"
  | "BACKGROUND_IMAGE_FAILED"
  | "FACE_TRACKER_FAILED"
  | "APPEARANCE_FAILED"
  | "LOW_LIGHT_FAILED"
  | "AUTO_FRAMING_FAILED"
  | "PROCESSING_TIMEOUT"
  | "FIRST_FRAME_TIMEOUT"
  | "PLAYBACK_FAILED"
  | "SETTINGS_CORRUPTED"
  | "CANVAS_UNSUPPORTED"
  | "ENGINE_ERROR";

export interface VideoEffectsFailureInfo {
  code: VideoEffectsErrorCode;
  message: string;
  occurredAtMs: number;
}

export interface StageTimingBreakdown {
  captureMs: number;
  personInferMs: number;
  faceInferMs: number;
  primarySubjectMs?: number;
  edgeRefineMs: number;
  appearanceMs: number;
  lowLightMs: number;
  cropMs: number;
  compositeMs: number;
  /** M1011-04 (v0.10.12): Final output canvas write/blit + requestFrame duration */
  outputMs?: number;
}

export interface VideoEffectsTelemetry {
  phase: VideoEffectsEnginePhase;
  detectionMode: BackgroundDetectionMode;
  effect: VideoEffectKind;
  effectiveFps: number;
  avgInferenceMs: number;
  avgCompositeMs: number;
  p50FrameMs?: number;
  p95FrameMs?: number;
  maskWidth: number;
  maskHeight: number;
  frameSkip: number;
  droppedFrames: number;
  tierIndex?: number;
  degradedReason?: string | null;
  maskAgeMs?: number;
  maskSourceAgeMs?: number;
  captureToPublishMs?: number;
  inferencesPerSec?: number;
  frameId?: number;
  outputWidth?: number;
  outputHeight?: number;
  faceAgeMs?: number;
  faceSourceAgeMs?: number;
  faceDetectedCount?: number;
  faceDelegate?: "GPU" | "CPU" | null;
  appearanceStatus?: AppearanceRuntimeStatus;
  appearanceActive?: boolean;
  appearanceAppliedFrames?: number;
  lastFaceError?: string | null;
  lowLightActive?: boolean;
  autoFramingActive?: boolean;
  activeZoom?: number;
  requestId?: number;
  renderedBackgroundId?: string | null;
  firstRenderedFrameAtMs?: number;
  lastRenderedFrameAtMs?: number;
  chromaKeyMatchedRatio?: number;
  primarySubjectStatus?: SubjectTrackingStatus;
  observedSubjectCount?: number | null;
  retainedSubjectCount?: number | null;
  primarySubjectBackend?: string | null;
  primarySubjectMs?: number | null;
  primarySubjectErrorCode?: string | null;
  primaryMaskCoverage?: number | null;
  selectionRevision?: number;
  handoffNonce?: number;
  cameraSourceEpoch?: number;
  targetAcceptedFrameId?: number | null;
  reselectionRequired?: boolean;
  /** R910-02 (v0.9.11): Actual pipeline recognizeOtherPeople setting (decoupled from modal draft edits) */
  recognizeOtherPeople?: boolean;
  /** R910-02 (v0.9.11): Actual pipeline visual settings revision key */
  settingsKey?: string;
  /** M910-01 (v0.9.11): Whether the pipeline currently holds a resolved target (distinct from click origin) */
  hasResolvedTarget?: boolean;
  backend: "canvas2d" | "webgl2" | "software";
  stageTimings?: StageTimingBreakdown;
  /** M930-03 / P3: Wall-clock timestamp when this telemetry snapshot was emitted */
  telemetryCapturedAtMs?: number;
  /** M930-03: Actual dynamic processing canvas dimensions (may scale down under auto CPU load) */
  processingWidth?: number;
  processingHeight?: number;
  /** M930-03: Effective face detection cadence & whether appearance filter actually executed this frame */
  beautyInterval?: number;
  appearanceExecutedThisFrame?: boolean;
  /** v0.10.0 (Pillar 3): GPU compositor fallback reason when running on canvas2d */
  gpuFallbackReason?: string | null;
  /** v0.10.0 (Pillar 3): Shared raw segmentation cache reuse telemetry */
  sharedInferenceHit?: boolean;
  sharedInferenceHits?: number;
  /** v0.10.0 (Pillar 1): Video-memory mask overlap score & confirmed/tentative bystander counts */
  maskOverlapRatio?: number | null;
  confirmedBystanderCount?: number;
  tentativeBystanderCount?: number;
  /** v0.10.7 (DIAG-01 & M106-02..05): Root-cause transition history, GPU skip/fallback, shared cache reason & scale */
  engineRunEpoch?: number;
  targetAcceptedRunEpoch?: number | null;
  targetAcceptedResetGeneration?: number | null;
  trackerResetGeneration?: number;
  lastResetReason?: string | null;
  lastTransitionReason?: string | null;
  firstLostLockEvent?: Record<string, unknown> | null;
  firstReselectionLockEvent?: Record<string, unknown> | null;
  recentSubjectTransitions?: ReadonlyArray<Record<string, unknown>>;
  recentBystanderEvents?: ReadonlyArray<Record<string, unknown>>;
  lastMatchDiagnostics?: Record<string, unknown> | null;
  semanticForegroundPx?: number | null;
  primaryForegroundPx?: number | null;
  /** v0.10.21 (Section 6): Primary foreground pixels meeting the same >=110 threshold as semanticForegroundPx */
  primaryForegroundGe110Px?: number | null;
  hardExclusionPx?: number | null;
  appearanceBranch?: "none" | "full_res" | "half_res_2x" | null;
  appearanceRoi?: { width: number; height: number } | null;
  pendingAnchorDiag?: Record<string, unknown> | null;
  lastConfigurePath?: "fast_noop" | "fast_topology" | "full_configure" | null;
  gpuSkipReason?: string | null;
  sharedCacheLastReason?: string | null;
  foregroundRgbScale?: number;
}

export interface RenderedFrameInfo {
  requestId: number;
  settingsKey: string;
  frameId: number;
  effect: VideoEffectKind;
  detectionMode: BackgroundDetectionMode;
  backgroundId: string | null;
  sourceTrackId: string;
  captureTimestampMs: number;
  renderedAtMs: number;
  width: number;
  height: number;
  /** P3 (v0.9.33): Explicit processing grid dimensions distinct from output canvas `width`/`height` */
  processingWidth?: number;
  processingHeight?: number;
  chromaKeyMatchedRatio?: number;
  paintedToCompareCanvases?: boolean;
  compareCanvasesAttached?: boolean;
  compareDrawError?: string | null;
  selectionRevision?: number;
  primarySubjectStatus?: SubjectTrackingStatus;
  /** P3 (v0.9.31): Same-frame subject snapshot fields so preview diagnostics never mix frames */
  observedSubjectCount?: number | null;
  retainedSubjectCount?: number | null;
  primaryMaskCoverage?: number | null;
  reselectionRequired?: boolean;
  hasResolvedTarget?: boolean;
}

export interface CompareDisplayFailureInfo {
  requestId: number;
  settingsKey: string;
  frameId: number;
  sourceTrackId: string;
  reason: string;
  occurredAtMs: number;
}

export interface VideoEffectPostProcessor {
  readonly id: string;
  processFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    mask: Uint8ClampedArray | null
  ): void;
  dispose?(): void;
}

export interface CropRectNormalized {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const FULL_FRAME_CROP: CropRectNormalized = { x: 0, y: 0, width: 1, height: 1 };

export const BLUR_PRESET_INTENSITY: Record<BlurPreset, number> = {
  light: 25,
  standard: 55,
  strong: 88,
};

export const CHROMA_PRESET_HEX: Record<Exclude<ChromaKeyColorPreset, "custom">, string> = {
  green: "#00b140",
  blue: "#0047bb",
};

export function createDefaultChromaKeySettings(): ChromaKeySettings {
  return {
    colorPreset: "green",
    customColor: "#00b140",
    tolerance: 42,
    edgeSoftness: 35,
    spillRemoval: 55,
  };
}

export function createDefaultAppearanceSettings(): AppearanceEnhancementSettings {
  return {
    enabled: false,
    strength: 30,
  };
}

export function createDefaultLowLightSettings(): LowLightEnhancementSettings {
  return {
    mode: "off",
    strength: 50,
  };
}

export function createDefaultAutoFramingSettings(): AutoFramingSettings {
  return {
    enabled: false,
    maxZoom: 1.5,
  };
}

export function createDefaultVideoEffectsSettings(): VideoEffectsSettings {
  return {
    schemaVersion: 3,
    effect: "none",
    blurPreset: "standard",
    blurIntensity: BLUR_PRESET_INTENSITY.standard,
    backgroundId: null,
    detectionMode: "ai",
    chromaKey: createDefaultChromaKeySettings(),
    quality: "auto",
    rememberSettings: true,
    recognizeOtherPeople: false,
    appearance: createDefaultAppearanceSettings(),
    lowLight: createDefaultLowLightSettings(),
    autoFraming: createDefaultAutoFramingSettings(),
  };
}

/** v0.8.0 Separated Media Predicates (Section 11.2) */

export function needsBackgroundPrivacy(settings: VideoEffectsSettings): boolean {
  return settings.effect !== "none";
}

/**
 * v0.8.20: Solid-backdrop chroma key is scoped strictly to `virtual_background`.
 * Blur and None NEVER run in chroma_key mode; blur always uses on-device AI segmentation.
 */
export function isSolidBackdropChromaActive(settings: VideoEffectsSettings): boolean {
  return settings.effect === "virtual_background" && settings.detectionMode === "chroma_key";
}

/**
 * v0.8.20: Idempotent settings normalizer enforcing the unified background detection contract:
 *  - `blur` and `none` ALWAYS normalize `detectionMode` to `"ai"` (preserving saved chromaKey colors/sliders).
 *  - `virtual_background` preserves `"ai"` or `"chroma_key"` so existing green-screen users retain their toggle.
 */
export function normalizeVideoEffectsSettings(
  settings: VideoEffectsSettings
): VideoEffectsSettings {
  const cloned = cloneVideoEffectsSettings(settings);
  cloned.schemaVersion = 3;
  cloned.recognizeOtherPeople = cloned.recognizeOtherPeople === true;
  if (cloned.effect !== "virtual_background") {
    cloned.detectionMode = "ai";
  }
  return cloned;
}

/**
 * M823-02 (v0.8.24): Deterministic revision key covering ALL visual-affecting fields of
 * normalized settings (excluding non-visual `rememberSettings`) so ANY change to blur
 * intensity, chroma sliders, appearance, lowLight, autoFraming, or quality invalidates
 * prior preview-applied status immediately until a frame rendered with THIS revision is displayed.
 */
export function computeVisualSettingsRevisionKey(settings: VideoEffectsSettings): string {
  const s = normalizeVideoEffectsSettings(settings);
  return [
    s.effect,
    s.blurPreset,
    s.blurIntensity,
    s.backgroundId ?? "",
    s.detectionMode,
    s.chromaKey.colorPreset,
    s.chromaKey.customColor.toLowerCase(),
    s.chromaKey.tolerance,
    s.chromaKey.edgeSoftness,
    s.chromaKey.spillRemoval,
    s.quality,
    s.recognizeOtherPeople ? "1" : "0",
    s.appearance.enabled ? "1" : "0",
    s.appearance.strength,
    s.lowLight.mode,
    s.lowLight.strength,
    s.autoFraming.enabled ? "1" : "0",
    s.autoFraming.maxZoom.toFixed(2),
  ].join("|");
}

export function needsPrimarySelection(settings: VideoEffectsSettings): boolean {
  if (settings.recognizeOtherPeople) return false;
  return (
    needsBackgroundPrivacy(settings) ||
    needsAppearanceEnhancement(settings) ||
    needsAutoFraming(settings)
  );
}

export function needsPrimaryMask(settings: VideoEffectsSettings): boolean {
  return !settings.recognizeOtherPeople && needsBackgroundPrivacy(settings);
}

export function needsPersonSegmenter(settings: VideoEffectsSettings): boolean {
  if (settings.effect === "blur") return true;
  if (settings.effect === "virtual_background") {
    return settings.detectionMode === "ai" || !settings.recognizeOtherPeople;
  }
  return false;
}

export function needsAppearanceEnhancement(settings: VideoEffectsSettings): boolean {
  return Boolean(settings.appearance?.enabled && settings.appearance.strength > 0);
}

export function needsLowLightEnhancement(settings: VideoEffectsSettings): boolean {
  if (!settings.lowLight || settings.lowLight.mode === "off") return false;
  if (settings.lowLight.mode === "manual") return settings.lowLight.strength > 0;
  return true;
}

export function needsAutoFraming(settings: VideoEffectsSettings): boolean {
  return Boolean(settings.autoFraming?.enabled);
}

export function needsFaceTracker(settings: VideoEffectsSettings): boolean {
  return needsAppearanceEnhancement(settings) || needsAutoFraming(settings);
}

export function needsVideoProcessing(settings: VideoEffectsSettings): boolean {
  return (
    needsBackgroundPrivacy(settings) ||
    needsAppearanceEnhancement(settings) ||
    needsLowLightEnhancement(settings) ||
    needsAutoFraming(settings)
  );
}

export function isEffectActive(settings: VideoEffectsSettings): boolean {
  return needsVideoProcessing(settings);
}

export function areVideoEffectsSettingsEqual(a: VideoEffectsSettings, b: VideoEffectsSettings): boolean {
  return (
    a.effect === b.effect &&
    a.blurPreset === b.blurPreset &&
    a.blurIntensity === b.blurIntensity &&
    a.backgroundId === b.backgroundId &&
    a.detectionMode === b.detectionMode &&
    a.quality === b.quality &&
    a.rememberSettings === b.rememberSettings &&
    a.recognizeOtherPeople === b.recognizeOtherPeople &&
    a.chromaKey.colorPreset === b.chromaKey.colorPreset &&
    a.chromaKey.customColor === b.chromaKey.customColor &&
    a.chromaKey.tolerance === b.chromaKey.tolerance &&
    a.chromaKey.edgeSoftness === b.chromaKey.edgeSoftness &&
    a.chromaKey.spillRemoval === b.chromaKey.spillRemoval &&
    a.appearance.enabled === b.appearance.enabled &&
    a.appearance.strength === b.appearance.strength &&
    a.lowLight.mode === b.lowLight.mode &&
    a.lowLight.strength === b.lowLight.strength &&
    a.autoFraming.enabled === b.autoFraming.enabled &&
    Math.abs(a.autoFraming.maxZoom - b.autoFraming.maxZoom) < 0.001
  );
}

export function cloneVideoEffectsSettings(settings: VideoEffectsSettings): VideoEffectsSettings {
  return {
    ...settings,
    chromaKey: { ...settings.chromaKey },
    appearance: {
      enabled: Boolean(settings.appearance?.enabled),
      strength: settings.appearance?.strength ?? 30,
    },
    lowLight: {
      mode: settings.lowLight?.mode ?? "off",
      strength: settings.lowLight?.strength ?? 50,
    },
    autoFraming: {
      enabled: Boolean(settings.autoFraming?.enabled),
      maxZoom: settings.autoFraming?.maxZoom ?? 1.5,
    },
  };
}

export function getActiveChromaHex(chroma: ChromaKeySettings): string {
  if (chroma.colorPreset === "custom") {
    return /^#[0-9a-fA-F]{6}$/.test(chroma.customColor)
      ? chroma.customColor.toLowerCase()
      : CHROMA_PRESET_HEX.green;
  }
  return CHROMA_PRESET_HEX[chroma.colorPreset];
}
