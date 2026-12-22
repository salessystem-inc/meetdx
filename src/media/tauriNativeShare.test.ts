import { afterEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
const mockVideoDispose = vi.hoisted(() => vi.fn(async () => {}));
const mockAudioDispose = vi.hoisted(() => vi.fn(async () => {}));
const mockAudioCreate = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  Channel: class MockChannel {
    public onmessage: ((msg: unknown) => void) | null = null;
  },
}));

vi.mock("./nativeVideoBridge", () => ({
  NativeVideoBridge: class MockVideoBridge {
    public track = { kind: "video", id: "nat-v", readyState: "live", stop: vi.fn() } as unknown as MediaStreamTrack;
    public pushFrame = vi.fn();
    public dispose = mockVideoDispose;
  },
}));

vi.mock("./nativeAudioBridge", () => ({
  NativeAudioBridge: {
    create: (...args: unknown[]) => mockAudioCreate(...args),
  },
}));

import { startNativeScreenShare } from "./tauriNativeShare";

const origMediaStream = globalThis.MediaStream;

afterEach(() => {
  mockInvoke.mockReset();
  mockVideoDispose.mockClear();
  mockAudioDispose.mockClear();
  mockAudioCreate.mockReset();
  Object.defineProperty(globalThis, "MediaStream", {
    value: origMediaStream,
    configurable: true,
    writable: true,
  });
});

function installMockMediaStream(): void {
  Object.defineProperty(globalThis, "MediaStream", {
    value: class MockMediaStream {
      private tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = tracks;
      }
      getTracks() {
        return this.tracks;
      }
    },
    configurable: true,
    writable: true,
  });
}

describe("startNativeScreenShare (P2-05 partial capture abort & independent stop)", () => {
  it("immediately stops acquired screen capture when AbortSignal fires while system audio start is pending", async () => {
    installMockMediaStream();

    let audioStartCalled = false;
    let resolveAudioStart!: (info: { session_id: string; sample_rate: number; channels: number }) => void;
    const stopCalls: Array<{ cmd: string; sessionId: string }> = [];

    mockAudioCreate.mockResolvedValue({
      track: { kind: "audio", id: "nat-a", readyState: "live", stop: vi.fn() },
      pushAudio: vi.fn(),
      setSystemVolume: vi.fn(),
      dispose: mockAudioDispose,
    });

    mockInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "media_start_screen_capture") {
        return { session_id: "scr_sess_1", negotiated_width: 1280, negotiated_height: 720, restore_token: null };
      }
      if (cmd === "media_start_system_audio") {
        audioStartCalled = true;
        return new Promise((resolve) => {
          resolveAudioStart = resolve;
        });
      }
      if (cmd === "media_stop_screen_capture" || cmd === "media_stop_system_audio") {
        stopCalls.push({ cmd, sessionId: String((payload as { sessionId?: string })?.sessionId ?? "") });
        return;
      }
      return {};
    });

    const abortCtrl = new AbortController();
    const startPromise = startNativeScreenShare({
      sourceId: "display:0",
      includeSystemAudio: true,
      signal: abortCtrl.signal,
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(audioStartCalled).toBe(true);

    // User leaves while media_start_system_audio is STILL pending -> screen capture MUST stop immediately!
    abortCtrl.abort();
    await new Promise((r) => setTimeout(r, 15));
    expect(stopCalls).toContainEqual({ cmd: "media_stop_screen_capture", sessionId: "scr_sess_1" });
    expect(mockVideoDispose).toHaveBeenCalled();

    // Late system audio start finally resolves -> also stopped and promise rejects with AbortError
    resolveAudioStart({ session_id: "aud_sess_1", sample_rate: 48000, channels: 2 });
    await expect(startPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(stopCalls).toContainEqual({ cmd: "media_stop_system_audio", sessionId: "aud_sess_1" });
  });

  it("stops BOTH screen capture and system audio independently even if one stop IPC rejects", async () => {
    installMockMediaStream();
    mockAudioCreate.mockResolvedValue({
      track: { kind: "audio", id: "nat-a", readyState: "live", stop: vi.fn() },
      pushAudio: vi.fn(),
      setSystemVolume: vi.fn(),
      dispose: mockAudioDispose,
    });

    const attemptedStops: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "media_start_screen_capture") {
        return { session_id: "scr_2", negotiated_width: 1280, negotiated_height: 720, restore_token: null };
      }
      if (cmd === "media_start_system_audio") {
        return { session_id: "aud_2", sample_rate: 48000, channels: 2 };
      }
      if (cmd === "media_stop_screen_capture") {
        attemptedStops.push(cmd);
        throw new Error("Screen stop IPC failed");
      }
      if (cmd === "media_stop_system_audio") {
        attemptedStops.push(cmd);
        return;
      }
      return {};
    });

    const share = await startNativeScreenShare({
      sourceId: "display:0",
      includeSystemAudio: true,
    });

    await share.stop();
    expect(attemptedStops).toContain("media_stop_screen_capture");
    expect(attemptedStops).toContain("media_stop_system_audio");
    expect(mockVideoDispose).toHaveBeenCalledTimes(1);
    expect(mockAudioDispose).toHaveBeenCalledTimes(1);
  });
});
