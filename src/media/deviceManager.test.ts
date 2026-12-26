import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaAcquireTimeoutError, openCameraMicStream } from "./deviceManager";

function makeTrack(kind: "audio" | "video"): MediaStreamTrack {
  return {
    kind,
    enabled: true,
    readyState: "live",
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

function makeStream(tracks: MediaStreamTrack[]): MediaStream {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

const origNavigator = globalThis.navigator;
const origMediaStream = globalThis.MediaStream;

afterEach(() => {
  Object.defineProperty(globalThis, "navigator", {
    value: origNavigator,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "MediaStream", {
    value: origMediaStream,
    configurable: true,
    writable: true,
  });
});

function setMockGetUserMedia(fn: (c?: MediaStreamConstraints) => Promise<MediaStream>): void {
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        getUserMedia: fn,
      },
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "MediaStream", {
    value: class MockMediaStream {
      private tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = tracks;
      }
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === "audio");
      }
      getVideoTracks() {
        return this.tracks.filter((t) => t.kind === "video");
      }
    },
    configurable: true,
    writable: true,
  });
}

describe("openCameraMicStream (P2-03 all 4 device combinations)", () => {
  it("succeeds when both camera and microphone are available", async () => {
    const a = makeTrack("audio");
    const v = makeTrack("video");
    setMockGetUserMedia(async () => makeStream([a, v]));

    const stream = await openCameraMicStream({ audioEnabled: true, videoEnabled: false });
    expect(stream).not.toBeNull();
    expect(stream?.getAudioTracks().length).toBe(1);
    expect(stream?.getVideoTracks().length).toBe(1);
    expect(a.enabled).toBe(true);
    expect(v.enabled).toBe(false);
  });

  it("falls back to camera-only when microphone is unavailable or denied", async () => {
    const v = makeTrack("video");
    setMockGetUserMedia(async (c) => {
      if (c?.audio) {
        throw new Error("NotFoundError: No microphone");
      }
      return makeStream([v]);
    });

    const stream = await openCameraMicStream({ audioEnabled: true, videoEnabled: true });
    expect(stream).not.toBeNull();
    expect(stream?.getAudioTracks().length).toBe(0);
    expect(stream?.getVideoTracks().length).toBe(1);
  });

  it("falls back to microphone-only when camera is unavailable or denied", async () => {
    const a = makeTrack("audio");
    setMockGetUserMedia(async (c) => {
      if (c?.video) {
        throw new Error("NotFoundError: No camera");
      }
      return makeStream([a]);
    });

    const stream = await openCameraMicStream({ audioEnabled: true, videoEnabled: true });
    expect(stream).not.toBeNull();
    expect(stream?.getAudioTracks().length).toBe(1);
    expect(stream?.getVideoTracks().length).toBe(0);
  });

  it("returns null gracefully when neither camera nor microphone is available", async () => {
    setMockGetUserMedia(async () => {
      throw new Error("NotFoundError: No devices");
    });

    const stream = await openCameraMicStream({});
    expect(stream).toBeNull();
  });
  it("P2-06 (v0.2.24): aborting AbortSignal while video fallback is pending immediately stops the already-acquired audio track", async () => {
    const audioTrack = makeTrack("audio");
    const videoTrack = makeTrack("video");
    let resolveVideo!: (s: MediaStream) => void;

    setMockGetUserMedia((c) => {
      if (c?.audio && c?.video) {
        return Promise.reject(new Error("Combined failed"));
      }
      if (c?.audio) {
        return Promise.resolve(makeStream([audioTrack]));
      }
      return new Promise<MediaStream>((resolve) => {
        resolveVideo = resolve;
      });
    });

    const abortCtrl = new AbortController();
    const partials: MediaStream[] = [];
    const acquirePromise = openCameraMicStream(
      { audioEnabled: true, videoEnabled: true },
      {
        signal: abortCtrl.signal,
        onPartialStream: (st) => partials.push(st),
      }
    );

    // Wait for audio to be acquired while video is still pending
    await new Promise((r) => setTimeout(r, 15));
    expect(partials.length).toBe(1);
    expect(audioTrack.stop).not.toHaveBeenCalled();

    // User leaves while video permission is STILL pending -> audioTrack MUST stop IMMEDIATELY!
    abortCtrl.abort();
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);

    // Late video resolves -> also stopped immediately, returns null
    resolveVideo(makeStream([videoTrack]));
    const result = await acquirePromise;
    expect(result).toBeNull();
    expect(videoTrack.stop).toHaveBeenCalledTimes(1);
  });
  it("P2-02 (v0.5.23): hung getUserMedia rejects with MediaAcquireTimeoutError after timeoutMs and stops late-resolving tracks", async () => {
    const lateAudio = makeTrack("audio");
    const lateVideo = makeTrack("video");
    let resolveHungGum!: (s: MediaStream) => void;

    setMockGetUserMedia(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveHungGum = resolve;
        })
    );

    await expect(
      openCameraMicStream({ audioEnabled: true, videoEnabled: true }, { timeoutMs: 30 })
    ).rejects.toBeInstanceOf(MediaAcquireTimeoutError);

    // Hung browser getUserMedia resolves AFTER timeout -> tracks MUST be stopped immediately!
    resolveHungGum(makeStream([lateAudio, lateVideo]));
    await Promise.resolve();
    await Promise.resolve();
    expect(lateAudio.stop).toHaveBeenCalledTimes(1);
    expect(lateVideo.stop).toHaveBeenCalledTimes(1);
  });

  it("P2-02 (v0.5.23): aborting AbortSignal while combined getUserMedia is hung returns null immediately and stops late tracks", async () => {
    const lateAudio = makeTrack("audio");
    let resolveHungGum!: (s: MediaStream) => void;

    setMockGetUserMedia(
      () =>
        new Promise<MediaStream>((resolve) => {
          resolveHungGum = resolve;
        })
    );

    const abortCtrl = new AbortController();
    const acquirePromise = openCameraMicStream(
      { audioEnabled: true, videoEnabled: true },
      { signal: abortCtrl.signal, timeoutMs: 5_000 }
    );

    abortCtrl.abort();
    const res = await acquirePromise;
    expect(res).toBeNull();

    // Late resolution after abort -> stopped immediately!
    resolveHungGum(makeStream([lateAudio]));
    await Promise.resolve();
    await Promise.resolve();
    expect(lateAudio.stop).toHaveBeenCalledTimes(1);
  });
});
