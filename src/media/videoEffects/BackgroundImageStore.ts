import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../platformMedia";
import type { CustomBackgroundItem } from "./types";

export const MAX_CUSTOM_BACKGROUND_COUNT = 50;
export const MAX_CUSTOM_BACKGROUND_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_OPTIMIZED_BG_WIDTH = 1920;
export const MAX_OPTIMIZED_BG_HEIGHT = 1080;

const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const IDB_NAME = "meetdx_video_effects_db";
const IDB_VERSION = 1;
const IDB_STORE = "custom_backgrounds";
const FALLBACK_STORAGE_KEY = "meetdx_custom_backgrounds_fallback_v1";

interface RustCustomBackgroundWithData {
  id: string;
  name: string;
  mime_type: string;
  width: number;
  height: number;
  size_bytes: number;
  created_at_ms: number;
  data_url: string;
}

export function detectImageMagicMime(bytes: Uint8Array): "image/jpeg" | "image/png" | "image/webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function generateBackgroundId(): string {
  return `bg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function defaultNameFromFile(fileName: string): string {
  const stem = fileName.replace(/\.[a-z0-9]+$/i, "").trim();
  return (stem || "Background").slice(0, 80);
}

async function decodeAndOptimizeImage(
  file: File,
  detectedMime: "image/jpeg" | "image/png" | "image/webp",
  rawBytes: Uint8Array
): Promise<{
  mimeType: string;
  base64: string;
  dataUrl: string;
  width: number;
  height: number;
  sizeBytes: number;
}> {
  if (typeof document === "undefined" || typeof Image === "undefined") {
    const base64 = bytesToBase64(rawBytes);
    return {
      mimeType: detectedMime,
      base64,
      dataUrl: `data:${detectedMime};base64,${base64}`,
      width: 1280,
      height: 720,
      sizeBytes: rawBytes.length,
    };
  }

  const arrayBuf: ArrayBuffer =
    rawBytes.buffer instanceof ArrayBuffer
      ? rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength)
      : new Uint8Array(rawBytes).buffer;
  const blob = new Blob([arrayBuf], { type: detectedMime });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Corrupted or unreadable image file: ${file.name}`));
      el.src = objectUrl;
    });

    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH || natW < 16 || natH < 16) {
      throw new Error(`Invalid image dimensions (${natW}x${natH}): ${file.name}`);
    }

    const scale = Math.min(1, MAX_OPTIMIZED_BG_WIDTH / natW, MAX_OPTIMIZED_BG_HEIGHT / natH);
    const dstW = Math.max(16, Math.round(natW * scale));
    const dstH = Math.max(16, Math.round(natH * scale));

    if (scale === 1 && rawBytes.length <= 1_500_000) {
      const base64 = bytesToBase64(rawBytes);
      return {
        mimeType: detectedMime,
        base64,
        dataUrl: `data:${detectedMime};base64,${base64}`,
        width: natW,
        height: natH,
        sizeBytes: rawBytes.length,
      };
    }

    const canvas = document.createElement("canvas");
    canvas.width = dstW;
    canvas.height = dstH;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      const base64 = bytesToBase64(rawBytes);
      return {
        mimeType: detectedMime,
        base64,
        dataUrl: `data:${detectedMime};base64,${base64}`,
        width: natW,
        height: natH,
        sizeBytes: rawBytes.length,
      };
    }
    ctx.drawImage(img, 0, 0, dstW, dstH);

    let dataUrl = canvas.toDataURL("image/webp", 0.86);
    let outMime = "image/webp";
    if (!dataUrl.startsWith("data:image/webp;base64,")) {
      dataUrl = canvas.toDataURL("image/jpeg", 0.86);
      outMime = "image/jpeg";
    }
    const commaIdx = dataUrl.indexOf(",");
    const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
    return {
      mimeType: outMime,
      base64,
      dataUrl,
      width: dstW,
      height: dstH,
      sizeBytes: Math.floor((base64.length * 3) / 4),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function openBackgroundsDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function loadFallbackList(): CustomBackgroundItem[] {
  try {
    const raw = localStorage.getItem(FALLBACK_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CustomBackgroundItem[]) : [];
  } catch {
    return [];
  }
}

function saveFallbackList(items: CustomBackgroundItem[]): void {
  try {
    localStorage.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore
  }
}

async function idbGetAll(): Promise<CustomBackgroundItem[]> {
  const db = await openBackgroundsDb();
  if (!db) return loadFallbackList();
  try {
    return await new Promise<CustomBackgroundItem[]>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).getAll();
      req.onsuccess = () => {
        const rows = (req.result as CustomBackgroundItem[]) ?? [];
        rows.sort((a, b) => b.createdAtMs - a.createdAtMs);
        resolve(rows);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return loadFallbackList();
  } finally {
    db.close();
  }
}

async function idbPut(item: CustomBackgroundItem): Promise<void> {
  const db = await openBackgroundsDb();
  if (!db) {
    const existing = loadFallbackList().filter((b) => b.id !== item.id);
    existing.unshift(item);
    saveFallbackList(existing);
    return;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function idbDeleteMany(ids: string[]): Promise<void> {
  const idSet = new Set(ids);
  const db = await openBackgroundsDb();
  if (!db) {
    saveFallbackList(loadFallbackList().filter((b) => !idSet.has(b.id)));
    return;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function mapRustRecord(r: RustCustomBackgroundWithData): CustomBackgroundItem {
  return {
    id: r.id,
    name: r.name,
    mimeType: r.mime_type,
    width: r.width,
    height: r.height,
    sizeBytes: r.size_bytes,
    createdAtMs: r.created_at_ms,
    dataUrl: r.data_url,
    builtin: false,
  };
}

export interface ListCustomBackgroundsResult {
  items: CustomBackgroundItem[];
  status: "ready" | "failed";
  error?: string;
}

export async function listCustomBackgroundsWithStatus(): Promise<ListCustomBackgroundsResult> {
  if (isTauriRuntime()) {
    try {
      const rows = await invoke<RustCustomBackgroundWithData[]>("bg_list_custom_backgrounds");
      return {
        items: Array.isArray(rows) ? rows.map(mapRustRecord) : [],
        status: "ready",
      };
    } catch (err) {
      return {
        items: [],
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  try {
    const items = await idbGetAll();
    return { items, status: "ready" };
  } catch (err) {
    return {
      items: [],
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listCustomBackgrounds(): Promise<CustomBackgroundItem[]> {
  const res = await listCustomBackgroundsWithStatus();
  return res.items;
}

export async function addCustomBackgroundFile(
  file: File,
  currentCount?: number
): Promise<CustomBackgroundItem> {
  if (file.size <= 0) throw new Error(`Image file is empty: ${file.name}`);
  if (file.size > MAX_CUSTOM_BACKGROUND_FILE_BYTES) {
    throw new Error(`Image "${file.name}" exceeds the 20 MiB limit (${(file.size / (1024 * 1024)).toFixed(1)} MiB).`);
  }
  if (file.type && !ALLOWED_MIME_TYPES.has(file.type.toLowerCase())) {
    throw new Error(`Unsupported image format "${file.type}". Please choose JPEG, PNG, or WebP.`);
  }
  const existing = currentCount !== undefined ? currentCount : (await listCustomBackgrounds()).length;
  if (existing >= MAX_CUSTOM_BACKGROUND_COUNT) {
    throw new Error(`Maximum custom background limit (${MAX_CUSTOM_BACKGROUND_COUNT}) reached. Delete unused images first.`);
  }
  const buf = await file.arrayBuffer();
  const rawBytes = new Uint8Array(buf);
  const magicMime = detectImageMagicMime(rawBytes);
  if (!magicMime) {
    throw new Error(`File "${file.name}" is not a valid JPEG, PNG, or WebP image (signature mismatch).`);
  }
  const optimized = await decodeAndOptimizeImage(file, magicMime, rawBytes);
  const id = generateBackgroundId();
  const name = defaultNameFromFile(file.name);

  if (isTauriRuntime()) {
    const saved = await invoke<RustCustomBackgroundWithData>("bg_add_custom_background", {
      id,
      name,
      base64Payload: optimized.base64,
      width: optimized.width,
      height: optimized.height,
    });
    return mapRustRecord(saved);
  }

  const item: CustomBackgroundItem = {
    id,
    name,
    mimeType: optimized.mimeType,
    width: optimized.width,
    height: optimized.height,
    sizeBytes: optimized.sizeBytes,
    createdAtMs: Date.now(),
    dataUrl: optimized.dataUrl,
    builtin: false,
  };
  await idbPut(item);
  return item;
}

export async function addCustomBackgroundFiles(
  files: ReadonlyArray<File>
): Promise<{ added: CustomBackgroundItem[]; errors: string[] }> {
  const existing = await listCustomBackgrounds();
  let count = existing.length;
  const added: CustomBackgroundItem[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      const item = await addCustomBackgroundFile(file, count);
      added.push(item);
      count += 1;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  return { added, errors };
}

export async function renameCustomBackground(id: string, newName: string): Promise<string> {
  const clean = newName.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 80) || "Background";
  if (isTauriRuntime()) {
    return invoke<string>("bg_rename_custom_background", { id, newName: clean });
  }
  const all = await idbGetAll();
  const target = all.find((b) => b.id === id);
  if (!target) throw new Error("Custom background not found.");
  await idbPut({ ...target, name: clean });
  return clean;
}

export async function deleteCustomBackgrounds(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  if (isTauriRuntime()) {
    await invoke<number>("bg_delete_custom_backgrounds", { ids });
    return;
  }
  await idbDeleteMany(ids);
}
