import { afterEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import {
  exportLanguageTemplate,
  importLanguagePackJson,
  openLanguagesFolder,
  reloadExternalLanguages,
} from "./languageManager";
import {
  MESSAGES,
  buildLanguageTemplateJson,
  getAvailableLanguages,
  getLanguageDisplayName,
  parseLanguagePackJson,
  registerExternalLanguagePacks,
  translate,
  type MessageKey,
} from "./messages";

const origLocalStorage = globalThis.localStorage;

afterEach(() => {
  registerExternalLanguagePacks([]);
  mockInvoke.mockReset();
  if ("window" in globalThis) {
    delete (globalThis as unknown as { window?: unknown }).window;
  }
  Object.defineProperty(globalThis, "localStorage", {
    value: origLocalStorage,
    configurable: true,
    writable: true,
  });
  vi.restoreAllMocks();
});

function installMockStorage(): Map<string, string> {
  const map = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => map.set(k, v),
    },
    configurable: true,
    writable: true,
  });
  return map;
}

describe("MeetDX FTPDX-compatible extensible JSON i18n (v0.3.1)", () => {
  it("lists built-in Japanese (ja) and English (en) by default and interpolates parameters", () => {
    const langs = getAvailableLanguages();
    expect(langs.map((l) => `${l.name} (${l.code})`)).toEqual([
      "日本語 (ja)",
      "English (en)",
    ]);
    expect(translate("ja", "participantsCount", { count: 3 })).toBe("参加者: 3");
    expect(translate("en", "participantsCount", { count: 3 })).toBe("Participants: 3");
  });

  it("parses both nested { code, name, strings } and flat JSON packs and rejects invalid codes", () => {
    const nested = parseLanguagePackJson(
      JSON.stringify({
        code: "KO",
        name: "한국어",
        strings: { joinRoom: "회의 참가" },
      })
    );
    expect(nested.code).toBe("ko");
    expect(nested.name).toBe("한국어");
    expect(nested.strings.joinRoom).toBe("회의 참가");

    const flat = parseLanguagePackJson(
      JSON.stringify({
        code: "zh-CN",
        name: "简体中文",
        joinRoom: "加入会议",
      })
    );
    expect(flat.code).toBe("zh-cn");
    expect(flat.name).toBe("简体中文");
    expect(flat.strings.joinRoom).toBe("加入会议");

    expect(() => parseLanguagePackJson("{ broken")).toThrow("Invalid JSON");
    expect(() =>
      parseLanguagePackJson(JSON.stringify({ code: "../evil", name: "Bad", strings: { a: "b" } }))
    ).toThrow("Language code");
    expect(() =>
      parseLanguagePackJson(JSON.stringify({ code: "template", name: "Tpl", strings: { a: "b" } }))
    ).toThrow("reserved");
  });

  it("registers custom JSON packs, falls back to English for untranslated keys, and exports a complete template", () => {
    registerExternalLanguagePacks([
      {
        code: "ko",
        name: "한국어",
        strings: { joinRoom: "회의 참가" },
      },
    ]);

    expect(getLanguageDisplayName("ko")).toBe("한국어");
    expect(translate("ko", "joinRoom")).toBe("회의 참가");
    // Missing key gracefully falls back to English
    expect(translate("ko", "leave")).toBe(MESSAGES.en.leave);

    // Exported template MUST contain every single key from MESSAGES.ja / MESSAGES.en
    const tpl = JSON.parse(buildLanguageTemplateJson("en")) as {
      code: string;
      name: string;
      strings: Record<string, string>;
    };
    expect(tpl.code).toBe("xx");
    for (const key of Object.keys(MESSAGES.ja) as MessageKey[]) {
      expect(typeof tpl.strings[key]).toBe("string");
      expect(tpl.strings[key].length).toBeGreaterThan(0);
    }
  });

  it("persists imported JSON language packs in Web localStorage and reloads cleanly", async () => {
    installMockStorage();
    const { pack, languages } = await importLanguagePackJson(
      JSON.stringify({
        code: "es",
        name: "Español",
        strings: { joinRoom: "Unirse a la reunión" },
      })
    );

    expect(pack.code).toBe("es");
    expect(languages.some((l) => l.code === "es" && l.name === "Español")).toBe(true);
    expect(translate("es", "joinRoom")).toBe("Unirse a la reunión");

    // Clear in-memory registry and reload from localStorage
    registerExternalLanguagePacks([]);
    const reloaded = await reloadExternalLanguages();
    expect(reloaded.some((l) => l.code === "es")).toBe(true);
    expect(translate("es", "joinRoom")).toBe("Unirse a la reunión");

    const webFolder = await openLanguagesFolder();
    expect(webFolder.opened).toBe(false);
  });

  it("delegates save, list, template export, and open folder to Tauri commands on Desktop runtime", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const calls: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "i18n_save_language_pack") {
        return {
          code: "fr",
          name: "Français",
          strings: { joinRoom: "Rejoindre" },
          file_path: "/app/data/languages/fr.json",
        };
      }
      if (cmd === "i18n_list_language_packs") {
        return [
          {
            code: "fr",
            name: "Français",
            strings: { joinRoom: "Rejoindre" },
            file_path: "/app/data/languages/fr.json",
          },
        ];
      }
      if (cmd === "i18n_export_language_template") {
        return "/app/data/languages/template.json";
      }
      if (cmd === "i18n_open_languages_folder") {
        return "/app/data/languages";
      }
      return null;
    });

    const imported = await importLanguagePackJson(
      JSON.stringify({ code: "fr", name: "Français", strings: { joinRoom: "Rejoindre" } })
    );
    expect(imported.pack.code).toBe("fr");
    expect(imported.languages.some((l) => l.code === "fr")).toBe(true);

    const exported = await exportLanguageTemplate("ja");
    expect(exported).toEqual({
      path: "/app/data/languages/template.json",
      isDesktopFile: true,
    });

    const folder = await openLanguagesFolder();
    expect(folder).toEqual({ opened: true, path: "/app/data/languages" });
    expect(calls).toEqual([
      "i18n_save_language_pack",
      "i18n_list_language_packs",
      "i18n_export_language_template",
      "i18n_open_languages_folder",
    ]);
  });
});
