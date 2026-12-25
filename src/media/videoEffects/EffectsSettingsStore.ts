import {
  BLUR_PRESET_INTENSITY,
  createDefaultChromaKeySettings,
  createDefaultVideoEffectsSettings,
  type BackgroundDetectionMode,
  type BlurPreset,
  type ChromaKeyColorPreset,
  type ProcessingQualityMode,
  type VideoEffectKind,
  type VideoEffectsSettings,
} from "./types";

const WEB_EFFECTS_STORAGE_KEY = "meetdx_video_effects_v1";

export interface LoadEffectsSettingsResult {
  settings: VideoEffectsSettings;
  corrupted: boolean;
  error?: string;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function parseVideoEffectsSettingsStrict(raw: unknown): VideoEffectsSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const effect = obj.effect;
  if (effect !== "none" && effect !== "blur" && effect !== "virtual_background") return null;
  const blurPreset = obj.blurPreset;
  if (blurPreset !== "light" && blurPreset !== "standard" && blurPreset !== "strong") return null;
  const detectionMode = obj.detectionMode;
  if (detectionMode !== "ai" && detectionMode !== "chroma_key") return null;
  const quality = obj.quality;
  if (quality !== "auto" && quality !== "performance" && quality !== "high_quality") return null;
  if (typeof obj.blurIntensity !== "number" || !Number.isFinite(obj.blurIntensity)) return null;
  if (obj.backgroundId !== null && typeof obj.backgroundId !== "string") return null;
  if (typeof obj.rememberSettings !== "boolean") return null;

  const chromaRaw = obj.chromaKey;
  if (!chromaRaw || typeof chromaRaw !== "object" || Array.isArray(chromaRaw)) return null;
  const ck = chromaRaw as Record<string, unknown>;
  const colorPreset = ck.colorPreset;
  if (colorPreset !== "green" && colorPreset !== "blue" && colorPreset !== "custom") return null;
  if (typeof ck.customColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(ck.customColor)) return null;
  if (
    typeof ck.tolerance !== "number" ||
    typeof ck.edgeSoftness !== "number" ||
    typeof ck.spillRemoval !== "number"
  ) {
    return null;
  }

  const defaults = createDefaultChromaKeySettings();
  return {
    schemaVersion: 1,
    effect: effect as VideoEffectKind,
    blurPreset: blurPreset as BlurPreset,
    blurIntensity: clampInt(obj.blurIntensity, 0, 100, BLUR_PRESET_INTENSITY[blurPreset]),
    backgroundId: obj.backgroundId ? obj.backgroundId.trim() : null,
    detectionMode: detectionMode as BackgroundDetectionMode,
    chromaKey: {
      colorPreset: colorPreset as ChromaKeyColorPreset,
      customColor: ck.customColor.toLowerCase(),
      tolerance: clampInt(ck.tolerance, 0, 100, defaults.tolerance),
      edgeSoftness: clampInt(ck.edgeSoftness, 0, 100, defaults.edgeSoftness),
      spillRemoval: clampInt(ck.spillRemoval, 0, 100, defaults.spillRemoval),
    },
    quality: quality as ProcessingQualityMode,
    rememberSettings: obj.rememberSettings,
  };
}

export function loadVideoEffectsSettings(desktopSettingsPayload?: unknown): LoadEffectsSettingsResult {
  if (desktopSettingsPayload !== undefined && desktopSettingsPayload !== null) {
    const parsed = parseVideoEffectsSettingsStrict(desktopSettingsPayload);
    if (!parsed) {
      return {
        settings: createDefaultVideoEffectsSettings(),
        corrupted: true,
        error: "Persisted desktop video effects settings are corrupted.",
      };
    }
    return {
      settings: parsed.rememberSettings ? parsed : createDefaultVideoEffectsSettings(),
      corrupted: false,
    };
  }

  try {
    const raw = localStorage.getItem(WEB_EFFECTS_STORAGE_KEY);
    if (raw === null || raw === "") {
      return { settings: createDefaultVideoEffectsSettings(), corrupted: false };
    }
    const decoded: unknown = JSON.parse(raw);
    const parsed = parseVideoEffectsSettingsStrict(decoded);
    if (!parsed) {
      return {
        settings: createDefaultVideoEffectsSettings(),
        corrupted: true,
        error: "Stored video effects settings schema is invalid.",
      };
    }
    return {
      settings: parsed.rememberSettings ? parsed : createDefaultVideoEffectsSettings(),
      corrupted: false,
    };
  } catch (err) {
    return {
      settings: createDefaultVideoEffectsSettings(),
      corrupted: true,
      error: `Failed to parse stored video effects settings: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

export function saveVideoEffectsSettingsLocal(settings: VideoEffectsSettings): void {
  try {
    if (!settings.rememberSettings) {
      const reset = { ...createDefaultVideoEffectsSettings(), rememberSettings: false };
      localStorage.setItem(WEB_EFFECTS_STORAGE_KEY, JSON.stringify(reset));
      return;
    }
    localStorage.setItem(WEB_EFFECTS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}
