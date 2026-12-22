import { invoke } from "@tauri-apps/api/core";
import {
  listNativeCaptureSources,
  startNativeScreenShare,
  type ActiveNativeShare,
  type CaptureSourceInfo,
} from "./tauriNativeShare";

export const DEFAULT_MAX_WEB_RECORDING_BYTES = 512 * 1024 * 1024; // 512 MiB strict ceiling
export const DEFAULT_MAX_PENDING_NATIVE_RECORDING_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_PENDING_NATIVE_RECORDING_CHUNKS = 64;
export const DEFAULT_RECORDING_CHUNK_WRITE_TIMEOUT_MS = 15_000;
export const DEFAULT_RECORDING_FINALIZE_TIMEOUT_MS = 15_000;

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
  /** Web edition strict byte ceiling (overflowing chunks are never pushed into RAM) */
  maxWebRecordingBytes?: number;
  /** Native edition cap on queued in-memory bytes awaiting Rust disk writes */
  maxPendingNativeWriteBytes?: number;
  /** Native edition cap on queued chunk count awaiting Rust disk writes */
  maxPendingNativeWriteChunks?: number;
  /** Per-chunk Rust IPC write timeout (ms) */
  chunkWriteTimeoutMs?: number;
  /** Maximum time to wait for MediaRecorder stop / write drain / Rust finalize (ms) */
  finalizeTimeoutMs?: number;
  /** Called if recording auto-stops early due to stream end, disk failure, queue overflow, or memory cap */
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
      version: "0.2.26",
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

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function bindStreamAllTracksEnded(
  stream: MediaStream,
  onAllEnded: () => void
): () => void {
  const tracks = typeof stream.getTracks === "function" ? stream.getTracks() : [];
  if (tracks.length === 0) {
    return () => {};
  }
  const cleanups: Array<() => void> = [];
  const checkAllEnded = () => {
    if (tracks.every((tr) => tr.readyState === "ended")) {
      onAllEnded();
    }
  };
  for (const tr of tracks) {
    if (typeof tr.addEventListener !== "function") continue;
    tr.addEventListener("ended", checkAllEnded, { once: true });
    cleanups.push(() => {
      if (typeof tr.removeEventListener === "function") {
        tr.removeEventListener("ended", checkAllEnded);
      }
    });
  }
  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
}

/**
 * P1-01, P2-01, P2-02, P2-03 (v0.2.24): Hardened local recording for both Tauri Native and Web:
 *  - Normal stop preserves the final `dataavailable` chunk emitted before `onstop` (fixes short & final-chunk loss).
 *  - Abnormal abort (disk full, IPC timeout, queue overflow) stops accepting new chunks immediately,
 *    bounds drain & finalize wait with explicit timeouts, and salvages partial data via `recording_abort`.
 *  - Natural MediaRecorder stop / stream tracks ending automatically finalizes and notifies `onAutoStop`.
 *  - Web mode strictly enforces `maxWebRecordingBytes` BEFORE pushing chunks so RAM never exceeds the ceiling.
 */
export async function startPlatformRecording(
  roomId: string,
  stream: MediaStream,
  options: StartRecordingOptions = {}
): Promise<ActiveLocalRecording> {
  const mimeType = selectRecordingMimeType();
  const recorder = new MediaRecorder(stream, { mimeType });
  const chunkWriteTimeoutMs = Math.max(
    20,
    options.chunkWriteTimeoutMs ?? DEFAULT_RECORDING_CHUNK_WRITE_TIMEOUT_MS
  );
  const finalizeTimeoutMs = Math.max(
    20,
    options.finalizeTimeoutMs ?? DEFAULT_RECORDING_FINALIZE_TIMEOUT_MS
  );

  let stopWaiters: Array<() => void> = [];
  const resolveStopWaiters = () => {
    const list = stopWaiters.splice(0, stopWaiters.length);
    for (const fn of list) {
      fn();
    }
  };

  const stopRecorderWithTimeout = (): Promise<void> => {
    if (recorder.state === "inactive") {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, finalizeTimeoutMs);
      stopWaiters.push(done);
      try {
        recorder.stop();
      } catch {
        done();
      }
    });
  };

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
    // P1-01: Keep acceptingChunks=true during NORMAL stop until onstop fires so final chunk is preserved!
    let acceptingChunks = true;
    let aborted = false;
    let userStopping = false;
    let finalizing = false;
    let autoStopNotified = false;
    let finalizePromise: Promise<RecordingStopOutput> | null = null;
    let cleanupTrackWatchers: () => void = () => {};

    const releaseRustRecording = async (
      isErrorPath: boolean
    ): Promise<RecordingStopOutput> => {
      if (!isErrorPath) {
        try {
          const result = await withTimeout(
            invoke<{ final_path: string; total_bytes: number }>("recording_stop", {
              recordingId: handle.recording_id,
            }),
            finalizeTimeoutMs,
            "Recording finalize IPC timed out"
          );
          return { location: result.final_path, totalBytes: result.total_bytes };
        } catch (stopErr) {
          writeError = stopErr instanceof Error ? stopErr : new Error(String(stopErr));
          aborted = true;
          // Fall through to abort/salvage path below
        }
      }

      let salvaged: { final_path: string; total_bytes: number } | null = null;
      try {
        const abortRes = await withTimeout(
          invoke<{ final_path: string; total_bytes: number } | null>("recording_abort", {
            recordingId: handle.recording_id,
          }),
          finalizeTimeoutMs,
          "Recording abort IPC timed out"
        );
        if (abortRes && typeof abortRes.final_path === "string") {
          salvaged = abortRes;
        }
      } catch {
        try {
          const stopRes = await withTimeout(
            invoke<{ final_path: string; total_bytes: number }>("recording_stop", {
              recordingId: handle.recording_id,
            }),
            finalizeTimeoutMs,
            "Recording fallback stop IPC timed out"
          );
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
      // Guard synchronously BEFORE entering async IIFE so synchronous recorder.onstop cannot re-enter!
      finalizing = true;
      if (!autoStopReason) {
        userStopping = true;
      }
      cleanupTrackWatchers();

      finalizePromise = (async () => {
        // Step 1: Stop MediaRecorder while acceptingChunks remains true (for normal/natural stop)
        // so the browser's final `dataavailable` event fires and enqueues onto `writeChain`!
        await stopRecorderWithTimeout();
        acceptingChunks = false;

        // Step 2: Wait for `writeChain` bounded by `finalizeTimeoutMs` (P2-01: never hang forever)
        let drainTimedOut = false;
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            drainTimedOut = true;
            finish();
          }, finalizeTimeoutMs);
          void writeChain.then(finish, finish);
        });

        if (drainTimedOut && !writeError) {
          writeError = new Error("Recording disk write drain timed out");
          aborted = true;
          options.onError?.(writeError);
        }

        const out = await releaseRustRecording(Boolean(writeError || aborted));
        if (autoStopReason && !autoStopNotified) {
          autoStopNotified = true;
          options.onAutoStop?.(autoStopReason, out);
        }
        return out;
      })();
      return finalizePromise;
    };

    const failAndAutoStop = (err: Error) => {
      if (writeError) return;
      writeError = err;
      aborted = true;
      acceptingChunks = false;
      options.onError?.(err);
      void finalizeNative(err.message);
    };

    recorder.ondataavailable = (ev) => {
      if (!acceptingChunks || aborted || writeError || ev.data.size === 0) return;
      const blob = ev.data;
      const blobSize = blob.size;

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
          if (aborted || writeError) return;
          const buf = await blob.arrayBuffer();
          if (aborted || writeError) return;
          seq += 1;
          await withTimeout(
            invoke("recording_append_chunk", buf, {
              headers: {
                "x-recording-id": handle.recording_id,
                "x-chunk-seq": String(seq),
              },
            }),
            chunkWriteTimeoutMs,
            "Recording chunk disk write timed out"
          );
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

    // P2-02: Handle natural MediaRecorder stop (e.g. screen share or camera ended)
    recorder.onstop = () => {
      resolveStopWaiters();
      if (!userStopping && !finalizing && !finalizePromise) {
        void finalizeNative("Recording stopped automatically (media stream ended)");
      }
    };

    recorder.onerror = () => {
      failAndAutoStop(new Error("MediaRecorder encountered an internal error"));
    };

    cleanupTrackWatchers = bindStreamAllTracksEnded(stream, () => {
      if (!userStopping && !finalizing && !finalizePromise) {
        void finalizeNative("Recording stopped automatically (media stream ended)");
      }
    });

    try {
      recorder.start(2000);
    } catch (startErr) {
      cleanupTrackWatchers();
      writeError = startErr instanceof Error ? startErr : new Error(String(startErr));
      aborted = true;
      acceptingChunks = false;
      await releaseRustRecording(true).catch(() => {});
      throw startErr;
    }

    return {
      id: handle.recording_id,
      stop: () => finalizeNative(),
    };
  }

  // --- Web Edition Recording (P2-02 natural end + P2-03 strict memory ceiling) ---
  const maxWebBytes = Math.max(
    1,
    options.maxWebRecordingBytes ?? DEFAULT_MAX_WEB_RECORDING_BYTES
  );
  const chunks: Blob[] = [];
  let accumulatedBytes = 0;
  let acceptingWebChunks = true;
  let webUserStopping = false;
  let webFinalizing = false;
  let webAutoStopNotified = false;
  let webFinalizePromise: Promise<RecordingStopOutput> | null = null;
  let cleanupWebTrackWatchers: () => void = () => {};

  const finalizeWeb = (
    autoStopReason?: string
  ): Promise<RecordingStopOutput> => {
    if (webFinalizePromise) return webFinalizePromise;
    // Guard synchronously BEFORE entering async IIFE so synchronous recorder.onstop cannot re-enter!
    webFinalizing = true;
    if (!autoStopReason) {
      webUserStopping = true;
    }
    cleanupWebTrackWatchers();

    webFinalizePromise = (async () => {
      await stopRecorderWithTimeout();
      acceptingWebChunks = false;

      const blob = new Blob(chunks, { type: mimeType });
      chunks.length = 0;
      const filename =
        blob.size > 0
          ? `meetdx_${roomId}_${Math.floor(Date.now() / 1000)}.webm`
          : "";

      if (
        blob.size > 0 &&
        typeof document !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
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
      if (autoStopReason && !webAutoStopNotified) {
        webAutoStopNotified = true;
        options.onAutoStop?.(autoStopReason, out);
      }
      return out;
    })();
    return webFinalizePromise;
  };

  recorder.ondataavailable = (ev) => {
    if (!acceptingWebChunks || ev.data.size === 0) return;

    // P2-03: Strict ceiling check BEFORE pushing chunk so retained bytes NEVER exceed maxWebBytes
    if (accumulatedBytes + ev.data.size > maxWebBytes) {
      acceptingWebChunks = false;
      void finalizeWeb(
        "Web recording memory limit reached; stopped before exceeding limit."
      );
      return;
    }

    chunks.push(ev.data);
    accumulatedBytes += ev.data.size;

    if (accumulatedBytes >= maxWebBytes) {
      acceptingWebChunks = false;
      void finalizeWeb(
        "Web recording memory limit reached; recording saved automatically."
      );
    }
  };

  recorder.onstop = () => {
    resolveStopWaiters();
    if (!webUserStopping && !webFinalizing && !webFinalizePromise) {
      void finalizeWeb("Recording stopped automatically (media stream ended)");
    }
  };

  recorder.onerror = () => {
    acceptingWebChunks = false;
    const err = new Error("Web MediaRecorder encountered an internal error");
    options.onError?.(err);
    void finalizeWeb(err.message);
  };

  cleanupWebTrackWatchers = bindStreamAllTracksEnded(stream, () => {
    if (!webUserStopping && !webFinalizing && !webFinalizePromise) {
      void finalizeWeb("Recording stopped automatically (media stream ended)");
    }
  });

  recorder.start(2000);
  const webRecId = `web_${Date.now()}`;

  return {
    id: webRecId,
    stop: () => finalizeWeb(),
  };
}
