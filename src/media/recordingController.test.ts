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
  it("P2-02 (v0.2.33): keeps polling through 'salvaging', NEVER marks poll-limit as 'failed', and resolves via recheckPendingSalvages()", async () => {
    let callNum = 0;
    const queryStatus = vi.fn(async (id: string) => {
      callNum += 1;
      if (callNum <= 3) {
        return {
          recording_id: id,
          state: "salvaging" as const,
          final_path: null,
          total_bytes: 0,
          error: null,
        };
      }
      return {
        recording_id: id,
        state: "partial_salvaged" as const,
        final_path: "/rec/delayed_partial.webm",
        total_bytes: 8192,
        error: "Salvaged after slow disk finished",
      };
    });

    const events: Array<{ outcome: string; location: string; totalBytes: number }> = [];
    const ctrl = new RecordingController(
      {
        onSalvageResolved: (res) =>
          events.push({
            outcome: res.outcome,
            location: res.location,
            totalBytes: res.totalBytes,
          }),
      },
      {
        queryStatus,
        salvagePollIntervalMs: 12,
        salvagePollMaxAttempts: 3,
      }
    );

    ctrl.trackPendingSalvage("rec-slow-salvage", "disk busy");
    await new Promise((r) => setTimeout(r, 90));

    // After 3 polls returning "salvaging", outcome MUST stay "pending_salvage" (NEVER "failed"!)
    // and the recording ID MUST remain tracked for manual recheck!
    expect(callNum).toBe(3);
    expect(events).toEqual([
      { outcome: "pending_salvage", location: "", totalBytes: 0 },
    ]);
    expect(ctrl.pendingSalvageCount).toBe(1);
    expect(ctrl.pendingSalvageIds).toEqual(["rec-slow-salvage"]);

    // Manual recheck on call #4 discovers "partial_salvaged" and emits final "partial" outcome!
    const recheckOut = await ctrl.recheckPendingSalvages();
    expect(callNum).toBe(4);
    expect(ctrl.pendingSalvageCount).toBe(0);
    expect(recheckOut[0].outcome).toBe("partial");
    expect(recheckOut[0].location).toBe("/rec/delayed_partial.webm");
    expect(events[1]).toEqual({
      outcome: "partial",
      location: "/rec/delayed_partial.webm",
      totalBytes: 8192,
    });

    ctrl.dispose();
  });

  it("P2-03 (v0.2.33): manual stop followed immediately by leaving the call STILL delivers final outcome via onSalvageResolved", async () => {
    let finishManualStop!: (res: { outcome: "saved"; recordingId: string; location: string; totalBytes: number }) => void;
    const stopSpy = vi.fn(
      () =>
        new Promise<{ outcome: "saved"; recordingId: string; location: string; totalBytes: number }>((resolve) => {
          finishManualStop = resolve;
        })
    );

    const resolved: Array<{ outcome: string; location: string; totalBytes: number }> = [];
    let currentEpoch = 1;

    const ctrl = new RecordingController(
      {
        onSalvageResolved: (res) =>
          resolved.push({
            outcome: res.outcome,
            location: res.location,
            totalBytes: res.totalBytes,
          }),
      },
      {
        startRecording: async () => ({ id: "rec-manual-leave", stop: stopSpy }),
      }
    );

    // 1. Start recording
    await ctrl.toggle({
      roomId: "r1",
      targetStream: dummyStream,
      getCallEpoch: () => currentEpoch,
    });
    expect(ctrl.currentPhase).toBe("recording");

    // 2. User clicks Stop Recording (disk flush is pending)
    const stopPromise = ctrl.toggle({
      roomId: "r1",
      targetStream: dummyStream,
      getCallEpoch: () => currentEpoch,
    });
    expect(ctrl.currentPhase).toBe("stopping");

    // 3. User immediately clicks Leave BEFORE manual stop completes!
    currentEpoch = 2;
    ctrl.forceStopDetached(1000);
    expect(ctrl.currentPhase).toBe("idle");

    // 4. Manual stop finishes saving -> onSalvageResolved MUST fire with "saved" & location!
    finishManualStop({
      outcome: "saved",
      recordingId: "rec-manual-leave",
      location: "/rec/ok.webm",
      totalBytes: 2048,
    });
    const toggleRes = await stopPromise;
    expect(toggleRes.kind).toBe("stopped");
    if (toggleRes.kind === "stopped") {
      expect(toggleRes.detachedNotified).toBe(true);
    }
    expect(resolved).toEqual([
      { outcome: "saved", location: "/rec/ok.webm", totalBytes: 2048 },
    ]);

    ctrl.dispose();
  });
  it("P2-01 / CI (v0.2.34): persists pending salvage IDs to storage and restores + rechecks them cleanly after app restart", async () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storeMap.set(k, v);
      },
    };

    // Session 1: recording enters pending_salvage, then app closes (dispose)
    const ctrl1 = new RecordingController(
      {},
      {
        persistStorage: fakeStorage,
        queryStatus: async (id) => ({
          recording_id: id,
          state: "salvaging",
          final_path: null,
          total_bytes: 0,
          error: null,
        }),
        salvagePollIntervalMs: 500,
      }
    );
    ctrl1.trackPendingSalvage("rec-persist-42", "disk slow");
    expect(ctrl1.pendingSalvageIds).toEqual(["rec-persist-42"]);
    ctrl1.dispose();

    // Session 2 (simulated app restart): restores "rec-persist-42" and recheck resolves it!
    const resolved: Array<{ outcome: string; location: string; totalBytes: number }> = [];
    const ctrl2 = new RecordingController(
      {
        onSalvageResolved: (r) =>
          resolved.push({
            outcome: r.outcome,
            location: r.location,
            totalBytes: r.totalBytes,
          }),
      },
      {
        persistStorage: fakeStorage,
        queryStatus: async (id) => ({
          recording_id: id,
          state: "committed",
          final_path: "/rec/finished_42.webm",
          total_bytes: 9000,
          error: null,
        }),
      }
    );
    expect(ctrl2.pendingSalvageIds).toEqual(["rec-persist-42"]);
    await ctrl2.recheckPendingSalvages();
    expect(ctrl2.pendingSalvageCount).toBe(0);
    expect(resolved).toEqual([
      { outcome: "saved", location: "/rec/finished_42.webm", totalBytes: 9000 },
    ]);
    ctrl2.dispose();
  });

  it("P2-02 / CI (v0.2.34): guarantees onSalvageResolved(failed) when detached stop throws OR late-start stop fails after leave", async () => {
    const resolved: Array<{ outcome: string; error?: string }> = [];
    const ctrl = new RecordingController(
      {
        onSalvageResolved: (r) => resolved.push({ outcome: r.outcome, error: r.error }),
      },
      {
        persistStorage: null,
        startRecording: async () => ({
          id: "rec-throw-detached",
          stop: async () => {
            throw new Error("I/O error on detached stop");
          },
        }),
      }
    );

    // Case 1: Active recording -> user leaves -> detached rec.stop() rejects -> MUST notify failed!
    await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
    ctrl.forceStopDetached(1000);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toEqual([
      { outcome: "failed", error: "I/O error on detached stop" },
    ]);

    // Case 2: Recording starting -> user leaves -> start resolves late & rec.stop() returns 0-byte failure -> MUST notify!
    resolved.length = 0;
    let resolveLateStart!: (r: ActiveLocalRecording) => void;
    const ctrl2 = new RecordingController(
      {
        onSalvageResolved: (r) => resolved.push({ outcome: r.outcome, error: r.error }),
      },
      {
        persistStorage: null,
        startRecording: () =>
          new Promise<ActiveLocalRecording>((resolve) => {
            resolveLateStart = resolve;
          }),
      }
    );
    const pStart = ctrl2.toggle({ roomId: "r2", targetStream: dummyStream, getCallEpoch: () => 1 });
    ctrl2.forceStopDetached(1000);
    resolveLateStart({
      id: "rec-late-zero",
      stop: async () => ({ outcome: "saved", location: "/empty.webm", totalBytes: 0 }),
    });
    await pStart;
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved.length).toBe(1);
    expect(resolved[0].outcome).toBe("failed");

    ctrl.dispose();
    ctrl2.dispose();
  });

  it("P2-05 / CI (v0.2.34): retains Web partial_download_started URL for re-download and revokes ObjectURL on explicit release", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const retainedLists: number[] = [];
      const ctrl = new RecordingController(
        {
          onRetainedRecordingsChange: (list) => retainedLists.push(list.length),
        },
        {
          persistStorage: null,
          startRecording: async () => ({
            id: "web-partial-1",
            stop: async () => ({
              outcome: "partial_download_started" as const,
              recordingId: "web-partial-1",
              location: "meetdx_room_partial.webm",
              downloadUrl: "blob:web-partial-1",
              totalBytes: 4096,
              partial: true,
              error: "Web recording memory limit reached",
            }),
          }),
        }
      );

      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      const stopped = await ctrl.toggle({
        roomId: "r1",
        targetStream: dummyStream,
        getCallEpoch: () => 1,
      });
      expect(stopped.kind).toBe("stopped");
      if (stopped.kind === "stopped") {
        expect(stopped.outcome).toBe("partial_download_started");
        expect(stopped.downloadUrl).toBe("blob:web-partial-1");
      }
      expect(ctrl.retainedRecordings.length).toBe(1);
      expect(ctrl.retainedRecordings[0].partial).toBe(true);
      expect(revokeSpy).not.toHaveBeenCalled();

      ctrl.releaseRetainedRecording("web-partial-1");
      expect(ctrl.retainedRecordings.length).toBe(0);
      expect(revokeSpy).toHaveBeenCalledWith("blob:web-partial-1");
      expect(retainedLists).toEqual([1, 0]);
      ctrl.dispose();
    } finally {
      revokeSpy.mockRestore();
    }
  });
});
