import { describe, expect, it, vi } from "vitest";
import type { ActiveScreenShare } from "./platformMedia";
import {
  ScreenShareController,
  type ScreenShareClientAdapter,
  type ScreenSharePhase,
} from "./screenShareController";

function makeShare(id: string): {
  share: ActiveScreenShare;
  videoStop: ReturnType<typeof vi.fn>;
  audioStop: ReturnType<typeof vi.fn>;
  handleStop: ReturnType<typeof vi.fn>;
  triggerVideoEnded: () => void;
} {
  const endedListeners = new Set<() => void>();
  const videoStop = vi.fn();
  const audioStop = vi.fn();
  const handleStop = vi.fn(async () => {});

  const videoTrack = {
    kind: "video",
    id: `${id}-v`,
    readyState: "live",
    stop: videoStop,
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "ended") endedListeners.add(fn);
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "ended") endedListeners.delete(fn);
    }),
  } as unknown as MediaStreamTrack;

  const audioTrack = {
    kind: "audio",
    id: `${id}-a`,
    readyState: "live",
    stop: audioStop,
  } as unknown as MediaStreamTrack;

  const stream = {
    id,
    getTracks: () => [videoTrack, audioTrack],
    getVideoTracks: () => [videoTrack],
    getAudioTracks: () => [audioTrack],
  } as unknown as MediaStream;

  return {
    share: { stream, isNative: false, stop: handleStop },
    videoStop,
    audioStop,
    handleStop,
    triggerVideoEnded: () => {
      for (const fn of Array.from(endedListeners)) {
        endedListeners.delete(fn);
        fn();
      }
    },
  };
}

describe("ScreenShareController (P2-05 state machine & race protection)", () => {
  it("ignores rapid double-start while starting and transitions cleanly through idle -> starting -> sharing -> stopping -> idle", async () => {
    let resolveShare!: (s: ActiveScreenShare) => void;
    const startSpy = vi.fn(
      () =>
        new Promise<ActiveScreenShare>((resolve) => {
          resolveShare = resolve;
        })
    );
    const client: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(),
    };
    const phases: ScreenSharePhase[] = [];

    const ctrl = new ScreenShareController(
      { onPhaseChange: (p) => phases.push(p) },
      { startShare: startSpy }
    );

    const p1 = ctrl.start({
      client,
      getClient: () => client,
      getCallEpoch: () => 1,
    });
    expect(ctrl.currentPhase).toBe("starting");

    // Second concurrent start click -> ignored!
    const r2 = await ctrl.start({
      client,
      getClient: () => client,
      getCallEpoch: () => 1,
    });
    expect(r2).toEqual({ kind: "ignored" });
    expect(startSpy).toHaveBeenCalledTimes(1);

    const s1 = makeShare("scr-1");
    resolveShare(s1.share);
    const res1 = await p1;
    expect(res1.kind).toBe("started");
    expect(client.attachLocalStream).toHaveBeenCalledWith("screen", s1.share.stream);

    await ctrl.stop(client);
    expect(client.detachLocalStream).toHaveBeenCalledWith("screen");
    expect(s1.videoStop).toHaveBeenCalled();
    expect(s1.audioStop).toHaveBeenCalled();
    expect(s1.handleStop).toHaveBeenCalled();
    expect(phases).toEqual(["starting", "sharing", "stopping", "idle"]);
  });

  it("stops late-resolving share immediately if forceStop() ran during starting, and stale ended event never detaches a newer share", async () => {
    let resolveFirst!: (s: ActiveScreenShare) => void;
    let callIdx = 0;
    const s1 = makeShare("scr-old");
    const s2 = makeShare("scr-new");

    const startSpy = vi.fn(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<ActiveScreenShare>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve(s2.share);
    });

    const client: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(),
    };

    const ctrl = new ScreenShareController({}, { startShare: startSpy });

    // 1. Start share A (pending), then forceStop() (e.g. leave/kick)
    const p1 = ctrl.start({
      client,
      getClient: () => client,
      getCallEpoch: () => 1,
    });
    ctrl.forceStop();
    expect(ctrl.currentPhase).toBe("idle");

    // 2. Start share B in new call epoch -> succeeds
    const p2 = await ctrl.start({
      client,
      getClient: () => client,
      getCallEpoch: () => 2,
    });
    expect(p2.kind).toBe("started");
    expect(ctrl.currentShare).toBe(s2.share);

    // 3. Delayed share A finally resolves -> MUST stop immediately and NEVER touch share B!
    resolveFirst(s1.share);
    expect(await p1).toEqual({ kind: "ignored" });
    expect(s1.videoStop).toHaveBeenCalled();
    expect(s1.audioStop).toHaveBeenCalled();
    expect(ctrl.currentShare).toBe(s2.share);
    expect(client.detachLocalStream).not.toHaveBeenCalled();

    // 4. Even if stale share A fires ended later, share B stays active & attached!
    s1.triggerVideoEnded();
    expect(ctrl.currentShare).toBe(s2.share);
    expect(client.detachLocalStream).not.toHaveBeenCalled();

    // 5. When active share B's video track ends ("Stop sharing"), share B stops ALL tracks (including audio) & detaches
    s2.triggerVideoEnded();
    expect(s2.audioStop).toHaveBeenCalled();
    expect(s2.handleStop).toHaveBeenCalled();
    expect(client.detachLocalStream).toHaveBeenCalledTimes(1);
    expect(ctrl.currentPhase).toBe("idle");
  });
  it("P1-02 (v0.2.24): rolls back completely (stops all tracks, detaches WebRTC, stops handle, resets state) when attachLocalStream throws", async () => {
    const s = makeShare("scr-fail-attach");
    const client: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(() => {
        throw new Error("Peer #2 addTrack failed");
      }),
      detachLocalStream: vi.fn(),
    };

    const shareChanges: Array<ActiveScreenShare | null> = [];
    const ctrl = new ScreenShareController(
      { onShareChange: (sh) => shareChanges.push(sh) },
      { startShare: async () => s.share }
    );

    await expect(
      ctrl.start({
        client,
        getClient: () => client,
        getCallEpoch: () => 1,
      })
    ).rejects.toThrow("Peer #2 addTrack failed");

    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.currentShare).toBeNull();
    expect(s.videoStop).toHaveBeenCalledTimes(1);
    expect(s.audioStop).toHaveBeenCalledTimes(1);
    expect(s.handleStop).toHaveBeenCalledTimes(1);
    expect(client.detachLocalStream).toHaveBeenCalledWith("screen");
    expect(shareChanges).toEqual([]);
  });

  it("P1-02 (v0.2.24): stop() still stops all screen-share tracks and returns to idle even if client.detachLocalStream throws", async () => {
    const s = makeShare("scr-fail-detach");
    const client: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(() => {
        throw new Error("PeerConnection closed unexpectedly");
      }),
    };

    const ctrl = new ScreenShareController({}, { startShare: async () => s.share });
    await ctrl.start({
      client,
      getClient: () => client,
      getCallEpoch: () => 1,
    });

    const res = await ctrl.stop(client);
    expect(res).toEqual({ kind: "stopped" });
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.currentShare).toBeNull();
    expect(s.videoStop).toHaveBeenCalled();
    expect(s.audioStop).toHaveBeenCalled();
    expect(s.handleStop).toHaveBeenCalled();
  });
  it("P1-01 (v0.2.29): stale share start rejecting with NotAllowedError NEVER clears new share's ended listener or state", async () => {
    let rejectOld!: (err: Error) => void;
    let callIdx = 0;
    const newShare = makeShare("scr-roomB");

    const startSpy = vi.fn(() => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<ActiveScreenShare>((_resolve, reject) => {
          rejectOld = reject;
        });
      }
      return Promise.resolve(newShare.share);
    });

    const clientA: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(),
    };
    const clientB: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(),
    };
    let currentClient: ScreenShareClientAdapter = clientA;
    let currentEpoch = 1;

    const ctrl = new ScreenShareController({}, { startShare: startSpy });

    // 1. Meeting A starts screen share (permission dialog stays open)
    const oldPromise = ctrl.start({
      client: clientA,
      getClient: () => currentClient,
      getCallEpoch: () => currentEpoch,
    });
    expect(ctrl.currentPhase).toBe("starting");

    // 2. Leave Meeting A -> join Meeting B -> start NEW screen share in Meeting B
    ctrl.forceStop();
    currentEpoch = 2;
    currentClient = clientB;

    const newRes = await ctrl.start({
      client: clientB,
      getClient: () => currentClient,
      getCallEpoch: () => currentEpoch,
    });
    expect(newRes.kind).toBe("started");
    expect(ctrl.currentPhase).toBe("sharing");
    expect(ctrl.currentShare).toBe(newShare.share);

    // 3. Old Meeting A permission dialog is cancelled -> rejects with NotAllowedError (NOT AbortError!)
    const notAllowed = new DOMException("Permission denied", "NotAllowedError");
    rejectOld(notAllowed);
    const oldRes = await oldPromise;
    expect(oldRes).toEqual({ kind: "ignored" });

    // 4. Meeting B's share MUST still be active AND its `ended` listener MUST still fire cleanly!
    expect(ctrl.currentPhase).toBe("sharing");
    expect(ctrl.currentShare).toBe(newShare.share);
    expect(clientB.detachLocalStream).not.toHaveBeenCalled();

    // User clicks browser "Stop sharing" in Meeting B -> audio track, handle.stop, and WebRTC detach ALL execute!
    newShare.triggerVideoEnded();
    expect(ctrl.currentPhase).toBe("idle");
    expect(ctrl.currentShare).toBeNull();
    expect(newShare.audioStop).toHaveBeenCalledTimes(1);
    expect(newShare.handleStop).toHaveBeenCalledTimes(1);
    expect(clientB.detachLocalStream).toHaveBeenCalledWith("screen");
  });
  it("P1-01 / CI (v0.2.30): slow rollback stop() from failed Meeting A share NEVER clears Meeting B's active share or phase", async () => {
    let releaseOldStop!: () => void;
    const oldShareStop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseOldStop = resolve;
        })
    );

    const oldShareObj = makeShare("scr-roomA-fail");
    oldShareObj.share.stop = oldShareStop;

    const newShareObj = makeShare("scr-roomB-active");
    let callNo = 0;
    const startSpy = vi.fn(async () => (++callNo === 1 ? oldShareObj.share : newShareObj.share));

    const clientA: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(() => {
        throw new Error("Room A attachLocalStream failed");
      }),
      detachLocalStream: vi.fn(),
    };
    const clientB: ScreenShareClientAdapter = {
      attachLocalStream: vi.fn(),
      detachLocalStream: vi.fn(),
    };
    let currentClient: ScreenShareClientAdapter = clientA;
    let currentEpoch = 1;

    const ctrl = new ScreenShareController({}, { startShare: startSpy });

    // 1. Meeting A starts share -> attach throws -> enters catch() rollback awaiting oldShareStop()
    const failedStartA = ctrl.start({
      client: clientA,
      getClient: () => currentClient,
      getCallEpoch: () => currentEpoch,
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(oldShareStop).toHaveBeenCalledTimes(1);

    // 2. While Meeting A's rollback stop() is STILL pending, user leaves Meeting A, joins Meeting B, starts Share B!
    ctrl.forceStop();
    currentEpoch = 2;
    currentClient = clientB;

    const startResB = await ctrl.start({
      client: clientB,
      getClient: () => currentClient,
      getCallEpoch: () => currentEpoch,
    });
    expect(startResB.kind).toBe("started");
    expect(ctrl.currentPhase).toBe("sharing");
    expect(ctrl.currentShare).toBe(newShareObj.share);

    // 3. Delayed rollback stop() from Meeting A now finishes -> MUST NOT wipe Meeting B's state!
    releaseOldStop();
    const resA = await failedStartA;
    expect(resA).toEqual({ kind: "ignored" });

    expect(ctrl.currentPhase).toBe("sharing");
    expect(ctrl.currentShare).toBe(newShareObj.share);
    expect(newShareObj.videoStop).not.toHaveBeenCalled();

    // 4. Normal stop() on Meeting B still works cleanly!
    const stopResB = await ctrl.stop(clientB);
    expect(stopResB).toEqual({ kind: "stopped" });
    expect(ctrl.currentPhase).toBe("idle");
    expect(newShareObj.videoStop).toHaveBeenCalled();
    expect(clientB.detachLocalStream).toHaveBeenCalledWith("screen");
  });
});
