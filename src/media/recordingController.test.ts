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
    expect(stopped).toEqual({ kind: "stopped", outcome: "saved", location: "/rec/out.webm", totalBytes: 1024 });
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
});
