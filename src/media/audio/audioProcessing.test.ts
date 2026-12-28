import { describe, expect, it } from "vitest";
import { buildAudioConstraint } from "../deviceManager";
import {
  loadAudioProcessingSettings,
  parseAudioProcessingSettingsStrict,
  saveAudioProcessingSettingsLocal,
} from "./AudioSettingsStore";
import { createDefaultAudioProcessingSettings } from "./audioTypes";
import { MicAudioProcessor, resampleLinearFloat32 } from "./MicAudioProcessor";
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
});
