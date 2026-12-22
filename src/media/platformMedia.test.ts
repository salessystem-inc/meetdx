import { afterEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { startPlatformRecording } from "./platformMedia";

class FakeMediaRecorder {
  public static nextStartError: Error | null = null;
  public static instances: FakeMediaRecorder[] = [];
  public static isTypeSupported = () => true;

  public state: "inactive" | "recording" | "paused" = "inactive";
  public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  public onstop: (() => void) | null = null;
  public onerror: (() => void) | null = null;

  constructor(_stream: MediaStream, _opts?: MediaRecorderOptions) {
    FakeMediaRecorder.instances.push(this);
  }

  start(): void {
    if (FakeMediaRecorder.nextStartError) {
      const err = FakeMediaRecorder.nextStartError;
      FakeMediaRecorder.nextStartError = null;
      throw err;
    }
    this.state = "recording";
  }

  emitChunk(size: number): void {
    const data = new Blob([new Uint8Array(size)], { type: "video/webm" });
    this.ondataavailable?.({ data });
  }

  stop(): void {
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.onstop?.();
  }
}

const origMediaRecorder = globalThis.MediaRecorder;

afterEach(() => {
  FakeMediaRecorder.nextStartError = null;
  FakeMediaRecorder.instances = [];
  mockInvoke.mockReset();
  Object.defineProperty(globalThis, "MediaRecorder", {
    value: origMediaRecorder,
    configurable: true,
    writable: true,
  });
  if ("window" in globalThis) {
    delete (globalThis as unknown as { window?: unknown }).window;
  }
  vi.restoreAllMocks();
});

function installFakeRecorder(tauri: boolean): void {
  Object.defineProperty(globalThis, "MediaRecorder", {
    value: FakeMediaRecorder,
    configurable: true,
    writable: true,
  });
  if (tauri) {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };
  }
}

const dummyStream = {} as unknown as MediaStream;

describe("startPlatformRecording (P2-02 native error recovery & P2-03 memory/queue limits)", () => {
  it("P2-02: calls recording_abort immediately if MediaRecorder.start() throws after recording_start succeeded", async () => {
    installFakeRecorder(true);
    FakeMediaRecorder.nextStartError = new Error("Codec unsupported");

    const calls: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_fail_start", part_path: "/p.part", final_path: "/p.webm" };
      }
      if (cmd === "recording_abort") {
        return null;
      }
      return {};
    });

    await expect(startPlatformRecording("room-1", dummyStream)).rejects.toThrow("Codec unsupported");
    expect(calls).toEqual(["recording_start", "recording_abort"]);
  });

  it("P2-02: on native disk-full chunk write failure, immediately stops recorder and calls recording_abort to salvage partial recording", async () => {
    installFakeRecorder(true);
    let appendCount = 0;
    const calls: string[] = [];

    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_diskfull", part_path: "/p.part", final_path: "/p.webm" };
      }
      if (cmd === "recording_append_chunk") {
        appendCount += 1;
        if (appendCount === 2) {
          throw new Error("disk full");
        }
        return { recording_id: "rec_diskfull", last_seq: appendCount, total_bytes: 100 };
      }
      if (cmd === "recording_abort") {
        return { recording_id: "rec_diskfull", final_path: "/partial_p.webm", total_bytes: 100, duration_sec: 2 };
      }
      return {};
    });

    const errors: string[] = [];
    const autoStops: Array<{ reason: string; location: string; partial?: boolean }> = [];

    const rec = await startPlatformRecording("room-1", dummyStream, {
      onError: (e) => errors.push(e.message),
      onAutoStop: (reason, res) =>
        autoStops.push({ reason, location: res.location, partial: res.partial }),
    });

    const mr = FakeMediaRecorder.instances[0];
    mr.emitChunk(100);
    mr.emitChunk(100); // Triggers "disk full"
    await new Promise((r) => setTimeout(r, 30));

    expect(mr.state).toBe("inactive");
    expect(errors).toEqual(["disk full"]);
    expect(calls).toContain("recording_abort");
    expect(autoStops.length).toBe(1);
    expect(autoStops[0].location).toBe("/partial_p.webm");
    expect(autoStops[0].partial).toBe(true);

    // Explicit stop() after auto-stop returns the same salvaged result cleanly without throwing
    const stopRes = await rec.stop();
    expect(stopRes.location).toBe("/partial_p.webm");
    expect(stopRes.partial).toBe(true);
  });

  it("P2-03: aborts and salvages native recording when slow-disk pending write queue exceeds maxPendingNativeWriteBytes", async () => {
    installFakeRecorder(true);
    let markFirstWriteStarted!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      markFirstWriteStarted = resolve;
    });
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    const calls: string[] = [];

    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_slow", part_path: "/s.part", final_path: "/s.webm" };
      }
      if (cmd === "recording_append_chunk") {
        markFirstWriteStarted();
        await firstWriteGate;
        return { recording_id: "rec_slow", last_seq: 1, total_bytes: 1024 };
      }
      if (cmd === "recording_abort") {
        return { recording_id: "rec_slow", final_path: "/partial_s.webm", total_bytes: 1024, duration_sec: 1 };
      }
      return {};
    });

    const errors: string[] = [];
    const rec = await startPlatformRecording("room-slow", dummyStream, {
      maxPendingNativeWriteBytes: 1500,
      onError: (e) => errors.push(e.message),
    });

    const mr = FakeMediaRecorder.instances[0];
    mr.emitChunk(1024); // Queued & enters slow disk write
    await firstWriteStarted; // Confirmed blocked inside recording_append_chunk
    mr.emitChunk(1024); // 2048 > 1500 -> triggers queue overflow!

    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("queue limit exceeded");
    expect(mr.state).toBe("inactive");

    releaseFirstWrite();
    const res = await rec.stop();
    expect(calls).toContain("recording_abort");
    expect(res.location).toBe("/partial_s.webm");
  });

  it("P2-03: Web recording auto-stops and saves cleanly when accumulated bytes reach maxWebRecordingBytes", async () => {
    installFakeRecorder(false);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:web-rec");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const autoStops: Array<{ reason: string; totalBytes: number }> = [];
    const rec = await startPlatformRecording("room-web", dummyStream, {
      maxWebRecordingBytes: 2048,
      onAutoStop: (reason, res) => autoStops.push({ reason, totalBytes: res.totalBytes }),
    });

    const mr = FakeMediaRecorder.instances[0];
    mr.emitChunk(1200);
    expect(mr.state).toBe("recording");
    mr.emitChunk(1200); // 2400 >= 2048 -> triggers auto-stop!
    await new Promise((r) => setTimeout(r, 20));

    expect(mr.state).toBe("inactive");
    expect(autoStops.length).toBe(1);
    expect(autoStops[0].totalBytes).toBe(2400);

    const stopRes = await rec.stop();
    expect(stopRes.totalBytes).toBe(2400);
    expect(stopRes.partial).toBe(true);
  });
});
