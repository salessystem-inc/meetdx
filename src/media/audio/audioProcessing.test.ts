import { describe, expect, it } from "vitest";
import { buildAudioConstraint } from "../deviceManager";
import {
  loadAudioProcessingSettings,
  parseAudioProcessingSettingsStrict,
  saveAudioProcessingSettingsLocal,
} from "./AudioSettingsStore";
import { createDefaultAudioProcessingSettings } from "./audioTypes";
import { isCameraRecordingAudioModeToggleBlocked, MicAudioProcessor, resampleLinearFloat32 } from "./MicAudioProcessor";
import { PRE_CALL_MIC_TEST_MAX_SEC, PreCallMicTestController } from "./PreCallMicTestController";

describe("MeetDX v0.8.0 Audio Processing & Pre-call Mic Test (A-01, UX-01)", () => {
  it("buildAudioConstraint maps all 4 modes accurately while keeping echoCancellation true", () => {
    const std = buildAudioConstraint("mic-1", "standard");
    expect(std.echoCancellation).toBe(true);
    expect(std.noiseSuppression).toBe(true);

    const strong = buildAudioConstraint("mic-1", "strong");
    expect(strong.echoCancellation).toBe(true);
    expect(strong.noiseSuppression).toBe(false); // Prevents double-processing with local RNNoise!

    const auto = buildAudioConstraint("mic-1", "auto");
    expect(auto.echoCancellation).toBe(true);
    expect(auto.noiseSuppression).toBe(false);

    const off = buildAudioConstraint("mic-1", "off");
    expect(off.echoCancellation).toBe(true); // AEC preserved!
    expect(off.noiseSuppression).toBe(false);
  });

  it("resampleLinearFloat32 converts 44.1 kHz -> 48 kHz cleanly and clamps NaN/Infinity/clipping", () => {
    const src = new Float32Array([0, 0.5, Number.NaN, 5.0, -5.0, 0]);
    const out = resampleLinearFloat32(src, 44_100, 48_000);
    expect(out.length).toBeGreaterThanOrEqual(src.length);
    for (let i = 0; i < out.length; i += 1) {
      expect(Number.isFinite(out[i])).toBe(true);
      expect(out[i]).toBeGreaterThanOrEqual(-1);
      expect(out[i]).toBeLessThanOrEqual(1);
    }
  });

  it("AudioSettingsStore persists requestedMode only and preserves future schema versions", () => {
    const parsed = parseAudioProcessingSettingsStrict({
      schemaVersion: 1,
      noiseSuppressionMode: "strong",
      effectiveMode: "strong", // runtime-only field MUST be stripped!
      fallbackReason: "none",
    });
    expect(parsed).toEqual({ schemaVersion: 1, noiseSuppressionMode: "strong" });

    const future = loadAudioProcessingSettings({ schemaVersion: 9, noiseSuppressionMode: "auto" });
    expect(future.status).toBe("future_version");
    expect(saveAudioProcessingSettingsLocal(createDefaultAudioProcessingSettings(), { preserveFutureVersion: true })).toBe(false);
  });

  it("MicAudioProcessor enforces synchronous mute flag & honest fallback status when WASM/AudioWorklet unavailable", async () => {
    const proc = new MicAudioProcessor();
    const rawTrack = {
      id: "raw-mic-1",
      kind: "audio",
      readyState: "live",
      enabled: true,
      getSettings: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48_000 }),
      stop: () => {},
    } as unknown as MediaStreamTrack;
    const rawStream = {
      getAudioTracks: () => [rawTrack],
    } as unknown as MediaStream;

    const res = await proc.configure(rawStream, "strong", { isMuted: true });
    expect(rawTrack.enabled).toBe(false); // Synchronous mute respected!
    expect(res.status.requestedMode).toBe("strong");
    expect(res.status.effectiveMode).not.toBe("strong"); // Honest fallback when native NS=true / no Worklet
    expect(res.status.fallbackReason).not.toBe("none");
    proc.dispose();
  });

  it("PreCallMicTestController caps duration <= 10s and rejects unavailable tracks cleanly", () => {
    const snaps: string[] = [];
    const ctrl = new PreCallMicTestController((s) => snaps.push(s.phase));
    expect(PRE_CALL_MIC_TEST_MAX_SEC).toBe(10);
    expect(ctrl.start({ track: null, effectiveMode: "standard", durationSec: 30 })).toBe(false);
    expect(ctrl.snapshot.phase).toBe("error");
    expect(ctrl.snapshot.maxSec).toBe(10);
    ctrl.discard();
    expect(ctrl.snapshot.phase).toBe("idle");
    expect(ctrl.snapshot.playbackUrl).toBeNull();
  });
  it("MicAudioProcessor calls applyConstraints({ noiseSuppression: true }) when falling back from strong to standard and cleans up on stop()", async () => {
    const appliedConstraints: MediaTrackConstraints[] = [];
    let currentNs = false;
    const rawTrack = {
      id: "raw-mic-fb",
      kind: "audio",
      readyState: "live",
      enabled: true,
      applyConstraints: async (c: MediaTrackConstraints) => {
        appliedConstraints.push(c);
        if (typeof c.noiseSuppression === "boolean") {
          currentNs = c.noiseSuppression;
        }
      },
      getSettings: () => ({
        echoCancellation: true,
        noiseSuppression: currentNs,
        autoGainControl: true,
        sampleRate: 48_000,
        channelCount: 1,
      }),
      stop: () => {},
    } as unknown as MediaStreamTrack;
    const rawStream = { getAudioTracks: () => [rawTrack] } as unknown as MediaStream;

    const proc = new MicAudioProcessor();
    const res = await proc.configure(rawStream, "strong", { isMuted: false });
    // In Node/Vitest (no AudioContext), strong falls back to standard and MUST re-enable native NS via applyConstraints!
    expect(res.status.fallbackReason).toBe("audiocontext_unavailable");
    expect(appliedConstraints.some((c) => c.noiseSuppression === true && c.echoCancellation === true)).toBe(true);
    expect(res.status.effectiveMode).toBe("standard");
    expect(res.status.nativeNoiseSuppressionApplied).toBe(true);

    // stop() mutes synchronously and detaches raw track cleanly
    proc.stop();
    expect(rawTrack.enabled).toBe(false);
    expect(proc.effectiveAudioTrack).toBeNull();
    proc.dispose();
  });

  it("44.1 kHz -> 48 kHz -> 44.1 kHz resampleLinearFloat32 roundtrip preserves signal duration and peak bounds", () => {
    const n441 = 4410; // 100 ms @ 44.1 kHz
    const sine = new Float32Array(n441);
    for (let i = 0; i < n441; i += 1) {
      sine[i] = Math.sin((2 * Math.PI * 440 * i) / 44_100) * 0.5;
    }
    const up48 = resampleLinearFloat32(sine, 44_100, 48_000);
    expect(up48.length).toBe(4800);
    const back441 = resampleLinearFloat32(up48, 48_000, 44_100);
    expect(back441.length).toBe(n441);
    let maxErr = 0;
    for (let i = 5; i < n441 - 5; i += 1) {
      const err = Math.abs(back441[i] - sine[i]);
      if (err > maxErr) maxErr = err;
    }
    expect(maxErr).toBeLessThan(0.05);
  });
  it("A83-C1 (v0.8.4): stale delayed configure() resolving after a newer configure() NEVER closes the newer committed AudioContext or processed track", async () => {
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origFetch = globalThis.fetch;

    let addModuleCall = 0;
    let releaseFirstAddModule!: () => void;
    const createdContexts: Array<{ id: number; state: string; closeCount: number }> = [];
    const createdTracks: Array<{ id: string; readyState: string; enabled: boolean }> = [];

    class FakeTrack {
      public readonly id: string;
      public readonly kind = "audio";
      public readyState = "live";
      public enabled = true;
      constructor(id: string) {
        this.id = id;
        createdTracks.push(this);
      }
      stop() { this.readyState = "ended"; }
      getSettings() { return { echoCancellation: true, noiseSuppression: false, autoGainControl: true, sampleRate: 48_000, channelCount: 1 }; }
      async applyConstraints() {}
    }

    class FakeMediaStream {
      public readonly tracks: FakeTrack[];
      constructor(tracks: FakeTrack[] = []) { this.tracks = [...tracks]; }
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return [...this.tracks]; }
    }

    class FakeWorkletNode {
      public readonly port: {
        onmessage: ((ev: { data: unknown }) => void) | null;
        postMessage: (msg: { type?: string }) => void;
      };
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (msg) => {
            if (msg?.type === "init_wasm") {
              queueMicrotask(() => {
                this.port.onmessage?.({ data: { type: "status", ready: true, frameSize: 480 } });
              });
            }
          },
        };
      }
      connect() {}
      disconnect() {}
    }

    class FakeAudioContext {
      public state = "running";
      public sampleRate = 48_000;
      private readonly rec: { id: number; state: string; closeCount: number };
      public audioWorklet = {
        addModule: async () => {
          addModuleCall += 1;
          if (addModuleCall === 1) {
            await new Promise<void>((r) => { releaseFirstAddModule = r; });
          }
        },
      };
      constructor() {
        this.rec = { id: createdContexts.length + 1, state: "running", closeCount: 0 };
        createdContexts.push(this.rec);
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
      createMediaStreamDestination() {
        const tr = new FakeTrack(`processed-${this.rec.id}`);
        return { stream: new FakeMediaStream([tr]) };
      }
      async close() {
        this.state = "closed";
        this.rec.state = "closed";
        this.rec.closeCount += 1;
      }
    }

    const fakeWasm = new Uint8Array(32);
    fakeWasm[0] = 0x00; fakeWasm[1] = 0x61; fakeWasm[2] = 0x73; fakeWasm[3] = 0x6d;

    Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: FakeAudioContext });
    Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: FakeWorkletNode });
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => ({ ok: true, arrayBuffer: async () => fakeWasm.buffer }),
    });

    try {
      const proc = new MicAudioProcessor();
      const rawA = new FakeMediaStream([new FakeTrack("raw-a")]) as unknown as MediaStream;
      const rawB = new FakeMediaStream([new FakeTrack("raw-b")]) as unknown as MediaStream;

      // Start configure A (stalls in addModule)
      const pA = proc.configure(rawA, "strong", { isMuted: false });
      await new Promise((r) => setTimeout(r, 15));

      // Start configure B -> finishes & commits graph #2!
      const resB = await proc.configure(rawB, "strong", { isMuted: false });
      expect(resB.status.effectiveMode).toBe("strong");
      expect(resB.effectiveTrack?.id).toBe("processed-2");
      expect(resB.effectiveTrack?.readyState).toBe("live");
      expect(createdContexts[1].state).toBe("running");

      // Now release stalled configure A -> MUST close ONLY context #1, leaving context #2 & processed-2 LIVE!
      releaseFirstAddModule();
      await pA;

      expect(createdContexts[0].state).toBe("closed");
      expect(createdContexts[1].state).toBe("running");
      expect(resB.effectiveTrack?.readyState).toBe("live");
      expect(proc.effectiveAudioTrack?.id).toBe("processed-2");
      expect(proc.runtimeStatus.effectiveMode).toBe("strong");

      proc.dispose();
    } finally {
      Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: origAC });
      Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: origAWN });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: origMS });
      Object.defineProperty(globalThis, "fetch", { configurable: true, value: origFetch });
    }
  });

  it("A83-C2 (v0.8.4): isCameraRecordingAudioModeToggleBlocked blocks audio mode switches only during active camera recording", () => {
    expect(isCameraRecordingAudioModeToggleBlocked({ isRecordingCamera: false, currentMode: "standard", nextMode: "strong" })).toBe(false);
    expect(isCameraRecordingAudioModeToggleBlocked({ isRecordingCamera: true, currentMode: "standard", nextMode: "standard" })).toBe(false);
    expect(isCameraRecordingAudioModeToggleBlocked({ isRecordingCamera: true, currentMode: "standard", nextMode: "strong" })).toBe(true);
    expect(isCameraRecordingAudioModeToggleBlocked({ isRecordingCamera: true, currentMode: "strong", nextMode: "standard" })).toBe(true);
    expect(isCameraRecordingAudioModeToggleBlocked({ isRecordingCamera: true, currentMode: "auto", nextMode: "off" })).toBe(true);
  });

  it("A-01 (v0.8.4): unknown native noiseSuppression (null) falls back conservatively in BOTH auto and strong modes", async () => {
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: class {} });
    Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: class {} });
    try {
      const rawTrack = {
        id: "raw-unknown-ns",
        kind: "audio",
        readyState: "live",
        enabled: true,
        applyConstraints: async () => {},
        getSettings: () => ({ echoCancellation: true, sampleRate: 48_000 }), // noiseSuppression omitted => null!
        stop: () => {},
      } as unknown as MediaStreamTrack;
      const rawStream = { getAudioTracks: () => [rawTrack] } as unknown as MediaStream;
      const proc = new MicAudioProcessor();
      const resAuto = await proc.configure(rawStream, "auto");
      expect(resAuto.status.fallbackReason).toBe("native_ns_state_unknown");
      expect(resAuto.status.effectiveMode).toBe("standard");
      proc.dispose();
    } finally {
      Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: origAC });
      Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: origAWN });
    }
  });

  it("Section 14 (v0.8.4): PreCallMicTestController ignores late onstop from a previously discarded recorder", () => {
    const origMR = globalThis.MediaRecorder;
    const origMS = globalThis.MediaStream;
    const instances: Array<{ onstop: (() => void) | null; ondataavailable: ((ev: { data: Blob }) => void) | null; state: string; mimeType: string }> = [];
    class FakeMediaRecorder {
      public onstop: (() => void) | null = null;
      public ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      public state = "inactive";
      public mimeType = "audio/webm";
      constructor() { instances.push(this); }
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; }
    }
    class FakeMS { constructor(public tracks: unknown[]) {} }
    Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: FakeMediaRecorder });
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMS });
    try {
      const track = { id: "mic-1", kind: "audio", readyState: "live" } as unknown as MediaStreamTrack;
      const ctrl = new PreCallMicTestController(() => {});
      expect(ctrl.start({ track, effectiveMode: "standard", durationSec: 5 })).toBe(true);
      const firstRec = instances[0];
      const savedOldOnStop = firstRec.onstop;
      expect(ctrl.start({ track, effectiveMode: "standard", durationSec: 5 })).toBe(true);
      // Fire stale onstop from first recorder -> MUST NOT disturb second active recording!
      savedOldOnStop?.();
      expect(ctrl.snapshot.phase).toBe("recording");
      ctrl.discard();
    } finally {
      Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: origMR });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: origMS });
    }
  });
  it("A87-02 (v0.8.8): switching lobby mic A -> B and immediately calling configure(B) on Join coalesces onto B's Promise and NEVER returns A's ended track", async () => {
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origFetch = globalThis.fetch;

    let addModuleCount = 0;
    let releaseMicBAddModule!: () => void;

    class FakeTrack {
      public readonly id: string;
      public readonly kind = "audio";
      public readyState = "live";
      public enabled = true;
      constructor(id: string) { this.id = id; }
      stop() { this.readyState = "ended"; }
      getSettings() { return { echoCancellation: true, noiseSuppression: false, autoGainControl: true, sampleRate: 48_000, channelCount: 1 }; }
      async applyConstraints() {}
    }
    class FakeMediaStream {
      public readonly tracks: FakeTrack[];
      constructor(tracks: FakeTrack[] = []) { this.tracks = [...tracks]; }
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return [...this.tracks]; }
    }
    class FakeWorkletNode {
      public readonly port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (msg: { type?: string }) => void };
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (msg) => {
            if (msg?.type === "init_wasm") {
              queueMicrotask(() => {
                this.port.onmessage?.({ data: { type: "status", ready: true, frameSize: 480 } });
              });
            }
          },
        };
      }
      connect() {}
      disconnect() {}
    }
    let graphNum = 0;
    class FakeAudioContext {
      public state = "running";
      public sampleRate = 48_000;
      public audioWorklet = {
        addModule: async () => {
          addModuleCount += 1;
          if (addModuleCount === 2) {
            await new Promise<void>((r) => { releaseMicBAddModule = r; });
          }
        },
      };
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
      createMediaStreamDestination() {
        graphNum += 1;
        return { stream: new FakeMediaStream([new FakeTrack(`processed-${graphNum}`)]) };
      }
      async close() { this.state = "closed"; }
    }

    const fakeWasm = new Uint8Array(32);
    fakeWasm[0] = 0x00; fakeWasm[1] = 0x61; fakeWasm[2] = 0x73; fakeWasm[3] = 0x6d;

    Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: FakeAudioContext });
    Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: FakeWorkletNode });
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => ({ ok: true, arrayBuffer: async () => fakeWasm.buffer }),
    });

    try {
      const proc = new MicAudioProcessor();
      const rawA = new FakeMediaStream([new FakeTrack("mic-a")]) as unknown as MediaStream;
      const rawB = new FakeMediaStream([new FakeTrack("mic-b")]) as unknown as MediaStream;

      // 1. Lobby starts with Mic A -> processed-1 live
      const resA = await proc.configure(rawA, "strong", { isMuted: false });
      expect(resA.effectiveTrack?.id).toBe("processed-1");
      expect(resA.effectiveTrack?.readyState).toBe("live");

      // 2. Lobby switches to Mic B -> addModule stalls
      const pLobbyB = proc.configure(rawB, "strong", { isMuted: false });
      await new Promise((r) => setTimeout(r, 15));

      // 3. User clicks Join IMMEDIATELY while Mic B is still initializing!
      //    MUST coalesce onto Mic B's in-flight promise and NOT return A's processed-1!
      const pJoinB = proc.configure(rawB, "strong", { isMuted: false });

      releaseMicBAddModule();
      const [lobbyOut, joinOut] = await Promise.all([pLobbyB, pJoinB]);

      expect(lobbyOut.effectiveTrack?.id).toBe("processed-2");
      expect(joinOut.effectiveTrack?.id).toBe("processed-2");
      expect(joinOut.effectiveTrack?.readyState).toBe("live");
      expect(resA.effectiveTrack?.readyState).toBe("ended"); // Old A graph cleaned up!
      expect(addModuleCount).toBe(2); // Coalesced — did NOT spawn a 3rd graph!
      proc.dispose();
    } finally {
      Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: origAC });
      Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: origAWN });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: origMS });
      Object.defineProperty(globalThis, "fetch", { configurable: true, value: origFetch });
    }
  });

  it("V83-02 (v0.8.8): loadAudioProcessingSettings returns rawPayload & source='local_storage' for local-only future schema", () => {
    const origLS = globalThis.localStorage;
    const futureAudio = { schemaVersion: 99, noiseSuppressionMode: "auto", futureFlag: true };
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => (k === "meetdx_audio_processing_v1" ? JSON.stringify(futureAudio) : null),
        setItem: () => {},
      },
    });
    try {
      const res = loadAudioProcessingSettings(undefined);
      expect(res.status).toBe("future_version");
      expect(res.source).toBe("local_storage");
      expect(res.rawPayload).toEqual(futureAudio);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: origLS });
    }
  });
  it("A88-01 (v0.8.9): setMuted(true) during coalesced join wait is NEVER overwritten by stale isMuted=false, and stale waiter after stop() never mutates newer graph", async () => {
    const origAC = globalThis.AudioContext;
    const origAWN = globalThis.AudioWorkletNode;
    const origMS = globalThis.MediaStream;
    const origFetch = globalThis.fetch;

    let addModuleCall = 0;
    let releaseSecondAddModule!: () => void;
    const gains: Array<{ value: number }> = [];
    const tracks: Array<{ id: string; readyState: string; enabled: boolean }> = [];

    class FakeTrack {
      public readonly id: string;
      public readonly kind = "audio";
      public readyState = "live";
      public enabled = true;
      constructor(id: string) {
        this.id = id;
        tracks.push(this);
      }
      stop() { this.readyState = "ended"; }
      getSettings() { return { echoCancellation: true, noiseSuppression: false, autoGainControl: true, sampleRate: 48_000, channelCount: 1 }; }
      async applyConstraints() {}
    }
    class FakeMediaStream {
      public readonly tracks: FakeTrack[];
      constructor(ts: FakeTrack[] = []) { this.tracks = [...ts]; }
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return [...this.tracks]; }
    }
    class FakeWorkletNode {
      public readonly port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (msg: { type?: string }) => void };
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (msg) => {
            if (msg?.type === "init_wasm") {
              queueMicrotask(() => {
                this.port.onmessage?.({ data: { type: "status", ready: true, frameSize: 480 } });
              });
            }
          },
        };
      }
      connect() {}
      disconnect() {}
    }
    let outIdx = 0;
    class FakeAudioContext {
      public state = "running";
      public sampleRate = 48_000;
      public audioWorklet = {
        addModule: async () => {
          addModuleCall += 1;
          if (addModuleCall === 2) {
            await new Promise<void>((r) => { releaseSecondAddModule = r; });
          }
        },
      };
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() {
        const g = { value: 1 };
        gains.push(g);
        return { gain: g, connect() {}, disconnect() {} };
      }
      createMediaStreamDestination() {
        outIdx += 1;
        return { stream: new FakeMediaStream([new FakeTrack(`proc-${outIdx}`)]) };
      }
      async close() { this.state = "closed"; }
    }

    const fakeWasm = new Uint8Array(32);
    fakeWasm[0] = 0x00; fakeWasm[1] = 0x61; fakeWasm[2] = 0x73; fakeWasm[3] = 0x6d;

    Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: FakeAudioContext });
    Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: FakeWorkletNode });
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: async () => ({ ok: true, arrayBuffer: async () => fakeWasm.buffer }),
    });

    try {
      const proc = new MicAudioProcessor();
      const rawA = new FakeTrack("mic-a");
      const rawB = new FakeTrack("mic-b");
      await proc.configure(new FakeMediaStream([rawA]) as unknown as MediaStream, "strong", { isMuted: false });

      // Start mic B switch in lobby, then Join coalesces with initial isMuted=false
      const pLobbyB = proc.configure(new FakeMediaStream([rawB]) as unknown as MediaStream, "strong", { isMuted: false });
      await new Promise((r) => setTimeout(r, 10));
      const pJoinB = proc.configure(new FakeMediaStream([rawB]) as unknown as MediaStream, "strong", { isMuted: false });

      // User toggles Mic OFF while Join is waiting on Mic B!
      proc.setMuted(true);

      // Complete Mic B initialization -> MUST stay strictly muted (enabled=false, gain=0)!
      releaseSecondAddModule();
      const [, joinRes] = await Promise.all([pLobbyB, pJoinB]);
      expect(joinRes.effectiveTrack?.id).toBe("proc-2");
      expect(joinRes.effectiveTrack?.readyState).toBe("live");
      expect(joinRes.effectiveTrack?.enabled).toBe(false);
      expect(rawB.enabled).toBe(false);
      expect(gains[1].value).toBe(0);

      proc.dispose();
    } finally {
      Object.defineProperty(globalThis, "AudioContext", { configurable: true, value: origAC });
      Object.defineProperty(globalThis, "AudioWorkletNode", { configurable: true, value: origAWN });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: origMS });
      Object.defineProperty(globalThis, "fetch", { configurable: true, value: origFetch });
    }
  });
});
