export type VideoEffectKind = "none" | "blur" | "virtual_background";
export type BlurPreset = "light" | "standard" | "strong";
export type BackgroundDetectionMode = "ai" | "chroma_key";
export type ChromaKeyColorPreset = "green" | "blue" | "custom";
export type ProcessingQualityMode = "auto" | "performance" | "high_quality";

export interface ChromaKeySettings {
  colorPreset: ChromaKeyColorPreset;
  customColor: string;
  tolerance: number;
  edgeSoftness: number;
  spillRemoval: number;
}

export interface VideoEffectsSettings {
  schemaVersion: 1;
  effect: VideoEffectKind;
  blurPreset: BlurPreset;
  blurIntensity: number;
  backgroundId: string | null;
  detectionMode: BackgroundDetectionMode;
  chromaKey: ChromaKeySettings;
  quality: ProcessingQualityMode;
  rememberSettings: boolean;
}

export type BuiltinBackgroundCategory = "business" | "simple" | "gradient";

export interface BuiltinBackgroundItem {
  id: string;
  category: BuiltinBackgroundCategory;
  labelKey: string;
  url: string;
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
  | "PROCESSING_TIMEOUT"
  | "SETTINGS_CORRUPTED"
  | "CANVAS_UNSUPPORTED"
  | "ENGINE_ERROR";

export interface VideoEffectsFailureInfo {
  code: VideoEffectsErrorCode;
  message: string;
  occurredAtMs: number;
}

export interface VideoEffectsTelemetry {
  phase: VideoEffectsEnginePhase;
  detectionMode: BackgroundDetectionMode;
  effect: VideoEffectKind;
  effectiveFps: number;
  avgInferenceMs: number;
  avgCompositeMs: number;
  maskWidth: number;
  maskHeight: number;
  frameSkip: number;
  droppedFrames: number;
  backend: "canvas2d" | "webgl2" | "software";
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

export function createDefaultVideoEffectsSettings(): VideoEffectsSettings {
  return {
    schemaVersion: 1,
    effect: "none",
    blurPreset: "standard",
    blurIntensity: BLUR_PRESET_INTENSITY.standard,
    backgroundId: null,
    detectionMode: "ai",
    chromaKey: createDefaultChromaKeySettings(),
    quality: "auto",
    rememberSettings: true,
  };
}

export function isEffectActive(settings: VideoEffectsSettings): boolean {
  return settings.effect !== "none";
}

export function getActiveChromaHex(chroma: ChromaKeySettings): string {
  if (chroma.colorPreset === "custom") {
    return /^#[0-9a-fA-F]{6}$/.test(chroma.customColor)
      ? chroma.customColor.toLowerCase()
      : CHROMA_PRESET_HEX.green;
  }
  return CHROMA_PRESET_HEX[chroma.colorPreset];
}
