import { Channel, invoke } from "@tauri-apps/api/core";
import { parseMediaPacket } from "./binaryProtocol";
import { NativeAudioBridge } from "./nativeAudioBridge";
import { NativeVideoBridge } from "./nativeVideoBridge";

export interface CaptureSourceInfo {
  id: string;
  kind: "display" | "window" | "portal_picker";
  title: string;
  width: number;
  height: number;
  is_primary: boolean;
  thumbnail_data_url: string | null;
}

interface CaptureSessionInfo {
  session_id: string;
  negotiated_width: number;
  negotiated_height: number;
  restore_token: string | null;
}

interface AudioSessionInfo {
  session_id: string;
  sample_rate: number;
  channels: number;
}

export interface StartNativeShareOptions {
  sourceId: string;
  targetFps?: number;
  maxWidth?: number;
  captureCursor?: boolean;
  excludeSelfWindow?: boolean;
  includeSystemAudio?: boolean;
  isolateWindowAudio?: boolean;
  mixMicrophoneTrack?: MediaStreamTrack | null;
  signal?: AbortSignal;
}

export interface ActiveNativeShare {
  stream: MediaStream;
  videoTrack: MediaStreamTrack;
  audioTrack: MediaStreamTrack | null;
  attachToPeerConnection: (pc: RTCPeerConnection) => RTCRtpSender[];
  detachFromPeerConnection: (pc: RTCPeerConnection, senders: RTCRtpSender[]) => void;
  setSystemVolume: (gain: number) => void;
  stop: () => Promise<void>;
}

export async function listNativeCaptureSources(): Promise<CaptureSourceInfo[]> {
  return invoke<CaptureSourceInfo[]>("media_list_sources", {
    includeThumbnails: false,
  });
}

function createAbortError(): Error {
  return new DOMException("Native screen share aborted", "AbortError");
}

/**
 * P2-05 (v0.2.27): Supports `AbortSignal` across multi-stage native capture startup
 * (screen capture -> system audio bridge -> system audio capture). If aborted while
 * system audio is pending, already-started screen capture is stopped immediately.
 * In `stop()`, screen & audio stop IPCs run in parallel via `Promise.allSettled`
 * so one failing/stalling never blocks stopping the other.
 */
export async function startNativeScreenShare(
  options: StartNativeShareOptions
): Promise<ActiveNativeShare> {
  const signal = options.signal;
  if (signal?.aborted) {
    throw createAbortError();
  }

  const targetFps = options.targetFps ?? 20;
  const maxWidth = options.maxWidth ?? 1920;

  let videoBridge: NativeVideoBridge | null = null;
  let audioBridge: NativeAudioBridge | null = null;
  let screenSessionId: string | null = null;
  let audioSessionId: string | null = null;
  let cleanupStarted = false;

  const cleanupResources = async (): Promise<void> => {
    const sId = screenSessionId;
    const aId = audioSessionId;
    const vb = videoBridge;
    const ab = audioBridge;
    screenSessionId = null;
    audioSessionId = null;
    videoBridge = null;
    audioBridge = null;

    const tasks: Array<Promise<unknown>> = [];
    if (sId) {
      tasks.push(
        invoke("media_stop_screen_capture", { sessionId: sId }).catch(() => {})
      );
    }
    if (aId) {
      tasks.push(
        invoke("media_stop_system_audio", { sessionId: aId }).catch(() => {})
      );
    }
    if (vb) {
      tasks.push(vb.dispose().catch(() => {}));
    }
    if (ab) {
      tasks.push(ab.dispose().catch(() => {}));
    }
    await Promise.allSettled(tasks);
  };

  const onStartupAbort = () => {
    if (!cleanupStarted) {
      cleanupStarted = true;
      void cleanupResources();
    }
  };
  signal?.addEventListener("abort", onStartupAbort, { once: true });

  try {
    videoBridge = new NativeVideoBridge(
      Math.min(maxWidth, 1280),
      720,
      targetFps
    );

    const onFrame = new Channel<ArrayBuffer>();
    onFrame.onmessage = (raw) => {
      const parsed = parseMediaPacket(raw);
      if (parsed && parsed.kind === "video") {
        videoBridge?.pushFrame(parsed);
      }
    };

    const screenInfo = await invoke<CaptureSessionInfo>(
      "media_start_screen_capture",
      {
        req: {
          source_id: options.sourceId,
          target_fps: targetFps,
          max_width: maxWidth,
          capture_cursor: options.captureCursor ?? true,
          exclude_self_window: options.excludeSelfWindow ?? true,
          restore_token: null,
        },
        onFrame,
      }
    );
    screenSessionId = screenInfo.session_id;

    if (signal?.aborted) {
      throw createAbortError();
    }

    if (options.includeSystemAudio) {
      audioBridge = await NativeAudioBridge.create({
        sampleRate: 48_000,
        channels: 2,
        mixMicrophoneTrack: options.mixMicrophoneTrack ?? null,
      });

      if (signal?.aborted) {
        throw createAbortError();
      }

      const onAudio = new Channel<ArrayBuffer>();
      onAudio.onmessage = (raw) => {
        const parsed = parseMediaPacket(raw);
        if (parsed && parsed.kind === "audio") {
          audioBridge?.pushAudio(parsed);
        }
      };

      const targetSourceId =
        options.isolateWindowAudio && options.sourceId.startsWith("window:")
          ? options.sourceId
          : null;

      const audioInfo = await invoke<AudioSessionInfo>(
        "media_start_system_audio",
        {
          req: {
            target_source_id: targetSourceId,
            sample_rate: 48_000,
            channels: 2,
          },
          onAudio,
        }
      );
      audioSessionId = audioInfo.session_id;

      if (signal?.aborted) {
        throw createAbortError();
      }
    }

    signal?.removeEventListener("abort", onStartupAbort);

    if (!videoBridge) {
      throw createAbortError();
    }

    const activeVideoBridge = videoBridge;
    const activeAudioBridge = audioBridge;
    const tracks: MediaStreamTrack[] = [activeVideoBridge.track];
    if (activeAudioBridge) {
      tracks.push(activeAudioBridge.track);
    }
    const stream = new MediaStream(tracks);

    if ("contentHint" in activeVideoBridge.track) {
      activeVideoBridge.track.contentHint = "detail";
    }

    let stopPromise: Promise<void> | null = null;
    const stop = (): Promise<void> => {
      if (!stopPromise) {
        stopPromise = cleanupResources();
      }
      return stopPromise;
    };

    return {
      stream,
      videoTrack: activeVideoBridge.track,
      audioTrack: activeAudioBridge?.track ?? null,

      attachToPeerConnection(pc: RTCPeerConnection): RTCRtpSender[] {
        const senders: RTCRtpSender[] = [];
        for (const track of stream.getTracks()) {
          senders.push(pc.addTrack(track, stream));
        }
        return senders;
      },

      detachFromPeerConnection(
        pc: RTCPeerConnection,
        senders: RTCRtpSender[]
      ): void {
        for (const sender of senders) {
          try {
            pc.removeTrack(sender);
          } catch {
            // ignore
          }
        }
      },

      setSystemVolume(gain: number): void {
        activeAudioBridge?.setSystemVolume(gain);
      },

      stop,
    };
  } catch (err) {
    signal?.removeEventListener("abort", onStartupAbort);
    cleanupStarted = true;
    await cleanupResources();
    throw err;
  }
}
