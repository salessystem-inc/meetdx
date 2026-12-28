import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platformMedia";

export interface StoredAppSettings {
  display_name: string;
  server_url: string;
  theme: string;
  locale: string;
  default_audio_muted: boolean;
  default_video_muted: boolean;
  preferred_audio_device_id: string | null;
  preferred_video_device_id: string | null;
  preferred_speaker_device_id: string | null;
  video_effects?: unknown;
  audio_processing?: unknown;
}

const WEB_STORAGE_KEY = "meetdx_settings_v1";

export function defaultSettings(): StoredAppSettings {
  return {
    display_name: "",
    server_url: isTauriRuntime() ? "" : "./api",
    theme: "light",
    locale: navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en",
    default_audio_muted: false,
    default_video_muted: false,
    preferred_audio_device_id: null,
    preferred_video_device_id: null,
    preferred_speaker_device_id: null,
  };
}

export async function loadPersistedSettings(): Promise<StoredAppSettings> {
  const base = defaultSettings();
  if (isTauriRuntime()) {
    try {
      const saved = await invoke<Partial<StoredAppSettings>>("load_settings");
      return { ...base, ...saved };
    } catch {
      return base;
    }
  }
  try {
    const raw = localStorage.getItem(WEB_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<StoredAppSettings>;
    return { ...base, ...parsed };
  } catch {
    return base;
  }
}

export async function savePersistedSettings(
  settings: StoredAppSettings
): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await invoke("save_settings", { settings });
    } catch {
      // ignore persistence errors
    }
    return;
  }
  try {
    localStorage.setItem(WEB_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore quota errors
  }
}

/**
 * Builds a shareable Web invite URL (?room=...) that works both from Web Edition and Desktop Edition.
 * On Tauri desktop, derives the web URL from apiBaseUrl (stripping trailing /api) instead of tauri.localhost.
 */
export function buildInviteUrl(apiBaseUrl: string, roomId: string): string {
  const trimmedRoom = roomId.trim();
  if (!isTauriRuntime()) {
    const url = new URL(window.location.href);
    url.searchParams.set("room", trimmedRoom);
    return url.toString();
  }

  const trimmedApi = apiBaseUrl.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmedApi)) {
    const webBase = trimmedApi.replace(/\/api$/i, "") + "/";
    try {
      const url = new URL(webBase);
      url.searchParams.set("room", trimmedRoom);
      return url.toString();
    } catch {
      // fall through
    }
  }
  return trimmedRoom;
}
