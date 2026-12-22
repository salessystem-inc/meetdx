export interface MediaDeviceList {
  cameras: MediaDeviceInfo[];
  microphones: MediaDeviceInfo[];
  speakers: MediaDeviceInfo[];
}

export interface CameraMicSelection {
  cameraId: string;
  microphoneId: string;
  speakerId: string;
  audioEnabled: boolean;
  videoEnabled: boolean;
}

export interface OpenMediaOptions {
  signal?: AbortSignal;
  onPartialStream?: (stream: MediaStream) => void;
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

function buildAudioConstraint(microphoneId?: string): MediaTrackConstraints {
  return microphoneId
    ? {
        deviceId: { exact: microphoneId },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
    : {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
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

async function tryAcquireSingleKind(
  kind: "audio" | "video",
  specificDeviceId?: string,
  signal?: AbortSignal
): Promise<MediaStream | null> {
  if (signal?.aborted) {
    return null;
  }
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  const primaryConstraint =
    kind === "audio"
      ? { audio: buildAudioConstraint(specificDeviceId), video: false }
      : { audio: false, video: buildVideoConstraint(specificDeviceId) };
  try {
    const st = await gum(primaryConstraint);
    if (signal?.aborted) {
      stopStreamQuietly(st);
      return null;
    }
    return st;
  } catch {
    if (!specificDeviceId || signal?.aborted) {
      return null;
    }
    // If an exact saved deviceId was unplugged, fall back to system default for that kind
    const defaultConstraint =
      kind === "audio"
        ? { audio: buildAudioConstraint(undefined), video: false }
        : { audio: false, video: buildVideoConstraint(undefined) };
    try {
      const st = await gum(defaultConstraint);
      if (signal?.aborted) {
        stopStreamQuietly(st);
        return null;
      }
      return st;
    } catch {
      return null;
    }
  }
}

/**
 * P2-03 & P2-06 (v0.2.24): Full fallback matrix with AbortSignal cancellation:
 *   1) Camera + Microphone (single combined request)
 *   2) Microphone only (camera missing/busy/denied)
 *   3) Camera only (microphone missing/busy/denied)
 *   4) Neither (returns null for listen-only mode)
 * If cancelled mid-fallback (e.g. audio acquired while video permission is pending),
 * the already-acquired partial stream is stopped immediately on abort.
 */
export async function openCameraMicStream(
  sel: Partial<CameraMicSelection>,
  options?: OpenMediaOptions
): Promise<MediaStream | null> {
  const signal = options?.signal;
  if (!navigator.mediaDevices?.getUserMedia || signal?.aborted) {
    return null;
  }

  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: buildAudioConstraint(sel.microphoneId),
      video: buildVideoConstraint(sel.cameraId),
    });
    if (signal?.aborted) {
      stopStreamQuietly(stream);
      return null;
    }
  } catch {
    if (signal?.aborted) {
      return null;
    }
    const audioStream = await tryAcquireSingleKind("audio", sel.microphoneId, signal);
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
      videoStream = await tryAcquireSingleKind("video", sel.cameraId, signal);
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
