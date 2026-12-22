import { describe, expect, it, vi } from "vitest";
import type { ActiveLocalRecording } from "./platformMedia";
import { RecordingController, type RecordingPhase } from "./recordingController";

const dummyStream = {} as unknown as MediaStream;

describe("RecordingController (P2-03 state machine & double-start prevention)", () => {
  it("ignores rapid double-click while starting so only a single recording starts", async () => {
    let resolveStart!: (rec: ActiveLocalRecording) => void;
    const stopSpy = vi.fn(async () => ({ outcome: "saved" as const, location: "/rec/out.webm", totalBytes: 1024 }));
    const startSpy = vi.fn(
      () =>
        new Promise<ActiveLocalRecording>((resolve) => {
          resolveStart = resolve;
        })
    );

    const phases: RecordingPhase[] = [];
    const ctrl = new RecordingController(
      { onPhaseChange: (p) => phases.push(p) },
      { startRecording: startSpy }
    );

    const p1 = ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(ctrl.currentPhase).toBe("starting");

    // Second click while first start is still pending -> MUST be ignored!
    const r2 = await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(r2).toEqual({ kind: "ignored" });
    expect(startSpy).toHaveBeenCalledTimes(1);

    resolveStart({ id: "rec-1", stop: stopSpy });
    expect(await p1).toEqual({ kind: "started" });
    expect(ctrl.currentPhase).toBe("recording");

    const stopped = await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(stopped).toEqual({ kind: "stopped", outcome: "saved", recordingId: "rec-1", location: "/rec/out.webm", totalBytes: 1024 });
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(ctrl.currentPhase).toBe("idle");
    expect(phases).toEqual(["starting", "recording", "stopping", "idle"]);
  });

  it("stops a late-resolving recording immediately when forceStopDetached() runs during starting", async () => {
    let resolveStart!: (rec: ActiveLocalRecording) => void;
    const lateStopSpy = vi.fn(async () => ({ outcome: "failed" as const, location: "/rec/late.webm", totalBytes: 0 }));
    const startSpy = vi.fn(
      () =>
        new Promise<ActiveLocalRecording>((resolve) => {
          resolveStart = resolve;
        })
    );

    const ctrl = new RecordingController({}, { startRecording: startSpy });
    const startPromise = ctrl.toggle({
      roomId: "r1",
      targetStream: dummyStream,
      getCallEpoch: () => 1,
    });
    expect(ctrl.currentPhase).toBe("starting");

    // User leaves call while recording start IPC is pending
    ctrl.forceStopDetached(1000);
    expect(ctrl.currentPhase).toBe("idle");

    // Late recording handle arrives -> MUST be stopped immediately and NOT left unmanaged!
    resolveStart({ id: "rec-late", stop: lateStopSpy });
    expect(await startPromise).toEqual({ kind: "ignored" });
    expect(lateStopSpy).toHaveBeenCalledTimes(1);
    expect(ctrl.currentPhase).toBe("idle");
  });
  it("P2-04 / CI (v0.2.30): polls recording_status for pending_salvage and delivers final outcome via onSalvageResolved even AFTER leaving the meeting", async () => {
    const stopSpy = vi.fn(async () => ({
      outcome: "pending_salvage" as const,
      recordingId: "rec-salvage-99",
      location: "/rec/busy.webm.part",
      totalBytes: 0,
      partial: true,
      error: "disk busy",
    }));

    let pollCount = 0;
    const queryStatus = vi.fn(async (id: string) => {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          recording_id: id,
          state: "active" as const,
          final_path: null,
          total_bytes: 0,
          error: null,
        };
      }
      return {
        recording_id: id,
        state: "partial_salvaged" as const,
        final_path: "/rec/partial_99.webm",
        total_bytes: 4096,
        error: "Salvaged after busy disk I/O completed",
      };
    });

    const resolved: Array<{ outcome: string; location: string; totalBytes: number }> = [];
    let currentCallEpoch = 1;

    const ctrl = new RecordingController(
      {
        onSalvageResolved: (r) =>
          resolved.push({
            outcome: r.outcome,
            location: r.location,
            totalBytes: r.totalBytes,
          }),
      },
      {
        startRecording: async () => ({ id: "rec-salvage-99", stop: stopSpy }),
        queryStatus,
        salvagePollIntervalMs: 15,
        salvagePollMaxAttempts: 5,
      }
    );

    await ctrl.toggle({
      roomId: "r1",
      targetStream: dummyStream,
      getCallEpoch: () => currentCallEpoch,
    });

    const stopped = await ctrl.toggle({
      roomId: "r1",
      targetStream: dummyStream,
      getCallEpoch: () => currentCallEpoch,
    });
    expect(stopped.kind).toBe("stopped");
    if (stopped.kind === "stopped") {
      expect(stopped.outcome).toBe("pending_salvage");
    }
    expect(ctrl.pendingSalvageCount).toBe(1);

    // User leaves the meeting while salvage is still pending!
    currentCallEpoch = 2;

    // Background poller completes on poll #2 and fires onSalvageResolved even in the lobby!
    await new Promise((r) => setTimeout(r, 80));
    expect(pollCount).toBe(2);
    expect(ctrl.pendingSalvageCount).toBe(0);
    expect(resolved).toEqual([
      {
        outcome: "partial",
        location: "/rec/partial_99.webm",
        totalBytes: 4096,
      },
    ]);

    ctrl.dispose();
  });
});
