import {
  createDefaultAudioProcessingSettings,
  type AudioProcessingSettings,
  type NoiseSuppressionMode,
} from "./audioTypes";

const WEB_AUDIO_STORAGE_KEY = "meetdx_audio_processing_v1";

export interface LoadAudioSettingsResult {
  settings: AudioProcessingSettings;
  status: "loaded" | "empty" | "corrupted" | "future_version";
  rawPayload?: unknown;
  source?: "desktop_or_main" | "local_storage" | "default";
  error?: string;
}

function isValidMode(val: unknown): val is NoiseSuppressionMode {
  return val === "auto" || val === "standard" || val === "strong" || val === "off";
}

export function parseAudioProcessingSettingsStrict(raw: unknown): AudioProcessingSettings | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (!isValidMode(obj.noiseSuppressionMode)) return null;
  // Never restore runtime-only fields (effectiveMode, fallbackReason, latency) from disk!
  return {
    schemaVersion: 1,
    noiseSuppressionMode: obj.noiseSuppressionMode,
  };
}

export function loadAudioProcessingSettings(desktopPayload?: unknown): LoadAudioSettingsResult {
  const source =
    desktopPayload !== undefined && desktopPayload !== null ? desktopPayload : undefined;
  if (source !== undefined) {
    if (
      source &&
      typeof source === "object" &&
      !Array.isArray(source) &&
      typeof (source as Record<string, unknown>).schemaVersion === "number" &&
      ((source as Record<string, unknown>).schemaVersion as number) > 1
    ) {
      return {
        settings: createDefaultAudioProcessingSettings(),
        status: "future_version",
        rawPayload: source,
        source: "desktop_or_main",
        error: "Stored audio processing settings use a newer unsupported schema version.",
      };
    }
    const parsed = parseAudioProcessingSettingsStrict(source);
    if (!parsed) {
      return {
        settings: createDefaultAudioProcessingSettings(),
        status: "corrupted",
        error: "Persisted desktop audio processing settings are invalid.",
      };
    }
    return { settings: parsed, status: "loaded" };
  }

  try {
    const raw = localStorage.getItem(WEB_AUDIO_STORAGE_KEY);
    if (raw === null || raw === "") {
      return { settings: createDefaultAudioProcessingSettings(), status: "empty" };
    }
    const decoded: unknown = JSON.parse(raw);
    if (
      decoded &&
      typeof decoded === "object" &&
      !Array.isArray(decoded) &&
      typeof (decoded as Record<string, unknown>).schemaVersion === "number" &&
      ((decoded as Record<string, unknown>).schemaVersion as number) > 1
    ) {
      return {
        settings: createDefaultAudioProcessingSettings(),
        status: "future_version",
        rawPayload: decoded,
        source: "local_storage",
        error: "Stored audio processing settings use a newer unsupported schema version.",
      };
    }
    const parsed = parseAudioProcessingSettingsStrict(decoded);
    if (!parsed) {
      return {
        settings: createDefaultAudioProcessingSettings(),
        status: "corrupted",
        error: "Stored audio processing settings schema is invalid.",
      };
    }
    return { settings: parsed, status: "loaded" };
  } catch (err) {
    return {
      settings: createDefaultAudioProcessingSettings(),
      status: "corrupted",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function saveAudioProcessingSettingsLocal(
  settings: AudioProcessingSettings,
  options?: { preserveFutureVersion?: boolean }
): boolean {
  try {
    if (options?.preserveFutureVersion) return false;
    const clean: AudioProcessingSettings = {
      schemaVersion: 1,
      noiseSuppressionMode: settings.noiseSuppressionMode,
    };
    localStorage.setItem(WEB_AUDIO_STORAGE_KEY, JSON.stringify(clean));
    return true;
  } catch {
    return false;
  }
}
