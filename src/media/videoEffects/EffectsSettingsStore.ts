import {
  BLUR_PRESET_INTENSITY,
  createDefaultAppearanceSettings,
  createDefaultAutoFramingSettings,
  createDefaultChromaKeySettings,
  createDefaultLowLightSettings,
  createDefaultVideoEffectsSettings,
  normalizeVideoEffectsSettings,
  type BackgroundDetectionMode,
  type BlurPreset,
  type ChromaKeyColorPreset,
  type LowLightMode,
  type ProcessingQualityMode,
  type VideoEffectKind,
  type VideoEffectsSettings,
} from "./types";

const WEB_EFFECTS_STORAGE_KEY = "meetdx_video_effects_v1";

export interface LoadEffectsSettingsResult {
  settings: VideoEffectsSettings;
  corrupted: boolean;
  futureVersionDetected?: boolean;
  migratedFromVersion?: number;
  rawPayload?: unknown;
  source?: "desktop_or_main" | "local_storage" | "default";
  error?: string;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function clampFloat(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val * 100) / 100));
}

export function parseVideoEffectsSettingsStrict(raw: unknown): VideoEffectsSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const schemaVer = obj.schemaVersion;
  if (schemaVer !== undefined && schemaVer !== 1 && schemaVer !== 2 && schemaVer !== 3) {
    return null;
  }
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
    !Number.isFinite(ck.tolerance) ||
    typeof ck.edgeSoftness !== "number" ||
    !Number.isFinite(ck.edgeSoftness) ||
    typeof ck.spillRemoval !== "number" ||
    !Number.isFinite(ck.spillRemoval)
  ) {
    return null;
  }

  // Migrate v1 -> v2 cleanly: new appearance/lowLight/autoFraming ALWAYS default OFF!
  const appDef = createDefaultAppearanceSettings();
  let appearance = { ...appDef };
  if (obj.appearance !== undefined) {
    if (!obj.appearance || typeof obj.appearance !== "object" || Array.isArray(obj.appearance)) {
      return null;
    }
    const ap = obj.appearance as Record<string, unknown>;
    if (typeof ap.enabled !== "boolean") return null;
    if (typeof ap.strength !== "number" || !Number.isFinite(ap.strength)) return null;
    appearance = {
      enabled: ap.enabled,
      strength: clampInt(ap.strength, 0, 100, appDef.strength),
    };
  }

  const llDef = createDefaultLowLightSettings();
  let lowLight = { ...llDef };
  if (obj.lowLight !== undefined) {
    if (!obj.lowLight || typeof obj.lowLight !== "object" || Array.isArray(obj.lowLight)) {
      return null;
    }
    const ll = obj.lowLight as Record<string, unknown>;
    if (ll.mode !== "off" && ll.mode !== "auto" && ll.mode !== "manual") return null;
    if (typeof ll.strength !== "number" || !Number.isFinite(ll.strength)) return null;
    lowLight = {
      mode: ll.mode as LowLightMode,
      strength: clampInt(ll.strength, 0, 100, llDef.strength),
    };
  }

  const afDef = createDefaultAutoFramingSettings();
  let autoFraming = { ...afDef };
  if (obj.autoFraming !== undefined) {
    if (!obj.autoFraming || typeof obj.autoFraming !== "object" || Array.isArray(obj.autoFraming)) {
      return null;
    }
    const af = obj.autoFraming as Record<string, unknown>;
    if (typeof af.enabled !== "boolean") return null;
    if (typeof af.maxZoom !== "number" || !Number.isFinite(af.maxZoom)) return null;
    autoFraming = {
      enabled: af.enabled,
      maxZoom: clampFloat(af.maxZoom, 1.0, 2.0, afDef.maxZoom),
    };
  }

  let recognizeOtherPeople = false;
  if (obj.recognizeOtherPeople !== undefined) {
    if (typeof obj.recognizeOtherPeople !== "boolean") return null;
    recognizeOtherPeople = obj.recognizeOtherPeople;
  } else if (schemaVer === 3) {
    return null;
  }

  const defaults = createDefaultChromaKeySettings();
  return normalizeVideoEffectsSettings({
    schemaVersion: 3,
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
    recognizeOtherPeople,
    appearance,
    lowLight,
    autoFraming,
  });
}

function isFutureSchemaVersion(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const ver = (raw as Record<string, unknown>).schemaVersion;
  return typeof ver === "number" && Number.isFinite(ver) && ver > 3;
}

export function loadVideoEffectsSettings(desktopSettingsPayload?: unknown): LoadEffectsSettingsResult {
  if (desktopSettingsPayload !== undefined && desktopSettingsPayload !== null) {
    if (isFutureSchemaVersion(desktopSettingsPayload)) {
      return {
        settings: createDefaultVideoEffectsSettings(),
        corrupted: true,
        futureVersionDetected: true,
        rawPayload: desktopSettingsPayload,
        source: "desktop_or_main",
        error: "Stored video effects settings use a newer unsupported schema version.",
      };
    }
    const rawVer = (desktopSettingsPayload as Record<string, unknown>)?.schemaVersion;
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
      ...(rawVer === 1 || rawVer === 2 ? { migratedFromVersion: rawVer } : {}),
    };
  }

  try {
    const raw = localStorage.getItem(WEB_EFFECTS_STORAGE_KEY);
    if (raw === null || raw === "") {
      return { settings: createDefaultVideoEffectsSettings(), corrupted: false };
    }
    const decoded: unknown = JSON.parse(raw);
    if (isFutureSchemaVersion(decoded)) {
      return {
        settings: createDefaultVideoEffectsSettings(),
        corrupted: true,
        futureVersionDetected: true,
        rawPayload: decoded,
        source: "local_storage",
        error: "Stored video effects settings use a newer unsupported schema version.",
      };
    }
    const rawVer = (decoded as Record<string, unknown>)?.schemaVersion;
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
      ...(rawVer === 1 || rawVer === 2 ? { migratedFromVersion: rawVer } : {}),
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

export function saveVideoEffectsSettingsLocal(
  settings: VideoEffectsSettings,
  options?: { preserveFutureVersion?: boolean }
): boolean {
  try {
    if (options?.preserveFutureVersion) {
      return false;
    }
    if (!settings.rememberSettings) {
      const reset = { ...createDefaultVideoEffectsSettings(), rememberSettings: false };
      localStorage.setItem(WEB_EFFECTS_STORAGE_KEY, JSON.stringify(reset));
      return true;
    }
    const payload: VideoEffectsSettings = {
      ...normalizeVideoEffectsSettings(settings),
      schemaVersion: 3,
    };
    localStorage.setItem(WEB_EFFECTS_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}
