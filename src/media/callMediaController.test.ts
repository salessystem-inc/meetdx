import { describe, expect, it, vi } from "vitest";
import {
  CallMediaController,
  type MediaTrackClientAdapter,
} from "./callMediaController";

interface FakeTrack extends MediaStreamTrack {
  stop: ReturnType<typeof vi.fn>;
}

function makeFakeTrack(kind: "audio" | "video", id: string): FakeTrack {
  const tr = {
    kind,
    id,
    enabled: true,
    readyState: "live" as MediaStreamTrackState,
    stop: vi.fn(() => {
      tr.readyState = "ended";
    }),
  };
  return tr as unknown as FakeTrack;
}

function makeFakeStream(id: string, tracks: FakeTrack[]): MediaStream {
  return {
    id,
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

describe("CallMediaController (P1-02 mute guarantee, P2-01 isolated queues, P2-03 lobby ownership)", () => {
  it("P1-02: muting mic & camera while getUserMedia is pending ensures new tracks are disabled BEFORE and AFTER replaceLocalStreamTracks", async () => {
    const initialA = makeFakeTrack("audio", "a0");
    const initialV = makeFakeTrack("video", "v0");
    const initialStream = makeFakeStream("s0", [initialA, initialV]);

    const newA = makeFakeTrack("audio", "a1");
    const newV = makeFakeTrack("video", "v1");
    const newStream = makeFakeStream("s1", [newA, newV]);

    let resolveNewStream!: (s: MediaStream) => void;
    let openCalls = 0;
    const openStream = vi.fn(() => {
      openCalls += 1;
      if (openCalls === 1) return Promise.resolve(initialStream);
      return new Promise<MediaStream>((resolve) => {
        resolveNewStream = resolve;
      });
    });

    const observedAtReplace: Array<{ audioEnabled: boolean; videoEnabled: boolean }> = [];
    const client: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(async (_tag, st) => {
        observedAtReplace.push({
          audioEnabled: st.getAudioTracks()[0].enabled,
          videoEnabled: st.getVideoTracks()[0].enabled,
        });
      }),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController({}, { openStream });
    const joined = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    expect(ctrl.completeJoin(joined.epoch, client)).toBe(true);

    // 1. User starts device switch while mic & camera are ON
    const switchPromise = ctrl.switchDevices("cam-2", "mic-2");
    await new Promise((r) => setTimeout(r, 10));

    // 2. While getUserMedia is pending, user mutes BOTH mic and camera!
    ctrl.setAudioMuted(true);
    ctrl.setVideoMuted(true);
    expect(initialA.enabled).toBe(false);
    expect(initialV.enabled).toBe(false);

    // 3. New device stream resolves with tracks initially enabled=true
    resolveNewStream(newStream);
    await switchPromise;

    // New tracks MUST have been disabled BEFORE replaceLocalStreamTracks AND stay disabled!
    expect(observedAtReplace).toEqual([{ audioEnabled: false, videoEnabled: false }]);
    expect(newA.enabled).toBe(false);
    expect(newV.enabled).toBe(false);
    expect(initialA.stop).toHaveBeenCalled();
    expect(initialV.stop).toHaveBeenCalled();

    ctrl.dispose();
  });

  it("P1-02: muting mic while async replaceLocalStreamTracks is in flight enforces disabled state upon completion", async () => {
    const a0 = makeFakeTrack("audio", "a0");
    const a1 = makeFakeTrack("audio", "a1");
    let callIdx = 0;
    const openStream = vi.fn(async () =>
      ++callIdx === 1 ? makeFakeStream("s0", [a0]) : makeFakeStream("s1", [a1])
    );

    let finishReplace!: () => void;
    const client: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishReplace = resolve;
          })
      ),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController({}, { openStream });
    const joined = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joined.epoch, client);

    const switchPromise = ctrl.switchDevices("", "mic-2");
    await new Promise((r) => setTimeout(r, 10));

    // Mute arrives mid-replaceLocalStreamTracks
    ctrl.setAudioMuted(true);
    finishReplace();
    await switchPromise;

    expect(a1.enabled).toBe(false);
    ctrl.dispose();
  });

  it("P2-01: hung device switch in Meeting A NEVER blocks device switching in Meeting B, and late Meeting A tracks stop immediately", async () => {
    const hungA = makeFakeTrack("audio", "hung-a");
    const hungStreamA = makeFakeStream("hung-sA", [hungA]);
    let resolveMeetingAHung!: (s: MediaStream) => void;

    const meetingBInit = makeFakeStream("b-init", [makeFakeTrack("audio", "b0")]);
    const meetingBSwitchedTrack = makeFakeTrack("audio", "b1");
    const meetingBSwitched = makeFakeStream("b-sw", [meetingBSwitchedTrack]);

    let reqNo = 0;
    const openStream = vi.fn(() => {
      reqNo += 1;
      if (reqNo === 1) return Promise.resolve(makeFakeStream("a-init", [makeFakeTrack("audio", "a0")]));
      if (reqNo === 2) {
        // Meeting A's device switch hangs indefinitely
        return new Promise<MediaStream>((resolve) => {
          resolveMeetingAHung = resolve;
        });
      }
      if (reqNo === 3) return Promise.resolve(meetingBInit);
      return Promise.resolve(meetingBSwitched);
    });

    const clientA: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
    };
    const clientB: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController({}, { openStream });

    // Join Meeting A & trigger hung device switch
    const joinA = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinA.epoch, clientA);
    const hungPromise = ctrl.switchDevices("cam-hung", "mic-hung");
    await new Promise((r) => setTimeout(r, 10));

    // Leave Meeting A while Meeting A's getUserMedia is STILL pending
    ctrl.leaveCall();

    // Join Meeting B & switch devices -> MUST complete immediately WITHOUT resolving Meeting A!
    const joinB = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinB.epoch, clientB);
    await ctrl.switchDevices("cam-b2", "mic-b2");

    expect(clientB.replaceLocalStreamTracks).toHaveBeenCalledWith("camera", meetingBSwitched);
    expect(ctrl.stream).toBe(meetingBSwitched);
    expect(meetingBSwitchedTrack.readyState).toBe("live");

    // Now Meeting A's hung stream finally resolves -> MUST stop immediately and NOT touch Meeting B!
    resolveMeetingAHung(hungStreamA);
    await hungPromise;
    expect(hungA.stop).toHaveBeenCalled();
    expect(hungA.readyState).toBe("ended");
    expect(ctrl.stream).toBe(meetingBSwitched);
    expect(meetingBSwitchedTrack.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-03: late-resolving lobby preview NEVER stops or overwrites the stream owned by joining / in_call", async () => {
    const camATrack = makeFakeTrack("video", "camA");
    const camAStream = makeFakeStream("streamA", [camATrack]);

    const camBTrack = makeFakeTrack("video", "camB");
    const camBStream = makeFakeStream("streamB", [camBTrack]);

    let resolveLobbyB!: (s: MediaStream) => void;
    let callCount = 0;
    const openStream = vi.fn(() => {
      callCount += 1;
      if (callCount === 1) return Promise.resolve(camAStream);
      return new Promise<MediaStream>((resolve) => {
        resolveLobbyB = resolve;
      });
    });

    const ctrl = new CallMediaController({}, { openStream });

    // 1. Lobby acquires camera A
    await ctrl.requestLobbyPreview({ cameraId: "camA", audioMuted: false, videoMuted: false });
    expect(ctrl.stream).toBe(camAStream);

    // 2. User changes camera dropdown in lobby -> camera B acquisition starts (pending)
    const pendingPreviewB = ctrl.requestLobbyPreview({
      cameraId: "camB",
      audioMuted: false,
      videoMuted: false,
    });

    // 3. Before camera B finishes, user clicks Join -> ownership of camA transfers to "joining"
    const joinRes = await ctrl.beginJoin({
      cameraId: "camA",
      audioMuted: false,
      videoMuted: false,
    });
    expect(joinRes.stream).toBe(camAStream);
    expect(ctrl.currentPhase).toBe("joining");

    // 4. Delayed lobby preview camera B now resolves during "joining" -> MUST be discarded!
    resolveLobbyB(camBStream);
    await pendingPreviewB;

    expect(camBTrack.stop).toHaveBeenCalled();
    expect(camBTrack.readyState).toBe("ended");
    expect(camATrack.stop).not.toHaveBeenCalled();
    expect(camATrack.readyState).toBe("live");
    expect(ctrl.stream).toBe(camAStream);

    ctrl.dispose();
  });
});
