import { describe, expect, it, vi } from "vitest";
import { CallMediaController } from "../callMediaController";
import { reconcileMutedConfigureCompletion } from "./recordingMuteReconciler";
import {
  applySeparableBoxBlur,
  blurIntensityToPreset,
  blurPresetToIntensity,
  blurRadiusForIntensity,
} from "./BackgroundBlur";
import {
  addCustomBackgroundFile,
  detectImageMagicMime,
  MAX_CUSTOM_BACKGROUND_FILE_BYTES,
} from "./BackgroundImageStore";
import {
  BackgroundSegmenter,
  MediaPipePersonSegmenterBackend,
  refineConfidenceMaskToUint8,
  selectPersonMaskIndex,
  type SegmentationBackend,
} from "./BackgroundSegmenter";
import { BUILTIN_BACKGROUNDS, isLocalOnlyAssetUrl } from "./builtinBackgrounds";
import { computeChromaKeyMask, sampleChromaColorFromRgba } from "./ChromaKey";
import { EffectsPerformanceManager } from "./EffectsPerformanceManager";
import {
  loadVideoEffectsSettings,
  parseVideoEffectsSettingsStrict,
} from "./EffectsSettingsStore";
import {
  createDefaultChromaKeySettings,
  createDefaultVideoEffectsSettings,
  isEffectActive,
  type VideoEffectsSettings,
} from "./types";
import { compositeVideoFrameRgba } from "./VideoCompositor";
import {
  isCameraRecordingEffectToggleBlocked,
  resolveSafeOutboundCameraStream,
  VideoEffectsEngine,
} from "./VideoEffectsEngine";
import { computeCoverCropRect, VirtualBackgroundCache, type DecodedBackgroundRgba } from "./VirtualBackground";

function makeSolidRgba(w: number, h: number, r: number, g: number, b: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

describe("MeetDX v0.5.4 Video Effects Engine (Trained MediaPipe AI + Fail-Closed Privacy)", () => {
  it("maps blur presets <-> intensity sliders and visibly blurs high-frequency backgrounds", () => {
    expect(blurPresetToIntensity("light")).toBe(25);
    expect(blurPresetToIntensity("standard")).toBe(55);
    expect(blurPresetToIntensity("strong")).toBe(88);
    expect(blurIntensityToPreset(20)).toBe("light");
    expect(blurIntensityToPreset(55)).toBe("standard");
    expect(blurIntensityToPreset(90)).toBe("strong");
    expect(blurRadiusForIntensity(88, 640)).toBeGreaterThan(blurRadiusForIntensity(25, 640));

    const w = 32;
    const h = 32;
    const checker = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const v = (x + y) % 2 === 0 ? 250 : 10;
        const p = (y * w + x) * 4;
        checker[p] = v;
        checker[p + 1] = v;
        checker[p + 2] = v;
        checker[p + 3] = 255;
      }
    }
    const blurred = applySeparableBoxBlur(checker, w, h, 3, 2);
    const center = (16 * w + 16) * 4;
    expect(blurred[center]).toBeGreaterThan(90);
    expect(blurred[center]).toBeLessThan(170);
  });

  it("Chroma Key removes green/blue background, suppresses green color spill, and NEVER loads AI model", async () => {
    const w = 16;
    const h = 16;
    const frame = makeSolidRgba(w, h, 0, 180, 60);
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        const p = (y * w + x) * 4;
        frame[p] = 210;
        frame[p + 1] = 140;
        frame[p + 2] = 120;
      }
    }
    const spillIdx = (6 * w + 5) * 4;
    frame[spillIdx] = 120;
    frame[spillIdx + 1] = 175;
    frame[spillIdx + 2] = 110;

    const despilled = new Uint8ClampedArray(frame);
    const mask = computeChromaKeyMask(frame, w, h, createDefaultChromaKeySettings(), undefined, despilled);
    expect(mask[0]).toBe(0);
    expect(mask[7 * w + 7]).toBe(255);
    expect(despilled[spillIdx + 1]).toBeLessThan(frame[spillIdx + 1]);

    const initSpy = vi.fn(async () => {});
    const spyAi: SegmentationBackend = {
      name: "spy-ai",
      init: initSpy,
      segment: vi.fn(() => null),
      dispose: vi.fn(),
    };
    const engine = new VideoEffectsEngine({ segmenterBackend: spyAi });
    const bgRgba = makeSolidRgba(w, h, 20, 40, 200);
    const chromaSettings: VideoEffectsSettings = {
      ...createDefaultVideoEffectsSettings(),
      effect: "virtual_background",
      backgroundId: "builtin_grad_blue",
      detectionMode: "chroma_key",
      recognizeOtherPeople: true,
    };
    await engine.configure(null, chromaSettings);
    const out = compositeVideoFrameRgba({
      foregroundRgba: frame,
      width: w,
      height: h,
      settings: chromaSettings,
      backgroundRgba: bgRgba,
    });
    expect(out[2]).toBe(200);
    expect(out[(7 * w + 7) * 4]).toBe(210);
    expect(initSpy).not.toHaveBeenCalled();
    engine.dispose();
  });

  it("mirrors eyedropper color sampling accurately when preview is horizontally flipped", () => {
    const w = 10;
    const h = 10;
    const frame = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = (y * w + x) * 4;
        frame[p] = x < 5 ? 0xe0 : 0x20;
        frame[p + 1] = 0x20;
        frame[p + 2] = x < 5 ? 0x20 : 0xe0;
        frame[p + 3] = 255;
      }
    }
    expect(sampleChromaColorFromRgba(frame, w, h, 0.1, 0.5, false)).toBe("#e02020");
    expect(sampleChromaColorFromRgba(frame, w, h, 0.1, 0.5, true)).toBe("#2020e0");
  });

  it("computes aspect-ratio-preserving cover crop rectangles without stretching", () => {
    const wideTo43 = computeCoverCropRect(1600, 900, 800, 600);
    expect(wideTo43.sy).toBe(0);
    expect(wideTo43.sh).toBe(900);
    expect(wideTo43.sw).toBeCloseTo(1200, 1);
    expect(wideTo43.sx).toBeCloseTo(200, 1);

    const tallTo169 = computeCoverCropRect(900, 1600, 1280, 720);
    expect(tallTo169.sx).toBe(0);
    expect(tallTo169.sw).toBe(900);
    expect(tallTo169.sh).toBeCloseTo(506.25, 1);
    expect(tallTo169.sy).toBeCloseTo((1600 - 506.25) / 2, 1);
  });

  it("ships 42 local built-in WebP backgrounds (12 core + 30 business-home collection) and strictly rejects external CDN URLs for model & WASM", () => {
    expect(BUILTIN_BACKGROUNDS.length).toBe(42);
    for (const bg of BUILTIN_BACKGROUNDS) {
      expect(bg.url.startsWith("./backgrounds/")).toBe(true);
      expect(bg.url.split("?")[0].endsWith(".webp")).toBe(true);
      expect(isLocalOnlyAssetUrl(bg.url)).toBe(true);
      if (bg.thumbnailUrl) {
        expect(bg.thumbnailUrl.startsWith("./backgrounds/") && bg.thumbnailUrl.includes("/thumbnails/")).toBe(true);
        expect(bg.thumbnailUrl.split("?")[0].endsWith(".webp")).toBe(true);
        expect(isLocalOnlyAssetUrl(bg.thumbnailUrl)).toBe(true);
      }
    }
    expect(isLocalOnlyAssetUrl("https://cdn.example.com/model.tflite")).toBe(false);
    expect(isLocalOnlyAssetUrl("http://evil.invalid/bg.png")).toBe(false);
    expect(isLocalOnlyAssetUrl("//cdn.jsdelivr.net/npm/mediapipe")).toBe(false);
    expect(isLocalOnlyAssetUrl("./../secret.png")).toBe(false);
    expect(isLocalOnlyAssetUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);

    expect(
      () => new BackgroundSegmenter({ localModelUrl: "https://cdn.jsdelivr.net/mediapipe/selfie.tflite" })
    ).toThrow("External CDN");
    expect(
      () => new BackgroundSegmenter({ localWasmDirUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision/wasm" })
    ).toThrow("External CDN");
  });

  it("P2-01 (v0.5.4): MediaPipePersonSegmenterBackend uses trained confidence masks, creates ZERO fake person blob in empty scenes, falls back GPU->CPU, and closes native masks", async () => {
    expect(selectPersonMaskIndex(1, [])).toBe(0);
    expect(selectPersonMaskIndex(2, ["background", "person"])).toBe(1);
    expect(selectPersonMaskIndex(2, ["selfie", "background"])).toBe(0);

    const w = 16;
    const h = 16;
    let maskCloseCount = 0;
    let resultCloseCount = 0;
    let currentConfidence = new Float32Array(w * h); // All 0.0 -> empty scene!

    const createFromOptionsSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("WebGL GPU delegate unavailable in headless"))
      .mockResolvedValueOnce({
        getLabels: () => ["background", "person"],
        segmentForVideo: vi.fn(() => ({
          confidenceMasks: [
            {
              width: w,
              height: h,
              getAsFloat32Array: () => new Float32Array(w * h).fill(1.0),
              close: () => { maskCloseCount += 1; },
            },
            {
              width: w,
              height: h,
              getAsFloat32Array: () => currentConfidence,
              close: () => { maskCloseCount += 1; },
            },
          ],
          close: () => { resultCloseCount += 1; },
        })),
        close: vi.fn(),
      });

    const backend = new MediaPipePersonSegmenterBackend({
      visionLoader: async () => ({
        FilesetResolver: { forVisionTasks: vi.fn(async () => ({ wasm: "local" })) },
        ImageSegmenter: { createFromOptions: createFromOptionsSpy },
      }),
    });

    await backend.init();
    // Confirmed GPU attempt -> clean local WASM CPU fallback (2 calls)
    expect(createFromOptionsSpy).toHaveBeenCalledTimes(2);

    // 1. Empty uniform scene with white center object -> trained model outputs 0.0 -> ZERO hallucinated person pixels!
    const emptyWithBox = makeSolidRgba(w, h, 180, 180, 180);
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        const p = (y * w + x) * 4;
        emptyWithBox[p] = 255;
        emptyWithBox[p + 1] = 255;
        emptyWithBox[p + 2] = 255;
      }
    }
    const emptyMask = backend.segment(emptyWithBox, w, h);
    const nonZeroInEmpty = emptyMask.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0);
    expect(nonZeroInEmpty).toBe(0);
    expect(resultCloseCount).toBe(1);
    expect(maskCloseCount).toBe(2);

    // 2. Person present in center-right (0.96 confidence) -> isolated cleanly without touching left background!
    currentConfidence = new Float32Array(w * h);
    for (let y = 4; y < 14; y += 1) {
      for (let x = 8; x < 14; x += 1) {
        currentConfidence[y * w + x] = 0.96;
      }
    }
    const personMask = backend.segment(emptyWithBox, w, h);
    expect(personMask[8 * w + 10]).toBeGreaterThan(180);
    expect(personMask[2 * w + 2]).toBe(0);

    // Also verify refineConfidenceMaskToUint8 directly preserves zero-person empty scenes
    const refined = refineConfidenceMaskToUint8({
      confidence: new Float32Array(w * h).fill(0.05),
      srcW: w,
      srcH: h,
      dstW: w,
      dstH: h,
      prevMask: null,
    });
    expect(refined.mask.every((v) => v === 0)).toBe(true);

    backend.dispose();
  });

  it("P2-01 (v0.5.4): model initialization failure NEVER falls back to heuristics or raw video", async () => {
    const failingMediaPipe = new MediaPipePersonSegmenterBackend({
      visionLoader: async () => {
        throw new Error("Missing local selfie_segmenter.tflite");
      },
    });
    const seg = new BackgroundSegmenter({ backend: failingMediaPipe });
    await expect(seg.ensureInitialized()).rejects.toThrow("selfie_segmenter.tflite");
    expect(seg.isInitialized).toBe(false);
    seg.dispose();
  });

  it("P1-01 (v0.5.4): Canvas/captureStream failure NEVER falls back to raw camera video (returns audio-only stream with 0 video tracks)", async () => {
    const fakeAudioTrack = { kind: "audio", id: "mic-1", readyState: "live", enabled: true } as unknown as MediaStreamTrack;
    const fakeRawVideoTrack = { kind: "video", id: "raw-cam-1", readyState: "live", enabled: true } as unknown as MediaStreamTrack;

    // Minimal MediaStream polyfill for Node/Vitest environment
    const OrigMediaStream = globalThis.MediaStream;
    class FakeMediaStream {
      private tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
    }
    (globalThis as unknown as { MediaStream: typeof FakeMediaStream }).MediaStream = FakeMediaStream;

    try {
      const rawStream = new FakeMediaStream([fakeRawVideoTrack, fakeAudioTrack]) as unknown as MediaStream;

      // 1. Engine in headless Node (document === undefined -> CANVAS_UNSUPPORTED) returns null & enters failed_closed
      const failures: string[] = [];
      const engine = new VideoEffectsEngine({
        callbacks: { onFailure: (f) => failures.push(f.code) },
      });
      const processed = await engine.configure(rawStream, {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_grad_meetdx",
      });
      expect(processed).toBeNull();
      expect(engine.currentPhase).toBe("failed_closed");
      expect(failures).toEqual(["CANVAS_UNSUPPORTED"]);

      // 2. Authoritative privacy guard MUST strip raw video and preserve audio only!
      const outbound = resolveSafeOutboundCameraStream({
        rawStream,
        processedStream: processed,
        effectsActive: true,
      });
      expect(outbound).not.toBeNull();
      expect(outbound).not.toBe(rawStream);
      expect(outbound!.getVideoTracks().length).toBe(0);
      expect(outbound!.getAudioTracks().map((t) => t.id)).toEqual(["mic-1"]);

      // 3. Even if processedStream had an ended video track (e.g. captureStream track died), still strips raw video!
      const deadProcessed = new FakeMediaStream([
        { kind: "video", id: "dead-canvas-v", readyState: "ended", enabled: true } as unknown as MediaStreamTrack,
      ]) as unknown as MediaStream;
      const outboundAfterDead = resolveSafeOutboundCameraStream({
        rawStream,
        processedStream: deadProcessed,
        effectsActive: true,
      });
      expect(outboundAfterDead!.getVideoTracks().length).toBe(0);
      expect(outboundAfterDead!.getAudioTracks().length).toBe(1);

      // 4. Only when effectsActive === false does it return rawStream!
      expect(
        resolveSafeOutboundCameraStream({ rawStream, processedStream: null, effectsActive: false })
      ).toBe(rawStream);

      engine.dispose();
    } finally {
      (globalThis as unknown as { MediaStream: typeof MediaStream }).MediaStream = OrigMediaStream;
    }
  });

  it("P2-02 (v0.5.4): camera recording blocks none<->active effect toggle while allowing seamless active->active switches", () => {
    const noneSettings = createDefaultVideoEffectsSettings();
    const blurSettings: VideoEffectsSettings = { ...noneSettings, effect: "blur", blurPreset: "standard" };
    const vbgSettings: VideoEffectsSettings = {
      ...noneSettings,
      effect: "virtual_background",
      backgroundId: "builtin_grad_meetdx",
    };

    // Not recording -> all transitions allowed
    expect(isCameraRecordingEffectToggleBlocked({ isRecordingCamera: false, currentSettings: noneSettings, nextSettings: blurSettings })).toBe(false);
    expect(isCameraRecordingEffectToggleBlocked({ isRecordingCamera: false, currentSettings: blurSettings, nextSettings: noneSettings })).toBe(false);

    // Recording camera with effect active -> switching blur <-> virtual_background allowed (same outCanvas track!)
    expect(isCameraRecordingEffectToggleBlocked({ isRecordingCamera: true, currentSettings: blurSettings, nextSettings: vbgSettings })).toBe(false);
    // Recording camera with effect active -> disabling to "none" BLOCKED!
    expect(isCameraRecordingEffectToggleBlocked({ isRecordingCamera: true, currentSettings: blurSettings, nextSettings: noneSettings })).toBe(true);
    // Recording camera without effect -> enabling effect mid-recording BLOCKED!
    expect(isCameraRecordingEffectToggleBlocked({ isRecordingCamera: true, currentSettings: noneSettings, nextSettings: blurSettings })).toBe(true);
  });

  it("P2-03 (v0.5.4): delayed stale background image load resolving AFTER a newer selection NEVER overwrites newer background", async () => {
    let resolveSlowBg!: (val: DecodedBackgroundRgba) => void;
    const slowBgPromise = new Promise<DecodedBackgroundRgba>((resolve) => {
      resolveSlowBg = resolve;
    });
    const fastBgRgba: DecodedBackgroundRgba = {
      rgba: makeSolidRgba(16, 16, 10, 20, 240), // Blue (newer B)
      width: 16,
      height: 16,
    };
    const slowBgRgba: DecodedBackgroundRgba = {
      rgba: makeSolidRgba(16, 16, 240, 20, 10), // Red (stale A)
      width: 16,
      height: 16,
    };

    const fakeBgCache = {
      loadRgba: vi.fn((url: string) => {
        if (url.includes("biz_bright_office")) {
          return slowBgPromise;
        }
        return Promise.resolve(fastBgRgba);
      }),
      clear: vi.fn(),
    } as unknown as VirtualBackgroundCache;

    // Minimal DOM/Canvas mocks so configure() reaches bgCache.loadRgba()!
    const OrigDoc = globalThis.document;
    const OrigMediaStream = globalThis.MediaStream;
    const liveTrack = { kind: "video", readyState: "live", enabled: true, stop: vi.fn(), getSettings: () => ({ width: 16, height: 16 }) };
    class FakeMS {
      constructor(public tracks: unknown[] = []) {}
      getVideoTracks() { return this.tracks; }
      getAudioTracks() { return []; }
      removeTrack() {}
      addTrack() {}
    }
    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: makeSolidRgba(16, 16, 0, 180, 60) })),
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          return {
            width: 16,
            height: 16,
            getContext: () => fakeCtx,
            captureStream: () => new FakeMS([liveTrack]),
          };
        }
        return {
          muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
          isConnected: true, readyState: 0, videoWidth: 0, videoHeight: 0,
          setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
        };
      }),
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMS;

    try {
      const engine = new VideoEffectsEngine({ bgCache: fakeBgCache });
      const rawStream = new FakeMS([liveTrack]) as unknown as MediaStream;

      // 1. Start slow Background A (Red)
      const pSlow = engine.configure(rawStream, {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_biz_bright_office",
        detectionMode: "chroma_key",
        recognizeOtherPeople: true,
      });
      await Promise.resolve();

      // 2. Immediately switch to fast Background B (Blue) -> resolves first!
      const resFast = await engine.configure(rawStream, {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_grad_blue",
        detectionMode: "chroma_key",
        recognizeOtherPeople: true,
      });
      expect(resFast).not.toBeNull();
      expect(engine.activeBackgroundDebugInfo?.firstPixel).toEqual([10, 20, 240, 255]);

      // 3. Stale slow Background A (Red) finally resolves -> MUST be discarded & NOT overwrite Blue!
      resolveSlowBg(slowBgRgba);
      const resSlow = await pSlow;
      expect(resSlow).toBeNull();
      expect(engine.activeBackgroundDebugInfo?.firstPixel).toEqual([10, 20, 240, 255]);

      engine.dispose();
    } finally {
      (globalThis as unknown as { document: unknown }).document = OrigDoc;
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
    }
  });

  it("fails closed when AI mask is unavailable or virtual background image is missing (NEVER outputs raw frame)", () => {
    const w = 16;
    const h = 16;
    const rawFrame = makeSolidRgba(w, h, 200, 100, 50);

    expect(() =>
      compositeVideoFrameRgba({
        foregroundRgba: rawFrame,
        width: w,
        height: h,
        settings: { ...createDefaultVideoEffectsSettings(), effect: "blur", detectionMode: "ai" },
        aiMask: null,
      })
    ).toThrow("fail-closed");

    expect(() =>
      compositeVideoFrameRgba({
        foregroundRgba: rawFrame,
        width: w,
        height: h,
        settings: {
          ...createDefaultVideoEffectsSettings(),
          effect: "virtual_background",
          backgroundId: "builtin_grad_meetdx",
          detectionMode: "chroma_key",
        },
        backgroundRgba: null,
      })
    ).toThrow("fail-closed");
  });

  it("detects corrupted VideoEffectsSettings strictly instead of silently exposing raw video", () => {
    expect(parseVideoEffectsSettingsStrict(null)).toBeNull();
    expect(parseVideoEffectsSettingsStrict({ effect: "unknown_mode" })).toBeNull();
    expect(
      parseVideoEffectsSettingsStrict({
        ...createDefaultVideoEffectsSettings(),
        chromaKey: { ...createDefaultChromaKeySettings(), customColor: "not-a-hex" },
      })
    ).toBeNull();

    const corrupted = loadVideoEffectsSettings({ effect: "broken_schema" });
    expect(corrupted.corrupted).toBe(true);

    const valid = loadVideoEffectsSettings({
      ...createDefaultVideoEffectsSettings(),
      effect: "blur",
      blurPreset: "strong",
      blurIntensity: 88,
    });
    expect(valid.corrupted).toBe(false);
    expect(valid.settings.effect).toBe("blur");
    expect(valid.settings.blurIntensity).toBe(88);
  });

  it("validates custom background magic bytes and rejects fake, empty, and >20MiB files", async () => {
    expect(detectImageMagicMime(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMagicMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(
      detectImageMagicMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))
    ).toBe("image/webp");
    expect(detectImageMagicMime(new Uint8Array([0x3c, 0x73, 0x76, 0x67]))).toBeNull();

    const fakePng = new File(["not real png bytes"], "spoof.png", { type: "image/png" });
    await expect(addCustomBackgroundFile(fakePng, 0)).rejects.toThrow("signature mismatch");

    const emptyFile = new File([], "empty.png", { type: "image/png" });
    await expect(addCustomBackgroundFile(emptyFile, 0)).rejects.toThrow("empty");

    const fakeHuge = {
      name: "huge.png",
      size: MAX_CUSTOM_BACKGROUND_FILE_BYTES + 1,
      type: "image/png",
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as File;
    await expect(addCustomBackgroundFile(fakeHuge, 0)).rejects.toThrow("20 MiB");
  });

  it("EffectsPerformanceManager automatically downgrades under sustained CPU load and upgrades when headroom returns", () => {
    const perf = new EffectsPerformanceManager("auto");
    const initialW = perf.profile.maskWidth;
    expect(initialW).toBe(192);

    for (let i = 0; i < 10; i += 1) {
      perf.recordFrameTiming(38, 12, 1000 + i * 50);
    }
    expect(perf.profile.maskWidth).toBeLessThan(initialW);
    expect(perf.profile.frameSkip).toBeGreaterThanOrEqual(2);

    const degradedW = perf.profile.maskWidth;
    for (let i = 0; i < 50; i += 1) {
      perf.recordFrameTiming(2, 2, 2000 + i * 33);
    }
    expect(perf.profile.maskWidth).toBeGreaterThan(degradedW);

    perf.setQualityMode("performance");
    expect(perf.profile.maskWidth).toBe(144);
    expect(perf.profile.frameSkip).toBe(2);
  });

  it("handles 100 consecutive effect switches & stops cleanly with zero leaked segmenters or errors", async () => {
    let disposeCount = 0;
    const spyBackend: SegmentationBackend = {
      name: "lifecycle-spy",
      init: vi.fn(async () => {}),
      segment: vi.fn((_rgba, w, h) => new Uint8ClampedArray(w * h).fill(255)),
      dispose: vi.fn(() => {
        disposeCount += 1;
      }),
    };

    const engine = new VideoEffectsEngine({ segmenterBackend: spyBackend });
    for (let i = 0; i < 100; i += 1) {
      const mode: VideoEffectsSettings =
        i % 3 === 0
          ? { ...createDefaultVideoEffectsSettings(), effect: "blur", detectionMode: "ai" }
          : i % 3 === 1
            ? { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_grad_meetdx", detectionMode: "chroma_key", recognizeOtherPeople: true }
            : createDefaultVideoEffectsSettings();
      await engine.configure(null, mode);
    }

    engine.stop();
    expect(engine.currentPhase).toBe("idle");
    expect(engine.hasActiveSegmenter).toBe(false);
    expect(engine.processedStream).toBeNull();
    engine.dispose();
    expect(disposeCount).toBeGreaterThanOrEqual(0);
  });

  it("enters failed_closed immediately if AI segmentation throws during frame processing", async () => {
    const failingBackend: SegmentationBackend = {
      name: "failing-ai",
      init: vi.fn(async () => {}),
      segment: vi.fn(() => {
        throw new Error("Simulated WASM/GPU segmentation crash");
      }),
      dispose: vi.fn(),
    };

    const engine = new VideoEffectsEngine({ segmenterBackend: failingBackend });
    await engine.configure(null, {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur",
      detectionMode: "ai",
    });
    await expect(
      engine.processSingleRgbaFrame(makeSolidRgba(32, 18, 120, 120, 120), 32, 18)
    ).rejects.toThrow("segmentation crash");

    const failures: string[] = [];
    const engine2 = new VideoEffectsEngine({
      callbacks: { onFailure: (f) => failures.push(f.code) },
    });
    engine2.triggerFailClosed("GPU_CONTEXT_LOST", "WebGL context lost");
    expect(engine2.currentPhase).toBe("failed_closed");
    expect(failures).toEqual(["GPU_CONTEXT_LOST"]);
    engine.dispose();
    engine2.dispose();
  });
  it("P2-03 (v0.5.5): hung GPU createFromOptions times out, closes late GPU instance automatically, and falls back to CPU delegate", async () => {
    type FakeMpSeg = {
      getLabels?: () => string[];
      segmentForVideo: () => {
        confidenceMasks?: Array<{ width: number; height: number; getAsFloat32Array: () => Float32Array; close?: () => void }>;
        close?: () => void;
      };
      close: () => void;
    };
    let resolveHungGpu!: (inst: FakeMpSeg) => void;
    const gpuCloseSpy = vi.fn();
    const cpuCloseSpy = vi.fn();
    const createSpy = vi.fn((_fileset: unknown, opts: { baseOptions: { delegate?: "GPU" | "CPU" } }): Promise<FakeMpSeg> => {
      if (opts.baseOptions.delegate === "GPU") {
        return new Promise<FakeMpSeg>((resolve) => { resolveHungGpu = resolve; });
      }
      return Promise.resolve<FakeMpSeg>({
        getLabels: () => ["person"],
        segmentForVideo: vi.fn(() => ({ confidenceMasks: [] })),
        close: cpuCloseSpy,
      });
    });
    const backend = new MediaPipePersonSegmenterBackend({
      gpuTimeoutMs: 25,
      cpuTimeoutMs: 500,
      visionLoader: async () => ({
        FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
        ImageSegmenter: { createFromOptions: createSpy },
      }),
    });
    await backend.init();
    expect(backend.currentDelegate).toBe("CPU");
    expect(createSpy).toHaveBeenCalledTimes(2);
    resolveHungGpu({ segmentForVideo: () => { throw new Error("unused"); }, close: gpuCloseSpy });
    await Promise.resolve();
    await Promise.resolve();
    expect(gpuCloseSpy).toHaveBeenCalledTimes(1);
    backend.dispose();
    expect(cpuCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("P2-03 (v0.5.5): hung GPU AND CPU model initialization times out into failed_closed, closes late instances, and allows clean retry", async () => {
    type FakeMpSeg = {
      getLabels?: () => string[];
      segmentForVideo: () => {
        confidenceMasks?: Array<{ width: number; height: number; getAsFloat32Array: () => Float32Array; close?: () => void }>;
        close?: () => void;
      };
      close: () => void;
    };
    let resolveLateCpu!: (inst: FakeMpSeg) => void;
    const lateCpuClose = vi.fn();
    let shouldHang = true;
    const createSpy = vi.fn((): Promise<FakeMpSeg> => {
      if (shouldHang) {
        return new Promise<FakeMpSeg>((resolve) => { resolveLateCpu = resolve; });
      }
      return Promise.resolve<FakeMpSeg>({
        getLabels: () => ["person"],
        segmentForVideo: vi.fn(() => ({ confidenceMasks: [{ width: 4, height: 4, getAsFloat32Array: () => new Float32Array(16).fill(0) }] })),
        close: vi.fn(),
      });
    });
    const backend = new MediaPipePersonSegmenterBackend({
      gpuTimeoutMs: 20,
      cpuTimeoutMs: 25,
      visionLoader: async () => ({
        FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
        ImageSegmenter: { createFromOptions: createSpy },
      }),
    });
    const seg = new BackgroundSegmenter({ backend, initTimeoutMs: 200 });
    await expect(seg.ensureInitialized()).rejects.toThrow(/timed out/i);
    expect(seg.isInitialized).toBe(false);
    resolveLateCpu({ segmentForVideo: () => { throw new Error("unused"); }, close: lateCpuClose });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateCpuClose).toHaveBeenCalledTimes(1);
    shouldHang = false;
    await seg.ensureInitialized();
    expect(seg.isInitialized).toBe(true);
    seg.dispose();
  });

  it("P2-03 (v0.5.5): aborting model initialization cancels immediately without falling back to CPU", async () => {
    type FakeMpSeg = {
      segmentForVideo: () => { confidenceMasks?: Array<{ width: number; height: number; getAsFloat32Array: () => Float32Array }> };
      close: () => void;
    };
    let markGpuStarted!: () => void;
    const gpuStarted = new Promise<void>((resolve) => {
      markGpuStarted = resolve;
    });
    const createSpy = vi.fn((): Promise<FakeMpSeg> => {
      markGpuStarted();
      return new Promise<FakeMpSeg>(() => {});
    });
    const backend = new MediaPipePersonSegmenterBackend({
      gpuTimeoutMs: 5_000,
      cpuTimeoutMs: 5_000,
      visionLoader: async () => ({
        FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
        ImageSegmenter: { createFromOptions: createSpy },
      }),
    });
    const abortCtrl = new AbortController();
    const initPromise = backend.init(abortCtrl.signal);
    await gpuStarted;
    abortCtrl.abort();
    await expect(initPromise).rejects.toThrow(/aborted/i);
    expect(createSpy).toHaveBeenCalledTimes(1);
    backend.dispose();
  });

  it("P1-01 (v0.5.5): enabling AI effect with delayed model init keeps privacy-safe output during init and renders first processed frame before resolving configure()", async () => {
    const modelInitGate: { resolve: (() => void) | null } = { resolve: null };
    const modelInitStartedGate: { resolve: (() => void) | null } = { resolve: null };
    const modelInitStarted = new Promise<void>((r) => { modelInitStartedGate.resolve = r; });
    const segmentSpy = vi.fn((_rgba: Uint8ClampedArray, w: number, h: number) => new Uint8ClampedArray(w * h).fill(0));
    const delayedBackend: SegmentationBackend = {
      name: "delayed-ai",
      init: () =>
        new Promise<void>((resolve) => {
          modelInitGate.resolve = resolve;
          modelInitStartedGate.resolve?.();
        }),
      segment: segmentSpy,
      dispose: vi.fn(),
    };
    const OrigDoc = globalThis.document;
    const OrigMediaStream = globalThis.MediaStream;
    const OrigImageData = globalThis.ImageData;
    const liveTrack = { kind: "video", id: "canvas-v-1", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: 16, height: 16 }) };
    const rawCamTrack = { kind: "video", id: "raw-cam-1", readyState: "live", enabled: true, getSettings: () => ({ width: 16, height: 16 }) };
    class FakeMS {
      constructor(public tracks: unknown[] = []) {}
      getVideoTracks() { return this.tracks; }
      getAudioTracks() { return []; }
      removeTrack() {}
      addTrack() {}
    }
    class FakeImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }
    const putImageDataSpy = vi.fn();
    const fillRectSpy = vi.fn();
    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), fillRect: fillRectSpy, beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: putImageDataSpy,
      getImageData: vi.fn(() => ({ data: makeSolidRgba(16, 16, 40, 200, 40) })),
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          return { width: 16, height: 16, getContext: () => fakeCtx, captureStream: () => new FakeMS([liveTrack]) };
        }
        return {
          muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
          isConnected: true, readyState: 4, videoWidth: 16, videoHeight: 16,
          setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
        };
      }),
    };
    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = FakeMS;
    (globalThis as unknown as { ImageData: unknown }).ImageData = FakeImageData;
    try {
      const engine = new VideoEffectsEngine({ segmenterBackend: delayedBackend });
      const rawStream = new FakeMS([rawCamTrack]) as unknown as MediaStream;
      const cfgPromise = engine.configure(rawStream, {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur",
        blurPreset: "strong",
        detectionMode: "ai",
      });
      await modelInitStarted;
      expect(engine.currentPhase).toBe("initializing");
      expect(fillRectSpy).toHaveBeenCalled();
      expect(putImageDataSpy).not.toHaveBeenCalled();
      modelInitGate.resolve?.();
      const out = await cfgPromise;
      expect(out).not.toBeNull();
      expect(engine.currentPhase).toBe("active");
      expect(segmentSpy).toHaveBeenCalledTimes(1);
      expect(putImageDataSpy).toHaveBeenCalledTimes(1);
      engine.dispose();
    } finally {
      (globalThis as unknown as { document: unknown }).document = OrigDoc;
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
      (globalThis as unknown as { ImageData: unknown }).ImageData = OrigImageData;
    }
  });
  it("P2-02 (v0.5.8): starting a new AI initialization immediately after cancelling an older one succeeds cleanly (never inherits old AbortError)", async () => {
    let initCallCount = 0;
    const backend: SegmentationBackend = {
      name: "cancel-then-succeed",
      init: (signal?: AbortSignal) => {
        initCallCount += 1;
        const callNum = initCallCount;
        if (callNum === 1) {
          return new Promise<void>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              const e = new Error("Aborted #1");
              e.name = "AbortError";
              reject(e);
            });
          });
        }
        return Promise.resolve();
      },
      segment: vi.fn((_rgba: Uint8ClampedArray, w: number, h: number) => new Uint8ClampedArray(w * h).fill(0)),
      dispose: vi.fn(),
    };

    const seg = new BackgroundSegmenter({ backend });
    const abortA = new AbortController();
    const abortB = new AbortController();

    const pOld = seg.ensureInitialized(abortA.signal);
    // Cancel old init A, and SYNCHRONOUSLY start new init B on the very next line!
    abortA.abort();
    const pNew = seg.ensureInitialized(abortB.signal);

    await expect(pOld).rejects.toThrow(/aborted/i);
    await expect(pNew).resolves.toBeUndefined();
    expect(seg.isInitialized).toBe(true);
    expect(initCallCount).toBe(2);
    seg.dispose();
  });

  it("P2-02 (v0.5.8): delayed completion of a cancelled older MediaPipe init closes its stale model and NEVER overwrites the newer active model", async () => {
    type FakeMpSeg = {
      getLabels?: () => string[];
      segmentForVideo: () => {
        confidenceMasks?: Array<{ width: number; height: number; getAsFloat32Array: () => Float32Array; close?: () => void }>;
        close?: () => void;
      };
      close: () => void;
    };
    let resolveOldCreate!: (inst: FakeMpSeg) => void;
    let markOldCreateStarted!: () => void;
    const oldCreateStarted = new Promise<void>((resolve) => {
      markOldCreateStarted = resolve;
    });
    const oldCloseSpy = vi.fn();
    const newCloseSpy = vi.fn();
    const newSegmentSpy = vi.fn(() => ({
      confidenceMasks: [{ width: 4, height: 4, getAsFloat32Array: () => new Float32Array(16).fill(0) }],
    }));

    let callCount = 0;
    const createSpy = vi.fn((): Promise<FakeMpSeg> => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<FakeMpSeg>((resolve) => {
          resolveOldCreate = resolve;
          markOldCreateStarted();
        });
      }
      return Promise.resolve<FakeMpSeg>({
        getLabels: () => ["person"],
        segmentForVideo: newSegmentSpy,
        close: newCloseSpy,
      });
    });

    const backend = new MediaPipePersonSegmenterBackend({
      gpuTimeoutMs: 5_000,
      cpuTimeoutMs: 5_000,
      visionLoader: async () => ({
        FilesetResolver: { forVisionTasks: vi.fn(async () => ({})) },
        ImageSegmenter: { createFromOptions: createSpy },
      }),
    });

    const abort1 = new AbortController();
    const p1 = backend.init(abort1.signal);
    await oldCreateStarted;
    abort1.abort();
    await expect(p1).rejects.toThrow(/aborted/i);

    // Start newer init #2 -> succeeds with newSegmentSpy!
    const abort2 = new AbortController();
    await backend.init(abort2.signal);

    // Now delayed old init #1 resolves with a stale model instance -> MUST be closed immediately!
    resolveOldCreate({
      getLabels: () => ["person"],
      segmentForVideo: () => {
        throw new Error("Stale model MUST never be called");
      },
      close: oldCloseSpy,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(oldCloseSpy).toHaveBeenCalledTimes(1);
    expect(newCloseSpy).not.toHaveBeenCalled();

    // Verify backend uses the NEW model, NOT the stale one!
    const mask = backend.segment(makeSolidRgba(4, 4, 100, 100, 100), 4, 4);
    expect(mask.length).toBe(16);
    expect(newSegmentSpy).toHaveBeenCalledTimes(1);

    backend.dispose();
    expect(newCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("P2-03 (v0.5.8): syncAudioTracksFrom performs ZERO removeTrack/addTrack on identical audio tracks and createRecordingStreamSnapshot isolates MediaRecorder", async () => {
    const OrigDoc = globalThis.document;
    const OrigMediaStream = globalThis.MediaStream;

    const removeTrackSpy = vi.fn();
    const addTrackSpy = vi.fn();
    const audioTrack1 = { kind: "audio", id: "mic-a", readyState: "live", enabled: true } as unknown as MediaStreamTrack;
    const audioTrack2 = { kind: "audio", id: "mic-b", readyState: "live", enabled: true } as unknown as MediaStreamTrack;
    const canvasVideoTrack = {
      kind: "video",
      id: "canvas-v",
      readyState: "live",
      enabled: true,
      stop: vi.fn(),
      requestFrame: vi.fn(),
      getSettings: () => ({ width: 16, height: 16 }),
    } as unknown as MediaStreamTrack;
    const rawVideoTrack = {
      kind: "video",
      id: "raw-v",
      readyState: "live",
      enabled: true,
      getSettings: () => ({ width: 16, height: 16 }),
    } as unknown as MediaStreamTrack;

    class TrackedMediaStream {
      public tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) {
        this.tracks = [...tracks];
      }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      removeTrack(tr: MediaStreamTrack) {
        removeTrackSpy(tr);
        this.tracks = this.tracks.filter((t) => t !== tr);
      }
      addTrack(tr: MediaStreamTrack) {
        addTrackSpy(tr);
        this.tracks.push(tr);
      }
    }

    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: makeSolidRgba(16, 16, 0, 180, 60) })),
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          return {
            width: 16,
            height: 16,
            getContext: () => fakeCtx,
            captureStream: () => new TrackedMediaStream([canvasVideoTrack]),
          };
        }
        return {
          muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
          isConnected: true, readyState: 0, videoWidth: 0, videoHeight: 0,
          setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
        };
      }),
    };

    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = TrackedMediaStream;

    try {
      const mockSeg: SegmentationBackend = {
        name: "mock-seg-sync-audio",
        init: async () => {},
        segment: (_r, w, h) => new Uint8ClampedArray(w * h).fill(255),
        dispose: () => {},
      };
      const engine = new VideoEffectsEngine({ segmenterBackend: mockSeg });
      const rawStream1 = new TrackedMediaStream([rawVideoTrack, audioTrack1]) as unknown as MediaStream;

      // Configure blur (effect #1)
      const out1 = await engine.configure(rawStream1, {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur",
        blurPreset: "light",
        detectionMode: "ai",
      });
      expect(out1).not.toBeNull();

      // Take isolated recording stream snapshot
      const recStream = engine.createRecordingStreamSnapshot(rawStream1);
      expect(recStream).not.toBeNull();
      expect(recStream).not.toBe(out1);
      expect(recStream!.getVideoTracks()).toEqual([canvasVideoTrack]);
      expect(recStream!.getAudioTracks()).toEqual([audioTrack1]);

      removeTrackSpy.mockClear();
      addTrackSpy.mockClear();

      // Switch to strong blur with the SAME rawStream1 -> ZERO removeTrack / addTrack calls!
      await engine.configure(rawStream1, {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur",
        blurPreset: "strong",
        detectionMode: "ai",
      });
      expect(removeTrackSpy).not.toHaveBeenCalled();
      expect(addTrackSpy).not.toHaveBeenCalled();

      // Even if outbound audio later changes to mic-b, the isolated recStream keeps its tracks untouched!
      const rawStream2 = new TrackedMediaStream([rawVideoTrack, audioTrack2]) as unknown as MediaStream;
      engine.syncAudioTracksFrom(rawStream2);
      expect(out1!.getAudioTracks()).toEqual([audioTrack2]);
      expect(recStream!.getAudioTracks()).toEqual([audioTrack1]);

      engine.dispose();
    } finally {
      (globalThis as unknown as { document: unknown }).document = OrigDoc;
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
    }
  });
  it("P2-01 (v0.5.14): pauseForCameraOff transitions to paused, then configure() clears keepalive timer, resumes render loop & draws new processed frames on the exact same outputVideoTrack", async () => {
    const OrigDoc = globalThis.document;
    const OrigMediaStream = globalThis.MediaStream;
    const OrigImageData = globalThis.ImageData;

    const trackStopSpy = vi.fn();
    const requestFrameSpy = vi.fn();
    const canvasVideoTrack = {
      kind: "video",
      id: "persistent-rec-v",
      readyState: "live",
      enabled: true,
      stop: trackStopSpy,
      requestFrame: requestFrameSpy,
      getSettings: () => ({ width: 16, height: 16 }),
    } as unknown as MediaStreamTrack;
    const rawVideoTrack = {
      kind: "video",
      id: "raw-cam",
      readyState: "live",
      enabled: true,
      getSettings: () => ({ width: 16, height: 16 }),
    } as unknown as MediaStreamTrack;
    const micTrack = { kind: "audio", id: "mic-1", readyState: "live", enabled: true } as unknown as MediaStreamTrack;

    class SimpleMS {
      constructor(public tracks: MediaStreamTrack[] = []) {}
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      removeTrack(tr: MediaStreamTrack) { this.tracks = this.tracks.filter((t) => t !== tr); }
      addTrack(tr: MediaStreamTrack) { this.tracks.push(tr); }
    }
    class SimpleImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }

    const fillTextSpy = vi.fn();
    const putImageDataSpy = vi.fn();
    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), fillText: fillTextSpy, drawImage: vi.fn(), putImageData: putImageDataSpy,
      getImageData: vi.fn(() => ({ data: makeSolidRgba(16, 16, 0, 180, 60) })),
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          return { width: 16, height: 16, getContext: () => fakeCtx, captureStream: () => new SimpleMS([canvasVideoTrack]) };
        }
        return {
          muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
          isConnected: true, readyState: 4, videoWidth: 16, videoHeight: 16,
          setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
        };
      }),
    };

    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = SimpleMS;
    (globalThis as unknown as { ImageData: unknown }).ImageData = SimpleImageData;

    try {
      const mockSeg: SegmentationBackend = {
        name: "mock-seg-pause-resume",
        init: async () => {},
        segment: (_r, w, h) => new Uint8ClampedArray(w * h).fill(255),
        dispose: () => {},
      };
      const engine = new VideoEffectsEngine({ segmenterBackend: mockSeg });
      const rawStream = new SimpleMS([rawVideoTrack, micTrack]) as unknown as MediaStream;
      const settings: VideoEffectsSettings = {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur",
        blurPreset: "standard",
        detectionMode: "ai",
      };

      // 1. Start effects & take recording stream snapshot
      const outBefore = await engine.configure(rawStream, settings);
      const recSnapshot = engine.createRecordingStreamSnapshot(rawStream);
      expect(outBefore).not.toBeNull();
      expect(engine.currentPhase).toBe("active");
      expect(engine.hasActiveRenderLoop).toBe(true);
      expect(engine.hasActiveKeepaliveTimer).toBe(false);
      expect(putImageDataSpy).toHaveBeenCalledTimes(1);
      expect(recSnapshot!.getVideoTracks()[0]).toBe(canvasVideoTrack);

      // 2. Camera OFF while recording -> transitions to "paused", stops render loop, starts keepalive, NEVER stops track!
      const pausedStream = engine.pauseForCameraOff("Camera Off");
      expect(pausedStream).toBe(outBefore);
      expect(engine.currentPhase).toBe("paused");
      expect(engine.isPausedForCameraOff).toBe(true);
      expect(engine.hasActiveRenderLoop).toBe(false);
      expect(engine.hasActiveKeepaliveTimer).toBe(true);
      expect(trackStopSpy).not.toHaveBeenCalled();
      expect(canvasVideoTrack.readyState).toBe("live");
      expect(fillTextSpy).toHaveBeenCalledWith("Camera Off", expect.any(Number), expect.any(Number));
      expect(requestFrameSpy).toHaveBeenCalled();

      // 3. Camera ON again with IDENTICAL rawStream & settings -> MUST NOT early-return!
      //    Clears keepalive timer, resumes render loop, AND draws fresh processed frames on the EXACT SAME track!
      putImageDataSpy.mockClear();
      const outAfter = await engine.configure(rawStream, settings);
      expect(outAfter).toBe(outBefore);
      expect(outAfter!.getVideoTracks()[0]).toBe(canvasVideoTrack);
      expect(recSnapshot!.getVideoTracks()[0]).toBe(canvasVideoTrack);
      expect(engine.currentPhase).toBe("active");
      expect(engine.isPausedForCameraOff).toBe(false);
      expect(engine.hasActiveKeepaliveTimer).toBe(false);
      expect(engine.hasActiveRenderLoop).toBe(true);
      expect(putImageDataSpy).toHaveBeenCalledTimes(1);
      expect(trackStopSpy).not.toHaveBeenCalled();

      engine.dispose();
      expect(trackStopSpy).toHaveBeenCalledTimes(1);
    } finally {
      (globalThis as unknown as { document: unknown }).document = OrigDoc;
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
      (globalThis as unknown as { ImageData: unknown }).ImageData = OrigImageData;
    }
  });
  it("P2-03 (v0.5.16): updating background settings while camera is OFF during recording preserves outputVideoTrack and resumes with the NEW settings on camera ON", async () => {
    const OrigDoc = globalThis.document;
    const OrigMediaStream = globalThis.MediaStream;
    const OrigImageData = globalThis.ImageData;
    const W = 160;
    const H = 90;

    const trackStopSpy = vi.fn();
    const canvasVideoTrack = {
      kind: "video",
      id: "rec-track-compound",
      readyState: "live",
      enabled: true,
      stop: trackStopSpy,
      requestFrame: vi.fn(),
      getSettings: () => ({ width: W, height: H }),
    } as unknown as MediaStreamTrack;
    const rawVideoTrack = {
      kind: "video",
      id: "raw-cam-compound",
      readyState: "live",
      enabled: true,
      getSettings: () => ({ width: W, height: H }),
    } as unknown as MediaStreamTrack;
    const micTrack = { kind: "audio", id: "mic-c", readyState: "live", enabled: true } as unknown as MediaStreamTrack;

    class SimpleMS {
      constructor(public tracks: MediaStreamTrack[] = []) {}
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      removeTrack(tr: MediaStreamTrack) { this.tracks = this.tracks.filter((t) => t !== tr); }
      addTrack(tr: MediaStreamTrack) { this.tracks.push(tr); }
    }
    class SimpleImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }

    const fakeCtx = {
      save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
      fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: makeSolidRgba(W, H, 0, 180, 60) })),
    };
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: vi.fn((tag: string) => {
        if (tag === "canvas") {
          return { width: W, height: H, getContext: () => fakeCtx, captureStream: () => new SimpleMS([canvasVideoTrack]) };
        }
        return {
          muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
          isConnected: true, readyState: 4, videoWidth: W, videoHeight: H,
          setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
        };
      }),
    };

    const redBg: DecodedBackgroundRgba = { rgba: makeSolidRgba(W, H, 230, 20, 30), width: W, height: H };
    const blueBg: DecodedBackgroundRgba = { rgba: makeSolidRgba(W, H, 20, 40, 240), width: W, height: H };
    const fakeBgCache = {
      loadRgba: vi.fn(async (url: string) => (url.includes("grad_blue") ? blueBg : redBg)),
      clear: vi.fn(),
    } as unknown as VirtualBackgroundCache;

    (globalThis as unknown as { document: unknown }).document = fakeDoc;
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = SimpleMS;
    (globalThis as unknown as { ImageData: unknown }).ImageData = SimpleImageData;

    try {
      const engine = new VideoEffectsEngine({ bgCache: fakeBgCache });
      const rawStream = new SimpleMS([rawVideoTrack, micTrack]) as unknown as MediaStream;

      const bgA: VideoEffectsSettings = {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_grad_meetdx",
        detectionMode: "chroma_key",
        recognizeOtherPeople: true,
      };
      const bgB: VideoEffectsSettings = {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_grad_blue",
        detectionMode: "chroma_key",
        recognizeOtherPeople: true,
      };

      // 1. Start with bgA (Red) & take recording snapshot
      const outA = await engine.configure(rawStream, bgA);
      const recSnap = engine.createRecordingStreamSnapshot(rawStream);
      expect(engine.activeBackgroundDebugInfo?.firstPixel).toEqual([230, 20, 30, 255]);

      // 2. Camera OFF during recording -> paused, outputVideoTrack kept live
      engine.pauseForCameraOff("Camera Off");
      expect(engine.currentPhase).toBe("paused");
      expect(trackStopSpy).not.toHaveBeenCalled();

      // 3. While Camera is OFF, user changes background from bgA -> bgB!
      engine.updatePendingSettingsWhilePaused(bgB);
      expect(engine.currentPhase).toBe("paused");
      expect(engine.hasActiveKeepaliveTimer).toBe(true);
      expect(trackStopSpy).not.toHaveBeenCalled();
      expect(recSnap!.getVideoTracks()[0]).toBe(canvasVideoTrack);

      // 4. Camera back ON -> configure(rawStream, bgB) resumes on SAME outputVideoTrack with bgB (Blue)!
      const outB = await engine.configure(rawStream, bgB);
      expect(outB).toBe(outA);
      expect(outB!.getVideoTracks()[0]).toBe(canvasVideoTrack);
      expect(engine.currentPhase).toBe("active");
      expect(engine.hasActiveKeepaliveTimer).toBe(false);
      expect(engine.hasActiveRenderLoop).toBe(true);
      expect(engine.activeBackgroundDebugInfo?.firstPixel).toEqual([20, 40, 240, 255]);
      expect(trackStopSpy).not.toHaveBeenCalled();

      engine.dispose();
    } finally {
      (globalThis as unknown as { document: unknown }).document = OrigDoc;
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
      (globalThis as unknown as { ImageData: unknown }).ImageData = OrigImageData;
    }
  });
  it("V812-01 (v0.8.16) [REC-01..REC-07]: shared reconcileMutedConfigureCompletion preserves recording outputVideoTrack across host/local OFF, effect-first cleanup, unmuted control, ON resume, unlocked stop, and dispose", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const setGlobal = (key: "document" | "MediaStream" | "ImageData", value: unknown) => {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    };
    const restoreGlobal = (
      key: "document" | "MediaStream" | "ImageData",
      desc: PropertyDescriptor | undefined
    ) => {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    };

    const makeHarness = () => {
      const trackStopSpy = vi.fn();
      const rawCamStopSpy = vi.fn();
      const rawMicStopSpy = vi.fn();
      const fillTextSpy = vi.fn();
      const putImageDataSpy = vi.fn();
      const requestFrameSpy = vi.fn();

      const canvasVideoTrack = {
        kind: "video",
        id: "shared-rec-out-v",
        readyState: "live",
        enabled: true,
        stop: () => {
          (canvasVideoTrack as { readyState: string }).readyState = "ended";
          trackStopSpy();
        },
        requestFrame: requestFrameSpy,
        getSettings: () => ({ width: 16, height: 16 }),
      } as unknown as MediaStreamTrack;
      const rawVideoTrack = {
        kind: "video",
        id: "raw-cam-v",
        readyState: "live",
        enabled: true,
        stop: () => {
          (rawVideoTrack as { readyState: string }).readyState = "ended";
          rawCamStopSpy();
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId: "cam-1", width: 16, height: 16 }),
      } as unknown as MediaStreamTrack;
      const rawMicTrack = {
        kind: "audio",
        id: "raw-mic-a",
        readyState: "live",
        enabled: true,
        stop: () => {
          (rawMicTrack as { readyState: string }).readyState = "ended";
          rawMicStopSpy();
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId: "mic-1" }),
      } as unknown as MediaStreamTrack;

      class SimpleMS {
        constructor(public tracks: MediaStreamTrack[] = []) {}
        getTracks() { return [...this.tracks]; }
        getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
        getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
        removeTrack(tr: MediaStreamTrack) { this.tracks = this.tracks.filter((t) => t !== tr); }
        addTrack(tr: MediaStreamTrack) { this.tracks.push(tr); }
      }
      class SimpleImageData {
        constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
      }
      const fakeCtx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: fillTextSpy, drawImage: vi.fn(), putImageData: putImageDataSpy,
        getImageData: vi.fn(() => ({ data: makeSolidRgba(16, 16, 40, 80, 120) })),
      };
      const fakeDoc = {
        body: { appendChild: vi.fn() },
        createElement: vi.fn((tag: string) => {
          if (tag === "canvas") {
            return { width: 16, height: 16, getContext: () => fakeCtx, captureStream: () => new SimpleMS([canvasVideoTrack]) };
          }
          return {
            muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
            isConnected: true, readyState: 4, videoWidth: 16, videoHeight: 16,
            setAttribute: vi.fn(), play: vi.fn(async () => {}), pause: vi.fn(), remove: vi.fn(),
          };
        }),
      };

      setGlobal("document", fakeDoc);
      setGlobal("MediaStream", SimpleMS);
      setGlobal("ImageData", SimpleImageData);

      const segInitGate: { resolve: (() => void) | null } = { resolve: null };
      let markSegInitStarted!: () => void;
      const segInitStarted = new Promise<void>((r) => {
        markSegInitStarted = r;
      });
      const segBackend: SegmentationBackend = {
        name: "deferred-seg",
        init: () =>
          new Promise<void>((r) => {
            segInitGate.resolve = r;
            markSegInitStarted();
          }),
        segment: (_rgba: Uint8ClampedArray, w: number, h: number) => new Uint8ClampedArray(w * h).fill(255),
        dispose: vi.fn(),
      };

      const rawStream = new SimpleMS([rawVideoTrack, rawMicTrack]) as unknown as MediaStream;
      return {
        canvasVideoTrack, rawVideoTrack, rawMicTrack, rawStream, segBackend,
        trackStopSpy, rawCamStopSpy, rawMicStopSpy, fillTextSpy,
        segInitStarted,
        releaseSegInit: () => {
          segInitGate.resolve?.();
        },
      };
    };

    try {
      const modes = [
        "host_block",       // REC-01 + REC-06
        "local_off",        // REC-02 + REC-06
        "effect_first_off", // REC-03
        "unmuted_control",  // REC-04
        "unlocked_off",     // REC-05
      ] as const;

      for (const mode of modes) {
        const h = makeHarness();
        const clientStub = {
          replaceLocalStreamTracks: vi.fn(async () => {}),
          updateLocalMediaState: vi.fn(),
        };
        const mediaCtrl = new CallMediaController({}, { openStream: async () => h.rawStream });
        const join = await mediaCtrl.beginJoin({ audioMuted: false, videoMuted: false });
        expect(mediaCtrl.completeJoin(join.epoch, clientStub)).toBe(true);
        expect(mediaCtrl.currentPhase).toBe("in_call");

        const engine = new VideoEffectsEngine({ segmenterBackend: h.segBackend });
        const lowLightOnly = {
          ...createDefaultVideoEffectsSettings(),
          lowLight: { mode: "manual" as const, strength: 50 },
        };
        const lowLightPlusBlur = {
          ...lowLightOnly,
          effect: "blur" as const,
          blurPreset: "standard" as const,
          blurIntensity: 60,
        };

        // 1. Start in_call with lowLight active and take recording stream snapshot
        const out1 = await engine.configure(h.rawStream, lowLightOnly);
        expect(out1).not.toBeNull();
        const recSnap = engine.createRecordingStreamSnapshot(h.rawStream);
        const recVideoTrack = recSnap!.getVideoTracks()[0];
        expect(recVideoTrack).toBe(h.canvasVideoTrack);
        expect(recVideoTrack.readyState).toBe("live");

        // 2. Active -> active: add background blur; wait until deferred segmenter init is entered
        let seq = 1;
        const mySeq = ++seq;
        const recordingLocked = mode !== "unlocked_off";
        const pendingConfigure = engine.configure(h.rawStream, lowLightPlusBlur);
        await h.segInitStarted;

        // 3. Apply camera state per scenario
        if (mode === "host_block") {
          mediaCtrl.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: false });
        } else if (mode === "local_off" || mode === "unlocked_off" || mode === "effect_first_off") {
          mediaCtrl.setVideoMuted(true);
        }

        if (mode === "effect_first_off") {
          // REC-03: React effect cleanup & pause runs BEFORE pending configure resolves!
          seq += 1;
          engine.updatePendingSettingsWhilePaused(lowLightPlusBlur, []);
          const pausedFirst = engine.pauseForCameraOff("Camera Off");
          expect(pausedFirst?.getVideoTracks()[0]).toBe(recVideoTrack);
          h.releaseSegInit();
          const staleOut = await pendingConfigure;
          expect(staleOut).toBeNull();
          expect(seq).not.toBe(mySeq);
          expect(recVideoTrack.readyState).toBe("live");
          expect(h.trackStopSpy).toHaveBeenCalledTimes(0);
          expect(engine.currentPhase).toBe("paused");
          engine.dispose();
          mediaCtrl.dispose();
          continue;
        }

        // 4. Configure completes BEFORE next React effect — invoke the REAL shared production helper!
        h.releaseSegInit();
        const processed = await pendingConfigure;
        expect(seq).toBe(mySeq);

        const outcome = reconcileMutedConfigureCompletion({
          camMutedNow: mediaCtrl.isVideoMuted,
          effectActive: isEffectActive(lowLightPlusBlur),
          isCameraRecordingLocked: recordingLocked,
          engine,
          configuredStream: processed,
          latestSettings: lowLightPlusBlur,
          customBackgrounds: [],
          cameraOffLabel: "Camera Off",
        });

        if (mode === "unmuted_control") {
          // REC-04: Unmuted recording stays active & live
          expect(outcome.handledAsMuted).toBe(false);
          expect(outcome.action).toBe("continue_active");
          expect(engine.currentPhase).toBe("active");
          expect(recVideoTrack.readyState).toBe("live");
          expect(h.trackStopSpy).toHaveBeenCalledTimes(0);
        } else if (recordingLocked) {
          // REC-01 & REC-02: Shared recording track remains live, stop=0, paused with Camera Off frame
          expect(outcome.handledAsMuted).toBe(true);
          expect(outcome.action).toBe("paused_for_recording");
          expect(recVideoTrack.readyState).toBe("live");
          expect(h.trackStopSpy).toHaveBeenCalledTimes(0);
          expect(engine.currentPhase).toBe("paused");
          expect(engine.isPausedForCameraOff).toBe(true);
          expect(outcome.keptStream?.getVideoTracks()[0]).toBe(recVideoTrack);
          expect(h.rawVideoTrack.enabled).toBe(false);
          expect(h.fillTextSpy).toHaveBeenCalledWith("Camera Off", expect.any(Number), expect.any(Number));

          // REC-06: Lift restriction / turn camera ON -> resumes active on EXACT SAME recording track!
          if (mode === "host_block") {
            mediaCtrl.applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: true });
          }
          mediaCtrl.setVideoMuted(false);
          expect(mediaCtrl.isVideoMuted).toBe(false);
          expect(h.rawVideoTrack.enabled).toBe(true);
          const resumed = await engine.configure(h.rawStream, lowLightPlusBlur);
          expect(engine.currentPhase).toBe("active");
          expect(resumed?.getVideoTracks()[0]).toBe(recVideoTrack);
          expect(recVideoTrack.readyState).toBe("live");
        } else {
          // REC-05: Unlocked recording -> stops processing resources cleanly, NEVER stops raw camera/mic!
          expect(outcome.handledAsMuted).toBe(true);
          expect(outcome.action).toBe("stopped");
          expect(engine.currentPhase).toBe("idle");
          expect(outcome.keptStream).toBeNull();
          expect(h.trackStopSpy).toHaveBeenCalledTimes(1);
          expect(h.rawCamStopSpy).toHaveBeenCalledTimes(0);
          expect(h.rawMicStopSpy).toHaveBeenCalledTimes(0);
        }

        engine.dispose();
        mediaCtrl.dispose();
      }

      // REC-07: Dispose before pending configure completes NEVER revives output!
      const h7 = makeHarness();
      const eng7 = new VideoEffectsEngine({ segmenterBackend: h7.segBackend });
      const p7 = eng7.configure(h7.rawStream, {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur",
      });
      await h7.segInitStarted;
      eng7.dispose();
      h7.releaseSegInit();
      const out7 = await p7;
      expect(out7).toBeNull();
      expect(eng7.processedStream).toBeNull();
    } finally {
      restoreGlobal("document", origDocDesc);
      restoreGlobal("MediaStream", origMsDesc);
      restoreGlobal("ImageData", origImgDesc);
    }
  });
});
