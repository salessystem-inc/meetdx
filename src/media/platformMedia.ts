import { invoke } from "@tauri-apps/api/core";
import {
  listNativeCaptureSources,
  startNativeScreenShare,
  type ActiveNativeShare,
  type CaptureSourceInfo,
} from "./tauriNativeShare";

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

export interface ActiveLocalRecording {
  id: string;
  stop: () => Promise<{ location: string; totalBytes: number }>;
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
      version: "0.2.21",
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

export async function startPlatformRecording(
  roomId: string,
  stream: MediaStream
): Promise<ActiveLocalRecording> {
  const mimeType = selectRecordingMimeType();
  const recorder = new MediaRecorder(stream, { mimeType });

  if (isTauriRuntime()) {
    const handle = await invoke<{
      recording_id: string;
      part_path: string;
      final_path: string;
    }>("recording_start", {
      req: { room_id: roomId, mime_type: mimeType, custom_dir: null },
    });

    let seq = 0;
    let writeChain: Promise<void> = Promise.resolve();

    recorder.ondataavailable = (ev) => {
      if (ev.data.size === 0) return;
      const blob = ev.data;
      writeChain = writeChain.then(async () => {
        const buf = await blob.arrayBuffer();
        seq += 1;
        await invoke("recording_append_chunk", buf, {
          headers: {
            "x-recording-id": handle.recording_id,
            "x-chunk-seq": String(seq),
          },
        });
      });
    };

    recorder.start(2000);

    return {
      id: handle.recording_id,
      async stop() {
        await new Promise<void>((resolve) => {
          if (recorder.state === "inactive") {
            resolve();
            return;
          }
          recorder.onstop = () => resolve();
          recorder.stop();
        });
        await writeChain;
        const result = await invoke<{
          final_path: string;
          total_bytes: number;
        }>("recording_stop", { recordingId: handle.recording_id });
        return { location: result.final_path, totalBytes: result.total_bytes };
      },
    };
  }

  const chunks: Blob[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };
  recorder.start(2000);
  const webRecId = `web_${Date.now()}`;

  return {
    id: webRecId,
    async stop() {
      await new Promise<void>((resolve) => {
        if (recorder.state === "inactive") {
          resolve();
          return;
        }
        recorder.onstop = () => resolve();
        recorder.stop();
      });
      const blob = new Blob(chunks, { type: mimeType });
      const filename = `meetdx_${roomId}_${Math.floor(Date.now() / 1000)}.webm`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return { location: filename, totalBytes: blob.size };
    },
  };
}
