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

export async function openCameraMicStream(
  sel: Partial<CameraMicSelection>
): Promise<MediaStream | null> {
  if (!navigator.mediaDevices?.getUserMedia) {
    return null;
  }

  const audioConstraint: boolean | MediaTrackConstraints = sel.microphoneId
    ? {
        deviceId: { exact: sel.microphoneId },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
    : {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };

  const videoConstraint: boolean | MediaTrackConstraints = sel.cameraId
    ? {
        deviceId: { exact: sel.cameraId },
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      }
    : {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      };

  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraint,
      video: videoConstraint,
    });
  } catch {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraint,
        video: false,
      });
    } catch {
      return null;
    }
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
