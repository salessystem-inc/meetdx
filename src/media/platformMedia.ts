import { invoke } from "@tauri-apps/api/core";
import {
  listNativeCaptureSources,
  startNativeScreenShare,
  type ActiveNativeShare,
  type CaptureSourceInfo,
} from "./tauriNativeShare";

export const DEFAULT_MAX_WEB_RECORDING_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_MAX_PENDING_NATIVE_RECORDING_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_PENDING_NATIVE_RECORDING_CHUNKS = 64;

export interface RuntimeInfo {
  isTauri: boolean;
  version: string;
  isPortable: boolean;
  dataDir: string;
  os: string;
  captureBackend: string;
}

export interface RecoveredRecording {
  original_part_path: string;
  recovered_path: string;
  total_bytes: number;
  room_id: string;
}

export interface ActiveScreenShare {
  stream: MediaStream;
  isNative: boolean;
  stop: () => Promise<void>;
}

export interface RecordingStopOutput {
  location: string;
  totalBytes: number;
  partial?: boolean;
  error?: string;
}

export interface ActiveLocalRecording {
  id: string;
  stop: () => Promise<RecordingStopOutput>;
}

export interface StartRecordingOptions {
  /** Web edition hard memory cap before auto-stopping and exporting a playable WebM */
  maxWebRecordingBytes?: number;
  /** Native edition cap on queued in-memory bytes awaiting Rust disk writes */
  maxPendingNativeWriteBytes?: number;
  /** Native edition cap on queued chunk count awaiting Rust disk writes */
  maxPendingNativeWriteChunks?: number;
  /** Called if recording auto-stops early due to disk write failure, queue overflow, or memory cap */
  onAutoStop?: (reason: string, result: RecordingStopOutput) => void;
  /** Called immediately when a recording chunk write or recorder error occurs */
  onError?: (err: Error) => void;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

export async function fetchRuntimeInfo(): Promise<RuntimeInfo> {
  if (!isTauriRuntime()) {
    return {
      isTauri: false,
      version: "0.2.23",
      isPortable: false,
      dataDir: "browser",
      os: "web",
      captureBackend: "browser",
    };
  }
  const [info, perms] = await Promise.all([
    invoke<{
      version: string;
      is_portable: boolean;
      data_dir: string;
      os: string;
    }>("get_runtime_info"),
    invoke<{ backend: string }>("media_check_permissions").catch(() => ({
      backend: "webview_standard",
    })),
  ]);
  return {
    isTauri: true,
    version: info.version,
    isPortable: info.is_portable,
    dataDir: info.data_dir,
    os: info.os,
    captureBackend: perms.backend,
  };
}

export async function recoverIncompleteRecordings(): Promise<RecoveredRecording[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<RecoveredRecording[]>("recording_recover_incomplete");
  } catch {
    return [];
  }
}

export async function getScreenShareSources(): Promise<CaptureSourceInfo[]> {
  if (!isTauriRuntime()) return [];
  return listNativeCaptureSources();
}

export async function startPlatformScreenShare(options?: {
  sourceId?: string;
  includeSystemAudio?: boolean;
  isolateWindowAudio?: boolean;
  targetFps?: number;
  maxWidth?: number;
}): Promise<ActiveScreenShare> {
  if (isTauriRuntime() && options?.sourceId) {
    const native: ActiveNativeShare = await startNativeScreenShare({
      sourceId: options.sourceId,
      targetFps: options.targetFps ?? 20,
      maxWidth: options.maxWidth ?? 1920,
      includeSystemAudio: options.includeSystemAudio ?? false,
      isolateWindowAudio: options.isolateWindowAudio ?? true,
    });
    return {
      stream: native.stream,
      isNative: true,
      stop: () => native.stop(),
    };
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: options?.targetFps ?? 20, max: 30 } },
    audio: options?.includeSystemAudio ?? true,
  });

  return {
    stream,
    isNative: false,
    async stop() {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    },
  };
}

function selectRecordingMimeType(): string {
  const candidates = [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  for (const mime of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return "video/webm";
}

function stopMediaRecorderSafe(recorder: MediaRecorder): Promise<void> {
  return new Promise<void>((resolve) => {
    if (recorder.state === "inactive") {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const prevOnStop = recorder.onstop;
    recorder.onstop = (ev) => {
      if (typeof prevOnStop === "function") {
        try {
          prevOnStop.call(recorder, ev);
        } catch {
          // ignore
        }
      }
      finish();
    };
    try {
      recorder.stop();
    } catch {
      finish();
    }
  });
}

/**
 * P2-02 & P2-03 (v0.2.22): Hardened local recording for both Tauri Native and Web:
 *  - Native: cleans up Rust handle if `MediaRecorder.start()` throws, catches disk write errors
 *    immediately without unhandled rejections, bounds pending write memory/chunks, and ALWAYS
 *    finalizes/salvages partial bytes via `recording_abort` (with `recording_stop` fallback).
 *  - Web: monitors accumulated bytes and cleanly auto-stops & exports a playable WebM before
 *    exceeding `maxWebRecordingBytes`.
 */
export async function startPlatformRecording(
  roomId: string,
  stream: MediaStream,
  options: StartRecordingOptions = {}
): Promise<ActiveLocalRecording> {
  const mimeType = selectRecordingMimeType();
  const recorder = new MediaRecorder(stream, { mimeType });

  if (isTauriRuntime()) {
    const maxPendingBytes = Math.max(
      1024,
      options.maxPendingNativeWriteBytes ?? DEFAULT_MAX_PENDING_NATIVE_RECORDING_BYTES
    );
    const maxPendingChunks = Math.max(
      1,
      options.maxPendingNativeWriteChunks ?? DEFAULT_MAX_PENDING_NATIVE_RECORDING_CHUNKS
    );

    const handle = await invoke<{
      recording_id: string;
      part_path: string;
      final_path: string;
    }>("recording_start", {
      req: { room_id: roomId, mime_type: mimeType, custom_dir: null },
    });

    let seq = 0;
    let pendingWriteBytes = 0;
    let pendingWriteChunks = 0;
    let writeChain: Promise<void> = Promise.resolve();
    let writeError: Error | null = null;
    let stopping = false;
    let finalizePromise: Promise<RecordingStopOutput> | null = null;

    const releaseRustRecording = async (
      isErrorPath: boolean
    ): Promise<RecordingStopOutput> => {
      if (!isErrorPath) {
        const result = await invoke<{
          final_path: string;
          total_bytes: number;
        }>("recording_stop", { recordingId: handle.recording_id });
        return { location: result.final_path, totalBytes: result.total_bytes };
      }

      // Error / abort path: prefer recording_abort (preserves partial bytes or cleans 0-byte file),
      // falling back to recording_stop if the host does not expose recording_abort.
      let salvaged: { final_path: string; total_bytes: number } | null = null;
      try {
        const abortRes = await invoke<{
          final_path: string;
          total_bytes: number;
        } | null>("recording_abort", { recordingId: handle.recording_id });
        if (abortRes && typeof abortRes.final_path === "string") {
          salvaged = abortRes;
        }
      } catch {
        try {
          const stopRes = await invoke<{
            final_path: string;
            total_bytes: number;
          }>("recording_stop", { recordingId: handle.recording_id });
          if (stopRes && typeof stopRes.final_path === "string") {
            salvaged = stopRes;
          }
        } catch {
          // ignore secondary cleanup failure
        }
      }

      const errMsg = writeError?.message ?? "Recording aborted due to write error";
      if (salvaged && salvaged.total_bytes > 0) {
        return {
          location: salvaged.final_path,
          totalBytes: salvaged.total_bytes,
          partial: true,
          error: errMsg,
        };
      }
      return {
        location: "",
        totalBytes: 0,
        partial: true,
        error: errMsg,
      };
    };

    const finalizeNative = (
      autoStopReason?: string
    ): Promise<RecordingStopOutput> => {
      if (finalizePromise) return finalizePromise;
      stopping = true;
      finalizePromise = (async () => {
        await stopMediaRecorderSafe(recorder);
        // Drain any already-queued chunks without letting an earlier error skip Rust cleanup
        await writeChain.catch(() => {});

        const out = await releaseRustRecording(Boolean(writeError));
        if (autoStopReason) {
          options.onAutoStop?.(autoStopReason, out);
        }
        return out;
      })();
      return finalizePromise;
    };

    const failAndAutoStop = (err: Error) => {
      if (writeError) return;
      writeError = err;
      stopping = true;
      options.onError?.(err);
      void finalizeNative(err.message);
    };

    recorder.ondataavailable = (ev) => {
      if (stopping || writeError || ev.data.size === 0) return;
      const blob = ev.data;
      const blobSize = blob.size;

      // P2-03: Enforce bounded pending disk write queue for slow disks
      if (
        pendingWriteBytes + blobSize > maxPendingBytes ||
        pendingWriteChunks + 1 > maxPendingChunks
      ) {
        failAndAutoStop(
          new Error("Recording disk write queue limit exceeded (disk too slow)")
        );
        return;
      }

      pendingWriteBytes += blobSize;
      pendingWriteChunks += 1;
      writeChain = writeChain
        .then(async () => {
          if (writeError) return;
          const buf = await blob.arrayBuffer();
          if (writeError) return;
          seq += 1;
          await invoke("recording_append_chunk", buf, {
            headers: {
              "x-recording-id": handle.recording_id,
              "x-chunk-seq": String(seq),
            },
          });
        })
        .catch((err) => {
          const errorObj = err instanceof Error ? err : new Error(String(err));
          failAndAutoStop(errorObj);
        })
        .finally(() => {
          pendingWriteBytes = Math.max(0, pendingWriteBytes - blobSize);
          pendingWriteChunks = Math.max(0, pendingWriteChunks - 1);
        });
    };

    recorder.onerror = () => {
      failAndAutoStop(new Error("MediaRecorder encountered an internal error"));
    };

    // P2-02: If MediaRecorder.start() throws AFTER recording_start succeeded, release Rust session immediately!
    try {
      recorder.start(2000);
    } catch (startErr) {
      writeError = startErr instanceof Error ? startErr : new Error(String(startErr));
      await releaseRustRecording(true).catch(() => {});
      throw startErr;
    }

    return {
      id: handle.recording_id,
      stop: () => finalizeNative(),
    };
  }

  // --- Web Edition Recording (with bounded memory cap & clean auto-save) ---
  const maxWebBytes = Math.max(
    1024,
    options.maxWebRecordingBytes ?? DEFAULT_MAX_WEB_RECORDING_BYTES
  );
  const chunks: Blob[] = [];
  let accumulatedBytes = 0;
  let webStopping = false;
  let webFinalizePromise: Promise<RecordingStopOutput> | null = null;

  const finalizeWeb = (
    autoStopReason?: string
  ): Promise<RecordingStopOutput> => {
    if (webFinalizePromise) return webFinalizePromise;
    webStopping = true;
    webFinalizePromise = (async () => {
      await stopMediaRecorderSafe(recorder);
      const blob = new Blob(chunks, { type: mimeType });
      chunks.length = 0;
      const filename = `meetdx_${roomId}_${Math.floor(Date.now() / 1000)}.webm`;
      if (typeof document !== "undefined" && typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
      const out: RecordingStopOutput = {
        location: filename,
        totalBytes: blob.size,
        ...(autoStopReason ? { partial: true, error: autoStopReason } : {}),
      };
      if (autoStopReason) {
        options.onAutoStop?.(autoStopReason, out);
      }
      return out;
    })();
    return webFinalizePromise;
  };

  recorder.ondataavailable = (ev) => {
    if (ev.data.size === 0) return;
    if (webStopping && webFinalizePromise !== null && accumulatedBytes >= maxWebBytes) {
      return;
    }
    chunks.push(ev.data);
    accumulatedBytes += ev.data.size;

    // P2-03: Auto-stop cleanly and export playable WebM before exhausting browser memory
    if (!webStopping && accumulatedBytes >= maxWebBytes) {
      void finalizeWeb("Web recording memory limit reached; recording saved automatically.");
    }
  };

  recorder.onerror = () => {
    const err = new Error("Web MediaRecorder encountered an internal error");
    options.onError?.(err);
    void finalizeWeb(err.message);
  };

  recorder.start(2000);
  const webRecId = `web_${Date.now()}`;

  return {
    id: webRecId,
    stop: () => finalizeWeb(),
  };
}
