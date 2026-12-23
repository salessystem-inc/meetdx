import { afterEach, describe, expect, it } from "vitest";
import {
  applyThemeToDocument,
  detectInitialTheme,
  normalizeTheme,
  saveTheme,
} from "./themeStore";

const origLocalStorage = globalThis.localStorage;
const origDocument = globalThis.document;

afterEach(() => {
  Object.defineProperty(globalThis, "localStorage", {
    value: origLocalStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: origDocument,
    configurable: true,
    writable: true,
  });
});

describe("themeStore (v0.3.0 Light/Dark theme persistence)", () => {
  it("defaults to light theme and persists dark/light preference cleanly", () => {
    const map = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => map.set(k, v),
      },
      configurable: true,
      writable: true,
    });

    expect(detectInitialTheme()).toBe("light");
    expect(normalizeTheme("dark")).toBe("dark");
    expect(normalizeTheme("unknown")).toBe("light");

    saveTheme("dark");
    expect(detectInitialTheme()).toBe("dark");

    saveTheme("light");
    expect(detectInitialTheme()).toBe("light");
  });

  it("applies data-theme and colorScheme onto document.documentElement", () => {
    const mockRoot = {
      dataset: {} as Record<string, string>,
      style: { colorScheme: "" },
    };
    Object.defineProperty(globalThis, "document", {
      value: { documentElement: mockRoot },
      configurable: true,
      writable: true,
    });

    applyThemeToDocument("dark");
    expect(mockRoot.dataset.theme).toBe("dark");
    expect(mockRoot.style.colorScheme).toBe("dark");

    applyThemeToDocument("light");
    expect(mockRoot.dataset.theme).toBe("light");
    expect(mockRoot.style.colorScheme).toBe("light");
  });
});
