import { afterEach, describe, expect, it, vi } from "vitest";
import { openCameraMicStream } from "./deviceManager";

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
});
