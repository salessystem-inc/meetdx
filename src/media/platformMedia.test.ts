import { afterEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

import { startPlatformRecording } from "./platformMedia";

class FakeMediaRecorder {
  public static nextStartError: Error | null = null;
  public static nextFinalChunkSize = 0;
  public static nextAsyncFinalChunkSize = 0;
  public static nextHangStop = false;
  public static instances: FakeMediaRecorder[] = [];
  public static isTypeSupported = () => true;

  public state: "inactive" | "recording" | "paused" = "inactive";
  public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  public onstop: (() => void) | null = null;
  public onerror: (() => void) | null = null;
  private finalChunkSize: number;
  private asyncFinalChunkSize: number;
  private hangStop: boolean;

  constructor(_stream: MediaStream, _opts?: MediaRecorderOptions) {
    this.finalChunkSize = FakeMediaRecorder.nextFinalChunkSize;
    this.asyncFinalChunkSize = FakeMediaRecorder.nextAsyncFinalChunkSize;
    this.hangStop = FakeMediaRecorder.nextHangStop;
    FakeMediaRecorder.nextFinalChunkSize = 0;
    FakeMediaRecorder.nextAsyncFinalChunkSize = 0;
    FakeMediaRecorder.nextHangStop = false;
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

  /**
   * Simulates real browser MediaRecorder.stop() order: emits final `dataavailable` BEFORE `onstop`.
   */
  stop(): void {
    if (this.state === "inactive") return;
    if (this.hangStop) {
      // Simulate hung MediaRecorder that never fires onstop
      return;
    }
    if (this.asyncFinalChunkSize > 0) {
      const sz = this.asyncFinalChunkSize;
      setTimeout(() => {
        this.state = "inactive";
        this.emitChunk(sz);
        this.onstop?.();
      }, 10);
      return;
    }
    this.state = "inactive";
    if (this.finalChunkSize > 0) {
      this.emitChunk(this.finalChunkSize);
    }
    this.onstop?.();
  }

  /**
   * Simulates MediaRecorder naturally stopping when the underlying MediaStream ends.
   */
  simulateNaturalStop(finalBytes = 0): void {
    if (this.state === "inactive") return;
    this.state = "inactive";
    if (finalBytes > 0) {
      this.emitChunk(finalBytes);
    }
    this.onstop?.();
  }
}

const origMediaRecorder = globalThis.MediaRecorder;

afterEach(() => {
  FakeMediaRecorder.nextStartError = null;
  FakeMediaRecorder.nextFinalChunkSize = 0;
  FakeMediaRecorder.nextAsyncFinalChunkSize = 0;
  FakeMediaRecorder.nextHangStop = false;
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

const dummyStream = {
  getTracks: () => [],
} as unknown as MediaStream;

describe("startPlatformRecording (v0.2.24 P1-01, P2-01, P2-02, P2-03)", () => {
  it("P1-01 / CI: preserves final dataavailable chunk on normal stop (100B + 60B = 160B) AND short recording (0B + 60B = 60B)", async () => {
    installFakeRecorder(true);

    let totalWritten = 0;
    const setupMock = () => {
      totalWritten = 0;
      mockInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
        if (cmd === "recording_start") {
          return { recording_id: "rec_ok", part_path: "/ok.part", final_path: "/ok.webm" };
        }
        if (cmd === "recording_append_chunk") {
          const buf = payload as ArrayBuffer;
          totalWritten += buf.byteLength;
          return { recording_id: "rec_ok", last_seq: 1, total_bytes: totalWritten };
        }
        if (cmd === "recording_stop") {
          return { final_path: "/ok.webm", total_bytes: totalWritten };
        }
        return {};
      });
    };

    // Case A: Normal recording (100B periodic chunk + 60B final chunk emitted inside stop() before onstop)
    setupMock();
    FakeMediaRecorder.nextFinalChunkSize = 60;
    const rec1 = await startPlatformRecording("room-normal", dummyStream);
    const mr1 = FakeMediaRecorder.instances[0];
    mr1.emitChunk(100);
    const res1 = await rec1.stop();
    expect(res1.totalBytes).toBe(160);
    expect(res1.partial).toBeUndefined();

    // Case B: Short recording (<2s, zero periodic chunks, ONLY 60B final chunk on stop())
    setupMock();
    FakeMediaRecorder.nextFinalChunkSize = 60;
    const rec2 = await startPlatformRecording("room-short", dummyStream);
    const res2 = await rec2.stop();
    expect(res2.totalBytes).toBe(60);
    expect(res2.partial).toBeUndefined();
  });

  it("P2-01: breaks out of completely hung recording_append_chunk IPC via timeout and invokes recording_abort", async () => {
    installFakeRecorder(true);
    const calls: string[] = [];

    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_hung", part_path: "/h.part", final_path: "/h.webm" };
      }
      if (cmd === "recording_append_chunk") {
        return new Promise(() => {}); // Hung forever!
      }
      if (cmd === "recording_abort") {
        return { recording_id: "rec_hung", final_path: "/partial_h.webm", total_bytes: 512, duration_sec: 1 };
      }
      return {};
    });

    const autoStops: Array<{ reason: string; location: string }> = [];
    const rec = await startPlatformRecording("room-hung", dummyStream, {
      chunkWriteTimeoutMs: 40,
      finalizeTimeoutMs: 80,
      onAutoStop: (reason, res) => autoStops.push({ reason, location: res.location }),
    });

    const mr = FakeMediaRecorder.instances[0];
    mr.emitChunk(512);
    await new Promise((r) => setTimeout(r, 180));

    expect(mr.state).toBe("inactive");
    expect(calls).toContain("recording_abort");
    expect(autoStops.length).toBe(1);
    expect(autoStops[0].location).toBe("/partial_h.webm");

    const stopRes = await rec.stop();
    expect(stopRes.location).toBe("/partial_h.webm");
    expect(stopRes.partial).toBe(true);
  });

  it("P2-02: natural MediaRecorder stop (e.g. screen share ended) auto-saves and fires onAutoStop", async () => {
    installFakeRecorder(true);
    let written = 0;
    mockInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "recording_start") {
        return { recording_id: "rec_nat", part_path: "/n.part", final_path: "/n.webm" };
      }
      if (cmd === "recording_append_chunk") {
        written += (payload as ArrayBuffer).byteLength;
        return { recording_id: "rec_nat", last_seq: 1, total_bytes: written };
      }
      if (cmd === "recording_stop") {
        return { final_path: "/n.webm", total_bytes: written };
      }
      return {};
    });

    const autoStops: Array<{ reason: string; totalBytes: number; location: string }> = [];
    await startPlatformRecording("room-nat", dummyStream, {
      onAutoStop: (reason, res) =>
        autoStops.push({ reason, totalBytes: res.totalBytes, location: res.location }),
    });

    const mr = FakeMediaRecorder.instances[0];
    mr.emitChunk(80);
    // Underlying screen share ends -> MediaRecorder emits final 40B and naturally fires onstop
    mr.simulateNaturalStop(40);
    await new Promise((r) => setTimeout(r, 30));

    expect(autoStops.length).toBe(1);
    expect(autoStops[0].location).toBe("/n.webm");
    expect(autoStops[0].totalBytes).toBe(120);
  });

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
    mr.emitChunk(100);
    await new Promise((r) => setTimeout(r, 30));

    expect(mr.state).toBe("inactive");
    expect(errors).toEqual(["disk full"]);
    expect(calls).toContain("recording_abort");
    expect(autoStops.length).toBe(1);
    expect(autoStops[0].location).toBe("/partial_p.webm");
    expect(autoStops[0].partial).toBe(true);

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
    mr.emitChunk(1024);
    await firstWriteStarted;
    mr.emitChunk(1024);

    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("queue limit exceeded");
    expect(mr.state).toBe("inactive");

    releaseFirstWrite();
    const res = await rec.stop();
    expect(calls).toContain("recording_abort");
    expect(res.location).toBe("/partial_s.webm");
  });

  it("P2-03 (v0.2.24): Web recording NEVER exceeds maxWebRecordingBytes ceiling even on oversized chunks", async () => {
    installFakeRecorder(false);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:web-rec");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    // Case 1: 1,024 B strict ceiling with single 5,000 B chunk -> chunk NOT retained (0 B <= 1,024 B)
    const autoStops1: Array<{ totalBytes: number }> = [];
    const rec1 = await startPlatformRecording("room-web-over", dummyStream, {
      maxWebRecordingBytes: 1024,
      onAutoStop: (_r, res) => autoStops1.push({ totalBytes: res.totalBytes }),
    });
    const mr1 = FakeMediaRecorder.instances[0];
    mr1.emitChunk(5000);
    await new Promise((r) => setTimeout(r, 20));
    expect(mr1.state).toBe("inactive");
    expect(autoStops1[0].totalBytes).toBe(0);
    expect((await rec1.stop()).totalBytes).toBeLessThanOrEqual(1024);

    // Case 2: 2,048 B ceiling with 1,200 B + 1,200 B -> keeps 1,200 B (<= 2,048 B) and auto-saves!
    const autoStops2: Array<{ totalBytes: number }> = [];
    const rec2 = await startPlatformRecording("room-web-cap", dummyStream, {
      maxWebRecordingBytes: 2048,
      onAutoStop: (_r, res) => autoStops2.push({ totalBytes: res.totalBytes }),
    });
    const mr2 = FakeMediaRecorder.instances[1];
    mr2.emitChunk(1200);
    expect(mr2.state).toBe("recording");
    mr2.emitChunk(1200); // 1200 + 1200 = 2400 > 2048 -> rejected before push!
    await new Promise((r) => setTimeout(r, 20));

    expect(mr2.state).toBe("inactive");
    expect(autoStops2.length).toBe(1);
    expect(autoStops2[0].totalBytes).toBe(1200);
    const stopRes2 = await rec2.stop();
    expect(stopRes2.outcome).toBe("partial_download_started");
    expect(stopRes2.downloadUrl).toBe("blob:web-rec");
    expect(stopRes2.totalBytes).toBe(1200);
    expect(stopRes2.partial).toBe(true);
  });
  it("P1-01 (v0.2.27): MediaRecorder stop timeout marks Native & Web recording as partial with error (NEVER normal save)", async () => {
    // 1. Native path: stop() hangs -> timeout triggers recording_abort & returns partial: true + error
    installFakeRecorder(true);
    let written = 0;
    const calls: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_st_to", part_path: "/to.part", final_path: "/to.webm" };
      }
      if (cmd === "recording_append_chunk") {
        written += (payload as ArrayBuffer).byteLength;
        return { recording_id: "rec_st_to", last_seq: 1, total_bytes: written };
      }
      if (cmd === "recording_abort") {
        return { recording_id: "rec_st_to", final_path: "/partial_to.webm", total_bytes: written, duration_sec: 1 };
      }
      return {};
    });

    FakeMediaRecorder.nextHangStop = true;
    const recNative = await startPlatformRecording("room-to", dummyStream, {
      finalizeTimeoutMs: 40,
    });
    const mrN = FakeMediaRecorder.instances[0];
    mrN.emitChunk(100);
    await new Promise((r) => setTimeout(r, 15));

    const resN = await recNative.stop();
    expect(calls).toContain("recording_abort");
    expect(calls).not.toContain("recording_stop");
    expect(resN.partial).toBe(true);
    expect(resN.error).toContain("timed out");
    expect(resN.totalBytes).toBe(100);

    // 2. Web path: stop() hangs -> returns partial: true + error
    if ("window" in globalThis) {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:web-to");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    FakeMediaRecorder.nextHangStop = true;

    const recWeb = await startPlatformRecording("room-web-to", dummyStream, {
      finalizeTimeoutMs: 40,
    });
    const mrW = FakeMediaRecorder.instances[1];
    mrW.emitChunk(100);
    const resW = await recWeb.stop();
    expect(resW.outcome).toBe("partial_download_started");
    expect(resW.downloadUrl).toBe("blob:web-to");
    expect(resW.partial).toBe(true);
    expect(resW.error).toContain("timed out");
    expect(resW.totalBytes).toBe(100);
  });

  it("P2-02 (v0.2.27): Web normal stop where final chunk exceeds maxWebRecordingBytes reports partial=true and preserves prior 800B (both async & sync)", async () => {
    installFakeRecorder(false);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:web-trunc");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    // Case A: Async final chunk (800B + 600B > 1024B)
    FakeMediaRecorder.nextAsyncFinalChunkSize = 600;
    const recAsync = await startPlatformRecording("room-async-trunc", dummyStream, {
      maxWebRecordingBytes: 1024,
    });
    FakeMediaRecorder.instances[0].emitChunk(800);
    const resAsync = await recAsync.stop();
    expect(resAsync.outcome).toBe("partial_download_started");
    expect(resAsync.downloadUrl).toBe("blob:web-trunc");
    expect(resAsync.totalBytes).toBe(800);
    expect(resAsync.partial).toBe(true);
    expect(resAsync.error).toContain("memory limit");

    // Case B: Synchronous final chunk during stop() (800B + 600B > 1024B -> zero re-entry, preserves 800B!)
    FakeMediaRecorder.nextFinalChunkSize = 600;
    const recSync = await startPlatformRecording("room-sync-trunc", dummyStream, {
      maxWebRecordingBytes: 1024,
    });
    FakeMediaRecorder.instances[1].emitChunk(800);
    const resSync = await recSync.stop();
    expect(resSync.outcome).toBe("partial_download_started");
    expect(resSync.downloadUrl).toBe("blob:web-trunc");
    expect(resSync.totalBytes).toBe(800);
    expect(resSync.partial).toBe(true);
    expect(resSync.error).toContain("memory limit");
  });

  it("P2-03 (v0.2.27): recording_start IPC timeout rejects and issues compensating recording_abort if Rust handle arrives late", async () => {
    installFakeRecorder(true);
    let resolveLateStart!: (h: { recording_id: string; part_path: string; final_path: string }) => void;
    const abortedIds: string[] = [];

    mockInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "recording_start") {
        return new Promise((resolve) => {
          resolveLateStart = resolve;
        });
      }
      if (cmd === "recording_abort") {
        abortedIds.push(String((payload as { recordingId?: string })?.recordingId ?? ""));
        return null;
      }
      return {};
    });

    await expect(
      startPlatformRecording("room-start-to", dummyStream, { startTimeoutMs: 40 })
    ).rejects.toThrow("Recording start IPC timed out");

    // Late Rust recording_start finally resolves -> MUST fire compensating recording_abort!
    resolveLateStart({ recording_id: "rec_late_99", part_path: "/l.part", final_path: "/l.webm" });
    await new Promise((r) => setTimeout(r, 20));
    expect(abortedIds).toEqual(["rec_late_99"]);
  });
  it("P2-04 (v0.2.29): classifies busy Rust disk abort as outcome='pending_salvage' when recording_status has not yet finished salvaging", async () => {
    installFakeRecorder(true);

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "recording_start") {
        return { recording_id: "rec_busy", part_path: "/busy.webm.part", final_path: "/busy.webm" };
      }
      if (cmd === "recording_append_chunk") {
        return new Promise(() => {}); // Hung I/O
      }
      if (cmd === "recording_abort") {
        throw new Error("Recording rec_busy abort signaled while disk I/O is busy");
      }
      if (cmd === "recording_status") {
        return { recording_id: "rec_busy", state: "active", final_path: null, total_bytes: 0, error: null };
      }
      return {};
    });

    const autoOutcomes: string[] = [];
    const rec = await startPlatformRecording("room-busy", dummyStream, {
      chunkWriteTimeoutMs: 30,
      finalizeTimeoutMs: 50,
      onAutoStop: (_reason, res) => autoOutcomes.push(res.outcome),
    });

    FakeMediaRecorder.instances[0].emitChunk(256);
    await new Promise((r) => setTimeout(r, 150));

    const res = await rec.stop();
    expect(res.outcome).toBe("pending_salvage");
    expect(res.partial).toBe(true);
    expect(res.location).toBe("/busy.webm.part");
    expect(autoOutcomes).toEqual(["pending_salvage"]);
  });
  it("P2-03 / CI (v0.2.30): reports outcome='saved' (NOT failed) when recording_stop times out, recording_abort returns null, and recording_status confirms 'committed'", async () => {
    installFakeRecorder(true);

    const calls: string[] = [];
    mockInvoke.mockImplementation(async (cmd: string) => {
      calls.push(cmd);
      if (cmd === "recording_start") {
        return { recording_id: "rec_late_commit", part_path: "/lc.part", final_path: "/lc.webm" };
      }
      if (cmd === "recording_append_chunk") {
        return { recording_id: "rec_late_commit", last_seq: 1, total_bytes: 2048 };
      }
      if (cmd === "recording_stop") {
        // Takes longer than JS finalizeTimeoutMs (40ms), while Rust actually commits cleanly!
        return new Promise(() => {});
      }
      if (cmd === "recording_abort") {
        // Already committed & removed from active map in Rust -> abort returns Ok(None) -> null!
        return null;
      }
      if (cmd === "recording_status") {
        return {
          recording_id: "rec_late_commit",
          state: "committed",
          final_path: "/lc.webm",
          total_bytes: 2048,
          error: null,
        };
      }
      return {};
    });

    const rec = await startPlatformRecording("room-late-commit", dummyStream, {
      finalizeTimeoutMs: 40,
    });
    FakeMediaRecorder.instances[0].emitChunk(2048);
    await new Promise((r) => setTimeout(r, 15));

    const res = await rec.stop();
    expect(calls).toContain("recording_status");
    expect(res.outcome).toBe("saved");
    expect(res.recordingId).toBe("rec_late_commit");
    expect(res.location).toBe("/lc.webm");
    expect(res.totalBytes).toBe(2048);
    expect(res.partial).toBeUndefined();
  });
  it("P2-05 (v0.2.33): Web normal stop AND natural stream end report outcome='download_started' (NOT 'saved' and NOT 'partial')", async () => {
    installFakeRecorder(false);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:web-dl");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    // Case 1: Normal manual stop on Web -> outcome MUST be "download_started" (NOT "saved")
    FakeMediaRecorder.nextFinalChunkSize = 500;
    const rec1 = await startPlatformRecording("room-web-normal", dummyStream);
    const res1 = await rec1.stop();
    expect(res1.outcome).toBe("download_started");
    expect(res1.totalBytes).toBe(500);
    expect(res1.partial).toBeUndefined();
    expect(res1.error).toBeUndefined();

    // Case 2: Natural MediaRecorder stop on Web (e.g. screen share ended cleanly) -> "download_started", NOT "partial"!
    const autoResults: Array<{ outcome: string; partial?: boolean; totalBytes: number }> = [];
    const rec2 = await startPlatformRecording("room-web-natural", dummyStream, {
      onAutoStop: (_reason, res) =>
        autoResults.push({ outcome: res.outcome, partial: res.partial, totalBytes: res.totalBytes }),
    });
    const mr2 = FakeMediaRecorder.instances[1];
    mr2.emitChunk(300);
    mr2.simulateNaturalStop(200);
    await new Promise((r) => setTimeout(r, 25));

    expect(autoResults).toEqual([
      { outcome: "download_started", partial: undefined, totalBytes: 500 },
    ]);
    const res2 = await rec2.stop();
    expect(res2.outcome).toBe("download_started");
    expect(res2.partial).toBeUndefined();
  });
  it("P2-03 / CI (v0.2.34): keeps outcome='pending_salvage' (NEVER 'failed') when recording_stop times out, recording_abort returns null, AND recording_status times out", async () => {
    installFakeRecorder(true);

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "recording_start") {
        return { recording_id: "rec_unknown_st", part_path: "/u.part", final_path: "/u.webm" };
      }
      if (cmd === "recording_append_chunk") {
        return { recording_id: "rec_unknown_st", last_seq: 1, total_bytes: 1024 };
      }
      if (cmd === "recording_stop") {
        return new Promise(() => {}); // Times out
      }
      if (cmd === "recording_abort") {
        return null; // Already removed or unknown to abort
      }
      if (cmd === "recording_status") {
        return new Promise(() => {}); // Status query ALSO times out!
      }
      return {};
    });

    const rec = await startPlatformRecording("room-status-to", dummyStream, {
      finalizeTimeoutMs: 40,
    });
    FakeMediaRecorder.instances[0].emitChunk(1024);
    await new Promise((r) => setTimeout(r, 15));

    const res = await rec.stop();
    expect(res.outcome).toBe("pending_salvage");
    expect(res.recordingId).toBe("rec_unknown_st");
  });

  it("P2-04 / CI (v0.2.34): rejects 0-byte native recording_stop response as outcome='failed' (NEVER 'saved')", async () => {
    installFakeRecorder(true);

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "recording_start") {
        return { recording_id: "rec_zero_native", part_path: "/z.part", final_path: "/z.webm" };
      }
      if (cmd === "recording_stop") {
        return { final_path: "/z.webm", total_bytes: 0 };
      }
      return {};
    });

    const rec = await startPlatformRecording("room-zero-native", dummyStream);
    const res = await rec.stop();
    expect(res.outcome).toBe("failed");
    expect(res.totalBytes).toBe(0);
    expect(res.location).toBe("");
    expect(res.error).toContain("0 bytes");
  });
  it("P2-05 / CI-03 (v0.2.35): preserves recoverable .part location & totalBytes as outcome='failed_recoverable' when Rust rename fails", async () => {
    installFakeRecorder(true);

    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "recording_start") {
        return {
          recording_id: "rec_ren_fail",
          part_path: "/rec/meetdx_room.webm.part",
          final_path: "/rec/meetdx_room.webm",
        };
      }
      if (cmd === "recording_append_chunk") {
        return { recording_id: "rec_ren_fail", last_seq: 1, total_bytes: 4096 };
      }
      if (cmd === "recording_stop") {
        throw new Error("Failed to finalize recording file: directory not empty");
      }
      if (cmd === "recording_abort") {
        return null;
      }
      if (cmd === "recording_status") {
        return {
          recording_id: "rec_ren_fail",
          state: "failed_recoverable",
          final_path: "/rec/meetdx_room.webm.part",
          total_bytes: 4096,
          error: "Failed to finalize recording file: directory not empty",
        };
      }
      return {};
    });

    const rec = await startPlatformRecording("room-ren-fail", dummyStream);
    FakeMediaRecorder.instances[0].emitChunk(4096);
    await new Promise((r) => setTimeout(r, 15));

    const res = await rec.stop();
    expect(res.outcome).toBe("failed_recoverable");
    expect(res.location).toBe("/rec/meetdx_room.webm.part");
    expect(res.totalBytes).toBe(4096);
    expect(res.error).toContain("Failed to finalize");
  });
});
