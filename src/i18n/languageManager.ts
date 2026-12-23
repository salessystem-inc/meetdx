import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";
import {
  buildLanguageTemplateJson,
  parseLanguagePackJson,
  registerExternalLanguagePacks,
  type BuiltinLocale,
  type ExternalLanguagePack,
  type LanguageOption,
} from "./messages";

const WEB_CUSTOM_LANGS_STORAGE_KEY = "meetdx_custom_languages_v1";

function loadWebStoredPacks(): ExternalLanguagePack[] {
  try {
    const raw = localStorage.getItem(WEB_CUSTOM_LANGS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const valid: ExternalLanguagePack[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === "object" &&
        typeof (entry as ExternalLanguagePack).code === "string" &&
        typeof (entry as ExternalLanguagePack).name === "string" &&
        (entry as ExternalLanguagePack).strings &&
        typeof (entry as ExternalLanguagePack).strings === "object"
      ) {
        valid.push(entry as ExternalLanguagePack);
      }
    }
    return valid;
  } catch {
    return [];
  }
}

function saveWebStoredPacks(packs: ExternalLanguagePack[]): void {
  try {
    localStorage.setItem(WEB_CUSTOM_LANGS_STORAGE_KEY, JSON.stringify(packs));
  } catch {
    // ignore quota/private-mode storage errors
  }
}

/**
 * Loads / reloads external JSON language packs from `<data_dir>/languages/*.json` (Desktop)
 * or `localStorage` (Web) and refreshes the active i18n registry.
 */
export async function reloadExternalLanguages(): Promise<LanguageOption[]> {
  if (isTauriRuntime()) {
    try {
      const packs = await invoke<ExternalLanguagePack[]>("i18n_list_language_packs");
      return registerExternalLanguagePacks(Array.isArray(packs) ? packs : []);
    } catch {
      return registerExternalLanguagePacks([]);
    }
  }
  const webPacks = loadWebStoredPacks();
  return registerExternalLanguagePacks(webPacks);
}

/**
 * Imports and persists a user-provided JSON language file, then reloads the language list.
 */
export async function importLanguagePackJson(
  rawJson: string,
  filenameHint?: string
): Promise<{ pack: ExternalLanguagePack; languages: LanguageOption[] }> {
  const stemHint = filenameHint
    ? filenameHint.replace(/\.json$/i, "").trim()
    : undefined;
  const validated = parseLanguagePackJson(rawJson, stemHint);

  if (isTauriRuntime()) {
    const saved = await invoke<ExternalLanguagePack>("i18n_save_language_pack", {
      code: validated.code,
      rawJson,
    });
    const languages = await reloadExternalLanguages();
    return { pack: saved, languages };
  }

  const existing = loadWebStoredPacks().filter((p) => p.code !== validated.code);
  existing.push(validated);
  saveWebStoredPacks(existing);
  const languages = registerExternalLanguagePacks(existing);
  return { pack: validated, languages };
}

/**
 * Exports a full JSON language template containing all MeetDX UI strings.
 * - Desktop: writes `<data_dir>/languages/template.json` via Rust command and returns its path.
 * - Web: triggers a browser download of `meetdx-language-template.json`.
 */
export async function exportLanguageTemplate(
  baseLocale: BuiltinLocale = "en"
): Promise<{ path: string; isDesktopFile: boolean }> {
  const templateJson = buildLanguageTemplateJson(baseLocale);

  if (isTauriRuntime()) {
    const savedPath = await invoke<string>("i18n_export_language_template", {
      rawJson: templateJson,
    });
    return { path: savedPath, isDesktopFile: true };
  }

  const filename = "meetdx-language-template.json";
  if (
    typeof document !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const blob = new Blob([templateJson], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  return { path: filename, isDesktopFile: false };
}

/**
 * Opens `<data_dir>/languages/` in OS File Explorer / Finder (Desktop)
 * or returns `{ opened: false }` on Web Edition so UI can display guidance.
 */
export async function openLanguagesFolder(): Promise<{
  opened: boolean;
  path?: string;
}> {
  if (!isTauriRuntime()) {
    return { opened: false };
  }
  const folderPath = await invoke<string>("i18n_open_languages_folder");
  return { opened: true, path: folderPath };
}
