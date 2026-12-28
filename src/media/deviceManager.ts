export interface MediaDeviceList {
  cameras: MediaDeviceInfo[];
  microphones: MediaDeviceInfo[];
  speakers: MediaDeviceInfo[];
}

import type { NoiseSuppressionMode } from "./audio/audioTypes";

export interface CameraMicSelection {
  cameraId: string;
  microphoneId: string;
  speakerId: string;
  audioEnabled: boolean;
  videoEnabled: boolean;
  noiseSuppressionMode?: NoiseSuppressionMode;
}

export const DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS = 10_000;

export class MediaAcquireTimeoutError extends Error {
  public readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(
      message ??
        `Camera/microphone acquisition timed out after ${timeoutMs}ms. Please check device permissions and retry.`
    );
    this.name = "MediaAcquireTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export interface OpenMediaOptions {
  signal?: AbortSignal;
  onPartialStream?: (stream: MediaStream) => void;
  /** Maximum wait time (ms) for getUserMedia() before aborting and allowing retry */
  timeoutMs?: number;
}

export async function enumerateAvDevices(): Promise<MediaDeviceList> {
  if (!navigator.mediaDevices?.enumerateDevices) {
    return { cameras: [], microphones: [], speakers: [] };
  }
  const devices = await navigator.mediaDevices.enumerateDevices();
  return {
    cameras: devices.filter((d) => d.kind === "videoinput"),
    microphones: devices.filter((d) => d.kind === "audioinput"),
    speakers: devices.filter((d) => d.kind === "audiooutput"),
  };
}

/**
 * A-01 (v0.8.0): Builds audio constraints for the 4 noise suppression modes while preserving AEC.
 * - `standard`: requests native `noiseSuppression: true`
 * - `strong` / `auto`: requests `noiseSuppression: false` so local RNNoise WASM avoids double-processing
 * - `off`: requests `noiseSuppression: false` while retaining `echoCancellation: true`
 */
export function buildAudioConstraint(
  microphoneId?: string,
  noiseSuppressionMode: NoiseSuppressionMode = "standard"
): MediaTrackConstraints {
  const wantNativeNs = noiseSuppressionMode === "standard";
  const base: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: wantNativeNs,
    autoGainControl: true,
  };
  return microphoneId
    ? {
        deviceId: { exact: microphoneId },
        ...base,
      }
    : base;
}

export function inspectAudioTrackCapabilitiesAndSettings(stream: MediaStream | null): {
  supportsNoiseSuppressionConstraint: boolean;
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  sampleRate: number | null;
  channelCount: number | null;
} {
  const supportsNs = Boolean(
    typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getSupportedConstraints === "function" &&
      navigator.mediaDevices.getSupportedConstraints().noiseSuppression
  );
  const tr = stream?.getAudioTracks().find((t) => t.readyState === "live") ?? stream?.getAudioTracks()[0] ?? null;
  const s = tr && typeof tr.getSettings === "function" ? tr.getSettings() : {};
  return {
    supportsNoiseSuppressionConstraint: supportsNs,
    echoCancellation: typeof s.echoCancellation === "boolean" ? s.echoCancellation : null,
    noiseSuppression: typeof s.noiseSuppression === "boolean" ? s.noiseSuppression : null,
    autoGainControl: typeof s.autoGainControl === "boolean" ? s.autoGainControl : null,
    sampleRate: typeof s.sampleRate === "number" ? s.sampleRate : null,
    channelCount: typeof s.channelCount === "number" ? s.channelCount : null,
  };
}

function buildVideoConstraint(cameraId?: string): MediaTrackConstraints {
  return cameraId
    ? {
        deviceId: { exact: cameraId },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      }
    : {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      };
}

function stopStreamQuietly(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
}

/**
 * P2-02 (v0.5.23): Races `navigator.mediaDevices.getUserMedia()` against BOTH
 * `AbortSignal` cancellation AND a hard `timeoutMs` ceiling.
 * If the browser promise eventually resolves AFTER abort or timeout, immediately
 * stops all tracks on the late-arriving stream to prevent hardware/camera leaks.
 */
function acquireGetUserMediaBounded(
  constraints: MediaStreamConstraints,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS
): Promise<MediaStream | null> {
  if (signal?.aborted) {
    return Promise.resolve(null);
  }
  const effectiveTimeoutMs = Math.max(20, timeoutMs);

  return new Promise<MediaStream | null>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(null);
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new MediaAcquireTimeoutError(effectiveTimeoutMs));
    }, effectiveTimeoutMs);

    let gumPromise: Promise<MediaStream>;
    try {
      gumPromise = navigator.mediaDevices.getUserMedia(constraints);
    } catch (syncErr) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(syncErr);
      }
      return;
    }

    gumPromise.then(
      (stream) => {
        if (settled || signal?.aborted) {
          stopStreamQuietly(stream);
          if (!settled) {
            settled = true;
            cleanup();
            resolve(null);
          }
          return;
        }
        settled = true;
        cleanup();
        resolve(stream);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

async function tryAcquireSingleKind(
  kind: "audio" | "video",
  specificDeviceId: string | undefined,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  noiseSuppressionMode: NoiseSuppressionMode = "standard"
): Promise<MediaStream | null> {
  if (signal?.aborted) {
    return null;
  }
  const primaryConstraint =
    kind === "audio"
      ? { audio: buildAudioConstraint(specificDeviceId, noiseSuppressionMode), video: false }
      : { audio: false, video: buildVideoConstraint(specificDeviceId) };
  try {
    const st = await acquireGetUserMediaBounded(primaryConstraint, signal, timeoutMs);
    if (!st || signal?.aborted) {
      stopStreamQuietly(st);
      return null;
    }
    return st;
  } catch (err) {
    if (err instanceof MediaAcquireTimeoutError) {
      throw err;
    }
    if (!specificDeviceId || signal?.aborted) {
      return null;
    }
    // If an exact saved deviceId was unplugged, fall back to system default for that kind
    const defaultConstraint =
      kind === "audio"
        ? { audio: buildAudioConstraint(undefined, noiseSuppressionMode), video: false }
        : { audio: false, video: buildVideoConstraint(undefined) };
    try {
      const st = await acquireGetUserMediaBounded(defaultConstraint, signal, timeoutMs);
      if (!st || signal?.aborted) {
        stopStreamQuietly(st);
        return null;
      }
      return st;
    } catch (fallbackErr) {
      if (fallbackErr instanceof MediaAcquireTimeoutError) {
        throw fallbackErr;
      }
      return null;
    }
  }
}

/**
 * P2-03 & P2-06 (v0.2.24) + P2-02 (v0.5.23): Full fallback matrix with AbortSignal
 * cancellation and bounded timeout protection:
 *   1. Camera + Microphone (single combined request)
 *   2. Microphone only (camera missing/busy/denied)
 *   3. Camera only (microphone missing/busy/denied)
 *   4. Neither (returns null for listen-only mode)
 * If getUserMedia() hangs past `timeoutMs`, throws `MediaAcquireTimeoutError` and
 * automatically stops any late-arriving streams.
 */
export async function openCameraMicStream(
  sel: Partial<CameraMicSelection>,
  options?: OpenMediaOptions
): Promise<MediaStream | null> {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS;
  if (!navigator.mediaDevices?.getUserMedia || signal?.aborted) {
    return null;
  }

  let stream: MediaStream | null = null;
  try {
    stream = await acquireGetUserMediaBounded(
      {
        audio: buildAudioConstraint(sel.microphoneId, sel.noiseSuppressionMode ?? "standard"),
        video: buildVideoConstraint(sel.cameraId),
      },
      signal,
      timeoutMs
    );
    if (!stream || signal?.aborted) {
      stopStreamQuietly(stream);
      return null;
    }
  } catch (primaryErr) {
    if (primaryErr instanceof MediaAcquireTimeoutError) {
      throw primaryErr;
    }
    if (signal?.aborted) {
      return null;
    }
    const audioStream = await tryAcquireSingleKind("audio", sel.microphoneId, signal, timeoutMs, sel.noiseSuppressionMode ?? "standard");
    if (signal?.aborted) {
      stopStreamQuietly(audioStream);
      return null;
    }

    // Immediately register partial audio stream & wire abort handler while video acquisition runs
    let onAbortPartial: (() => void) | null = null;
    if (audioStream) {
      if (sel.audioEnabled === false) {
        audioStream.getAudioTracks().forEach((t) => {
          t.enabled = false;
        });
      }
      options?.onPartialStream?.(audioStream);
      if (signal) {
        onAbortPartial = () => stopStreamQuietly(audioStream);
        signal.addEventListener("abort", onAbortPartial, { once: true });
      }
    }

    let videoStream: MediaStream | null = null;
    try {
      videoStream = await tryAcquireSingleKind("video", sel.cameraId, signal, timeoutMs);
    } catch (videoErr) {
      if (videoErr instanceof MediaAcquireTimeoutError) {
        stopStreamQuietly(audioStream);
        throw videoErr;
      }
      videoStream = null;
    } finally {
      if (signal && onAbortPartial) {
        signal.removeEventListener("abort", onAbortPartial);
      }
    }

    if (signal?.aborted) {
      stopStreamQuietly(audioStream);
      stopStreamQuietly(videoStream);
      return null;
    }

    if (audioStream && videoStream) {
      const tracks = [...audioStream.getAudioTracks(), ...videoStream.getVideoTracks()];
      stream = new MediaStream(tracks);
    } else if (audioStream) {
      stream = audioStream;
    } else if (videoStream) {
      stream = videoStream;
    } else {
      return null;
    }
  }

  if (signal?.aborted) {
    stopStreamQuietly(stream);
    return null;
  }

  if (sel.audioEnabled === false) {
    stream.getAudioTracks().forEach((t) => {
      t.enabled = false;
    });
  }
  if (sel.videoEnabled === false) {
    stream.getVideoTracks().forEach((t) => {
      t.enabled = false;
    });
  }
  return stream;
}

/**
 * P2-04 (v0.2.22): Reads the actual hardware device IDs reported by the acquired tracks
 * via `MediaStreamTrack.getSettings().deviceId`.
 */
export function extractStreamDeviceIds(stream: MediaStream | null): {
  cameraId: string;
  microphoneId: string;
} {
  if (!stream) {
    return { cameraId: "", microphoneId: "" };
  }
  const videoTrack = stream.getVideoTracks().find((tr) => tr.readyState === "live") ?? stream.getVideoTracks()[0];
  const audioTrack = stream.getAudioTracks().find((tr) => tr.readyState === "live") ?? stream.getAudioTracks()[0];
  const cameraId =
    typeof videoTrack?.getSettings === "function"
      ? (videoTrack.getSettings().deviceId ?? "")
      : "";
  const microphoneId =
    typeof audioTrack?.getSettings === "function"
      ? (audioTrack.getSettings().deviceId ?? "")
      : "";
  return { cameraId, microphoneId };
}

export async function applySpeakerDevice(
  el: HTMLMediaElement | null,
  speakerId: string
): Promise<void> {
  if (!el || !speakerId) return;
  const sinkEl = el as HTMLMediaElement & {
    setSinkId?: (id: string) => Promise<void>;
  };
  if (typeof sinkEl.setSinkId === "function") {
    await sinkEl.setSinkId(speakerId).catch(() => {});
  }
}

export function createMicLevelMonitor(
  stream: MediaStream,
  onLevel: (level: number) => void
): () => void {
  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack || typeof AudioContext === "undefined") {
    onLevel(0);
    return () => {};
  }

  const ctx = new AudioContext();
  const source = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);
  let stopped = false;

  const tick = () => {
    if (stopped) return;
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = Math.abs(data[i] - 128) / 128;
      if (v > peak) peak = v;
    }
    onLevel(Math.min(1, peak * 1.6));
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  return () => {
    stopped = true;
    source.disconnect();
    void ctx.close().catch(() => {});
  };
}
