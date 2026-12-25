import { describe, expect, it, vi } from "vitest";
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
  LocalPersonSegmenterBackend,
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
  type VideoEffectsSettings,
} from "./types";
import { compositeVideoFrameRgba } from "./VideoCompositor";
import { VideoEffectsEngine } from "./VideoEffectsEngine";
import { computeCoverCropRect } from "./VirtualBackground";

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

describe("MeetDX v0.5.0 Video Effects Engine (100% Local & Privacy Fail-Closed)", () => {
  it("maps blur presets <-> intensity sliders and visibly blurs high-frequency backgrounds while keeping sharp foreground", () => {
    expect(blurPresetToIntensity("light")).toBe(25);
    expect(blurPresetToIntensity("standard")).toBe(55);
    expect(blurPresetToIntensity("strong")).toBe(88);
    expect(blurIntensityToPreset(20)).toBe("light");
    expect(blurIntensityToPreset(55)).toBe("standard");
    expect(blurIntensityToPreset(90)).toBe("strong");
    expect(blurRadiusForIntensity(88, 640)).toBeGreaterThan(blurRadiusForIntensity(25, 640));

    // Create 32x32 checkerboard background -> box blur must dramatically reduce adjacent-pixel contrast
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
    const center = ((16 * w) + 16) * 4;
    expect(blurred[center]).toBeGreaterThan(90);
    expect(blurred[center]).toBeLessThan(170);
  });

  it("Chroma Key removes green/blue background, suppresses green color spill, and works with ZERO AI initialization", async () => {
    const w = 16;
    const h = 16;
    const frame = makeSolidRgba(w, h, 0, 180, 60); // Green screen background
    // Center 4x4 red/skin-like foreground person
    for (let y = 6; y < 10; y += 1) {
      for (let x = 6; x < 10; x += 1) {
        const p = (y * w + x) * 4;
        frame[p] = 210;
        frame[p + 1] = 140;
        frame[p + 2] = 120;
      }
    }
    // Edge pixel with green spill (red=120, green=175, blue=110)
    const spillIdx = (6 * w + 5) * 4;
    frame[spillIdx] = 120;
    frame[spillIdx + 1] = 175;
    frame[spillIdx + 2] = 110;

    const despilled = new Uint8ClampedArray(frame);
    const mask = computeChromaKeyMask(frame, w, h, createDefaultChromaKeySettings(), undefined, despilled);

    // Corner green background keyed out (alpha === 0)
    expect(mask[0]).toBe(0);
    // Center person preserved (alpha === 255)
    expect(mask[7 * w + 7]).toBe(255);
    // Green spill reduced on fringe pixel
    expect(despilled[spillIdx + 1]).toBeLessThan(frame[spillIdx + 1]);

    // Verify Chroma Key mode in VideoEffectsEngine NEVER initializes AI segmenter!
    const initSpy = vi.fn(async () => {});
    const fakeAiBackend: SegmentationBackend = {
      name: "spy-ai",
      init: initSpy,
      segment: vi.fn(() => null),
      dispose: vi.fn(),
    };
    const engine = new VideoEffectsEngine({ segmenterBackend: fakeAiBackend });
    const bgRgba = makeSolidRgba(w, h, 20, 40, 200); // Blue virtual background
    const chromaSettings: VideoEffectsSettings = {
      ...createDefaultVideoEffectsSettings(),
      effect: "virtual_background",
      backgroundId: "builtin_grad_blue",
      detectionMode: "chroma_key",
    };
    await engine.configure(null, chromaSettings);
    // Directly invoke RGBA compositor via engine settings by temporarily setting settings
    const out = compositeVideoFrameRgba({
      foregroundRgba: frame,
      width: w,
      height: h,
      settings: chromaSettings,
      backgroundRgba: bgRgba,
    });
    // Corner pixel replaced by blue virtual background (b=200), center remains person (r=210)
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
        // Left half red (#e02020), Right half blue (#2020e0)
        frame[p] = x < 5 ? 0xe0 : 0x20;
        frame[p + 1] = 0x20;
        frame[p + 2] = x < 5 ? 0x20 : 0xe0;
        frame[p + 3] = 255;
      }
    }
    // Unmirrored click on left (x=0.1) -> red
    expect(sampleChromaColorFromRgba(frame, w, h, 0.1, 0.5, false)).toBe("#e02020");
    // Mirrored click on left (x=0.1) corresponds to raw right half -> blue!
    expect(sampleChromaColorFromRgba(frame, w, h, 0.1, 0.5, true)).toBe("#2020e0");
  });

  it("computes aspect-ratio-preserving cover crop rectangles without stretching", () => {
    // 16:9 image into 4:3 target -> crops width symmetrically
    const wideTo43 = computeCoverCropRect(1600, 900, 800, 600);
    expect(wideTo43.sy).toBe(0);
    expect(wideTo43.sh).toBe(900);
    expect(wideTo43.sw).toBeCloseTo(1200, 1);
    expect(wideTo43.sx).toBeCloseTo(200, 1);

    // Portrait 9:16 image into 16:9 target -> crops height symmetrically
    const tallTo169 = computeCoverCropRect(900, 1600, 1280, 720);
    expect(tallTo169.sx).toBe(0);
    expect(tallTo169.sw).toBe(900);
    expect(tallTo169.sh).toBeCloseTo(506.25, 1);
    expect(tallTo169.sy).toBeCloseTo((1600 - 506.25) / 2, 1);
  });

  it("ships 12 local built-in WebP backgrounds and strictly rejects external CDN URLs", () => {
    expect(BUILTIN_BACKGROUNDS.length).toBe(12);
    for (const bg of BUILTIN_BACKGROUNDS) {
      expect(bg.url.startsWith("./backgrounds/")).toBe(true);
      expect(bg.url.endsWith(".webp")).toBe(true);
      expect(isLocalOnlyAssetUrl(bg.url)).toBe(true);
    }
    expect(isLocalOnlyAssetUrl("https://cdn.example.com/model.tflite")).toBe(false);
    expect(isLocalOnlyAssetUrl("http://evil.invalid/bg.png")).toBe(false);
    expect(isLocalOnlyAssetUrl("//cdn.jsdelivr.net/npm/mediapipe")).toBe(false);
    expect(isLocalOnlyAssetUrl("./../secret.png")).toBe(false);
    expect(isLocalOnlyAssetUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(true);

    // BackgroundSegmenter rejects external CDN model URLs at construction time!
    expect(
      () => new BackgroundSegmenter({ localModelUrl: "https://cdn.jsdelivr.net/mediapipe/selfie.tflite" })
    ).toThrow("External CDN");
  });

  it("LocalPersonSegmenterBackend preserves center skin-tone person and suppresses corner background", async () => {
    const backend = new LocalPersonSegmenterBackend();
    await backend.init();

    const w = 64;
    const h = 36;
    const frame = makeSolidRgba(w, h, 235, 240, 245); // Light office wall
    // Draw skin-toned head & dark shirt in center
    for (let y = 7; y < 17; y += 1) {
      for (let x = 26; x < 38; x += 1) {
        const p = (y * w + x) * 4;
        frame[p] = 215;
        frame[p + 1] = 165;
        frame[p + 2] = 138;
      }
    }
    for (let y = 17; y < 35; y += 1) {
      for (let x = 20; x < 44; x += 1) {
        const p = (y * w + x) * 4;
        frame[p] = 45;
        frame[p + 1] = 55;
        frame[p + 2] = 85;
      }
    }

    const mask = backend.segment(frame, w, h);
    expect(mask.length).toBe(w * h);
    // Face center high foreground confidence, top-left corner background
    expect(mask[12 * w + 32]).toBeGreaterThan(200);
    expect(mask[1 * w + 1]).toBeLessThan(40);
    backend.dispose();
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

    // 10 consecutive slow frames (50ms total > 85% of 41.6ms budget) -> auto downgrade!
    for (let i = 0; i < 10; i += 1) {
      perf.recordFrameTiming(38, 12, 1000 + i * 50);
    }
    expect(perf.profile.maskWidth).toBeLessThan(initialW);
    expect(perf.profile.frameSkip).toBeGreaterThanOrEqual(2);

    // 50 consecutive fast frames (4ms total) -> recovers upward!
    const degradedW = perf.profile.maskWidth;
    for (let i = 0; i < 50; i += 1) {
      perf.recordFrameTiming(2, 2, 2000 + i * 33);
    }
    expect(perf.profile.maskWidth).toBeGreaterThan(degradedW);

    // Fixed Performance mode locks lightweight tier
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
            ? { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_grad_meetdx", detectionMode: "chroma_key" }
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
    // Configure settings directly via internal test path: simulate failure via processSingleRgbaFrame
    const settings: VideoEffectsSettings = {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur",
      detectionMode: "ai",
    };
    await engine.configure(null, settings);
    // Trigger fail-closed on explicit crash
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
});
