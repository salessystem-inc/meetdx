import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platformMedia";

export interface ClipboardWriteResult {
  ok: boolean;
  method: "tauri_native" | "web_clipboard" | "none";
  error?: string;
}

export interface ClipboardWriteDeps {
  isTauri?: () => boolean;
  invokeNative?: (cmd: string, args: { text: string }) => Promise<unknown>;
  isSecureContext?: () => boolean;
  webWriteText?: ((text: string) => Promise<void>) | null;
}

/**
 * v0.9.0 (D04 / D08 / D09): Strict write-only clipboard helper.
 * - Tauri desktop: invokes native write-only `clipboard_write_text` command first,
 *   then attempts Web Clipboard API only if available in secure context.
 * - Web: verifies secure context & `navigator.clipboard.writeText` and awaits actual Promise outcome.
 * - NEVER fakes success on rejection and NEVER relies on deprecated `execCommand("copy")`.
 */
export async function writeClipboardText(
  text: string,
  deps?: ClipboardWriteDeps
): Promise<ClipboardWriteResult> {
  const runningTauri = deps?.isTauri ? deps.isTauri() : isTauriRuntime();
  let lastError = "";

  if (runningTauri) {
    try {
      const caller =
        deps?.invokeNative ??
        ((cmd: string, args: { text: string }) => invoke<void>(cmd, args));
      await caller("clipboard_write_text", { text });
      return { ok: true, method: "tauri_native" };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const secureCtx = deps?.isSecureContext
    ? deps.isSecureContext()
    : typeof window !== "undefined"
      ? window.isSecureContext !== false
      : false;
  const webWriter =
    deps?.webWriteText !== undefined
      ? deps.webWriteText
      : typeof navigator !== "undefined" &&
          navigator.clipboard &&
          typeof navigator.clipboard.writeText === "function"
        ? (val: string) => navigator.clipboard.writeText(val)
        : null;

  if (secureCtx && webWriter) {
    try {
      await webWriter(text);
      return { ok: true, method: "web_clipboard" };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  } else if (!lastError) {
    lastError = !secureCtx
      ? "Clipboard API requires a secure context (HTTPS or localhost)."
      : "Clipboard API is unavailable in this browser environment.";
  }

  return {
    ok: false,
    method: "none",
    error: lastError || "Clipboard write failed.",
  };
}
