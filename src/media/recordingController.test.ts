import { describe, expect, it, vi } from "vitest";
import type { ActiveLocalRecording } from "./platformMedia";
import { RecordingController, type RecordingSourceKind, type RecordingPhase } from "./recordingController";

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
  it("P2-02 & P2-03 / CI-02 (v0.2.35): enforces combined Web memory budget (retained + active) and NEVER silently evicts unsaved recordings", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const observedCaps: Array<number | undefined> = [];
      let recNum = 0;

      const ctrl = new RecordingController(
        {},
        {
          persistStorage: null,
          isNativeRuntime: () => false,
          maxRetainedWebRecordings: 3,
          maxRetainedWebRecordingBytes: 512 * 1024 * 1024, // 512 MiB total budget
          startRecording: async (_room, _st, opts) => {
            recNum += 1;
            observedCaps.push(opts?.maxWebRecordingBytes);
            const id = `web-rec-${recNum}`;
            const size = recNum === 1 ? 300 * 1024 * 1024 : 212 * 1024 * 1024;
            return {
              id,
              stop: async () => ({
                outcome: "download_started" as const,
                recordingId: id,
                location: `${id}.webm`,
                downloadUrl: `blob:${id}`,
                totalBytes: size,
              }),
            };
          },
        }
      );

      // 1. First recording: full 512 MiB available, saves 300 MiB -> retained = 300 MiB
      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      expect(observedCaps[0]).toBe(512 * 1024 * 1024);
      expect(ctrl.totalRetainedWebBytes).toBe(300 * 1024 * 1024);
      expect(ctrl.remainingWebRecordingBudgetBytes).toBe(212 * 1024 * 1024);

      // 2. Second recording: maxWebRecordingBytes MUST be capped to remaining 212 MiB!
      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      expect(observedCaps[1]).toBe(212 * 1024 * 1024);
      // BOTH recordings retained, ZERO silent eviction!
      expect(ctrl.retainedRecordings.map((r) => r.id)).toEqual(["web-rec-1", "web-rec-2"]);
      expect(revokeSpy).not.toHaveBeenCalled();
      expect(ctrl.remainingWebRecordingBudgetBytes).toBe(0);

      // 3. Third recording while budget is 0 -> MUST reject cleanly and NOT evict web-rec-1!
      await expect(
        ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 })
      ).rejects.toThrow("budget is full");
      expect(ctrl.retainedRecordings.map((r) => r.id)).toEqual(["web-rec-1", "web-rec-2"]);
      expect(revokeSpy).not.toHaveBeenCalled();

      // 4. After user explicitly releases web-rec-1, 300 MiB budget opens up again!
      ctrl.releaseRetainedRecording("web-rec-1");
      expect(revokeSpy).toHaveBeenCalledWith("blob:web-rec-1");
      expect(ctrl.remainingWebRecordingBudgetBytes).toBe(300 * 1024 * 1024);

      ctrl.dispose();
    } finally {
      revokeSpy.mockRestore();
    }
  });

  it("P2-04 & P2-01 / CI-02 (v0.2.35): coalesces concurrent auto-poll + manual recheck into a SINGLE notification and keeps 'unknown' until explicitly dismissed", async () => {
    let resolveQuery!: (snap: {
      recording_id: string;
      state: "committed";
      final_path: string;
      total_bytes: number;
      error: null;
    }) => void;
    const queryStatus = vi.fn(
      () =>
        new Promise<{
          recording_id: string;
          state: "committed";
          final_path: string;
          total_bytes: number;
          error: null;
        }>((resolve) => {
          resolveQuery = resolve;
        })
    );

    const notifications: Array<{ outcome: string; location: string }> = [];
    const ctrl = new RecordingController(
      {
        onSalvageResolved: (r) =>
          notifications.push({ outcome: r.outcome, location: r.location }),
      },
      {
        persistStorage: null,
        queryStatus,
        salvagePollIntervalMs: 15,
        salvagePollMaxAttempts: 5,
      }
    );

    // Start auto-poll -> wait until first poll IPC is in flight
    ctrl.trackPendingSalvage("rec-race-1", "disk busy");
    await new Promise((r) => setTimeout(r, 25));
    expect(queryStatus).toHaveBeenCalledTimes(1);

    // While auto-poll IPC is STILL in flight, user clicks manual "Check Save Status"!
    const manualPromise = ctrl.recheckPendingSalvages();
    // Coalesced onto the exact same in-flight query (no duplicate IPC)!
    expect(queryStatus).toHaveBeenCalledTimes(1);

    // Resolve query -> BOTH callers finish, and onSalvageResolved fires EXACTLY ONCE!
    resolveQuery({
      recording_id: "rec-race-1",
      state: "committed",
      final_path: "/rec/once.webm",
      total_bytes: 5000,
      error: null,
    });
    const manualOut = await manualPromise;
    await new Promise((r) => setTimeout(r, 40));

    expect(manualOut.length).toBe(1);
    expect(manualOut[0].outcome).toBe("saved");
    expect(notifications).toEqual([{ outcome: "saved", location: "/rec/once.webm" }]);
    expect(ctrl.pendingSalvageCount).toBe(0);
    // Ensure no stale timer fired a second query
    expect(queryStatus).toHaveBeenCalledTimes(1);

    // P2-01: Verify "unknown" status is NOT silently removed on recheck until explicit dismiss!
    const ctrlUnknown = new RecordingController(
      {},
      {
        persistStorage: null,
        queryStatus: async (id) => ({
          recording_id: id,
          state: "unknown",
          final_path: null,
          total_bytes: 0,
          error: null,
        }),
        salvagePollIntervalMs: 500,
      }
    );
    ctrlUnknown.trackPendingSalvage("rec-unk-1", "disk busy");
    await ctrlUnknown.recheckPendingSalvages();
    expect(ctrlUnknown.pendingSalvageIds).toEqual(["rec-unk-1"]);
    expect(ctrlUnknown.pendingSalvageDetails[0].statusUnknown).toBe(true);

    ctrlUnknown.dismissPendingSalvage("rec-unk-1");
    expect(ctrlUnknown.pendingSalvageCount).toBe(0);

    ctrl.dispose();
    ctrlUnknown.dispose();
  });
  it("P2-03 (v0.2.36): starting a new Web recording while old meeting's detached recording is still finalizing NEVER exceeds 512 MiB combined budget", async () => {
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      const MIB = 1024 * 1024;
      const observedCaps: Array<number | undefined> = [];
      let releaseOldStop!: (res: {
        outcome: "download_started";
        recordingId: string;
        location: string;
        downloadUrl: string;
        totalBytes: number;
      }) => void;

      let callNo = 0;
      const ctrl = new RecordingController(
        {},
        {
          persistStorage: null,
          isNativeRuntime: () => false,
          maxRetainedWebRecordings: 3,
          maxRetainedWebRecordingBytes: 512 * MIB,
          startRecording: async (_room, _st, opts) => {
            callNo += 1;
            observedCaps.push(opts?.maxWebRecordingBytes);
            if (callNo === 1) {
              return {
                id: "web-detached-A",
                stop: () =>
                  new Promise((resolve) => {
                    releaseOldStop = resolve;
                  }),
              };
            }
            const cap = opts?.maxWebRecordingBytes ?? 0;
            return {
              id: "web-new-B",
              stop: async () => ({
                outcome: "download_started" as const,
                recordingId: "web-new-B",
                location: "web-new-B.webm",
                downloadUrl: "blob:web-new-B",
                totalBytes: Math.min(300 * MIB, cap),
              }),
            };
          },
        }
      );

      // Case 1: Meeting A starts recording with 300 MiB explicit cap, then user leaves while stop() is slow!
      await ctrl.toggle({
        roomId: "roomA",
        targetStream: dummyStream,
        getCallEpoch: () => 1,
        options: { maxWebRecordingBytes: 300 * MIB },
      });
      ctrl.forceStopDetached(5000);
      expect(ctrl.currentPhase).toBe("idle");
      // 300 MiB MUST remain reserved while detached Recording A is still finalizing!
      expect(ctrl.reservedWebBytes).toBe(300 * MIB);
      expect(ctrl.remainingWebRecordingBudgetBytes).toBe(212 * MIB);

      // Meeting B starts recording while Recording A is STILL finalizing -> capped at remaining 212 MiB!
      await ctrl.toggle({
        roomId: "roomB",
        targetStream: dummyStream,
        getCallEpoch: () => 2,
      });
      expect(observedCaps[1]).toBe(212 * MIB);

      // Both finish -> total retained MUST be 300 + 212 = 512 MiB (NEVER 600 MiB!)
      await ctrl.toggle({
        roomId: "roomB",
        targetStream: dummyStream,
        getCallEpoch: () => 2,
      });
      releaseOldStop({
        outcome: "download_started",
        recordingId: "web-detached-A",
        location: "web-detached-A.webm",
        downloadUrl: "blob:web-detached-A",
        totalBytes: 300 * MIB,
      });
      await new Promise((r) => setTimeout(r, 20));

      expect(ctrl.reservedWebBytes).toBe(0);
      expect(ctrl.totalRetainedWebBytes).toBe(512 * MIB);
      expect(ctrl.remainingWebRecordingBudgetBytes).toBe(0);

      // Case 2: If a full-budget (512 MiB) detached recording is finalizing, starting a new one is rejected!
      ctrl.releaseAllRetainedRecordings();
      let releaseFullStop!: () => void;
      const ctrl2 = new RecordingController(
        {},
        {
          persistStorage: null,
          isNativeRuntime: () => false,
          maxRetainedWebRecordingBytes: 512 * MIB,
          startRecording: async () => ({
            id: "web-full-A",
            stop: () =>
              new Promise((resolve) => {
                releaseFullStop = () =>
                  resolve({
                    outcome: "download_started",
                    recordingId: "web-full-A",
                    location: "a.webm",
                    downloadUrl: "blob:a",
                    totalBytes: 300 * MIB,
                  });
              }),
          }),
        }
      );
      await ctrl2.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });
      ctrl2.forceStopDetached(5000);
      await expect(
        ctrl2.toggle({ roomId: "r2", targetStream: dummyStream, getCallEpoch: () => 2 })
      ).rejects.toThrow("budget is full");
      releaseFullStop();
      await new Promise((r) => setTimeout(r, 20));
      expect(ctrl2.remainingWebRecordingBudgetBytes).toBe(212 * MIB);

      ctrl.dispose();
      ctrl2.dispose();
    } finally {
      revokeSpy.mockRestore();
    }
  });

  it("P2-04 (v0.2.36): duplicate recording result with identical recordingId and Blob URL NEVER revokes the URL or double-notifies", async () => {
    const realBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], {
      type: "video/webm",
    });
    const realUrl = URL.createObjectURL(realBlob);
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL");

    let capturedOnAutoStop:
      | ((reason: string, res: {
          outcome: "download_started";
          recordingId: string;
          location: string;
          downloadUrl: string;
          totalBytes: number;
        }) => void)
      | undefined;
    let resolveDetachedStop!: () => void;

    const sameResult = {
      outcome: "download_started" as const,
      recordingId: "web-dup-1",
      location: "meetdx_dup.webm",
      downloadUrl: realUrl,
      totalBytes: realBlob.size,
    };

    const autoStopCalls: number[] = [];
    const resolvedCalls: number[] = [];

    try {
      const ctrl = new RecordingController(
        {
          onAutoStop: () => autoStopCalls.push(1),
          onSalvageResolved: () => resolvedCalls.push(1),
        },
        {
          persistStorage: null,
          isNativeRuntime: () => false,
          startRecording: async (_room, _st, opts) => {
            capturedOnAutoStop = opts?.onAutoStop as typeof capturedOnAutoStop;
            return {
              id: "web-dup-1",
              stop: () =>
                new Promise((resolve) => {
                  resolveDetachedStop = () => resolve(sameResult);
                }),
            };
          },
        }
      );

      await ctrl.toggle({ roomId: "r1", targetStream: dummyStream, getCallEpoch: () => 1 });

      // User leaves -> detached stop() starts (pending)
      ctrl.forceStopDetached(5000);

      // 1st arrival: natural onAutoStop delivers `sameResult`
      capturedOnAutoStop?.("media stream ended", sameResult);
      // 2nd arrival: detached rec.stop() resolves with the EXACT same recordingId & Blob URL!
      resolveDetachedStop();
      await new Promise((r) => setTimeout(r, 20));

      // URL MUST NOT have been revoked!
      expect(revokeSpy).not.toHaveBeenCalledWith(realUrl);
      expect(ctrl.retainedRecordings.length).toBe(1);
      expect(ctrl.retainedRecordings[0].downloadUrl).toBe(realUrl);
      // Verify the actual Blob URL is still readable/downloadable!
      const fetched = await fetch(realUrl);
      expect(fetched.ok).toBe(true);
      expect((await fetched.arrayBuffer()).byteLength).toBe(8);
      // Terminal notification fired ONLY ONCE across duplicate deliveries!
      expect(autoStopCalls.length + resolvedCalls.length).toBe(1);

      ctrl.dispose();
    } finally {
      revokeSpy.mockRestore();
      URL.revokeObjectURL(realUrl);
    }
  });
  it("P2-01 (v0.5.5): explicit sourceKind='camera' stays locked across recording even if screen share starts mid-recording, while sourceKind='screen' never locks camera effects", async () => {
    const sourceEvents: Array<RecordingSourceKind | null> = [];
    const ctrl = new RecordingController(
      { onSourceKindChange: (kind) => sourceEvents.push(kind) },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-cam-1",
          stop: async () => ({ outcome: "saved", recordingId: "rec-cam-1", location: "/tmp/rec-cam-1.webm", totalBytes: 128 }),
        }),
      }
    );
    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({ roomId: "r-cam", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });
    expect(ctrl.currentSourceKind).toBe("camera");
    expect(ctrl.isCameraRecordingLocked).toBe(true);
    await ctrl.toggle({ roomId: "r-cam", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(ctrl.currentSourceKind).toBeNull();
    expect(ctrl.isCameraRecordingLocked).toBe(false);
    await ctrl.toggle({ roomId: "r-scr", targetStream: dummyStream, sourceKind: "screen", getCallEpoch: () => 1 });
    expect(ctrl.currentSourceKind).toBe("screen");
    expect(ctrl.isCameraRecordingLocked).toBe(false);
    await ctrl.toggle({ roomId: "r-scr", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(sourceEvents).toEqual(["camera", null, "screen", null]);
    ctrl.dispose();
  });

  it("P2-01 (v0.5.5): isCameraRecordingLocked remains TRUE throughout 'stopping' phase until stop resolves", async () => {
    let resolveStop!: () => void;
    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-stop-lock",
          stop: () => new Promise((resolve) => {
            resolveStop = () => resolve({ outcome: "saved", recordingId: "rec-stop-lock", location: "/tmp/rec-stop-lock.webm", totalBytes: 256 });
          }),
        }),
      }
    );
    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({ roomId: "r-stop", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });
    const stopPromise = ctrl.toggle({ roomId: "r-stop", targetStream: dummyStream, getCallEpoch: () => 1 });
    expect(ctrl.currentPhase).toBe("stopping");
    expect(ctrl.isCameraRecordingLocked).toBe(true);
    resolveStop();
    await stopPromise;
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isCameraRecordingLocked).toBe(false);
    ctrl.dispose();
  });
  it("P2-03 (v0.5.14): abortOrStopForDeviceSwitch during 'starting' phase cancels pending start, stops late-resolving recorder, and saves partial data", async () => {
    let resolveStart!: () => void;
    const stopSpy = vi.fn(async () => ({
      outcome: "saved" as const,
      recordingId: "rec-start-cancel",
      location: "/tmp/rec-start-cancel.webm",
      totalBytes: 4096,
      partial: true,
    }));

    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveStart = () =>
              resolve({
                id: "rec-start-cancel",
                stop: stopSpy,
              });
          }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    const startTogglePromise = ctrl.toggle({
      roomId: "r-start-cancel",
      targetStream: dummyStream,
      sourceKind: "camera",
      getCallEpoch: () => 1,
    });
    expect(ctrl.currentPhase).toBe("starting");
    expect(ctrl.isCameraRecordingLocked).toBe(true);

    // USB device unplug triggers abortOrStopForDeviceSwitch WHILE still in "starting"!
    const deviceSwitchGuardPromise = ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-start-cancel",
      reason: "auto_track_ended",
      getCallEpoch: () => 1,
    });

    // Late startRecording resolves -> MUST immediately call rec.stop(), save partial output, and return to "idle"!
    resolveStart();
    const [toggleRes, guardRes] = await Promise.all([startTogglePromise, deviceSwitchGuardPromise]);

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isCameraRecordingLocked).toBe(false);
    expect(guardRes.status).toBe("start_cancelled");
    expect(guardRes.allowImmediateTrackDisposal).toBe(true);
    expect(guardRes.output?.outcome).toBe("saved");
    expect(guardRes.output?.totalBytes).toBe(4096);
    expect(toggleRes.kind).toBe("stopped");
    ctrl.dispose();
  });

  it("P2-03 (v0.5.14): abortOrStopForDeviceSwitch during 'stopping' phase awaits in-flight stop completion before hardware tracks are replaced", async () => {
    let resolveStop!: () => void;
    let stopFinished = false;
    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-stopping-guard",
          stop: () =>
            new Promise((resolve) => {
              resolveStop = () => {
                stopFinished = true;
                resolve({
                  outcome: "saved",
                  recordingId: "rec-stopping-guard",
                  location: "/tmp/rec-stopping-guard.webm",
                  totalBytes: 8192,
                });
              };
            }),
        }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({
      roomId: "r-stopping",
      targetStream: dummyStream,
      sourceKind: "camera",
      getCallEpoch: () => 1,
    });

    // User clicks Stop -> enters "stopping" phase
    const userStopPromise = ctrl.toggle({
      roomId: "r-stopping",
      targetStream: dummyStream,
      getCallEpoch: () => 1,
    });
    expect(ctrl.currentPhase).toBe("stopping");
    expect(ctrl.isCameraRecordingLocked).toBe(true);

    // Device recovery runs WHILE in "stopping" -> MUST wait for userStopPromise to finish!
    let guardReturned = false;
    const guardPromise = ctrl
      .abortOrStopForDeviceSwitch({
        roomId: "r-stopping",
        reason: "auto_device_change",
        getCallEpoch: () => 1,
      })
      .then((res) => {
        guardReturned = true;
        return res;
      });

    await Promise.resolve();
    await Promise.resolve();
    expect(guardReturned).toBe(false);
    expect(stopFinished).toBe(false);

    resolveStop();
    const [, guardOut] = await Promise.all([userStopPromise, guardPromise]);
    expect(guardReturned).toBe(true);
    expect(stopFinished).toBe(true);
    expect(guardOut.status).toBe("stopped_saved");
    expect(guardOut.allowImmediateTrackDisposal).toBe(true);
    expect(guardOut.output?.outcome).toBe("saved");
    expect(guardOut.output?.totalBytes).toBe(8192);
    expect(ctrl.currentPhase).toBe("idle");
    ctrl.dispose();
  });
  it("P2-04 (v0.5.16): abortOrStopForDeviceSwitch timeout during 'starting' returns detached_pending (allowImmediateTrackDisposal=false) and still stops & salvages late-resolving recording", async () => {
    let resolveLateStart!: () => void;
    const salvageResults: Array<{ outcome: string; totalBytes: number }> = [];
    const errorCalls: string[] = [];
    const lateStopSpy = vi.fn(async () => ({
      outcome: "saved" as const,
      recordingId: "rec-late-start-to",
      location: "/tmp/rec-late-start-to.webm",
      totalBytes: 2048,
      partial: true,
    }));

    const ctrl = new RecordingController(
      {
        onSalvageResolved: (res) => salvageResults.push({ outcome: res.outcome, totalBytes: res.totalBytes }),
        onError: (err) => errorCalls.push(err.message),
      },
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveLateStart = () => resolve({ id: "rec-late-start-to", stop: lateStopSpy });
          }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    const startP = ctrl.toggle({ roomId: "r-to-start", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });

    // Timeout after 30ms -> MUST return detached_pending & allowImmediateTrackDisposal=false!
    const guard = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-to-start",
      reason: "auto_track_ended",
      getCallEpoch: () => 1,
      timeoutMs: 30,
    });
    expect(guard.status).toBe("detached_pending");
    expect(guard.allowDeviceRecovery).toBe(true);
    expect(guard.allowImmediateTrackDisposal).toBe(false);
    expect(errorCalls.length).toBe(1);

    // Late startRecording finally resolves -> MUST still stop & deliver salvage cleanly!
    resolveLateStart();
    await startP;
    expect(lateStopSpy).toHaveBeenCalledTimes(1);
    expect(salvageResults).toEqual([{ outcome: "saved", totalBytes: 2048 }]);
    expect(ctrl.currentPhase).toBe("idle");
    ctrl.dispose();
  });

  it("P2-04 (v0.5.16): abortOrStopForDeviceSwitch timeout during 'recording' detaches cleanly (allowImmediateTrackDisposal=false) and delivers late saved outcome via onSalvageResolved", async () => {
    let resolveHungStop!: () => void;
    const salvageResults: Array<{ outcome: string; totalBytes: number }> = [];
    const errorCalls: string[] = [];

    const ctrl = new RecordingController(
      {
        onSalvageResolved: (res) => salvageResults.push({ outcome: res.outcome, totalBytes: res.totalBytes }),
        onError: (err) => errorCalls.push(err.message),
      },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-hung-stop",
          stop: () =>
            new Promise((resolve) => {
              resolveHungStop = () =>
                resolve({
                  outcome: "saved",
                  recordingId: "rec-hung-stop",
                  location: "/tmp/rec-hung-stop.webm",
                  totalBytes: 16384,
                });
            }),
        }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({ roomId: "r-hung-stop", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });

    const guard = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-hung-stop",
      reason: "auto_device_change",
      getCallEpoch: () => 1,
      timeoutMs: 30,
    });
    expect(guard.status).toBe("detached_pending");
    expect(guard.allowDeviceRecovery).toBe(true);
    expect(guard.allowImmediateTrackDisposal).toBe(false);
    expect(errorCalls.length).toBe(1);

    // Hung stop completes later -> delivers saved recording via onSalvageResolved!
    resolveHungStop();
    await new Promise((r) => setTimeout(r, 20));
    expect(salvageResults).toEqual([{ outcome: "saved", totalBytes: 16384 }]);
    expect(ctrl.currentPhase).toBe("idle");
    ctrl.dispose();
  });
  it("P2-01 (v0.5.19): when rec.stop() throws during abortOrStopForDeviceSwitch, returns allowImmediateTrackDisposal=true, releases holdKey, and never strands old streams", async () => {
    const releasedHolds: string[] = [];
    const errors: string[] = [];
    const ctrl = new RecordingController(
      {
        onRecordingHoldReleased: (key) => releasedHolds.push(key),
        onError: (err) => errors.push(err.message),
      },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-stop-throws",
          stop: async () => {
            throw new Error("Simulated MediaRecorder stop I/O failure");
          },
        }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({ roomId: "r-err", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });
    expect(ctrl.currentPhase).toBe("recording");

    const guard = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-err",
      reason: "auto_track_ended",
      getCallEpoch: () => 1,
    });

    expect(ctrl.currentPhase).toBe("idle");
    expect(guard.status).toBe("failed_timeout");
    expect(guard.allowDeviceRecovery).toBe(true);
    expect(guard.allowImmediateTrackDisposal).toBe(true);
    expect(guard.holdKey).toBeTruthy();
    expect(ctrl.isHoldResolved(guard.holdKey!)).toBe(true);
    expect(releasedHolds).toEqual([guard.holdKey]);
    expect(errors.length).toBe(1);

    ctrl.dispose();
  });

  it("P2-01 (v0.5.19): timed-out recording stop emits onRecordingHoldReleased(holdKey) exactly once when detached stop finally settles", async () => {
    let resolveLateStop!: () => void;
    const releasedHolds: string[] = [];
    const ctrl = new RecordingController(
      { onRecordingHoldReleased: (key) => releasedHolds.push(key) },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-hold-token",
          stop: () =>
            new Promise((resolve) => {
              resolveLateStop = () =>
                resolve({
                  outcome: "saved",
                  recordingId: "rec-hold-token",
                  location: "/tmp/rec-hold-token.webm",
                  totalBytes: 4096,
                });
            }),
        }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;
    await ctrl.toggle({ roomId: "r-token", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });

    const guard = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-token",
      reason: "auto_device_change",
      getCallEpoch: () => 1,
      timeoutMs: 25,
    });
    expect(guard.status).toBe("detached_pending");
    expect(guard.allowImmediateTrackDisposal).toBe(false);
    expect(guard.holdKey).toBeTruthy();
    expect(ctrl.isHoldResolved(guard.holdKey!)).toBe(false);
    expect(releasedHolds).toEqual([]);

    resolveLateStop();
    await new Promise((r) => setTimeout(r, 20));
    expect(ctrl.isHoldResolved(guard.holdKey!)).toBe(true);
    expect(releasedHolds).toEqual([guard.holdKey]);

    ctrl.dispose();
  });
  it("P2-01 (v0.5.20): doesHoldReferenceStream & findActiveHoldForStream match actual recorded tracks and ignore unrelated intermediate streams", async () => {
    const tA = { kind: "audio", id: "rec-track-a" } as unknown as MediaStreamTrack;
    const tB = { kind: "audio", id: "inter-track-b" } as unknown as MediaStreamTrack;
    const streamA = { id: "stream-a", getTracks: () => [tA] } as unknown as MediaStream;
    const streamAWrapper = { id: "stream-a-snap", getTracks: () => [tA] } as unknown as MediaStream;
    const streamB = { id: "stream-b", getTracks: () => [tB] } as unknown as MediaStream;

    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-ref-test",
          stop: async () => ({ outcome: "saved", recordingId: "rec-ref-test", location: "/tmp/ref.webm", totalBytes: 512 }),
        }),
      }
    );

    await ctrl.toggle({ roomId: "r-ref", targetStream: streamA, sourceKind: "camera", getCallEpoch: () => 1 });
    const holdKey = ctrl.findActiveHoldForStream(streamA);
    expect(holdKey).toBeTruthy();
    expect(ctrl.doesHoldReferenceStream(holdKey!, streamA)).toBe(true);
    expect(ctrl.doesHoldReferenceStream(holdKey!, streamAWrapper)).toBe(true);
    expect(ctrl.doesHoldReferenceStream(holdKey!, streamB)).toBe(false);
    expect(ctrl.findActiveHoldForStream(streamB)).toBeNull();

    // After stopping, hold is released and no stream is referenced
    await ctrl.toggle({ roomId: "r-ref", targetStream: null, getCallEpoch: () => 1 });
    expect(ctrl.doesHoldReferenceStream(holdKey!, streamA)).toBe(false);
    expect(ctrl.findActiveHoldForStream(streamA)).toBeNull();
    ctrl.dispose();
  });

  it("P2-02 (v0.5.20): canStartCameraRecording blocks new camera start while switching devices, allows screen start, and ALWAYS allows stopping an active recording", async () => {
    let devicesSwitching = true;
    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        canStartCameraRecording: () =>
          devicesSwitching ? { allowed: false, reason: "Devices switching" } : { allowed: true },
        startRecording: async () => ({
          id: "rec-mutex",
          stop: async () => ({ outcome: "saved", recordingId: "rec-mutex", location: "/tmp/m.webm", totalBytes: 256 }),
        }),
      }
    );

    const dummyStream = { id: "cam-s", getTracks: () => [] } as unknown as MediaStream;

    // 1. Camera start blocked while switching devices
    await expect(
      ctrl.toggle({ roomId: "r-mx", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 })
    ).rejects.toThrow("Devices switching");
    expect(ctrl.currentPhase).toBe("idle");

    // 2. Screen recording start is unaffected
    const scrStart = await ctrl.toggle({ roomId: "r-mx", targetStream: dummyStream, sourceKind: "screen", getCallEpoch: () => 1 });
    expect(scrStart.kind).toBe("started");
    await ctrl.toggle({ roomId: "r-mx", targetStream: null, getCallEpoch: () => 1 });

    // 3. Once switching ends, camera recording starts; if switching begins again, STOP is STILL allowed!
    devicesSwitching = false;
    const camStart = await ctrl.toggle({ roomId: "r-mx", targetStream: dummyStream, sourceKind: "camera", getCallEpoch: () => 1 });
    expect(camStart.kind).toBe("started");

    devicesSwitching = true;
    const camStop = await ctrl.toggle({ roomId: "r-mx", targetStream: null, getCallEpoch: () => 1 });
    expect(camStop.kind).toBe("stopped");
    expect(ctrl.currentPhase).toBe("idle");
    ctrl.dispose();
  });
  it("P2-01 (v0.5.23): 2nd abortOrStopForDeviceSwitch during cancelled-start delayed stop returns detached_pending (NEVER releases hold early) and releases hold only when rec.stop() finishes", async () => {
    let resolveLateStart!: () => void;
    let resolveLateStop!: () => void;
    const releasedHolds: string[] = [];
    const salvageResults: Array<{ outcome: string; totalBytes: number }> = [];

    const ctrl = new RecordingController(
      {
        onRecordingHoldReleased: (key) => releasedHolds.push(key),
        onSalvageResolved: (res) => salvageResults.push({ outcome: res.outcome, totalBytes: res.totalBytes }),
      },
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveLateStart = () =>
              resolve({
                id: "rec-cancel-delayed-stop",
                stop: () =>
                  new Promise((resolveStop) => {
                    resolveLateStop = () =>
                      resolveStop({
                        outcome: "saved",
                        recordingId: "rec-cancel-delayed-stop",
                        location: "/tmp/rec-cancel-delayed.webm",
                        totalBytes: 3072,
                        partial: true,
                      });
                  }),
              });
          }),
      }
    );

    const tA = { kind: "audio", id: "rec-a" } as unknown as MediaStreamTrack;
    const streamA = { id: "stream-a", getTracks: () => [tA] } as unknown as MediaStream;

    // 1. Start recording (pending in "starting")
    const startP = ctrl.toggle({ roomId: "r-cds", targetStream: streamA, sourceKind: "camera", getCallEpoch: () => 1 });
    expect(ctrl.currentPhase).toBe("starting");

    // 2. Recovery #1 cancels start and times out -> detached_pending, hold active
    const guard1 = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-cds",
      reason: "auto_track_ended",
      getCallEpoch: () => 1,
      timeoutMs: 25,
    });
    expect(guard1.status).toBe("detached_pending");
    expect(guard1.allowImmediateTrackDisposal).toBe(false);
    expect(guard1.holdKey).toBeTruthy();
    expect(ctrl.findActiveHoldForStream(streamA)).toBe(guard1.holdKey);

    // 3. Late recorder resolves -> enters finalizeCancelledStart() ("stopping", rec.stop() pending)
    resolveLateStart();
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.currentPhase).toBe("stopping");

    // 4. Recovery #2 runs WHILE finalizeCancelledStart() is STILL awaiting rec.stop()!
    //    MUST return detached_pending, MUST NOT release holdKey, MUST keep findActiveHoldForStream(streamA) intact!
    const guard2 = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-cds",
      reason: "auto_device_change",
      getCallEpoch: () => 1,
      timeoutMs: 25,
    });
    expect(guard2.status).toBe("detached_pending");
    expect(guard2.allowImmediateTrackDisposal).toBe(false);
    expect(guard2.holdKey).toBe(guard1.holdKey);
    expect(ctrl.isHoldResolved(guard1.holdKey!)).toBe(false);
    expect(ctrl.findActiveHoldForStream(streamA)).toBe(guard1.holdKey);
    expect(releasedHolds).toEqual([]);

    // 5. Delayed rec.stop() finally resolves -> hold releases cleanly & salvage is delivered!
    resolveLateStop();
    await startP;
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isHoldResolved(guard1.holdKey!)).toBe(true);
    expect(ctrl.findActiveHoldForStream(streamA)).toBeNull();
    expect(releasedHolds).toEqual([guard1.holdKey]);
    expect(salvageResults).toEqual([{ outcome: "saved", totalBytes: 3072 }]);

    ctrl.dispose();
  });

  it("P2-01 (v0.5.23): cancelled-start delayed rec.stop() throwing an error preserves partial-failure notification, transitions to idle, and releases hold without stranding", async () => {
    let resolveLateStart!: () => void;
    let rejectLateStop!: (err: Error) => void;
    const releasedHolds: string[] = [];
    const salvageResults: Array<{ outcome: string; partial?: boolean; error?: string }> = [];

    const ctrl = new RecordingController(
      {
        onRecordingHoldReleased: (key) => releasedHolds.push(key),
        onSalvageResolved: (res) =>
          salvageResults.push({ outcome: res.outcome, partial: res.partial, error: res.error }),
      },
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveLateStart = () =>
              resolve({
                id: "rec-cancel-stop-err",
                stop: () =>
                  new Promise((_resolve, reject) => {
                    rejectLateStop = reject;
                  }),
              });
          }),
      }
    );

    const streamA = { id: "stream-err", getTracks: () => [] } as unknown as MediaStream;
    const startP = ctrl.toggle({ roomId: "r-ce", targetStream: streamA, sourceKind: "camera", getCallEpoch: () => 1 });
    const guard1 = await ctrl.abortOrStopForDeviceSwitch({
      roomId: "r-ce",
      reason: "auto_track_ended",
      getCallEpoch: () => 1,
      timeoutMs: 25,
    });
    expect(guard1.status).toBe("detached_pending");

    resolveLateStart();
    await Promise.resolve();
    await Promise.resolve();
    expect(ctrl.currentPhase).toBe("stopping");
    expect(releasedHolds).toEqual([]);

    // Delayed stop fails -> MUST emit salvage failure, return to idle, and release hold!
    rejectLateStop(new Error("Disk write failed during cancelled stop"));
    await startP;
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isHoldResolved(guard1.holdKey!)).toBe(true);
    expect(releasedHolds).toEqual([guard1.holdKey]);
    expect(salvageResults.length).toBe(1);
    expect(salvageResults[0].outcome).toBe("failed");
    expect(salvageResults[0].partial).toBe(true);
    expect(salvageResults[0].error).toContain("Disk write failed");

    ctrl.dispose();
  });

  it("P2-01 (v0.5.23): late-finishing cancelled-start stop from epoch #1 NEVER overwrites newer recording epoch #2 state", async () => {
    let resolveStart1!: () => void;
    let resolveStop1!: () => void;
    let startCall = 0;
    const releasedHolds: string[] = [];

    const ctrl = new RecordingController(
      { onRecordingHoldReleased: (key) => releasedHolds.push(key) },
      {
        isNativeRuntime: () => true,
        startRecording: () => {
          startCall += 1;
          if (startCall === 1) {
            return new Promise((resolve) => {
              resolveStart1 = () =>
                resolve({
                  id: "rec-ep-1",
                  stop: () =>
                    new Promise((resolveStop) => {
                      resolveStop1 = () =>
                        resolveStop({
                          outcome: "saved",
                          recordingId: "rec-ep-1",
                          location: "/tmp/ep1.webm",
                          totalBytes: 1024,
                        });
                    }),
                });
            });
          }
          return Promise.resolve({
            id: "rec-ep-2",
            stop: async () => ({
              outcome: "saved",
              recordingId: "rec-ep-2",
              location: "/tmp/ep2.webm",
              totalBytes: 2048,
            }),
          });
        },
      }
    );

    const s1 = { id: "s1", getTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [] } as unknown as MediaStream;

    // 1. Start recording #1 (pending), then leave call (forceStopDetached advances recordingEpoch -> 2, phase -> idle)
    const p1 = ctrl.toggle({ roomId: "r1", targetStream: s1, sourceKind: "camera", getCallEpoch: () => 1 });
    ctrl.forceStopDetached(1000);
    expect(ctrl.currentPhase).toBe("idle");

    // 2. Start new recording #2 cleanly in call epoch #2
    await ctrl.toggle({ roomId: "r2", targetStream: s2, sourceKind: "screen", getCallEpoch: () => 2 });
    expect(ctrl.currentPhase).toBe("recording");
    expect(ctrl.currentSourceKind).toBe("screen");

    // 3. Old recording #1's start & delayed stop finally settle -> MUST NOT touch recording #2!
    resolveStart1();
    await Promise.resolve();
    await Promise.resolve();
    resolveStop1();
    await p1;

    expect(ctrl.currentPhase).toBe("recording");
    expect(ctrl.currentSourceKind).toBe("screen");
    expect(ctrl.findActiveHoldForStream(s2)).toBeTruthy();
    expect(releasedHolds).toContain("rec_epoch_1");

    // Recording #2 still stops normally!
    const stop2 = await ctrl.toggle({ roomId: "r2", targetStream: null, getCallEpoch: () => 2 });
    expect(stop2.kind).toBe("stopped");
    expect(ctrl.currentPhase).toBe("idle");
    ctrl.dispose();
  });
  it("P1-02 (v0.7.10): forceCancelOrStopForPolicy cancels an in-flight 'starting' recording and stops the late handle cleanly", async () => {
    let resolveStart!: (rec: { id: string; stop: () => Promise<{ outcome: "saved"; recordingId: string; location: string; totalBytes: number }> }) => void;
    const stopSpy = vi.fn(async () => ({
      outcome: "saved" as const,
      recordingId: "rec-policy-start-1",
      location: "/tmp/rec-policy-start-1.webm",
      totalBytes: 512,
    }));

    const ctrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveStart = resolve;
          }),
      }
    );

    const dummyStream = { id: "s-pol", getTracks: () => [] } as unknown as MediaStream;
    const startP = ctrl.toggle({
      roomId: "room-pol",
      targetStream: dummyStream,
      sourceKind: "composite",
      getCallEpoch: () => 1,
    });

    expect(ctrl.currentPhase).toBe("starting");

    // Host revokes recording permission WHILE recording is still in 'starting' phase!
    const cancelP = ctrl.forceCancelOrStopForPolicy({
      roomId: "room-pol",
      reason: "recording_permission_revoked",
      getCallEpoch: () => 1,
    });

    // Now underlying start resolves late -> MUST be immediately stopped and NEVER enter 'recording'!
    resolveStart({ id: "rec-policy-start-1", stop: stopSpy });

    const [startRes, cancelRes] = await Promise.all([startP, cancelP]);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(startRes.kind).not.toBe("started");
    expect(cancelRes.status).toBe("start_cancelled");
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isRecording).toBe(false);
    ctrl.dispose();
  });
  it("P2-06 (v0.7.12): forceCancelOrStopForPolicy returns allowImmediateTrackDisposal=false while stop hangs, and fires onRecordingHoldReleased only after save completes", async () => {
    let resolveStop!: (out: { outcome: "saved"; recordingId: string; location: string; totalBytes: number }) => void;
    const releasedHolds: string[] = [];

    const ctrl = new RecordingController(
      {
        onRecordingHoldReleased: (holdKey) => releasedHolds.push(holdKey),
      },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-p206-1",
          stop: () =>
            new Promise((resolve) => {
              resolveStop = resolve;
            }),
        }),
      }
    );

    const dummyStream = { id: "s-comp-p206", getTracks: () => [] } as unknown as MediaStream;
    const started = await ctrl.toggle({
      roomId: "room-p206",
      targetStream: dummyStream,
      sourceKind: "composite",
      getCallEpoch: () => 1,
    });
    expect(started.kind).toBe("started");

    // Host revokes recording while disk finalization hangs past timeoutMs=40 -> MUST keep hold active!
    const guard = await ctrl.forceCancelOrStopForPolicy({
      roomId: "room-p206",
      reason: "recording_permission_revoked",
      getCallEpoch: () => 1,
      timeoutMs: 40,
    });
    expect(guard.status).toBe("detached_pending");
    expect(guard.allowImmediateTrackDisposal).toBe(false);
    expect(guard.holdKey).toBeTruthy();
    expect(releasedHolds).toEqual([]);

    // Now underlying save finishes -> onRecordingHoldReleased fires with exact holdKey!
    resolveStop({
      outcome: "saved",
      recordingId: "rec-p206-1",
      location: "/tmp/rec-p206-1.webm",
      totalBytes: 4096,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(releasedHolds).toContain(guard.holdKey);
    expect(ctrl.isHoldResolved(guard.holdKey!)).toBe(true);
    ctrl.dispose();
  });
  it("P2-05 (v0.7.14): forceStopDetached returns active holdKey on call leave and defers onRecordingHoldReleased until async save finishes", async () => {
    let resolveStop!: (out: { outcome: "saved"; recordingId: string; location: string; totalBytes: number }) => void;
    const releasedHolds: string[] = [];

    const ctrl = new RecordingController(
      {
        onRecordingHoldReleased: (holdKey) => releasedHolds.push(holdKey),
      },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-p205-leave-1",
          stop: () =>
            new Promise((resolve) => {
              resolveStop = resolve;
            }),
        }),
      }
    );

    const dummyStream = { id: "s-comp-leave", getTracks: () => [] } as unknown as MediaStream;
    const started = await ctrl.toggle({
      roomId: "room-p205",
      targetStream: dummyStream,
      sourceKind: "composite",
      getCallEpoch: () => 1,
    });
    expect(started.kind).toBe("started");

    // User leaves call while recording is active -> forceStopDetached returns holdKey & hold stays unresolved!
    const holdKey = ctrl.forceStopDetached(10_000);
    expect(holdKey).toBeTruthy();
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.isHoldResolved(holdKey!)).toBe(false);
    expect(releasedHolds).toEqual([]);

    // Save completes asynchronously AFTER call leave -> hold is now safely released!
    resolveStop({
      outcome: "saved",
      recordingId: "rec-p205-leave-1",
      location: "/tmp/rec-p205-leave-1.webm",
      totalBytes: 8192,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(releasedHolds).toContain(holdKey);
    expect(ctrl.isHoldResolved(holdKey!)).toBe(true);
    ctrl.dispose();
  });
});
