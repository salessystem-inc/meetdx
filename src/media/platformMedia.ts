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
export const DEFAULT_RECORDING_START_TIMEOUT_MS = 15_000;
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

export type RecordingOutcomeKind =
  | "saved"
  | "download_started"
  | "partial"
  | "partial_download_started"
  | "pending_salvage"
  | "failed_recoverable"
  | "failed";

export interface NativeRecordingStatus {
  recording_id: string;
  state:
    | "active"
    | "finalizing"
    | "salvaging"
    | "committed"
    | "partial_salvaged"
    | "failed_recoverable"
    | "aborted_empty"
    | "failed"
    | "unknown";
  final_path: string | null;
  total_bytes: number;
  error: string | null;
}

export interface RecordingStopOutput {
  outcome: RecordingOutcomeKind;
  recordingId?: string;
  location: string;
  totalBytes: number;
  downloadUrl?: string;
  partial?: boolean;
  error?: string;
}

export interface ActiveLocalRecording {
  id: string;
  mimeType?: string;
  canPause?: boolean;
  pause?: () => boolean;
  resume?: () => boolean;
  stop: () => Promise<RecordingStopOutput>;
}

export interface StartRecordingOptions {
  preferredMimeType?: string;
  videoBitsPerSecond?: number;
  audioBitsPerSecond?: number;
  /** Web edition strict byte ceiling (overflowing chunks are never pushed into RAM) */
  maxWebRecordingBytes?: number;
  /** Native edition cap on queued in-memory bytes awaiting Rust disk writes */
  maxPendingNativeWriteBytes?: number;
  /** Native edition cap on queued chunk count awaiting Rust disk writes */
  maxPendingNativeWriteChunks?: number;
  /** Timeout for native `recording_start` IPC (ms) */
  startTimeoutMs?: number;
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
      version: "0.10.20",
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

/**
 * P2-03 & P2-04 (v0.2.30): Queries Rust's OutcomeStore / active slot for a recording's authoritative state.
 */
export async function queryNativeRecordingStatus(
  recordingId: string,
  timeoutMs = 2000
): Promise<NativeRecordingStatus | null> {
  if (!isTauriRuntime() || !recordingId) return null;
  try {
    return await withTimeout(
      invoke<NativeRecordingStatus>("recording_status", { recordingId }),
      Math.max(100, timeoutMs),
      "Recording status query timed out"
    );
  } catch {
    return null;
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
  signal?: AbortSignal;
}): Promise<ActiveScreenShare> {
  if (options?.signal?.aborted) {
    throw new DOMException("Screen share aborted", "AbortError");
  }

  if (isTauriRuntime() && options?.sourceId) {
    const native: ActiveNativeShare = await startNativeScreenShare({
      sourceId: options.sourceId,
      targetFps: options.targetFps ?? 20,
      maxWidth: options.maxWidth ?? 1920,
      includeSystemAudio: options.includeSystemAudio ?? false,
      isolateWindowAudio: options.isolateWindowAudio ?? true,
      signal: options.signal,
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

  if (options?.signal?.aborted) {
    for (const track of stream.getTracks()) {
      track.stop();
    }
    throw new DOMException("Screen share aborted", "AbortError");
  }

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

type RecorderStopOutcome = "stopped" | "timeout" | "error";

/**
 * P1-01, P2-02, P2-03 (v0.2.27): Hardened local recording for both Tauri Native and Web:
 *  - `stopRecorderWithTimeout()` returns `"stopped" | "timeout" | "error"`, NEVER misclassifying
 *    a timed-out or failed MediaRecorder stop as a clean normal save (P1-01).
 *  - Native `recording_start` has a bounded timeout and aborts any late-resolving Rust handle (P2-03).
 *  - Web mode tracks `webPartialReason` and blocks `ondataavailable` re-entry during `finalizeWeb()`,
 *    ensuring a final chunk exceeding `maxWebRecordingBytes` always reports `partial: true, error`
 *    while preserving all prior chunks cleanly (P2-02).
 */
export async function startPlatformRecording(
  roomId: string,
  stream: MediaStream,
  options: StartRecordingOptions = {}
): Promise<ActiveLocalRecording> {
  const preferred = options.preferredMimeType;
  const mimeType =
    preferred &&
    typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function" &&
    MediaRecorder.isTypeSupported(preferred)
      ? preferred
      : selectRecordingMimeType();
  const recorderOpts: MediaRecorderOptions = { mimeType };
  if (typeof options.videoBitsPerSecond === "number" && options.videoBitsPerSecond > 0) {
    recorderOpts.videoBitsPerSecond = options.videoBitsPerSecond;
  }
  if (typeof options.audioBitsPerSecond === "number" && options.audioBitsPerSecond > 0) {
    recorderOpts.audioBitsPerSecond = options.audioBitsPerSecond;
  }
  const recorder = new MediaRecorder(stream, recorderOpts);
  const canPauseRecorder =
    typeof recorder.pause === "function" && typeof recorder.resume === "function";
  const pauseRecorder = (): boolean => {
    if (!canPauseRecorder || recorder.state !== "recording") return false;
    try { recorder.pause(); return true; } catch { return false; }
  };
  const resumeRecorder = (): boolean => {
    if (!canPauseRecorder || recorder.state !== "paused") return false;
    try { recorder.resume(); return true; } catch { return false; }
  };
  const startTimeoutMs = Math.max(
    20,
    options.startTimeoutMs ?? DEFAULT_RECORDING_START_TIMEOUT_MS
  );
  const chunkWriteTimeoutMs = Math.max(
    20,
    options.chunkWriteTimeoutMs ?? DEFAULT_RECORDING_CHUNK_WRITE_TIMEOUT_MS
  );
  const finalizeTimeoutMs = Math.max(
    20,
    options.finalizeTimeoutMs ?? DEFAULT_RECORDING_FINALIZE_TIMEOUT_MS
  );

  let stopWaiters: Array<(outcome: RecorderStopOutcome) => void> = [];
  const resolveStopWaiters = (outcome: RecorderStopOutcome) => {
    const list = stopWaiters.splice(0, stopWaiters.length);
    for (const fn of list) {
      fn(outcome);
    }
  };

  const stopRecorderWithTimeout = (): Promise<RecorderStopOutcome> => {
    if (recorder.state === "inactive") {
      return Promise.resolve("stopped");
    }
    return new Promise<RecorderStopOutcome>((resolve) => {
      let settled = false;
      const done = (outcome: RecorderStopOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => done("timeout"), finalizeTimeoutMs);
      stopWaiters.push(done);
      try {
        recorder.stop();
      } catch {
        done("error");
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

    // P2-03: Timeout-bounded recording_start IPC with compensating abort if handle arrives late
    let startTimedOut = false;
    const rawStartPromise = invoke<{
      recording_id: string;
      part_path: string;
      final_path: string;
    }>("recording_start", {
      req: { room_id: roomId, mime_type: mimeType, custom_dir: null },
    });
    rawStartPromise
      .then((lateHandle) => {
        if (startTimedOut && lateHandle?.recording_id) {
          void invoke("recording_abort", {
            recordingId: lateHandle.recording_id,
          }).catch(() => {});
        }
      })
      .catch(() => {});

    let handle: { recording_id: string; part_path: string; final_path: string };
    try {
      handle = await withTimeout(
        rawStartPromise,
        startTimeoutMs,
        "Recording start IPC timed out"
      );
    } catch (startIpcErr) {
      startTimedOut = true;
      throw startIpcErr;
    }

    let seq = 0;
    let pendingWriteBytes = 0;
    let pendingWriteChunks = 0;
    let writeChain: Promise<void> = Promise.resolve();
    let writeError: Error | null = null;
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
      let stopAttempted = false;
      if (!isErrorPath) {
        stopAttempted = true;
        try {
          const result = await withTimeout(
            invoke<{ final_path: string; total_bytes: number }>("recording_stop", {
              recordingId: handle.recording_id,
            }),
            finalizeTimeoutMs,
            "Recording finalize IPC timed out"
          );
          // P2-04 (v0.2.34): NEVER classify a 0-byte native recording as "saved"
          if (!result || !result.final_path || result.total_bytes <= 0) {
            return {
              outcome: "failed",
              recordingId: handle.recording_id,
              location: "",
              totalBytes: 0,
              partial: true,
              error: "No recording data was captured (0 bytes)",
            };
          }
          return {
            outcome: "saved",
            recordingId: handle.recording_id,
            location: result.final_path,
            totalBytes: result.total_bytes,
          };
        } catch (stopErr) {
          writeError = stopErr instanceof Error ? stopErr : new Error(String(stopErr));
          aborted = true;
        }
      }

      let salvaged: { final_path: string; total_bytes: number } | null = null;
      let abortFailed = false;
      let abortIndicatedBusy = false;
      try {
        const abortRes = await withTimeout(
          invoke<{ final_path: string; total_bytes: number } | null>("recording_abort", {
            recordingId: handle.recording_id,
          }),
          finalizeTimeoutMs,
          "Recording abort IPC timed out"
        );
        if (abortRes && typeof abortRes.final_path === "string" && abortRes.total_bytes > 0) {
          salvaged = abortRes;
        }
      } catch (abortErr) {
        abortFailed = true;
        const abortMsg = abortErr instanceof Error ? abortErr.message : String(abortErr);
        if (abortMsg.includes("abort signaled") || abortMsg.includes("timed out")) {
          abortIndicatedBusy = true;
        }
      }

      const errMsg = writeError?.message ?? "Recording aborted due to write error";

      if (salvaged) {
        return {
          outcome: "partial",
          recordingId: handle.recording_id,
          location: salvaged.final_path,
          totalBytes: salvaged.total_bytes,
          partial: true,
          error: errMsg,
        };
      }

      const shouldQueryStatus = stopAttempted || seq > 0 || abortFailed;
      const snap = shouldQueryStatus
        ? await queryNativeRecordingStatus(
            handle.recording_id,
            Math.min(2000, finalizeTimeoutMs)
          )
        : null;

      if (snap) {
        if (snap.state === "committed") {
          // P2-04: Committed snapshot MUST have > 0 bytes to be classified as "saved"
          if (snap.final_path && snap.total_bytes > 0) {
            return {
              outcome: "saved",
              recordingId: handle.recording_id,
              location: snap.final_path,
              totalBytes: snap.total_bytes,
            };
          }
          return {
            outcome: "failed",
            recordingId: handle.recording_id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: "No recording data was captured (0 bytes)",
          };
        }
        if (snap.state === "partial_salvaged" && snap.final_path && snap.total_bytes > 0) {
          return {
            outcome: "partial",
            recordingId: handle.recording_id,
            location: snap.final_path,
            totalBytes: snap.total_bytes,
            partial: true,
            error: snap.error ?? errMsg,
          };
        }
        if (
          snap.state === "active" ||
          snap.state === "finalizing" ||
          snap.state === "salvaging"
        ) {
          return {
            outcome: "pending_salvage",
            recordingId: handle.recording_id,
            location: handle.part_path,
            totalBytes: 0,
            partial: true,
            error: errMsg,
          };
        }
        // P2-05 (v0.2.35): Preserve recoverable .part path & size if commit failed with >0 bytes on disk!
        if (
          (snap.state === "failed_recoverable" || snap.state === "failed") &&
          snap.final_path &&
          snap.total_bytes > 0
        ) {
          return {
            outcome: "failed_recoverable",
            recordingId: handle.recording_id,
            location: snap.final_path,
            totalBytes: snap.total_bytes,
            partial: true,
            error: snap.error ?? errMsg,
          };
        }
        if (
          snap.state === "failed" ||
          snap.state === "failed_recoverable" ||
          snap.state === "aborted_empty"
        ) {
          return {
            outcome: "failed",
            recordingId: handle.recording_id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: snap.error ?? errMsg,
          };
        }
      }

      // P2-03 (v0.2.34): If stop was attempted or chunks were written and we could NOT confirm
      // a definitive failure from Rust (e.g. `recording_status` timed out or returned "unknown"),
      // NEVER falsely declare "failed" — keep as "pending_salvage" so polling / user recheck resolves it!
      if (abortIndicatedBusy || shouldQueryStatus) {
        return {
          outcome: "pending_salvage",
          recordingId: handle.recording_id,
          location: handle.part_path,
          totalBytes: 0,
          partial: true,
          error: errMsg,
        };
      }

      return {
        outcome: "failed",
        recordingId: handle.recording_id,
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
      finalizing = true;
      if (!autoStopReason) {
        userStopping = true;
      }
      cleanupTrackWatchers();

      finalizePromise = (async () => {
        const stopOutcome = await stopRecorderWithTimeout();
        acceptingChunks = false;

        // P1-01: Treat MediaRecorder stop timeout or exception as partial/abnormal, NEVER normal save!
        if (stopOutcome === "timeout") {
          aborted = true;
          if (!writeError) {
            writeError = new Error(
              "MediaRecorder stop timed out; final recording chunk may be missing"
            );
            options.onError?.(writeError);
          }
        } else if (stopOutcome === "error") {
          aborted = true;
          if (!writeError) {
            writeError = new Error(
              "MediaRecorder stop threw an error; final recording chunk may be missing"
            );
            options.onError?.(writeError);
          }
        }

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
      if (!finalizing && !finalizePromise) {
        void finalizeNative(err.message);
      }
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

    recorder.onstop = () => {
      resolveStopWaiters("stopped");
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
      mimeType,
      canPause: canPauseRecorder,
      pause: pauseRecorder,
      resume: resumeRecorder,
      stop: () => finalizeNative(),
    };
  }

  // --- Web Edition Recording (P1-01 stop outcome + P2-02 unified partial reason & zero re-entry) ---
  const webRecId = `web_${Date.now()}`;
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
  let webPartialReason: string | null = null;
  let webFinalizePromise: Promise<RecordingStopOutput> | null = null;
  let cleanupWebTrackWatchers: () => void = () => {};

  const finalizeWeb = (
    autoStopReason?: string,
    isAbnormalAutoStop = false
  ): Promise<RecordingStopOutput> => {
    if (webFinalizePromise) return webFinalizePromise;
    webFinalizing = true;
    if (!autoStopReason) {
      webUserStopping = true;
    }
    if (isAbnormalAutoStop && autoStopReason && !webPartialReason) {
      webPartialReason = autoStopReason;
    }
    cleanupWebTrackWatchers();

    webFinalizePromise = (async () => {
      const stopOutcome = await stopRecorderWithTimeout();
      acceptingWebChunks = false;

      if (stopOutcome === "timeout" && !webPartialReason) {
        webPartialReason =
          "MediaRecorder stop timed out; final recording chunk may be missing";
        options.onError?.(new Error(webPartialReason));
      } else if (stopOutcome === "error" && !webPartialReason) {
        webPartialReason =
          "MediaRecorder stop threw an error; final recording chunk may be missing";
        options.onError?.(new Error(webPartialReason));
      }

      const blob = new Blob(chunks, { type: mimeType });
      chunks.length = 0;
      const filename =
        blob.size > 0
          ? `meetdx_${roomId}_${Math.floor(Date.now() / 1000)}.webm`
          : "";

      let downloadUrl: string | undefined;
      if (blob.size > 0 && typeof URL.createObjectURL === "function") {
        downloadUrl = URL.createObjectURL(blob);
        if (typeof document !== "undefined") {
          const a = document.createElement("a");
          a.href = downloadUrl;
          a.download = filename;
          a.click();
        }
      }

      // P2-05 (v0.2.34): Web browser cannot confirm OS disk save completion ->
      // use "download_started" for clean completion and "partial_download_started" for partial recordings,
      // retaining `downloadUrl` so the user can re-download if they cancelled the browser dialog!
      const abnormalReason = webPartialReason;
      const webOutcome: RecordingOutcomeKind =
        blob.size === 0
          ? "failed"
          : abnormalReason
            ? "partial_download_started"
            : "download_started";
      const out: RecordingStopOutput = {
        outcome: webOutcome,
        recordingId: webRecId,
        location: filename,
        totalBytes: blob.size,
        ...(downloadUrl ? { downloadUrl } : {}),
        ...(abnormalReason || blob.size === 0
          ? {
              partial: true,
              error: abnormalReason ?? "No recording data was captured",
            }
          : {}),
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

    // P2-02 & P2-03: Strict ceiling BEFORE push. Never re-enter finalizeWeb() if already finalizing!
    if (accumulatedBytes + ev.data.size > maxWebBytes) {
      acceptingWebChunks = false;
      const limitMsg =
        "Web recording memory limit reached; final chunk truncated to stay within limit.";
      webPartialReason = limitMsg;
      if (!webFinalizing && !webFinalizePromise) {
        void finalizeWeb(limitMsg, true);
      }
      return;
    }

    chunks.push(ev.data);
    accumulatedBytes += ev.data.size;

    if (accumulatedBytes >= maxWebBytes) {
      acceptingWebChunks = false;
      const limitMsg =
        "Web recording memory limit reached; recording download started automatically.";
      webPartialReason = limitMsg;
      if (!webFinalizing && !webFinalizePromise) {
        void finalizeWeb(limitMsg, true);
      }
    }
  };

  recorder.onstop = () => {
    resolveStopWaiters("stopped");
    if (!webUserStopping && !webFinalizing && !webFinalizePromise) {
      // Natural stream end is a normal completion, NOT partial truncation!
      void finalizeWeb("Recording stopped automatically (media stream ended)", false);
    }
  };

  recorder.onerror = () => {
    acceptingWebChunks = false;
    const err = new Error("Web MediaRecorder encountered an internal error");
    webPartialReason = err.message;
    options.onError?.(err);
    if (!webFinalizing && !webFinalizePromise) {
      void finalizeWeb(err.message, true);
    }
  };

  cleanupWebTrackWatchers = bindStreamAllTracksEnded(stream, () => {
    if (!webUserStopping && !webFinalizing && !webFinalizePromise) {
      void finalizeWeb("Recording stopped automatically (media stream ended)", false);
    }
  });

  recorder.start(2000);

  return {
    id: webRecId,
    mimeType,
    canPause: canPauseRecorder,
    pause: pauseRecorder,
    resume: resumeRecorder,
    stop: () => finalizeWeb(),
  };
}
