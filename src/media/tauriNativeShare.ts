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

export async function startNativeScreenShare(
  options: StartNativeShareOptions
): Promise<ActiveNativeShare> {
  const targetFps = options.targetFps ?? 20;
  const maxWidth = options.maxWidth ?? 1920;

  let videoBridge: NativeVideoBridge | null = null;
  let audioBridge: NativeAudioBridge | null = null;
  let screenSessionId: string | null = null;
  let audioSessionId: string | null = null;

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

    if (options.includeSystemAudio) {
      audioBridge = await NativeAudioBridge.create({
        sampleRate: 48_000,
        channels: 2,
        mixMicrophoneTrack: options.mixMicrophoneTrack ?? null,
      });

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
    }

    const tracks: MediaStreamTrack[] = [videoBridge.track];
    if (audioBridge) {
      tracks.push(audioBridge.track);
    }
    const stream = new MediaStream(tracks);

    if ("contentHint" in videoBridge.track) {
      videoBridge.track.contentHint = "detail";
    }

    let stopped = false;
    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;

      if (screenSessionId) {
        await invoke("media_stop_screen_capture", {
          sessionId: screenSessionId,
        }).catch(() => {});
        screenSessionId = null;
      }
      if (audioSessionId) {
        await invoke("media_stop_system_audio", {
          sessionId: audioSessionId,
        }).catch(() => {});
        audioSessionId = null;
      }
      await videoBridge?.dispose();
      await audioBridge?.dispose();
    };

    return {
      stream,
      videoTrack: videoBridge.track,
      audioTrack: audioBridge?.track ?? null,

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
        audioBridge?.setSystemVolume(gain);
      },

      stop,
    };
  } catch (err) {
    if (screenSessionId) {
      await invoke("media_stop_screen_capture", {
        sessionId: screenSessionId,
      }).catch(() => {});
    }
    if (audioSessionId) {
      await invoke("media_stop_system_audio", {
        sessionId: audioSessionId,
      }).catch(() => {});
    }
    await videoBridge?.dispose();
    await audioBridge?.dispose();
    throw err;
  }
}
