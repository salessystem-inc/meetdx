import { describe, expect, it, vi } from "vitest";
import { FileTransferController } from "../rtc/fileTransfer";
import {
  disposeOwnedFileTransferController,
  installOwnedFileTransferController,
} from "../rtc/fileTransferOwnership";
import {
  CallMediaController,
  type MediaTrackClientAdapter,
} from "./callMediaController";
import { MediaAcquireTimeoutError } from "./deviceManager";
import { RecordingController } from "./recordingController";

interface FakeTrack extends MediaStreamTrack {
  stop: ReturnType<typeof vi.fn>;
  setReadyState: (state: MediaStreamTrackState) => void;
  triggerEnded: () => void;
}

function makeFakeTrack(kind: "audio" | "video", id: string, deviceId = ""): FakeTrack {
  const endedListeners = new Set<() => void>();
  const tr = {
    kind,
    id,
    enabled: true,
    readyState: "live" as MediaStreamTrackState,
    getSettings: () => ({ deviceId }),
    stop: vi.fn(() => {
      tr.readyState = "ended";
    }),
    addEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "ended") endedListeners.add(fn);
    }),
    removeEventListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "ended") endedListeners.delete(fn);
    }),
    setReadyState: (state: MediaStreamTrackState) => {
      tr.readyState = state;
    },
    triggerEnded: () => {
      tr.readyState = "ended";
      for (const fn of Array.from(endedListeners)) {
        endedListeners.delete(fn);
        fn();
      }
    },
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

describe("CallMediaController (v0.2.27 full hardening suite)", () => {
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

    const switchPromise = ctrl.switchDevices("cam-2", "mic-2");
    await new Promise((r) => setTimeout(r, 10));

    ctrl.setAudioMuted(true);
    ctrl.setVideoMuted(true);
    expect(initialA.enabled).toBe(false);
    expect(initialV.enabled).toBe(false);

    resolveNewStream(newStream);
    await switchPromise;

    expect(observedAtReplace).toEqual([{ audioEnabled: false, videoEnabled: false }]);
    expect(newA.enabled).toBe(false);
    expect(newV.enabled).toBe(false);
    expect(initialA.stop).toHaveBeenCalled();
    expect(initialV.stop).toHaveBeenCalled();

    ctrl.dispose();
  });

  it("P1-01 / CI (v0.2.20): muting DURING in-flight replaceLocalStreamTracks immediately disables BOTH old AND new tracks BEFORE completion", async () => {
    const a0 = makeFakeTrack("audio", "a0");
    const v0 = makeFakeTrack("video", "v0");
    const a1 = makeFakeTrack("audio", "a1");
    const v1 = makeFakeTrack("video", "v1");

    let callIdx = 0;
    const openStream = vi.fn(async () =>
      ++callIdx === 1 ? makeFakeStream("s0", [a0, v0]) : makeFakeStream("s1", [a1, v1])
    );

    let finishReplace!: () => void;
    let replaceStarted = false;
    const client: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            replaceStarted = true;
            finishReplace = resolve;
          })
      ),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController({}, { openStream });
    const joined = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joined.epoch, client);

    const switchPromise = ctrl.switchDevices("cam-2", "mic-2");
    await new Promise((r) => setTimeout(r, 10));
    expect(replaceStarted).toBe(true);
    expect(ctrl.pendingStreamCount).toBe(1);

    // Mute arrives WHILE replaceLocalStreamTracks is STILL PENDING!
    ctrl.setAudioMuted(true);
    ctrl.setVideoMuted(true);

    // CRITICAL ASSERTION BEFORE finishReplace(): BOTH old AND new tracks MUST already be OFF!
    expect(a0.enabled).toBe(false);
    expect(v0.enabled).toBe(false);
    expect(a1.enabled).toBe(false);
    expect(v1.enabled).toBe(false);

    // Complete replaceLocalStreamTracks and confirm tracks stay OFF and pendingStreams is cleared
    finishReplace();
    await switchPromise;
    expect(a1.enabled).toBe(false);
    expect(v1.enabled).toBe(false);
    expect(ctrl.pendingStreamCount).toBe(0);

    ctrl.dispose();
  });

  it("P1-01 / CI (v0.2.20): leaveCall() DURING in-flight replaceLocalStreamTracks synchronously ends BOTH old AND new tracks BEFORE completion", async () => {
    const a0 = makeFakeTrack("audio", "a0");
    const v0 = makeFakeTrack("video", "v0");
    const a1 = makeFakeTrack("audio", "a1");
    const v1 = makeFakeTrack("video", "v1");

    let callIdx = 0;
    const openStream = vi.fn(async () =>
      ++callIdx === 1 ? makeFakeStream("s0", [a0, v0]) : makeFakeStream("s1", [a1, v1])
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

    const switchPromise = ctrl.switchDevices("cam-2", "mic-2");
    await new Promise((r) => setTimeout(r, 10));

    // User leaves call WHILE replaceLocalStreamTracks is STILL PENDING!
    ctrl.leaveCall();

    // CRITICAL ASSERTION BEFORE finishReplace(): BOTH old AND new tracks MUST already be ended!
    expect(a0.readyState).toBe("ended");
    expect(v0.readyState).toBe("ended");
    expect(a1.readyState).toBe("ended");
    expect(v1.readyState).toBe("ended");
    expect(ctrl.pendingStreamCount).toBe(0);
    expect(ctrl.stream).toBeNull();

    // Even after replaceLocalStreamTracks resolves later, stream stays null
    finishReplace();
    await switchPromise;
    expect(ctrl.stream).toBeNull();

    ctrl.dispose();
  });

  it("P2-01 (v0.2.20): changing lobby camera before Join uses newly selected Camera B (never stale Camera A)", async () => {
    const camATrack = makeFakeTrack("video", "camA");
    const camAStream = makeFakeStream("streamA", [camATrack]);

    const camBPreviewTrack = makeFakeTrack("video", "camB-preview");
    const camBPreviewStream = makeFakeStream("streamB-preview", [camBPreviewTrack]);

    const camBJoinTrack = makeFakeTrack("video", "camB-join");
    const camBJoinStream = makeFakeStream("streamB-join", [camBJoinTrack]);

    let resolvePreviewB!: (s: MediaStream) => void;
    let callNo = 0;
    const openStream = vi.fn((sel) => {
      callNo += 1;
      if (callNo === 1) return Promise.resolve(camAStream);
      if (callNo === 2) {
        return new Promise<MediaStream>((resolve) => {
          resolvePreviewB = resolve;
        });
      }
      expect(sel.cameraId).toBe("camB");
      return Promise.resolve(camBJoinStream);
    });

    const ctrl = new CallMediaController({}, { openStream });

    // 1. Lobby starts with Camera A
    await ctrl.requestLobbyPreview({ cameraId: "camA", audioMuted: false, videoMuted: false });
    expect(ctrl.stream).toBe(camAStream);

    // 2. User selects Camera B in lobby (preview acquisition is pending)
    const pendingPreviewB = ctrl.requestLobbyPreview({
      cameraId: "camB",
      audioMuted: false,
      videoMuted: false,
    });

    // 3. User clicks Join while Camera B is selected -> MUST NOT reuse Camera A!
    const joinRes = await ctrl.beginJoin({
      cameraId: "camB",
      audioMuted: false,
      videoMuted: false,
    });

    expect(joinRes.stream).toBe(camBJoinStream);
    expect(camATrack.readyState).toBe("ended"); // Stale Camera A stopped
    expect(camBJoinTrack.readyState).toBe("live");

    // 4. Delayed Camera B lobby preview finally resolves -> discarded without disturbing call!
    resolvePreviewB(camBPreviewStream);
    await pendingPreviewB;
    expect(camBPreviewTrack.readyState).toBe("ended");
    expect(ctrl.stream).toBe(camBJoinStream);
    expect(camBJoinTrack.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-02 (v0.2.20): re-acquires live microphone when existing audio track is ended (USB unplug/replug)", async () => {
    const unpluggedMic = makeFakeTrack("audio", "usb-mic-1");
    const cam = makeFakeTrack("video", "cam-1");
    const initialStream = makeFakeStream("s0", [unpluggedMic, cam]);

    const recoveredMic = makeFakeTrack("audio", "usb-mic-2");
    const recoveredCam = makeFakeTrack("video", "cam-1b");
    const recoveredStream = makeFakeStream("s1", [recoveredMic, recoveredCam]);

    let calls = 0;
    const openStream = vi.fn(async () => (++calls === 1 ? initialStream : recoveredStream));
    const client: MediaTrackClientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController({}, { openStream });
    const joined = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joined.epoch, client);

    // Simulate USB mic disconnect: track becomes readyState="ended" while STILL inside stream.getAudioTracks() (length=1)!
    unpluggedMic.setReadyState("ended");
    expect(ctrl.stream?.getAudioTracks().length).toBe(1);

    // User toggles mute OFF -> ON: controller MUST detect no live audio track and re-acquire!
    ctrl.setAudioMuted(true);
    ctrl.setAudioMuted(false);
    await new Promise((r) => setTimeout(r, 20));

    expect(openStream).toHaveBeenCalledTimes(2);
    expect(client.replaceLocalStreamTracks).toHaveBeenCalledWith("camera", recoveredStream);
    expect(ctrl.stream).toBe(recoveredStream);
    expect(recoveredMic.readyState).toBe("live");
    expect(recoveredMic.enabled).toBe(true);

    // Also verify handleDevicesChanged() triggers recovery when track ends while unmuted
    const recoveredMic2 = makeFakeTrack("audio", "usb-mic-3");
    const recoveredStream2 = makeFakeStream("s2", [recoveredMic2, makeFakeTrack("video", "cam-1c")]);
    openStream.mockResolvedValueOnce(recoveredStream2);

    recoveredMic.setReadyState("ended");
    ctrl.handleDevicesChanged();
    await new Promise((r) => setTimeout(r, 20));
    expect(ctrl.stream).toBe(recoveredStream2);
    expect(recoveredMic2.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-01 (v0.2.19 regression): hung device switch in Meeting A NEVER blocks Meeting B", async () => {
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
    const joinA = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinA.epoch, clientA);
    const hungPromise = ctrl.switchDevices("cam-hung", "mic-hung");
    await new Promise((r) => setTimeout(r, 10));

    ctrl.leaveCall();

    const joinB = await ctrl.beginJoin({ audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinB.epoch, clientB);
    await ctrl.switchDevices("cam-b2", "mic-b2");

    expect(clientB.replaceLocalStreamTracks).toHaveBeenCalledWith("camera", meetingBSwitched);
    expect(ctrl.stream).toBe(meetingBSwitched);

    resolveMeetingAHung(hungStreamA);
    await hungPromise;
    expect(hungA.readyState).toBe("ended");
    expect(ctrl.stream).toBe(meetingBSwitched);

    ctrl.dispose();
  });
  it("P2-04 (v0.2.22): records actual fallback deviceId from track.getSettings(), notifies UI, and does NOT falsely match failed deviceId", async () => {
    const fallbackMicB = makeFakeTrack("audio", "a-fb", "micB");
    const cam1 = makeFakeTrack("video", "v-1", "cam1");
    const fallbackStream = makeFakeStream("s-fb", [fallbackMicB, cam1]);

    const realMicA = makeFakeTrack("audio", "a-real", "micA");
    const cam1b = makeFakeTrack("video", "v-1b", "cam1");
    const realStreamA = makeFakeStream("s-realA", [realMicA, cam1b]);

    let calls = 0;
    const openStream = vi.fn(async () => (++calls === 1 ? fallbackStream : realStreamA));
    const resolvedEvents: Array<{
      cameraId: string;
      microphoneId: string;
      microphoneFallback: boolean;
    }> = [];

    const ctrl = new CallMediaController(
      {
        onDeviceResolved: (info) =>
          resolvedEvents.push({
            cameraId: info.cameraId,
            microphoneId: info.microphoneId,
            microphoneFallback: info.microphoneFallback,
          }),
      },
      { openStream }
    );

    // 1. User requests micA in lobby, but hardware falls back to micB
    await ctrl.requestLobbyPreview({
      cameraId: "cam1",
      microphoneId: "micA",
      audioMuted: false,
      videoMuted: false,
    });

    expect(ctrl.actualMicrophoneId).toBe("micB");
    expect(ctrl.actualCameraId).toBe("cam1");
    expect(resolvedEvents[0]).toEqual({
      cameraId: "cam1",
      microphoneId: "micB",
      microphoneFallback: true,
    });

    // 2. If beginJoin still requests micA, controller MUST detect mismatch (actual is micB != micA) and re-acquire!
    const joined = await ctrl.beginJoin({
      cameraId: "cam1",
      microphoneId: "micA",
      audioMuted: false,
      videoMuted: false,
    });
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(joined.stream).toBe(realStreamA);
    expect(ctrl.actualMicrophoneId).toBe("micA");

    ctrl.dispose();
  });
  it("P2-01 (v0.2.27): old overlapping device acquisition finishing late NEVER stops new acquisition's partial mic track", async () => {
    const oldMicA = makeFakeTrack("audio", "mic-A", "micA");
    const newMicB = makeFakeTrack("audio", "mic-B", "micB");
    const newCamB = makeFakeTrack("video", "cam-B", "camB");
    const newPartialStreamB = makeFakeStream("partial-B", [newMicB]);
    const finalStreamB = makeFakeStream("final-B", [newMicB, newCamB]);

    let resolveOpA!: (s: MediaStream | null) => void;
    let resolveOpB!: (s: MediaStream | null) => void;
    let callCount = 0;

    const openStream = vi.fn((_sel, opts) => {
      callCount += 1;
      if (callCount === 1) {
        // Op A acquires partial audio A, then waits
        opts?.onPartialStream?.(makeFakeStream("partial-A", [oldMicA]));
        return new Promise<MediaStream | null>((resolve) => {
          resolveOpA = resolve;
        });
      }
      // Op B acquires partial audio B, then waits
      opts?.onPartialStream?.(newPartialStreamB);
      return new Promise<MediaStream | null>((resolve) => {
        resolveOpB = resolve;
      });
    });

    const ctrl = new CallMediaController({}, { openStream });

    // 1. Start lobby preview A (acquires partial micA)
    const pA = ctrl.requestLobbyPreview({
      cameraId: "camA",
      microphoneId: "micA",
      audioMuted: false,
      videoMuted: false,
    });
    // 2. Switch to lobby preview B BEFORE A finishes (acquires partial micB)
    const pB = ctrl.requestLobbyPreview({
      cameraId: "camB",
      microphoneId: "micB",
      audioMuted: false,
      videoMuted: false,
    });

    // 3. Old Op A finishes late -> MUST clean ONLY Op A's micA, NEVER Op B's micB!
    resolveOpA(null);
    await pA;
    expect(oldMicA.readyState).toBe("ended");
    expect(newMicB.readyState).toBe("live");
    expect(newMicB.stop).not.toHaveBeenCalled();

    // 4. Op B completes -> micB remains live and active!
    resolveOpB(finalStreamB);
    const active = await pB;
    expect(active).toBe(finalStreamB);
    expect(newMicB.readyState).toBe("live");
    expect(newCamB.readyState).toBe("live");

    ctrl.dispose();
  });
  it("P2-02 (v0.5.11): USB mic unplug auto-recovery invokes onBeforeDeviceSwitch('auto_track_ended') BEFORE acquiring replacement stream so active recording stops safely", async () => {
    const events: string[] = [];
    let micEndedHandler: (() => void) | null = null;

    const micTrack1 = {
      kind: "audio",
      id: "mic-usb-1",
      readyState: "live",
      enabled: true,
      stop: vi.fn(),
      getSettings: () => ({ deviceId: "mic1" }),
      addEventListener: vi.fn((ev: string, fn: () => void) => {
        if (ev === "ended") micEndedHandler = fn;
      }),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;
    const micTrack2 = {
      kind: "audio",
      id: "mic-usb-2",
      readyState: "live",
      enabled: true,
      stop: vi.fn(),
      getSettings: () => ({ deviceId: "mic1" }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as MediaStreamTrack;

    const stream1 = {
      id: "st-1",
      getTracks: () => [micTrack1],
      getAudioTracks: () => [micTrack1],
      getVideoTracks: () => [],
    } as unknown as MediaStream;
    const stream2 = {
      id: "st-2",
      getTracks: () => [micTrack2],
      getAudioTracks: () => [micTrack2],
      getVideoTracks: () => [],
    } as unknown as MediaStream;

    let openCount = 0;
    const openStream = vi.fn(async () => {
      openCount += 1;
      events.push(`openStream:${openCount}`);
      return openCount === 1 ? stream1 : stream2;
    });

    const clientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => { events.push("replaceTracks"); }),
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async (reason) => {
          events.push(`beforeSwitch:${reason}`);
        },
      },
      { openStream }
    );

    const joinRes = await ctrl.beginJoin({
      cameraId: "",
      microphoneId: "mic1",
      audioMuted: false,
      videoMuted: true,
    });
    ctrl.completeJoin(joinRes.epoch, clientAdapter);
    expect(micEndedHandler).not.toBeNull();

    // Simulate USB microphone unplug (`ended` event)
    (micTrack1 as unknown as { readyState: string }).readyState = "ended";
    micEndedHandler!();
    await new Promise((r) => setTimeout(r, 30));

    // onBeforeDeviceSwitch("auto_track_ended") MUST run BEFORE openStream:2!
    const beforeIdx = events.indexOf("beforeSwitch:auto_track_ended");
    const open2Idx = events.indexOf("openStream:2");
    expect(beforeIdx).toBeGreaterThan(-1);
    expect(open2Idx).toBeGreaterThan(beforeIdx);
    expect(events).toContain("replaceTracks");

    ctrl.dispose();
  });
  it("P2-04 (v0.5.16): deferOldStreamStop preserves oldStream tracks until releaseDeferredStreams() and onBeforeDeviceSwitch errors are surfaced (never swallowed)", async () => {
    const errors: string[] = [];
    const oldTrackStop = vi.fn();
    const newTrackStop = vi.fn();
    const oldTrack = { kind: "audio", id: "old-a", readyState: "live", enabled: true, stop: oldTrackStop, getSettings: () => ({ deviceId: "m1" }) } as unknown as MediaStreamTrack;
    const newTrack = { kind: "audio", id: "new-a", readyState: "live", enabled: true, stop: newTrackStop, getSettings: () => ({ deviceId: "m2" }) } as unknown as MediaStreamTrack;
    const oldStream = { id: "st-old", getTracks: () => [oldTrack], getAudioTracks: () => [oldTrack], getVideoTracks: () => [] } as unknown as MediaStream;
    const newStream = { id: "st-new", getTracks: () => [newTrack], getAudioTracks: () => [newTrack], getVideoTracks: () => [] } as unknown as MediaStream;

    let openIdx = 0;
    const openStream = vi.fn(async () => (++openIdx === 1 ? oldStream : newStream));
    const releaseRawSpy = vi.fn();
    const clientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      releaseRawCameraStream: releaseRawSpy,
      updateLocalMediaState: vi.fn(),
    };

    let guardMode: "block" | "defer" | "throw" = "block";
    const ctrl = new CallMediaController(
      {
        onError: (err) => errors.push(err.message),
        onBeforeDeviceSwitch: async () => {
          if (guardMode === "block") {
            return { proceed: false, error: "blocked by recording policy" };
          }
          if (guardMode === "throw") {
            throw new Error("recording guard failed");
          }
          return { proceed: true, deferOldStreamStop: true };
        },
      },
      { openStream }
    );

    const joinRes = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(joinRes.epoch, clientAdapter);

    // 1. proceed=false aborts switch cleanly without calling openStream again or stopping oldTrack
    await ctrl.switchDevices("", "m2", "auto_device_change");
    expect(openStream).toHaveBeenCalledTimes(1);
    expect(oldTrackStop).not.toHaveBeenCalled();
    expect(errors).toEqual(["blocked by recording policy"]);

    // 2. deferOldStreamStop=true switches meeting to newStream WITHOUT stopping oldTrack yet!
    guardMode = "defer";
    await ctrl.switchDevices("", "m2", "auto_device_change");
    expect(openStream).toHaveBeenCalledTimes(2);
    expect(ctrl.stream).toBe(newStream);
    expect(ctrl.deferredStreamCount).toBe(1);
    expect(oldTrackStop).not.toHaveBeenCalled();

    // 3. Once detached recording finishes, releaseDeferredStreams() stops & frees oldStream!
    ctrl.releaseDeferredStreams();
    expect(ctrl.deferredStreamCount).toBe(0);
    expect(oldTrackStop).toHaveBeenCalledTimes(1);
    expect(releaseRawSpy).toHaveBeenCalledWith(oldStream);
    expect(newTrackStop).not.toHaveBeenCalled();

    ctrl.dispose();
  });
  it("P2-01 (v0.5.19): early recording hold release arriving BEFORE openStream completes immediately disposes oldStream once switch commits (zero leak)", async () => {
    const makeLiveTrack = (kind: "audio" | "video", id: string) => {
      const t = {
        kind,
        id,
        readyState: "live",
        enabled: true,
        stop: vi.fn(() => { t.readyState = "ended"; }),
        getSettings: () => ({ deviceId: id }),
      };
      return t;
    };

    const oldAudio = makeLiveTrack("audio", "old-mic");
    const oldVideo = makeLiveTrack("video", "old-cam");
    const newAudio = makeLiveTrack("audio", "new-mic");
    const newVideo = makeLiveTrack("video", "new-cam");
    const oldStream = { id: "s-old", getTracks: () => [oldAudio, oldVideo], getAudioTracks: () => [oldAudio], getVideoTracks: () => [oldVideo] } as unknown as MediaStream;
    const newStream = { id: "s-new", getTracks: () => [newAudio, newVideo], getAudioTracks: () => [newAudio], getVideoTracks: () => [newVideo] } as unknown as MediaStream;

    let resolveNewOpen!: (s: MediaStream) => void;
    let markSecondOpenStarted!: () => void;
    const secondOpenStarted = new Promise<void>((resolve) => { markSecondOpenStarted = resolve; });
    let openCount = 0;

    const openStream = vi.fn(() => {
      openCount += 1;
      if (openCount === 1) return Promise.resolve(oldStream);
      markSecondOpenStarted();
      return new Promise<MediaStream>((resolve) => { resolveNewOpen = resolve; });
    });

    const releaseRawSpy = vi.fn();
    const clientAdapter = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      releaseRawCameraStream: releaseRawSpy,
      updateLocalMediaState: vi.fn(),
    };

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "rec_epoch_1",
        }),
      },
      { openStream }
    );

    const joinRes = await ctrl.beginJoin({ cameraId: "old-cam", microphoneId: "old-mic", audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinRes.epoch, clientAdapter);

    // 1. Start device switch -> openStream #2 is in flight
    const switchPromise = ctrl.switchDevices("new-cam", "new-mic", "auto_track_ended");
    await secondOpenStarted;

    // 2. Recording salvage notification arrives EARLY (while openStream #2 is STILL pending!)
    ctrl.releaseDeferredStreams("rec_epoch_1");

    // 3. openStream #2 finishes -> oldStream MUST be disposed IMMEDIATELY (deferredStreamCount === 0)!
    resolveNewOpen(newStream);
    await switchPromise;

    expect(ctrl.deferredStreamCount).toBe(0);
    expect(oldAudio.readyState).toBe("ended");
    expect(oldVideo.readyState).toBe("ended");
    expect(oldAudio.stop).toHaveBeenCalledTimes(1);
    expect(oldVideo.stop).toHaveBeenCalledTimes(1);
    expect(releaseRawSpy).toHaveBeenCalledWith(oldStream);
    expect(newAudio.readyState).toBe("live");
    expect(newVideo.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-01 (v0.5.19): releasing holdKey for Recording #1 NEVER prematurely disposes the deferred stream still held by Recording #2", async () => {
    const makeStream = (tag: string) => {
      const a = { kind: "audio", id: `${tag}-a`, readyState: "live", enabled: true, stop: vi.fn(() => { a.readyState = "ended"; }), getSettings: () => ({ deviceId: tag }) };
      return { track: a, stream: { id: tag, getTracks: () => [a], getAudioTracks: () => [a], getVideoTracks: () => [] } as unknown as MediaStream };
    };
    const s1 = makeStream("s1");
    const s2 = makeStream("s2");
    const s3 = makeStream("s3");
    const seq = [s1.stream, s2.stream, s3.stream];
    let idx = 0;

    let nextHoldKey = "rec_epoch_1";
    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: nextHoldKey,
        }),
      },
      { openStream: vi.fn(async () => seq[idx++]) }
    );
    const clientAdapter = { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() };
    const joinRes = await ctrl.beginJoin({ cameraId: "", microphoneId: "s1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(joinRes.epoch, clientAdapter);

    // Switch 1: s1 deferred under rec_epoch_1
    await ctrl.switchDevices("", "s2", "auto_track_ended");
    // Switch 2: s2 deferred under rec_epoch_2
    nextHoldKey = "rec_epoch_2";
    await ctrl.switchDevices("", "s3", "auto_track_ended");
    expect(ctrl.deferredStreamCount).toBe(2);

    // Release ONLY rec_epoch_1 -> s1 stops, s2 stays live for Recording #2!
    ctrl.releaseDeferredStreams("rec_epoch_1");
    expect(ctrl.deferredStreamCount).toBe(1);
    expect(s1.track.readyState).toBe("ended");
    expect(s2.track.readyState).toBe("live");
    expect(s3.track.readyState).toBe("live");

    // Release rec_epoch_2 -> s2 stops cleanly, active s3 remains untouched!
    ctrl.releaseDeferredStreams("rec_epoch_2");
    expect(ctrl.deferredStreamCount).toBe(0);
    expect(s2.track.readyState).toBe("ended");
    expect(s3.track.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-01 (v0.5.19): missing/dropped salvage notification is bounded by maxDeferredStreamRetentionMs so oldStream is never retained forever", async () => {
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(() => { a1.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const a2 = { kind: "audio", id: "a2", readyState: "live", enabled: true, stop: vi.fn(() => { a2.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [a2], getAudioTracks: () => [a2], getVideoTracks: () => [] } as unknown as MediaStream;
    let i = 0;

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "rec_epoch_lost",
        }),
      },
      {
        openStream: vi.fn(async () => (++i === 1 ? s1 : s2)),
        maxDeferredStreamRetentionMs: 50,
      }
    );
    const joinRes = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(joinRes.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("", "m2", "auto_device_change");
    expect(ctrl.deferredStreamCount).toBe(1);
    expect(a1.readyState).toBe("live");

    // Wait past retention ceiling without ever calling releaseDeferredStreams()
    await new Promise((r) => setTimeout(r, 90));
    expect(ctrl.deferredStreamCount).toBe(0);
    expect(a1.readyState).toBe("ended");
    expect(a2.readyState).toBe("live");

    ctrl.dispose();
  });

  it("P2-02 (v0.5.19): muting mic & camera immediately disables deferred/retiring old tracks, and unmuting NEVER re-enables retired old tracks", async () => {
    const oldA = { kind: "audio", id: "old-a", readyState: "live", enabled: true, stop: vi.fn(() => { oldA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const oldV = { kind: "video", id: "old-v", readyState: "live", enabled: true, stop: vi.fn(() => { oldV.readyState = "ended"; }), getSettings: () => ({ deviceId: "c1" }) };
    const newA = { kind: "audio", id: "new-a", readyState: "live", enabled: true, stop: vi.fn(() => { newA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const newV = { kind: "video", id: "new-v", readyState: "live", enabled: true, stop: vi.fn(() => { newV.readyState = "ended"; }), getSettings: () => ({ deviceId: "c2" }) };
    const oldS = { id: "s-old", getTracks: () => [oldA, oldV], getAudioTracks: () => [oldA], getVideoTracks: () => [oldV] } as unknown as MediaStream;
    const newS = { id: "s-new", getTracks: () => [newA, newV], getAudioTracks: () => [newA], getVideoTracks: () => [newV] } as unknown as MediaStream;
    let i = 0;

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "rec_epoch_mute",
        }),
      },
      { openStream: vi.fn(async () => (++i === 1 ? oldS : newS)) }
    );
    const joinRes = await ctrl.beginJoin({ cameraId: "c1", microphoneId: "m1", audioMuted: false, videoMuted: false });
    ctrl.completeJoin(joinRes.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("c2", "m2", "auto_track_ended");
    expect(ctrl.deferredStreamCount).toBe(1);

    // 1. User mutes BOTH mic and camera -> BOTH active AND deferred old tracks MUST become enabled=false!
    ctrl.setAudioMuted(true);
    ctrl.setVideoMuted(true);
    expect(newA.enabled).toBe(false);
    expect(newV.enabled).toBe(false);
    expect(oldA.enabled).toBe(false);
    expect(oldV.enabled).toBe(false);

    // 2. User unmutes mic & camera -> ONLY active new tracks re-enable; retired old tracks STAY enabled=false!
    ctrl.setAudioMuted(false);
    ctrl.setVideoMuted(false);
    expect(newA.enabled).toBe(true);
    expect(newV.enabled).toBe(true);
    expect(oldA.enabled).toBe(false);
    expect(oldV.enabled).toBe(false);

    // 3. Even explicit applyAuthoritativeMuteFlags(oldS) MUST NEVER re-enable retired tracks!
    ctrl.applyAuthoritativeMuteFlags(oldS);
    expect(oldA.enabled).toBe(false);
    expect(oldV.enabled).toBe(false);

    ctrl.dispose();
  });

  it("P2-01 & P2-02 (v0.5.19): leaving a call disposes old deferred streams and late old hold release NEVER affects a rejoined new call's streams", async () => {
    const oldA = { kind: "audio", id: "call1-a", readyState: "live", enabled: true, stop: vi.fn(() => { oldA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const call1NewA = { kind: "audio", id: "call1-a2", readyState: "live", enabled: true, stop: vi.fn(() => { call1NewA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const call2A = { kind: "audio", id: "call2-a", readyState: "live", enabled: true, stop: vi.fn(() => { call2A.readyState = "ended"; }), getSettings: () => ({ deviceId: "m3" }) };
    const s1 = { id: "s1", getTracks: () => [oldA], getAudioTracks: () => [oldA], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [call1NewA], getAudioTracks: () => [call1NewA], getVideoTracks: () => [] } as unknown as MediaStream;
    const s3 = { id: "s3", getTracks: () => [call2A], getAudioTracks: () => [call2A], getVideoTracks: () => [] } as unknown as MediaStream;
    const seq = [s1, s2, s3];
    let idx = 0;

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "rec_epoch_call1",
        }),
      },
      { openStream: vi.fn(async () => seq[idx++]) }
    );
    const client1 = { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() };
    const j1 = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j1.epoch, client1);

    await ctrl.switchDevices("", "m2", "auto_device_change");
    expect(ctrl.deferredStreamCount).toBe(1);

    // Leave call #1 -> disposes both deferred s1 AND active s2
    ctrl.leaveCall();
    expect(ctrl.deferredStreamCount).toBe(0);
    expect(oldA.readyState).toBe("ended");
    expect(call1NewA.readyState).toBe("ended");

    // Rejoin call #2 with fresh stream s3
    const client2 = { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() };
    const j2 = await ctrl.beginJoin({ cameraId: "", microphoneId: "m3", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j2.epoch, client2);

    // Late release notification for call #1's recording arrives -> MUST NOT disturb call #2's active stream!
    ctrl.releaseDeferredStreams("rec_epoch_call1");
    expect(call2A.readyState).toBe("live");
    expect(call2A.enabled).toBe(true);
    expect(call2A.stop).not.toHaveBeenCalled();

    ctrl.dispose();
  });

  it("P2-02 (v0.5.19): already-muted call keeps retiring deferred stream tracks muted when deferred", async () => {
    const oldA = { kind: "audio", id: "pre-mute-old-a", readyState: "live", enabled: false, stop: vi.fn(() => { oldA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const newA = { kind: "audio", id: "pre-mute-new-a", readyState: "live", enabled: false, stop: vi.fn(() => { newA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const s1 = { id: "s1", getTracks: () => [oldA], getAudioTracks: () => [oldA], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [newA], getAudioTracks: () => [newA], getVideoTracks: () => [] } as unknown as MediaStream;
    let i = 0;

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "rec_epoch_premute",
        }),
      },
      { openStream: vi.fn(async () => (++i === 1 ? s1 : s2)) }
    );
    const j1 = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: true, videoMuted: true });
    ctrl.completeJoin(j1.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("", "m2", "auto_device_change");
    expect(oldA.enabled).toBe(false);
    ctrl.setAudioMuted(false);
    expect(newA.enabled).toBe(true);
    expect(oldA.enabled).toBe(false);
    ctrl.dispose();
  });
  it("P2-01 (v0.5.20): 2 consecutive device recoveries during the same pending recording keep Stream A alive, immediately dispose unused intermediate Stream B, and free Stream A on hold release", async () => {
    const makeTrack = (kind: "audio" | "video", id: string) => {
      const t = {
        kind,
        id,
        readyState: "live",
        enabled: true,
        stop: vi.fn(() => { t.readyState = "ended"; }),
        getSettings: () => ({ deviceId: id }),
      };
      return t;
    };
    const makeAvStream = (tag: string) => {
      const a = makeTrack("audio", `${tag}-a`);
      const v = makeTrack("video", `${tag}-v`);
      return {
        a,
        v,
        stream: { id: tag, getTracks: () => [a, v], getAudioTracks: () => [a], getVideoTracks: () => [v] } as unknown as MediaStream,
      };
    };

    const sA = makeAvStream("A");
    const sB = makeAvStream("B");
    const sC = makeAvStream("C");
    const openSeq = [sA.stream, sB.stream, sC.stream];
    let openIdx = 0;

    let resolveRecStop!: () => void;
    let mediaCtrl!: CallMediaController;
    const recCtrl = new RecordingController(
      {
        onRecordingHoldReleased: (holdKey) => mediaCtrl.releaseDeferredStreams(holdKey),
      },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-multi-recovery",
          stop: () =>
            new Promise((resolve) => {
              resolveRecStop = () =>
                resolve({
                  outcome: "saved",
                  recordingId: "rec-multi-recovery",
                  location: "/tmp/rec-multi.webm",
                  totalBytes: 4096,
                });
            }),
        }),
      }
    );

    mediaCtrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async (reason, oldStream) => {
          if (reason !== "manual" && recCtrl.isCameraRecordingLocked) {
            const guard = await recCtrl.abortOrStopForDeviceSwitch({
              roomId: "r-multi",
              reason,
              getCallEpoch: () => mediaCtrl.currentEpoch,
              timeoutMs: 25,
            });
            const mustHoldOld = Boolean(
              !guard.allowImmediateTrackDisposal &&
                guard.holdKey &&
                (!oldStream || recCtrl.doesHoldReferenceStream(guard.holdKey, oldStream))
            );
            return {
              proceed: guard.allowDeviceRecovery,
              deferOldStreamStop: mustHoldOld,
              ...(mustHoldOld && guard.holdKey ? { deferHoldKey: guard.holdKey } : {}),
            };
          }
          return { proceed: true, deferOldStreamStop: false };
        },
        onBeforeDeviceSwitchCommit: async ({ oldStream }) => {
          const activeHold = recCtrl.findActiveHoldForStream(oldStream);
          return activeHold ? { deferOldStreamStop: true, deferHoldKey: activeHold } : { deferOldStreamStop: false };
        },
      },
      { openStream: vi.fn(async () => openSeq[openIdx++]) }
    );

    const clientAdapter = { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() };
    const joinRes = await mediaCtrl.beginJoin({ cameraId: "A-v", microphoneId: "A-a", audioMuted: false, videoMuted: false });
    mediaCtrl.completeJoin(joinRes.epoch, clientAdapter);

    // 1. Start camera recording on Stream A
    await recCtrl.toggle({
      roomId: "r-multi",
      targetStream: sA.stream,
      sourceKind: "camera",
      getCallEpoch: () => mediaCtrl.currentEpoch,
    });
    expect(recCtrl.currentPhase).toBe("recording");

    // 2. Device recovery #1 (A -> B): recording stop times out -> Stream A held under rec_epoch_1!
    await mediaCtrl.switchDevices("B-v", "B-a", "auto_track_ended");
    expect(recCtrl.currentPhase).toBe("stopping");
    expect(sA.a.readyState).toBe("live");
    expect(sA.v.readyState).toBe("live");
    expect(sB.a.readyState).toBe("live");
    expect(mediaCtrl.deferredStreamCount).toBe(1);

    // 3. Device recovery #2 (B -> C) while rec_epoch_1 is STILL stopping:
    //    Stream A (actual recording stream) MUST remain LIVE; unused intermediate Stream B MUST be disposed!
    await mediaCtrl.switchDevices("C-v", "C-a", "auto_device_change");
    expect(recCtrl.currentPhase).toBe("stopping");
    expect(sA.a.readyState).toBe("live");
    expect(sA.v.readyState).toBe("live");
    expect(sB.a.readyState).toBe("ended");
    expect(sB.v.readyState).toBe("ended");
    expect(sC.a.readyState).toBe("live");
    expect(mediaCtrl.deferredStreamCount).toBe(1);

    // 4. Recording salvage finally finishes -> Stream A is released cleanly, Stream C stays active!
    resolveRecStop();
    await new Promise((r) => setTimeout(r, 25));
    expect(recCtrl.currentPhase).toBe("idle");
    expect(mediaCtrl.deferredStreamCount).toBe(0);
    expect(sA.a.readyState).toBe("ended");
    expect(sA.v.readyState).toBe("ended");
    expect(sC.a.readyState).toBe("live");

    recCtrl.dispose();
    mediaCtrl.dispose();
  });

  it("P2-01 (v0.5.20): multi-lease deferral under the same holdKey NEVER overwrites or disposes an earlier held stream", async () => {
    const makeStream = (tag: string) => {
      const a = { kind: "audio", id: `${tag}-a`, readyState: "live", enabled: true, stop: vi.fn(() => { a.readyState = "ended"; }), getSettings: () => ({ deviceId: tag }) };
      return { a, stream: { id: tag, getTracks: () => [a], getAudioTracks: () => [a], getVideoTracks: () => [] } as unknown as MediaStream };
    };
    const s1 = makeStream("ml1");
    const s2 = makeStream("ml2");
    const s3 = makeStream("ml3");
    const seq = [s1.stream, s2.stream, s3.stream];
    let idx = 0;

    const ctrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async () => ({
          proceed: true,
          deferOldStreamStop: true,
          deferHoldKey: "shared_hold_1",
        }),
      },
      { openStream: vi.fn(async () => seq[idx++]) }
    );
    const j = await ctrl.beginJoin({ cameraId: "", microphoneId: "ml1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("", "ml2", "auto_track_ended");
    await ctrl.switchDevices("", "ml3", "auto_track_ended");

    // Both s1 AND s2 MUST stay live under shared_hold_1 (s1 was NOT overwritten!)
    expect(ctrl.deferredStreamCount).toBe(2);
    expect(s1.a.readyState).toBe("live");
    expect(s2.a.readyState).toBe("live");
    expect(s3.a.readyState).toBe("live");

    // Releasing shared_hold_1 disposes BOTH s1 and s2 while keeping active s3 live!
    ctrl.releaseDeferredStreams("shared_hold_1");
    expect(ctrl.deferredStreamCount).toBe(0);
    expect(s1.a.readyState).toBe("ended");
    expect(s2.a.readyState).toBe("ended");
    expect(s3.a.readyState).toBe("live");
    ctrl.dispose();
  });

  it("P2-02 (v0.5.20): isSwitchingDevices blocks new camera recording start during openStream and automatically re-allows recording after switch finishes", async () => {
    const switchStateLog: boolean[] = [];
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const a2 = { kind: "audio", id: "a2", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m2" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [a2], getAudioTracks: () => [a2], getVideoTracks: () => [] } as unknown as MediaStream;

    let resolveOpen2!: (s: MediaStream) => void;
    let markOpen2Started!: () => void;
    const open2Started = new Promise<void>((resolve) => { markOpen2Started = resolve; });
    let openCount = 0;

    const mediaCtrl = new CallMediaController(
      { onDeviceSwitchStateChange: (sw) => switchStateLog.push(sw) },
      {
        openStream: vi.fn(() => {
          openCount += 1;
          if (openCount === 1) return Promise.resolve(s1);
          markOpen2Started();
          return new Promise<MediaStream>((resolve) => { resolveOpen2 = resolve; });
        }),
      }
    );

    const recCtrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        canStartCameraRecording: () => !mediaCtrl.isSwitchingDevices,
        startRecording: async () => ({
          id: "rec-after-sw",
          stop: async () => ({ outcome: "saved", recordingId: "rec-after-sw", location: "/tmp/a.webm", totalBytes: 100 }),
        }),
      }
    );

    const j = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    const swP = mediaCtrl.switchDevices("", "m2", "manual");
    await open2Started;
    expect(mediaCtrl.isSwitchingDevices).toBe(true);

    // Attempt to start camera recording mid-switch -> MUST be blocked cleanly!
    await expect(
      recCtrl.toggle({ roomId: "r1", targetStream: s1, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch })
    ).rejects.toThrow(/switching/i);
    expect(recCtrl.currentPhase).toBe("idle");

    // Finish device switch -> isSwitchingDevices returns false & recording start succeeds on new stream!
    resolveOpen2(s2);
    await swP;
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(switchStateLog).toEqual([true, false]);

    const started = await recCtrl.toggle({
      roomId: "r1",
      targetStream: s2,
      sourceKind: "camera",
      getCallEpoch: () => mediaCtrl.currentEpoch,
    });
    expect(started.kind).toBe("started");
    expect(recCtrl.currentPhase).toBe("recording");

    recCtrl.dispose();
    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.20): commit-time re-check protects oldStream tracks even if a recording started mid-openStream", async () => {
    const oldA = { kind: "audio", id: "race-old-a", readyState: "live", enabled: true, stop: vi.fn(() => { oldA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const oldV = { kind: "video", id: "race-old-v", readyState: "live", enabled: true, stop: vi.fn(() => { oldV.readyState = "ended"; }), getSettings: () => ({ deviceId: "c1" }) };
    const newA = { kind: "audio", id: "race-new-a", readyState: "live", enabled: true, stop: vi.fn(() => { newA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const newV = { kind: "video", id: "race-new-v", readyState: "live", enabled: true, stop: vi.fn(() => { newV.readyState = "ended"; }), getSettings: () => ({ deviceId: "c2" }) };
    const oldS = { id: "race-old", getTracks: () => [oldA, oldV], getAudioTracks: () => [oldA], getVideoTracks: () => [oldV] } as unknown as MediaStream;
    const newS = { id: "race-new", getTracks: () => [newA, newV], getAudioTracks: () => [newA], getVideoTracks: () => [newV] } as unknown as MediaStream;

    let resolveOpen2!: (s: MediaStream) => void;
    let markOpen2Started!: () => void;
    const open2Started = new Promise<void>((resolve) => { markOpen2Started = resolve; });
    let openIdx = 0;

    let mediaCtrl!: CallMediaController;
    // Deliberately omit canStartCameraRecording to test commit-time belt-and-suspenders protection!
    const recCtrl = new RecordingController(
      { onRecordingHoldReleased: (key) => mediaCtrl.releaseDeferredStreams(key) },
      {
        isNativeRuntime: () => true,
        startRecording: async () => ({
          id: "rec-mid-open",
          stop: async () => ({ outcome: "saved", recordingId: "rec-mid-open", location: "/tmp/m.webm", totalBytes: 512 }),
        }),
      }
    );

    mediaCtrl = new CallMediaController(
      {
        onBeforeDeviceSwitchCommit: async ({ oldStream }) => {
          const holdKey = recCtrl.findActiveHoldForStream(oldStream);
          return holdKey ? { deferOldStreamStop: true, deferHoldKey: holdKey } : { deferOldStreamStop: false };
        },
      },
      {
        openStream: vi.fn(() => {
          openIdx += 1;
          if (openIdx === 1) return Promise.resolve(oldS);
          markOpen2Started();
          return new Promise<MediaStream>((resolve) => { resolveOpen2 = resolve; });
        }),
      }
    );

    const j = await mediaCtrl.beginJoin({ cameraId: "c1", microphoneId: "m1", audioMuted: false, videoMuted: false });
    mediaCtrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    const swP = mediaCtrl.switchDevices("c2", "m2", "manual");
    await open2Started;

    // Recording starts on oldS WHILE openStream is in flight!
    await recCtrl.toggle({ roomId: "r-race", targetStream: oldS, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(recCtrl.currentPhase).toBe("recording");

    // Device switch commits to newS -> commit-time re-check MUST defer oldS instead of killing its tracks!
    resolveOpen2(newS);
    await swP;

    expect(mediaCtrl.stream).toBe(newS);
    expect(recCtrl.currentPhase).toBe("recording");
    expect(oldA.readyState).toBe("live");
    expect(oldV.readyState).toBe("live");
    expect(mediaCtrl.deferredStreamCount).toBe(1);

    // Stopping the recording releases oldS cleanly!
    await recCtrl.toggle({ roomId: "r-race", targetStream: null, getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(mediaCtrl.deferredStreamCount).toBe(0);
    expect(oldA.readyState).toBe("ended");
    expect(oldV.readyState).toBe("ended");
    expect(newA.readyState).toBe("live");

    recCtrl.dispose();
    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.20): device acquisition returning null or throwing during replaceTrack always resets isSwitchingDevices=false so recording recovers cleanly", async () => {
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const a2 = { kind: "audio", id: "a2", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m2" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [a2], getAudioTracks: () => [a2], getVideoTracks: () => [] } as unknown as MediaStream;

    let openCall = 0;
    let shouldFailReplace = false;
    const mediaCtrl = new CallMediaController(
      {},
      {
        openStream: vi.fn(async () => {
          openCall += 1;
          if (openCall === 1) return s1;
          if (openCall === 2) return null; // Acquisition failure!
          return s2;
        }),
      }
    );
    const j = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j.epoch, {
      replaceLocalStreamTracks: vi.fn(async () => {
        if (shouldFailReplace) throw new Error("replace failed");
      }),
      updateLocalMediaState: vi.fn(),
    });

    // 1. openStream returns null -> rollback & isSwitchingDevices === false!
    await mediaCtrl.switchDevices("", "m2", "manual");
    expect(mediaCtrl.isSwitchingDevices).toBe(false);

    // 2. replaceLocalStreamTracks throws -> rollback & isSwitchingDevices === false!
    shouldFailReplace = true;
    await mediaCtrl.switchDevices("", "m2", "manual");
    expect(mediaCtrl.isSwitchingDevices).toBe(false);

    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.20): leaving & rejoining during an in-flight switchDevices resets isSwitchingDevices immediately and stops late tracks from the old call", async () => {
    const a1 = { kind: "audio", id: "c1-a", readyState: "live", enabled: true, stop: vi.fn(() => { a1.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const lateA = { kind: "audio", id: "late-a", readyState: "live", enabled: true, stop: vi.fn(() => { lateA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const call2A = { kind: "audio", id: "c2-a", readyState: "live", enabled: true, stop: vi.fn(() => { call2A.readyState = "ended"; }), getSettings: () => ({ deviceId: "m3" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const lateS = { id: "s-late", getTracks: () => [lateA], getAudioTracks: () => [lateA], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [call2A], getAudioTracks: () => [call2A], getVideoTracks: () => [] } as unknown as MediaStream;

    let resolveLateOpen!: (s: MediaStream) => void;
    let markLateOpenStarted!: () => void;
    const lateOpenStarted = new Promise<void>((resolve) => { markLateOpenStarted = resolve; });
    let openNum = 0;

    const mediaCtrl = new CallMediaController(
      {},
      {
        openStream: vi.fn(() => {
          openNum += 1;
          if (openNum === 1) return Promise.resolve(s1);
          if (openNum === 2) {
            markLateOpenStarted();
            return new Promise<MediaStream>((resolve) => { resolveLateOpen = resolve; });
          }
          return Promise.resolve(s2);
        }),
      }
    );

    const j1 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j1.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    const staleSwitch = mediaCtrl.switchDevices("", "m2", "manual");
    await lateOpenStarted;
    expect(mediaCtrl.isSwitchingDevices).toBe(true);

    // Leave call #1 while switchDevices is STILL in flight -> lock clears immediately!
    mediaCtrl.leaveCall();
    expect(mediaCtrl.isSwitchingDevices).toBe(false);

    // Rejoin call #2 cleanly
    const j2 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m3", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j2.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });
    expect(mediaCtrl.isSwitchingDevices).toBe(false);

    // Late openStream from call #1 finally resolves -> lateA MUST be stopped and call #2's state stays clean!
    resolveLateOpen(lateS);
    await staleSwitch;
    expect(lateA.readyState).toBe("ended");
    expect(call2A.readyState).toBe("live");
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(mediaCtrl.stream).toBe(s2);

    mediaCtrl.dispose();
  });
  it("P2-01 (v0.5.23): combined RecordingController + CallMediaController keeps Stream A live across 2 recoveries during cancelled-start delayed stop and disposes intermediate Stream B", async () => {
    const makeTrack = (kind: "audio" | "video", id: string) => {
      const t = {
        kind,
        id,
        readyState: "live",
        enabled: true,
        stop: vi.fn(() => { t.readyState = "ended"; }),
        getSettings: () => ({ deviceId: id }),
      };
      return t;
    };
    const makeAv = (tag: string) => {
      const a = makeTrack("audio", `${tag}-a`);
      const v = makeTrack("video", `${tag}-v`);
      return {
        a,
        v,
        stream: { id: tag, getTracks: () => [a, v], getAudioTracks: () => [a], getVideoTracks: () => [v] } as unknown as MediaStream,
      };
    };

    const sA = makeAv("A");
    const sB = makeAv("B");
    const sC = makeAv("C");
    const seq = [sA.stream, sB.stream, sC.stream];
    let idx = 0;

    let resolveLateStart!: () => void;
    let resolveLateStop!: () => void;
    let mediaCtrl!: CallMediaController;

    const recCtrl = new RecordingController(
      {
        onRecordingHoldReleased: (holdKey) => mediaCtrl.releaseDeferredStreams(holdKey),
      },
      {
        isNativeRuntime: () => true,
        startRecording: () =>
          new Promise((resolve) => {
            resolveLateStart = () =>
              resolve({
                id: "rec-p201-combined",
                stop: () =>
                  new Promise((resolveStop) => {
                    resolveLateStop = () =>
                      resolveStop({
                        outcome: "saved",
                        recordingId: "rec-p201-combined",
                        location: "/tmp/p201.webm",
                        totalBytes: 4096,
                        partial: true,
                      });
                  }),
              });
          }),
      }
    );

    mediaCtrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async (reason, oldStream) => {
          if (reason !== "manual" && recCtrl.isCameraRecordingLocked) {
            const guard = await recCtrl.abortOrStopForDeviceSwitch({
              roomId: "r-p201",
              reason,
              getCallEpoch: () => mediaCtrl.currentEpoch,
              timeoutMs: 25,
            });
            const mustHoldOld = Boolean(
              !guard.allowImmediateTrackDisposal &&
                guard.holdKey &&
                (!oldStream || recCtrl.doesHoldReferenceStream(guard.holdKey, oldStream))
            );
            return {
              proceed: guard.allowDeviceRecovery,
              deferOldStreamStop: mustHoldOld,
              ...(mustHoldOld && guard.holdKey ? { deferHoldKey: guard.holdKey } : {}),
            };
          }
          return { proceed: true, deferOldStreamStop: false };
        },
        onBeforeDeviceSwitchCommit: async ({ oldStream }) => {
          const hold = recCtrl.findActiveHoldForStream(oldStream);
          return hold ? { deferOldStreamStop: true, deferHoldKey: hold } : { deferOldStreamStop: false };
        },
      },
      { openStream: vi.fn(async () => seq[idx++]) }
    );

    const joinRes = await mediaCtrl.beginJoin({ cameraId: "A-v", microphoneId: "A-a", audioMuted: false, videoMuted: false });
    mediaCtrl.completeJoin(joinRes.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    // 1. Start camera recording on Stream A (stays in "starting")
    const recStartP = recCtrl.toggle({ roomId: "r-p201", targetStream: sA.stream, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(recCtrl.currentPhase).toBe("starting");

    // 2. Recovery #1 (A -> B): cancels start, times out -> Stream A held under rec_epoch_1
    await mediaCtrl.switchDevices("B-v", "B-a", "auto_track_ended");
    expect(sA.a.readyState).toBe("live");
    expect(sA.v.readyState).toBe("live");
    expect(sB.a.readyState).toBe("live");
    expect(mediaCtrl.deferredStreamCount).toBe(1);

    // 3. Delayed start resolves -> enters finalizeCancelledStart ("stopping", rec.stop() pending)
    resolveLateStart();
    await Promise.resolve();
    await Promise.resolve();
    expect(recCtrl.currentPhase).toBe("stopping");

    // 4. Recovery #2 (B -> C) WHILE finalizeCancelledStart() is STILL awaiting rec.stop():
    //    Stream A MUST remain LIVE; unused intermediate Stream B MUST be ended; current stream is C!
    await mediaCtrl.switchDevices("C-v", "C-a", "auto_device_change");
    expect(recCtrl.currentPhase).toBe("stopping");
    expect(sA.a.readyState).toBe("live");
    expect(sA.v.readyState).toBe("live");
    expect(sB.a.readyState).toBe("ended");
    expect(sB.v.readyState).toBe("ended");
    expect(sC.a.readyState).toBe("live");
    expect(mediaCtrl.stream).toBe(sC.stream);
    expect(mediaCtrl.deferredStreamCount).toBe(1);

    // 5. Delayed stop completes -> Stream A is freed cleanly while Stream C stays live!
    resolveLateStop();
    await recStartP;
    expect(recCtrl.currentPhase).toBe("idle");
    expect(mediaCtrl.deferredStreamCount).toBe(0);
    expect(sA.a.readyState).toBe("ended");
    expect(sA.v.readyState).toBe("ended");
    expect(sC.a.readyState).toBe("live");

    recCtrl.dispose();
    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.23): hung openStream times out cleanly, keeps existing activeStream, clears isSwitchingDevices so recording works, notifies onError, and stops late tracks", async () => {
    const existingA = { kind: "audio", id: "exist-a", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const lateA = { kind: "audio", id: "late-a", readyState: "live", enabled: true, stop: vi.fn(() => { lateA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const sExisting = { id: "s-exist", getTracks: () => [existingA], getAudioTracks: () => [existingA], getVideoTracks: () => [] } as unknown as MediaStream;
    const sLate = { id: "s-late", getTracks: () => [lateA], getAudioTracks: () => [lateA], getVideoTracks: () => [] } as unknown as MediaStream;

    let resolveHungOpen!: (s: MediaStream) => void;
    let callNum = 0;
    const errors: Error[] = [];
    const rollbacks: Array<[string, string]> = [];

    const mediaCtrl = new CallMediaController(
      {
        onError: (err) => errors.push(err),
        onDeviceRollback: (c, m) => rollbacks.push([c, m]),
      },
      {
        deviceAcquireTimeoutMs: 35,
        openStream: vi.fn(() => {
          callNum += 1;
          if (callNum === 1) return Promise.resolve(sExisting);
          return new Promise<MediaStream>((resolve) => {
            resolveHungOpen = resolve;
          });
        }),
      }
    );

    const recCtrl = new RecordingController(
      {},
      {
        isNativeRuntime: () => true,
        canStartCameraRecording: () => !mediaCtrl.isSwitchingDevices,
        startRecording: async () => ({
          id: "rec-after-timeout",
          stop: async () => ({ outcome: "saved", recordingId: "rec-after-timeout", location: "/tmp/t.webm", totalBytes: 128 }),
        }),
      }
    );

    const j = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    // Switch to hung m2 -> times out after 35ms!
    await mediaCtrl.switchDevices("", "m2", "manual");

    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(mediaCtrl.stream).toBe(sExisting);
    expect(existingA.stop).not.toHaveBeenCalled();
    expect(rollbacks).toEqual([["", "m1"]]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toBeInstanceOf(MediaAcquireTimeoutError);

    // Camera recording is unlocked again after timeout!
    const recStart = await recCtrl.toggle({ roomId: "r-to", targetStream: sExisting, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(recStart.kind).toBe("started");

    // Hung browser openStream resolves late -> MUST be stopped immediately without touching sExisting!
    resolveHungOpen(sLate);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateA.readyState).toBe("ended");
    expect(lateA.stop).toHaveBeenCalledTimes(1);
    expect(mediaCtrl.stream).toBe(sExisting);

    recCtrl.dispose();
    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.23): newer switchDevices immediately aborts a hung earlier openStream and completes cleanly without waiting for timeout", async () => {
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(() => { a1.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const hungA = { kind: "audio", id: "hung-a", readyState: "live", enabled: true, stop: vi.fn(() => { hungA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const a3 = { kind: "audio", id: "a3", readyState: "live", enabled: true, stop: vi.fn(() => { a3.readyState = "ended"; }), getSettings: () => ({ deviceId: "m3" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const sHung = { id: "s-hung", getTracks: () => [hungA], getAudioTracks: () => [hungA], getVideoTracks: () => [] } as unknown as MediaStream;
    const s3 = { id: "s3", getTracks: () => [a3], getAudioTracks: () => [a3], getVideoTracks: () => [] } as unknown as MediaStream;

    let hungSignal: AbortSignal | undefined;
    let resolveHung!: (s: MediaStream) => void;
    let markHungStarted!: () => void;
    const hungStarted = new Promise<void>((resolve) => { markHungStarted = resolve; });
    const requestedMics: string[] = [];

    const mediaCtrl = new CallMediaController(
      {},
      {
        deviceAcquireTimeoutMs: 5_000,
        openStream: vi.fn((sel, opts) => {
          const mic = sel.microphoneId ?? "";
          requestedMics.push(mic);
          if (mic === "m1") return Promise.resolve(s1);
          if (mic === "m2") {
            hungSignal = opts?.signal;
            markHungStarted();
            return new Promise<MediaStream>((resolve) => { resolveHung = resolve; });
          }
          return Promise.resolve(s3);
        }),
      }
    );

    const j = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    // 1. Start switch #1 to m2 (hangs forever unless aborted!)
    const sw1 = mediaCtrl.switchDevices("", "m2", "manual");
    await hungStarted;
    expect(mediaCtrl.isSwitchingDevices).toBe(true);
    expect(hungSignal?.aborted).toBe(false);

    // 2. Start switch #2 to m3 -> MUST abort sw1 synchronously and complete m3 immediately!
    const sw2 = mediaCtrl.switchDevices("", "m3", "manual");
    expect(hungSignal?.aborted).toBe(true);

    await Promise.all([sw1, sw2]);
    expect(requestedMics).toEqual(["m1", "m2", "m3"]);
    expect(mediaCtrl.stream).toBe(s3);
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(a3.readyState).toBe("live");

    // 3. Hung m2 resolves late -> stopped immediately!
    resolveHung(sHung);
    await Promise.resolve();
    await Promise.resolve();
    expect(hungA.readyState).toBe("ended");
    expect(hungA.stop).toHaveBeenCalledTimes(1);

    mediaCtrl.dispose();
  });

  it("P2-02 (v0.5.23): device acquisition timeout racing with leaveCall() + rejoin never pollutes the new call", async () => {
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(() => { a1.readyState = "ended"; }), getSettings: () => ({ deviceId: "m1" }) };
    const a2 = { kind: "audio", id: "a2", readyState: "live", enabled: true, stop: vi.fn(() => { a2.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [a2], getAudioTracks: () => [a2], getVideoTracks: () => [] } as unknown as MediaStream;

    let markHungStarted!: () => void;
    const hungStarted = new Promise<void>((resolve) => {
      markHungStarted = resolve;
    });
    let callCount = 0;
    const errors: Error[] = [];
    const mediaCtrl = new CallMediaController(
      { onError: (e) => errors.push(e) },
      {
        deviceAcquireTimeoutMs: 40,
        openStream: vi.fn((sel) => {
          callCount += 1;
          if (sel.microphoneId === "m-hung") {
            markHungStarted();
            return new Promise<MediaStream>(() => {}); // Hangs in call #1
          }
          if (sel.microphoneId === "m1") return Promise.resolve(s1);
          return Promise.resolve(s2); // Succeeds in call #2
        }),
      }
    );

    const j1 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j1.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    const hungSw = mediaCtrl.switchDevices("", "m-hung", "manual");
    await hungStarted;
    expect(mediaCtrl.isSwitchingDevices).toBe(true);

    mediaCtrl.leaveCall();
    expect(mediaCtrl.isSwitchingDevices).toBe(false);

    // Rejoin call #2 cleanly
    const j2 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "m2", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j2.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await hungSw;
    await new Promise((r) => setTimeout(r, 60));
    expect(callCount).toBe(3);
    expect(mediaCtrl.stream).toBe(s2);
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(a2.readyState).toBe("live");
    expect(errors).toEqual([]);

    mediaCtrl.dispose();
  });

  it("P2-01 & P2-02 (v0.5.23): multi-event combined state transition stress test (cancel start -> delayed stop -> hung switch timeout -> retry switch -> new recording -> leave/rejoin)", async () => {
    const makeStream = (id: string) => {
      const a = { kind: "audio", id: `${id}-a`, readyState: "live", enabled: true, stop: vi.fn(() => { a.readyState = "ended"; }), getSettings: () => ({ deviceId: id }) };
      return { a, stream: { id, getTracks: () => [a], getAudioTracks: () => [a], getVideoTracks: () => [] } as unknown as MediaStream };
    };
    const s1 = makeStream("st1");
    const s2 = makeStream("st2");
    const s3 = makeStream("st3");
    const s4 = makeStream("st4");

    let resolveStart1!: () => void;
    let resolveStop1!: () => void;
    let recStartCount = 0;
    let mediaCtrl!: CallMediaController;

    const recCtrl = new RecordingController(
      { onRecordingHoldReleased: (key) => mediaCtrl.releaseDeferredStreams(key) },
      {
        isNativeRuntime: () => true,
        canStartCameraRecording: () => !mediaCtrl.isSwitchingDevices,
        startRecording: () => {
          recStartCount += 1;
          if (recStartCount === 1) {
            return new Promise((resolve) => {
              resolveStart1 = () =>
                resolve({
                  id: "rec-stress-1",
                  stop: () =>
                    new Promise((resolveStop) => {
                      resolveStop1 = () =>
                        resolveStop({ outcome: "saved", recordingId: "rec-stress-1", location: "/tmp/s1.webm", totalBytes: 512 });
                    }),
                });
            });
          }
          return Promise.resolve({
            id: "rec-stress-2",
            stop: async () => ({ outcome: "saved", recordingId: "rec-stress-2", location: "/tmp/s2.webm", totalBytes: 1024 }),
          });
        },
      }
    );

    let openStep = 0;
    mediaCtrl = new CallMediaController(
      {
        onBeforeDeviceSwitch: async (reason, oldStream) => {
          if (reason !== "manual" && recCtrl.isCameraRecordingLocked) {
            const g = await recCtrl.abortOrStopForDeviceSwitch({
              roomId: "r-st",
              reason,
              getCallEpoch: () => mediaCtrl.currentEpoch,
              timeoutMs: 25,
            });
            const holdOld = Boolean(!g.allowImmediateTrackDisposal && g.holdKey && (!oldStream || recCtrl.doesHoldReferenceStream(g.holdKey, oldStream)));
            return { proceed: g.allowDeviceRecovery, deferOldStreamStop: holdOld, ...(holdOld && g.holdKey ? { deferHoldKey: g.holdKey } : {}) };
          }
          return { proceed: true, deferOldStreamStop: false };
        },
      },
      {
        deviceAcquireTimeoutMs: 30,
        openStream: vi.fn(() => {
          openStep += 1;
          if (openStep === 1) return Promise.resolve(s1.stream);
          if (openStep === 2) return Promise.resolve(s2.stream);
          if (openStep === 3) return new Promise<MediaStream>(() => {}); // Hung switch!
          if (openStep === 4) return Promise.resolve(s3.stream);
          return Promise.resolve(s4.stream);
        }),
      }
    );

    const j1 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "st1", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j1.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    // Step 1: Recording #1 starts (pending) + USB recovery switches s1 -> s2 (s1 deferred)
    const pRec1 = recCtrl.toggle({ roomId: "r-st", targetStream: s1.stream, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch });
    await mediaCtrl.switchDevices("", "st2", "auto_track_ended");
    resolveStart1();
    await Promise.resolve();
    await Promise.resolve();
    expect(s1.a.readyState).toBe("live");

    // Step 2: Manual switch hangs & times out -> s2 kept, s1 still held for rec #1, lock clears!
    await mediaCtrl.switchDevices("", "st-hung", "manual");
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(mediaCtrl.stream).toBe(s2.stream);
    expect(s1.a.readyState).toBe("live");

    // Step 3: Retry switch succeeds (s2 -> s3) & rec #1 finishes -> s1 freed!
    await mediaCtrl.switchDevices("", "st3", "manual");
    expect(mediaCtrl.stream).toBe(s3.stream);
    expect(s2.a.readyState).toBe("ended");
    resolveStop1();
    await pRec1;
    expect(s1.a.readyState).toBe("ended");
    expect(mediaCtrl.deferredStreamCount).toBe(0);

    // Step 4: New recording #2 starts & stops cleanly on s3, then leave & rejoin with s4!
    const r2Start = await recCtrl.toggle({ roomId: "r-st", targetStream: s3.stream, sourceKind: "camera", getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(r2Start.kind).toBe("started");
    const r2Stop = await recCtrl.toggle({ roomId: "r-st", targetStream: null, getCallEpoch: () => mediaCtrl.currentEpoch });
    expect(r2Stop.kind).toBe("stopped");

    mediaCtrl.leaveCall();
    expect(s3.a.readyState).toBe("ended");
    const j2 = await mediaCtrl.beginJoin({ cameraId: "", microphoneId: "st4", audioMuted: false, videoMuted: true });
    mediaCtrl.completeJoin(j2.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });
    expect(mediaCtrl.stream).toBe(s4.stream);
    expect(mediaCtrl.isSwitchingDevices).toBe(false);
    expect(s4.a.readyState).toBe("live");

    recCtrl.dispose();
    mediaCtrl.dispose();
  });
  it("P2-01 (v0.6.0): outer timeout immediately aborts inner openStream signal and rejects late onPartialStream without tracking or leaking live tracks", async () => {
    const initA = { kind: "audio", id: "init-a", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const latePartialA = { kind: "audio", id: "late-part-a", readyState: "live", enabled: true, stop: vi.fn(() => { latePartialA.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const sInit = { id: "s-init", getTracks: () => [initA], getAudioTracks: () => [initA], getVideoTracks: () => [] } as unknown as MediaStream;
    const sPartial = { id: "s-part", getTracks: () => [latePartialA], getAudioTracks: () => [latePartialA], getVideoTracks: () => [] } as unknown as MediaStream;

    let capturedInnerSignal: AbortSignal | undefined;
    let capturedOnPartial: ((st: MediaStream) => void) | undefined;
    let callIdx = 0;

    const ctrl = new CallMediaController(
      {},
      {
        deviceAcquireTimeoutMs: 30,
        openStream: vi.fn((_sel, opts) => {
          callIdx += 1;
          if (callIdx === 1) return Promise.resolve(sInit);
          capturedInnerSignal = opts?.signal;
          capturedOnPartial = opts?.onPartialStream;
          return new Promise<MediaStream>(() => {});
        }),
      }
    );

    const j = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("", "m2", "manual");

    expect(capturedInnerSignal?.aborted).toBe(true);
    expect(ctrl.isSwitchingDevices).toBe(false);
    expect(ctrl.trackedPartialStreamCount).toBe(0);

    capturedOnPartial?.(sPartial);
    expect(latePartialA.stop).toHaveBeenCalledTimes(1);
    expect(latePartialA.readyState).toBe("ended");
    expect(ctrl.trackedPartialStreamCount).toBe(0);
    expect(ctrl.stream).toBe(sInit);

    ctrl.dispose();
  });

  it("P2-02 (v0.6.0): cancelling switch B with switch C which fails rolls back to actually committed device A (NEVER uncommitted B)", async () => {
    const aTrack = { kind: "audio", id: "devA", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "A" }) };
    const sA = { id: "sA", getTracks: () => [aTrack], getAudioTracks: () => [aTrack], getVideoTracks: () => [] } as unknown as MediaStream;

    let markBStarted!: () => void;
    const bStarted = new Promise<void>((resolve) => { markBStarted = resolve; });
    const rollbacks: Array<[string, string]> = [];

    const ctrl = new CallMediaController(
      { onDeviceRollback: (cam, mic) => rollbacks.push([cam, mic]) },
      {
        deviceAcquireTimeoutMs: 35,
        openStream: vi.fn((sel) => {
          if (sel.microphoneId === "A") return Promise.resolve(sA);
          if (sel.microphoneId === "B") {
            markBStarted();
            return new Promise<MediaStream>(() => {});
          }
          return new Promise<MediaStream>(() => {});
        }),
      }
    );

    const j = await ctrl.beginJoin({ cameraId: "", microphoneId: "A", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    const pB = ctrl.switchDevices("", "B", "manual");
    await bStarted;
    const pC = ctrl.switchDevices("", "C", "manual");
    await Promise.all([pB, pC]);

    expect(ctrl.isSwitchingDevices).toBe(false);
    expect(ctrl.stream).toBe(sA);
    expect(ctrl.actualMicrophoneId).toBe("A");
    expect(rollbacks).toEqual([["", "A"]]);
    ctrl.dispose();
  });

  it("P2-03 (v0.6.0): hung transformOutboundStream during device switch times out, unlocks isSwitchingDevices, rolls back, and lets next switch succeed", async () => {
    const a1 = { kind: "audio", id: "a1", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const a2 = { kind: "audio", id: "a2", readyState: "live", enabled: true, stop: vi.fn(() => { a2.readyState = "ended"; }), getSettings: () => ({ deviceId: "m2" }) };
    const a3 = { kind: "audio", id: "a3", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m3" }) };
    const s1 = { id: "s1", getTracks: () => [a1], getAudioTracks: () => [a1], getVideoTracks: () => [] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [a2], getAudioTracks: () => [a2], getVideoTracks: () => [] } as unknown as MediaStream;
    const s3 = { id: "s3", getTracks: () => [a3], getAudioTracks: () => [a3], getVideoTracks: () => [] } as unknown as MediaStream;

    let hangTransform = true;
    const errors: Error[] = [];
    const ctrl = new CallMediaController(
      {
        onError: (e) => errors.push(e),
        transformOutboundStream: (st) => (hangTransform ? new Promise<MediaStream>(() => {}) : Promise.resolve(st)),
      },
      {
        deviceSwitchCommitTimeoutMs: 35,
        openStream: vi.fn(async (sel) => (sel.microphoneId === "m1" ? s1 : sel.microphoneId === "m2" ? s2 : s3)),
      }
    );

    const j = await ctrl.beginJoin({ cameraId: "", microphoneId: "m1", audioMuted: false, videoMuted: true });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    await ctrl.switchDevices("", "m2", "manual");
    expect(ctrl.isSwitchingDevices).toBe(false);
    expect(ctrl.stream).toBe(s1);
    expect(a2.readyState).toBe("ended");
    expect(errors.length).toBe(1);

    hangTransform = false;
    await ctrl.switchDevices("", "m3", "manual");
    expect(ctrl.stream).toBe(s3);
    expect(ctrl.isSwitchingDevices).toBe(false);
    ctrl.dispose();
  });

  it("v0.6.0 moderation: applyModerationPolicy enforces mic/camera restrictions and lifting restrictions NEVER auto-enables hardware", async () => {
    const a = { kind: "audio", id: "mod-a", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const v = { kind: "video", id: "mod-v", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "c1" }) };
    const s = { id: "s-mod", getTracks: () => [a, v], getAudioTracks: () => [a], getVideoTracks: () => [v] } as unknown as MediaStream;

    const ctrl = new CallMediaController({}, { openStream: vi.fn(async () => s) });
    const j = await ctrl.beginJoin({ cameraId: "c1", microphoneId: "m1", audioMuted: false, videoMuted: false });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() });

    ctrl.applyModerationPolicy({ selfUnmuteAllowed: false, cameraAllowed: false, forceMuteAudioNow: true });
    expect(ctrl.isAudioMuted).toBe(true);
    expect(ctrl.isVideoMuted).toBe(true);
    expect(a.enabled).toBe(false);
    expect(v.enabled).toBe(false);

    ctrl.setAudioMuted(false);
    ctrl.setVideoMuted(false);
    expect(ctrl.isAudioMuted).toBe(true);
    expect(ctrl.isVideoMuted).toBe(true);

    ctrl.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: true });
    expect(ctrl.isAudioMuted).toBe(true);
    expect(ctrl.isVideoMuted).toBe(true);

    ctrl.setAudioMuted(false);
    ctrl.setVideoMuted(false);
    expect(ctrl.isAudioMuted).toBe(false);
    expect(ctrl.isVideoMuted).toBe(false);
    ctrl.dispose();
  });

  it("v0.6.6 regression: explicit setVideoMuted(false) after camera restriction lift republishes outbound camera track via replaceLocalStreamTracks", async () => {
    const a = { kind: "audio", id: "repub-a", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "m1" }) };
    const v = { kind: "video", id: "repub-v", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ deviceId: "c1" }) };
    const s = { id: "s-repub", getTracks: () => [a, v], getAudioTracks: () => [a], getVideoTracks: () => [v] } as unknown as MediaStream;

    const replaceSpy = vi.fn(async () => {});
    const ctrl = new CallMediaController({}, { openStream: vi.fn(async () => s) });
    const j = await ctrl.beginJoin({ cameraId: "c1", microphoneId: "m1", audioMuted: false, videoMuted: false });
    ctrl.completeJoin(j.epoch, { replaceLocalStreamTracks: replaceSpy, updateLocalMediaState: vi.fn() });

    // Host restricts camera -> camera muted, no republish yet
    ctrl.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: false });
    expect(ctrl.isVideoMuted).toBe(true);
    expect(replaceSpy).not.toHaveBeenCalled();

    // Host lifts restriction -> camera MUST stay muted & MUST NOT republish automatically!
    ctrl.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: true });
    expect(ctrl.isVideoMuted).toBe(true);
    expect(replaceSpy).not.toHaveBeenCalled();

    // User explicitly clicks Camera ON -> MUST republish camera stream to WebRTC senders!
    ctrl.setVideoMuted(false);
    await Promise.resolve();
    expect(ctrl.isVideoMuted).toBe(false);
    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy).toHaveBeenCalledWith("camera", s);

    ctrl.dispose();
  });
  it("V89-01 (v0.8.10): toggling camera ON->OFF, OFF->ON, and ON->OFF->ON during joining is preserved across completeJoin while host camera block wins", async () => {
    const makeMockTrack = (kind: "audio" | "video", id: string) =>
      ({
        id,
        kind,
        readyState: "live",
        enabled: true,
        stop: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId: `${kind}-dev-1`, width: 640, height: 360 }),
      }) as unknown as MediaStreamTrack;

    const makeMockStream = (tracks: MediaStreamTrack[]) =>
      ({
        id: `stream-${tracks.map((t) => t.id).join("-")}`,
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
      }) as unknown as MediaStream;

    const clientStub = {
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
    };

    // Case 1: Start joining with camera ON -> toggle OFF during joining -> completeJoin MUST keep videoMuted=true & track.enabled=false!
    const v1 = makeMockTrack("video", "cam-1");
    const a1 = makeMockTrack("audio", "mic-1");
    const muteUpdates1: Array<{ audioMuted: boolean; videoMuted: boolean }> = [];
    const ctrl1 = new CallMediaController(
      { onMuteChange: (st) => muteUpdates1.push(st) },
      { openStream: async () => makeMockStream([a1, v1]) }
    );
    const join1 = await ctrl1.beginJoin({ audioMuted: false, videoMuted: false });
    expect(ctrl1.currentPhase).toBe("joining");
    expect(ctrl1.isVideoMuted).toBe(false);
    // User turns camera OFF during joining wait!
    ctrl1.setVideoMuted(true);
    expect(ctrl1.isVideoMuted).toBe(true);
    expect(v1.enabled).toBe(false);
    // Complete join -> MUST preserve videoMuted=true and v1.enabled=false!
    expect(ctrl1.completeJoin(join1.epoch, clientStub)).toBe(true);
    expect(ctrl1.isVideoMuted).toBe(true);
    expect(v1.enabled).toBe(false);
    expect(muteUpdates1.at(-1)?.videoMuted).toBe(true);
    ctrl1.dispose();

    // Case 2: Start joining with camera OFF -> toggle ON during joining (allowed) -> completeJoin MUST keep videoMuted=false & track.enabled=true!
    const v2 = makeMockTrack("video", "cam-2");
    const a2 = makeMockTrack("audio", "mic-2");
    const ctrl2 = new CallMediaController(
      {},
      { openStream: async () => makeMockStream([a2, v2]) }
    );
    const join2 = await ctrl2.beginJoin({ audioMuted: false, videoMuted: true });
    expect(ctrl2.isVideoMuted).toBe(true);
    expect(v2.enabled).toBe(false);
    // User toggles OFF -> ON during joining wait!
    ctrl2.setVideoMuted(false);
    expect(ctrl2.completeJoin(join2.epoch, clientStub)).toBe(true);
    expect(ctrl2.isVideoMuted).toBe(false);
    expect(v2.enabled).toBe(true);
    // Host camera block overrides ON immediately and blocks re-enabling!
    ctrl2.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: false });
    expect(ctrl2.isVideoMuted).toBe(true);
    expect(v2.enabled).toBe(false);
    ctrl2.setVideoMuted(false);
    expect(ctrl2.isVideoMuted).toBe(true);
    expect(v2.enabled).toBe(false);
    ctrl2.dispose();
  });
  it("M817-01 (v0.8.19) [M817-01a..d + wrapper invariance]: stale old-join failJoin NEVER stops a fresh capture reused by lobby/re-join (or wrapped in another MediaStream), while all 3 controls keep tracks live", async () => {
    let trackSeq = 0;
    const makeTrack = (kind: "audio" | "video", deviceId: string) => {
      const stopSpy = vi.fn(() => {
        (tr as { readyState: string }).readyState = "ended";
      });
      const tr = {
        id: `m817-${kind}-${++trackSeq}`,
        kind,
        readyState: "live",
        enabled: true,
        stop: stopSpy,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId, width: 640, height: 360 }),
      } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
      return tr;
    };
    const makeStream = (id: string, tracks: MediaStreamTrack[]) =>
      ({
        id,
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
      }) as unknown as MediaStream;

    const makeClient = (name: string) => ({
      name,
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
      leave: vi.fn(async () => {}),
    });

    // --- M817-01a: initial lobby preview fails -> old join acquires fresh stream1 -> Cancel ->
    //     post-Cancel lobby reacquire stays pending -> new join reuses stream1 -> shared Core resolves (old -> new) ->
    //     old stale failJoin MUST keep stream1 & its tracks LIVE and activeStream intact! ---
    let openCallCount = 0;
    const postCancelLobbyGate: { resolve: ((st: MediaStream) => void) | null } = { resolve: null };
    const lobbyStartedGate: { resolve: (() => void) | null } = { resolve: null };
    const lobbyStarted = new Promise<void>((r) => { lobbyStartedGate.resolve = r; });

    const cam1 = makeTrack("video", "cam-1");
    const mic1 = makeTrack("audio", "mic-1");
    const freshStream1 = makeStream("fresh-stream-1", [cam1, mic1]);

    const camLobbyLate = makeTrack("video", "cam-1");
    const micLobbyLate = makeTrack("audio", "mic-1");
    const lateLobbyStream = makeStream("late-lobby-stream", [camLobbyLate, micLobbyLate]);

    const streamHistory: Array<MediaStream | null> = [];
    const mediaCtrl = new CallMediaController(
      { onStreamChange: (st) => streamHistory.push(st) },
      {
        openStream: () => {
          openCallCount += 1;
          if (openCallCount === 1) {
            return Promise.reject(new Error("INITIAL_LOBBY_PREVIEW_FAILED"));
          }
          if (openCallCount === 2) {
            return Promise.resolve(freshStream1);
          }
          return new Promise<MediaStream>((resolve) => {
            postCancelLobbyGate.resolve = resolve;
            lobbyStartedGate.resolve?.();
          });
        },
      }
    );

    // 1. Initial lobby preview fails -> no capture yet
    const initPreview = await mediaCtrl.requestLobbyPreview({
      cameraId: "cam-1",
      microphoneId: "mic-1",
      audioMuted: false,
      videoMuted: false,
    });
    expect(initPreview).toBeNull();
    expect(mediaCtrl.stream).toBeNull();

    // Shared Core Promise (single initializer, normal old -> new continuation order!)
    let coreInitCalls = 0;
    const coreGate: { resolve: (() => void) | null } = { resolve: null };
    const sharedCore = new Promise<void>((r) => {
      coreInitCalls += 1;
      coreGate.resolve = r;
    });
    const settlementOrder: string[] = [];
    const fileTransferRef: { current: FileTransferController | null } = { current: null };

    const runAdmission = async (name: string, onCoreWait: () => void) => {
      const join = await mediaCtrl.beginJoin({
        cameraId: "cam-1",
        microphoneId: "mic-1",
        audioMuted: false,
        videoMuted: false,
      });
      const ownedFt = installOwnedFileTransferController(
        fileTransferRef,
        new FileTransferController(() => {})
      );
      const client = makeClient(name);
      onCoreWait();
      await sharedCore;
      settlementOrder.push(name);
      if (mediaCtrl.currentEpoch !== join.epoch || mediaCtrl.currentPhase !== "joining") {
        mediaCtrl.failJoin(join.epoch, join.acquiredInJoin, join.stream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFt);
        await client.leave();
        return { outcome: "stale" as const, join, ownedFt, client };
      }
      if (!mediaCtrl.completeJoin(join.epoch, client)) {
        mediaCtrl.failJoin(join.epoch, join.acquiredInJoin, join.stream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFt);
        await client.leave();
        return { outcome: "complete_failed" as const, join, ownedFt, client };
      }
      return { outcome: "joined" as const, join, ownedFt, client };
    };

    // 2. Old join acquires freshStream1 (acquiredInJoin=true) and awaits sharedCore
    const oldEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const oldEntered = new Promise<void>((r) => { oldEnteredGate.resolve = r; });
    const oldJoinPromise = runAdmission("old", () => oldEnteredGate.resolve?.());
    await oldEntered;
    expect(mediaCtrl.stream).toBe(freshStream1);
    expect(mediaCtrl.currentStreamOwner).toEqual({ kind: "join", epoch: mediaCtrl.currentEpoch });

    // 3. Waiting Room Cancel -> invalidates epoch synchronously, transfers freshStream1 to lobby
    const cancelledEpoch = mediaCtrl.cancelPendingJoin();
    expect(cancelledEpoch).not.toBeNull();
    disposeOwnedFileTransferController(fileTransferRef, fileTransferRef.current);
    expect(mediaCtrl.currentPhase).toBe("lobby");
    expect(mediaCtrl.stream).toBe(freshStream1);
    expect(mediaCtrl.currentStreamOwner).toEqual({ kind: "lobby" });

    // 4. Post-Cancel lobby preview starts and remains pending
    const pendingLobbyPromise = mediaCtrl.requestLobbyPreview({
      cameraId: "cam-1",
      microphoneId: "mic-1",
      audioMuted: false,
      videoMuted: false,
    });
    await lobbyStarted;

    // 5. Re-join reuses freshStream1 (acquiredInJoin=false) and synchronously takes join ownership
    const newEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const newEntered = new Promise<void>((r) => { newEnteredGate.resolve = r; });
    const newJoinPromise = runAdmission("new", () => newEnteredGate.resolve?.());
    await newEntered;
    const newFt = fileTransferRef.current;
    expect(newFt).not.toBeNull();
    expect(mediaCtrl.stream).toBe(freshStream1);
    expect(mediaCtrl.currentStreamOwner).toEqual({ kind: "join", epoch: mediaCtrl.currentEpoch });

    // 6. Single shared Core resolves -> old -> new continuation order
    coreGate.resolve?.();
    const [oldRes, newRes] = await Promise.all([oldJoinPromise, newJoinPromise]);
    expect(coreInitCalls).toBe(1);
    expect(settlementOrder).toEqual(["old", "new"]);
    expect(oldRes.join.acquiredInJoin).toBe(true);
    expect(newRes.join.acquiredInJoin).toBe(false);
    expect(newRes.join.stream).toBe(freshStream1);
    expect(oldRes.outcome).toBe("stale");
    expect(newRes.outcome).toBe("joined");

    // 7. M817-01a assertions: activeStream & raw tracks MUST remain LIVE, stop=0, owner=call, newFt intact!
    expect(mediaCtrl.currentPhase).toBe("in_call");
    expect(mediaCtrl.stream).toBe(freshStream1);
    expect(streamHistory.at(-1)).toBe(freshStream1);
    expect(mediaCtrl.currentStreamOwner).toEqual({ kind: "call", epoch: newRes.join.epoch });
    expect(cam1.readyState).toBe("live");
    expect(mic1.readyState).toBe("live");
    expect(cam1.stop).toHaveBeenCalledTimes(0);
    expect(mic1.stop).toHaveBeenCalledTimes(0);
    expect(fileTransferRef.current).toBe(newFt);
    expect(newFt!.isDisposed).toBe(false);
    expect(oldRes.ownedFt.isDisposed).toBe(true);

    // Track-container invariance (Invariant 6): a DIFFERENT MediaStream wrapper holding the same live tracks
    // passed to stale failJoin MUST ALSO protect those live tracks!
    const altWrapper = makeStream("alt-wrapper", [cam1, mic1]);
    mediaCtrl.failJoin(oldRes.join.epoch, true, altWrapper);
    expect(cam1.readyState).toBe("live");
    expect(mic1.readyState).toBe("live");
    expect(cam1.stop).toHaveBeenCalledTimes(0);
    expect(mic1.stop).toHaveBeenCalledTimes(0);
    expect(mediaCtrl.stream).toBe(freshStream1);

    // Late pending lobby acquisition resolving after in_call MUST stop its own unadopted tracks & never touch freshStream1
    postCancelLobbyGate.resolve?.(lateLobbyStream);
    expect(await pendingLobbyPromise).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(camLobbyLate.readyState).toBe("ended");
    expect(micLobbyLate.readyState).toBe("ended");
    expect(cam1.readyState).toBe("live");
    expect(mic1.readyState).toBe("live");
    mediaCtrl.dispose();
    fileTransferRef.current?.dispose();

    // --- Controls M817-01b (old reused lobby), M817-01c (single fresh), M817-01d (single reused) ---
    for (const kind of ["reused_cancel_retry", "single_fresh", "single_reused"] as const) {
      const cCam = makeTrack("video", "cam-c");
      const cMic = makeTrack("audio", "mic-c");
      const cStream = makeStream(`ctrl-${kind}`, [cCam, cMic]);
      const ctrl = new CallMediaController({}, { openStream: async () => cStream });
      if (kind !== "single_fresh") {
        await ctrl.requestLobbyPreview({ cameraId: "cam-c", microphoneId: "mic-c", audioMuted: false, videoMuted: false });
      }
      if (kind === "reused_cancel_retry") {
        const jOld = await ctrl.beginJoin({ cameraId: "cam-c", microphoneId: "mic-c", audioMuted: false, videoMuted: false });
        expect(jOld.acquiredInJoin).toBe(false);
        ctrl.cancelPendingJoin();
        const jNew = await ctrl.beginJoin({ cameraId: "cam-c", microphoneId: "mic-c", audioMuted: false, videoMuted: false });
        ctrl.failJoin(jOld.epoch, jOld.acquiredInJoin, jOld.stream);
        expect(ctrl.completeJoin(jNew.epoch, makeClient("c-new"))).toBe(true);
      } else {
        const jSingle = await ctrl.beginJoin({ cameraId: "cam-c", microphoneId: "mic-c", audioMuted: false, videoMuted: false });
        expect(jSingle.acquiredInJoin).toBe(kind === "single_fresh");
        expect(ctrl.completeJoin(jSingle.epoch, makeClient("c-single"))).toBe(true);
      }
      expect(ctrl.currentPhase).toBe("in_call");
      expect(ctrl.stream).toBe(cStream);
      expect(cCam.readyState).toBe("live");
      expect(cMic.readyState).toBe("live");
      ctrl.dispose();
    }
  });

  it("M817-01 (v0.8.19) [M817-02..M817-05, M817-08]: lobby replacement frees old stream, cancel-only preserves lobby without resurrecting, late getUserMedia is freed, and stale catch/cancel-reply never hurt active join", async () => {
    let seq = 0;
    const mkTrack = (kind: "audio" | "video", deviceId: string) => {
      const tr = {
        id: `m2-${kind}-${++seq}`,
        kind,
        readyState: "live",
        enabled: true,
        stop: vi.fn(() => { (tr as { readyState: string }).readyState = "ended"; }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId, width: 640, height: 360 }),
      } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
      return tr;
    };
    const mkStream = (id: string, tracks: MediaStreamTrack[]) =>
      ({
        id,
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
      }) as unknown as MediaStream;

    // --- M817-02: post-Cancel lobby preview succeeds FIRST with stream2 -> old stream1 is freed, stream2 stays live! ---
    const camOld2 = mkTrack("video", "cam-1");
    const micOld2 = mkTrack("audio", "mic-1");
    const streamOld2 = mkStream("m2-old", [camOld2, micOld2]);
    const camNew2 = mkTrack("video", "cam-1");
    const micNew2 = mkTrack("audio", "mic-1");
    const streamNew2 = mkStream("m2-new", [camNew2, micNew2]);
    let calls2 = 0;
    const ctrl2 = new CallMediaController({}, {
      openStream: async () => (++calls2 === 1 ? streamOld2 : streamNew2),
    });
    const j2 = await ctrl2.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(j2.acquiredInJoin).toBe(true);
    ctrl2.cancelPendingJoin();
    const lobby2 = await ctrl2.requestLobbyPreview({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(lobby2).toBe(streamNew2);
    expect(camOld2.readyState).toBe("ended");
    expect(micOld2.readyState).toBe("ended");
    ctrl2.failJoin(j2.epoch, j2.acquiredInJoin, j2.stream);
    expect(ctrl2.stream).toBe(streamNew2);
    expect(camNew2.readyState).toBe("live");
    expect(micNew2.readyState).toBe("live");
    ctrl2.dispose();

    // --- M817-03: Cancel ONLY without re-join -> old completion does NOT resurrect call and preserves lobby stream ---
    const cam3 = mkTrack("video", "cam-1");
    const mic3 = mkTrack("audio", "mic-1");
    const stream3 = mkStream("m3-lobby", [cam3, mic3]);
    const ctrl3 = new CallMediaController({}, { openStream: async () => stream3 });
    const j3 = await ctrl3.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(ctrl3.cancelPendingJoin()).toBe(j3.epoch);
    ctrl3.failJoin(j3.epoch, j3.acquiredInJoin, j3.stream);
    expect(ctrl3.completeJoin(j3.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() })).toBe(false);
    expect(ctrl3.currentPhase).toBe("lobby");
    expect(ctrl3.stream).toBe(stream3);
    expect(ctrl3.currentStreamOwner).toEqual({ kind: "lobby" });
    expect(cam3.readyState).toBe("live");
    expect(mic3.readyState).toBe("live");
    ctrl3.dispose();

    // --- M817-04: Old getUserMedia resolves AFTER Cancel + re-join -> unadopted old stream is stopped, new stream stays live ---
    const camLate4 = mkTrack("video", "cam-1");
    const micLate4 = mkTrack("audio", "mic-1");
    const streamLate4 = mkStream("m4-late", [camLate4, micLate4]);
    const camCur4 = mkTrack("video", "cam-1");
    const micCur4 = mkTrack("audio", "mic-1");
    const streamCur4 = mkStream("m4-cur", [camCur4, micCur4]);
    const lateOpenGate: { resolve: ((st: MediaStream) => void) | null } = { resolve: null };
    const lateOpenStartedGate: { resolve: (() => void) | null } = { resolve: null };
    const lateOpenStarted = new Promise<void>((r) => { lateOpenStartedGate.resolve = r; });
    let calls4 = 0;
    const ctrl4 = new CallMediaController({}, {
      openStream: () => {
        calls4 += 1;
        if (calls4 === 1) {
          return new Promise<MediaStream>((resolve) => {
            lateOpenGate.resolve = resolve;
            lateOpenStartedGate.resolve?.();
          });
        }
        return Promise.resolve(streamCur4);
      },
    });
    const oldJoin4 = ctrl4.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    await lateOpenStarted;
    ctrl4.cancelPendingJoin();
    const newJoin4 = await ctrl4.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(ctrl4.stream).toBe(streamCur4);
    lateOpenGate.resolve?.(streamLate4);
    const oldRes4 = await oldJoin4;
    expect(oldRes4.stream).toBeNull();
    expect(camLate4.readyState).toBe("ended");
    expect(micLate4.readyState).toBe("ended");
    expect(ctrl4.stream).toBe(streamCur4);
    expect(camCur4.readyState).toBe("live");
    expect(micCur4.readyState).toBe("live");
    expect(ctrl4.completeJoin(newJoin4.epoch, { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() })).toBe(true);
    ctrl4.dispose();

    // --- M817-05 & M817-08: Stale setup catch AND delayed cancelJoin reply never touch active new join ---
    const cam5 = mkTrack("video", "cam-1");
    const mic5 = mkTrack("audio", "mic-1");
    const stream5 = mkStream("m5-live", [cam5, mic5]);
    const ctrl5 = new CallMediaController({}, { openStream: async () => stream5 });
    const ftRef5: { current: FileTransferController | null } = { current: null };
    let errorMsg = "";
    const jOld5 = await ctrl5.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    const ftOld5 = installOwnedFileTransferController(ftRef5, new FileTransferController(() => {}));
    const delayedCancelReply: { resolve: (() => void) | null } = { resolve: null };
    const cancelTask5 = (async () => {
      ctrl5.cancelPendingJoin();
      disposeOwnedFileTransferController(ftRef5, ftRef5.current);
      await new Promise<void>((r) => { delayedCancelReply.resolve = r; });
    })();
    const jNew5 = await ctrl5.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    const ftNew5 = installOwnedFileTransferController(ftRef5, new FileTransferController(() => {}));
    ctrl5.failJoin(jOld5.epoch, jOld5.acquiredInJoin, jOld5.stream);
    disposeOwnedFileTransferController(ftRef5, ftOld5);
    if (ctrl5.currentEpoch === jOld5.epoch) {
      errorMsg = "STALE_ERROR";
    }
    delayedCancelReply.resolve?.();
    await cancelTask5;
    expect(errorMsg).toBe("");
    expect(ctrl5.currentPhase).toBe("joining");
    expect(ctrl5.currentEpoch).toBe(jNew5.epoch);
    expect(ctrl5.stream).toBe(stream5);
    expect(cam5.readyState).toBe("live");
    expect(ftRef5.current).toBe(ftNew5);
    expect(ftNew5.isDisposed).toBe(false);
    ctrl5.dispose();
    ftNew5.dispose();
  });

  it("M817-01 (v0.8.19) [M817-06, M817-07, M817-09, M817-10]: current join failure releases/returns cleanly, repeated failJoin is idempotent, device switch frees old device, and leaveCall/dispose clean up without resurrection", async () => {
    let seq = 0;
    const mkTrack = (kind: "audio" | "video", deviceId: string) => {
      const tr = {
        id: `m6-${kind}-${++seq}`,
        kind,
        readyState: "live",
        enabled: true,
        stop: vi.fn(() => { (tr as { readyState: string }).readyState = "ended"; }),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId, width: 640, height: 360 }),
      } as unknown as MediaStreamTrack & { stop: ReturnType<typeof vi.fn> };
      return tr;
    };
    const mkStream = (id: string, tracks: MediaStreamTrack[]) =>
      ({
        id,
        getTracks: () => [...tracks],
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
      }) as unknown as MediaStream;

    // --- M817-06 (fresh fail -> releases stream & activeStream=null; reused fail -> hands live stream back to lobby) ---
    const cam6a = mkTrack("video", "cam-1");
    const mic6a = mkTrack("audio", "mic-1");
    const st6a = mkStream("m6-fresh", [cam6a, mic6a]);
    const ctrl6a = new CallMediaController({}, { openStream: async () => st6a });
    const j6a = await ctrl6a.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(j6a.acquiredInJoin).toBe(true);
    ctrl6a.failJoin(j6a.epoch, j6a.acquiredInJoin, j6a.stream);
    expect(ctrl6a.currentPhase).toBe("lobby");
    expect(ctrl6a.stream).toBeNull();
    expect(ctrl6a.currentStreamOwner).toBeNull();
    expect(cam6a.readyState).toBe("ended");
    expect(mic6a.readyState).toBe("ended");
    // M817-07: repeated failJoin is strictly idempotent
    ctrl6a.failJoin(j6a.epoch, j6a.acquiredInJoin, j6a.stream);
    expect(ctrl6a.currentPhase).toBe("lobby");
    expect(ctrl6a.stream).toBeNull();
    ctrl6a.dispose();

    const cam6b = mkTrack("video", "cam-1");
    const mic6b = mkTrack("audio", "mic-1");
    const st6b = mkStream("m6-reused", [cam6b, mic6b]);
    const ctrl6b = new CallMediaController({}, { openStream: async () => st6b });
    await ctrl6b.requestLobbyPreview({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    const j6b = await ctrl6b.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    expect(j6b.acquiredInJoin).toBe(false);
    ctrl6b.failJoin(j6b.epoch, j6b.acquiredInJoin, j6b.stream);
    expect(ctrl6b.currentPhase).toBe("lobby");
    expect(ctrl6b.stream).toBe(st6b);
    expect(ctrl6b.currentStreamOwner).toEqual({ kind: "lobby" });
    expect(cam6b.readyState).toBe("live");
    expect(mic6b.readyState).toBe("live");
    ctrl6b.dispose();

    // --- M817-09: device change between cancelled old join (cam-1) and new join (cam-2) ---
    const camDev1 = mkTrack("video", "cam-1");
    const micDev1 = mkTrack("audio", "mic-1");
    const stDev1 = mkStream("dev-1", [camDev1, micDev1]);
    const camDev2 = mkTrack("video", "cam-2");
    const micDev2 = mkTrack("audio", "mic-2");
    const stDev2 = mkStream("dev-2", [camDev2, micDev2]);
    const ctrl9 = new CallMediaController({}, {
      openStream: async (sel) => (sel.cameraId === "cam-2" ? stDev2 : stDev1),
    });
    const jDev1 = await ctrl9.beginJoin({ cameraId: "cam-1", microphoneId: "mic-1", audioMuted: false, videoMuted: false });
    ctrl9.cancelPendingJoin();
    const jDev2 = await ctrl9.beginJoin({ cameraId: "cam-2", microphoneId: "mic-2", audioMuted: false, videoMuted: false });
    expect(camDev1.readyState).toBe("ended");
    expect(micDev1.readyState).toBe("ended");
    ctrl9.failJoin(jDev1.epoch, jDev1.acquiredInJoin, jDev1.stream);
    expect(ctrl9.stream).toBe(stDev2);
    expect(camDev2.readyState).toBe("live");
    expect(micDev2.readyState).toBe("live");

    // --- M817-10: leaveCall + dispose cleans all resources & prevents late resurrection ---
    const client9 = { replaceLocalStreamTracks: vi.fn(async () => {}), updateLocalMediaState: vi.fn() };
    expect(ctrl9.completeJoin(jDev2.epoch, client9)).toBe(true);
    ctrl9.leaveCall();
    expect(ctrl9.currentPhase).toBe("lobby");
    expect(ctrl9.stream).toBeNull();
    expect(ctrl9.currentStreamOwner).toBeNull();
    expect(camDev2.readyState).toBe("ended");
    expect(micDev2.readyState).toBe("ended");
    expect(ctrl9.completeJoin(jDev2.epoch, client9)).toBe(false);
    ctrl9.dispose();
    expect(ctrl9.stream).toBeNull();
    expect(ctrl9.currentStreamOwner).toBeNull();
  });
});
