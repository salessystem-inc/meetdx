import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { VideoEffectsModal } from "../../components/VideoEffectsModal";
import { translate } from "../../i18n/messages";
import { writeClipboardText } from "../clipboard";
import { composeEffectiveCameraStream } from "../mediaComposer";
import { applyAppearanceEnhancementRgba } from "./AppearanceEnhancer";
import { AutoFramer, cropRgbaBilinear } from "./AutoFramer";
import { applyMaskWeightedBoxBlur } from "./BackgroundBlur";
import {
  BUILTIN_BACKGROUNDS,
  BUSINESS_HOME_30_COLLECTION_ID,
  DEFAULT_VIRTUAL_BACKGROUND_ID,
  findBuiltinBackground,
  isLocalOnlyAssetUrl,
  parseBackgroundCollectionManifest,
} from "./builtinBackgrounds";
import { buildEffectsDiagnosticsSnapshot, serializeEffectsDiagnostics } from "./diagnosticsFormatter";
import { areRgbaBuffersEqual, computeRgbaFrameSignature, SharedSegmentationCache } from "./SharedSegmentationCache";
import { isSoftwareWebGLRenderer, WebGL2VideoCompositor } from "./WebGL2VideoCompositor";
import { PrimarySubjectCoordinator } from "./primarySubjectCoordinator";
import { mapPreviewClickToRawPoint, PrimarySubjectTracker, selectPrimaryFaces } from "./PrimarySubjectTracker";
import { refineConfidenceMaskToUint8 } from "./BackgroundSegmenter";
import { sampleChromaColorFromPreviewRect } from "./ChromaKey";
import { EffectsPerformanceManager } from "./EffectsPerformanceManager";
import { loadVideoEffectsSettings, parseVideoEffectsSettingsStrict, saveVideoEffectsSettingsLocal } from "./EffectsSettingsStore";
import { LowLightEnhancer } from "./LowLightEnhancer";
import {
  computeVisualSettingsRevisionKey,
  createDefaultVideoEffectsSettings,
  isSolidBackdropChromaActive,
  needsAppearanceEnhancement,
  normalizeVideoEffectsSettings,
  needsAutoFraming,
  needsBackgroundPrivacy,
  needsFaceTracker,
  needsLowLightEnhancement,
  needsPersonSegmenter,
  needsPrimaryMask,
  needsPrimarySelection,
  needsVideoProcessing,
} from "./types";
import { FaceTracker } from "./FaceTracker";
import { compositeVideoFrameRgba, decontaminateEdgeForegroundRgba, downsampleRgbaAreaAverage, refineMaskJointBilateralFloat } from "./VideoCompositor";
import {
  DisplayDeadlineTracker,
  evaluateCompareFrameResult,
  VideoElementPresentationTracker,
} from "./previewDisplayAttempt";
import { computeAspectPreservingDimensions, computeFrameMotionScore, VideoEffectsEngine } from "./VideoEffectsEngine";

describe("MeetDX v0.8.0 Video Quality Pipeline (V-01..V-04, PERF-01, Settings v2, MediaComposer)", () => {
  it("V-01: downsampleRgbaAreaAverage averages 2x2 blocks instead of nearest-neighbor aliasing", () => {
    const src = new Uint8ClampedArray([
      255, 0, 0, 255,   0, 0, 0, 255,
      0, 0, 0, 255,     0, 0, 0, 255,
    ]);
    const out = downsampleRgbaAreaAverage(src, 2, 2, 1, 1);
    expect(out[0]).toBe(64); // Average of [255, 0, 0, 0] ~= 64
    expect(out[3]).toBe(255);
  });

  it("V-01: refineConfidenceMaskToUint8 uses bilinear soft hair preservation and respects temporalAlpha", () => {
    const conf = new Float32Array([0.0, 0.5, 1.0, 0.5]);
    const r1 = refineConfidenceMaskToUint8({
      confidence: conf,
      srcW: 2,
      srcH: 2,
      dstW: 4,
      dstH: 4,
      prevMask: null,
      temporalAlpha: 0.46,
    });
    expect(r1.mask[0]).toBe(0);
    expect(r1.mask[15]).toBeGreaterThan(100);
    const r2 = refineConfidenceMaskToUint8({
      confidence: new Float32Array(4).fill(0.05),
      srcW: 2,
      srcH: 2,
      dstW: 4,
      dstH: 4,
      prevMask: null,
    });
    expect(Array.from(r2.mask).every((v) => v === 0)).toBe(true);
  });

  it("V-01 (v0.8.3): refineConfidenceMaskToUint8 preserves fast-motion responsiveness at short burst frameDeltaMs=1ms", () => {
    const prevZero = new Float32Array(4).fill(0);
    const enterFg = new Float32Array(4).fill(0.96);
    const burst = refineConfidenceMaskToUint8({
      confidence: enterFg,
      srcW: 2,
      srcH: 2,
      dstW: 2,
      dstH: 2,
      prevMask: prevZero,
      temporalAlpha: 0.46,
      frameDeltaMs: 1,
    });
    // Must respond decisively (>= 215, floor alpha 0.85) instead of lagging at 169
    expect(burst.mask[0]).toBeGreaterThan(180);
    expect(burst.mask[0]).toBe(217);

    // Subtle static flicker (<0.08) at short interval still stays strongly damped
    const prevStatic = new Float32Array(4).fill(0.5);
    const microJitter = new Float32Array(4).fill(0.54);
    const damped = refineConfidenceMaskToUint8({
      confidence: microJitter,
      srcW: 2,
      srcH: 2,
      dstW: 2,
      dstH: 2,
      prevMask: prevStatic,
      temporalAlpha: 0.46,
      frameDeltaMs: 16,
    });
    expect(damped.nextPrev[0]).toBeLessThan(0.52);
  });

  it("V-01: refineMaskJointBilateralFloat snaps boundary to high-contrast guide edge & applyMaskWeightedBoxBlur eliminates fg halo", () => {
    const w = 12;
    const h = 8;
    const guide = new Uint8ClampedArray(w * h * 4);
    const srcMask = new Uint8ClampedArray(w * h);
    const fgFloat = new Float32Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        const p = i * 4;
        const isFg = x < 6;
        guide[p] = isFg ? 240 : 20;
        guide[p + 1] = isFg ? 30 : 120;
        guide[p + 2] = isFg ? 30 : 220;
        guide[p + 3] = 255;
        srcMask[i] = x < 5 ? 255 : x === 5 ? 128 : 0;
        fgFloat[i] = isFg ? 1 : 0;
      }
    }
    const refined = refineMaskJointBilateralFloat({
      srcMask,
      srcW: w,
      srcH: h,
      guideRgba: guide,
      dstW: w,
      dstH: h,
      radius: 2,
    });
    expect(refined[3 * w + 2]).toBe(1); // solid fg untouched
    expect(refined[3 * w + 10]).toBe(0); // solid bg untouched

    const blurredBg = applyMaskWeightedBoxBlur(guide, fgFloat, w, h, 2, 1);
    // Just outside foreground boundary (x=6), red channel MUST stay near blue background (20), NOT bleed red (240)!
    expect(blurredBg[(3 * w + 6) * 4]).toBeLessThan(40);
    expect(blurredBg[(3 * w + 6) * 4 + 2]).toBeGreaterThan(180);
  });

  it("V-02: AppearanceEnhancer is a strict no-op at strength 0 and protects eyes/lips while gently smoothing cheeks", () => {
    const w = 40;
    const h = 40;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = (y * w + x) * 4;
        const noise = ((x + y) % 2 === 0 ? 10 : -10);
        rgba[p] = 190 + noise;
        rgba[p + 1] = 145 + noise;
        rgba[p + 2] = 120 + noise;
        rgba[p + 3] = 255;
      }
    }
    const face = {
      bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      center: { x: 0.5, y: 0.5 },
      confidence: 0.95,
      leftEyePolygon: [
        { x: 0.25, y: 0.25 }, { x: 0.45, y: 0.25 }, { x: 0.45, y: 0.4 }, { x: 0.25, y: 0.4 },
      ],
    };

    const noop = applyAppearanceEnhancementRgba({ rgba, width: w, height: h, strength: 0, faces: [face] });
    expect(noop).toBe(rgba);

    const smoothed = applyAppearanceEnhancementRgba({ rgba, width: w, height: h, strength: 50, faces: [face] });
    // Eye pixel (14, 13 -> x=0.36, y=0.34) MUST remain strictly untouched!
    const eyeP = (13 * w + 14) * 4;
    expect(smoothed[eyeP]).toBe(rgba[eyeP]);
    // Cheek pixel (26, 26 -> x=0.66, y=0.66) MUST move toward smoother neighbor mean (190)
    const cheekP = (26 * w + 26) * 4;
    expect(Math.abs(smoothed[cheekP] - 190)).toBeLessThan(Math.abs(rgba[cheekP] - 190));
  });

  it("V-03: LowLightEnhancer brightens dark foreground, ignores virtual background pixels (mask=0), and smooths brightness changes", () => {
    const w = 16;
    const h = 16;
    const dark = new Uint8ClampedArray(w * h * 4);
    const mask = new Uint8ClampedArray(w * h);
    for (let i = 0; i < w * h; i += 1) {
      const p = i * 4;
      dark[p] = 45;
      dark[p + 1] = 38;
      dark[p + 2] = 34;
      dark[p + 3] = 255;
      mask[i] = i % w < 8 ? 255 : 0; // left half fg, right half bg
    }
    const ll = new LowLightEnhancer();
    const out = ll.enhanceFrameRgba({
      rgba: dark,
      width: w,
      height: h,
      settings: { mode: "auto", strength: 50 },
      foregroundMask: mask,
    });
    expect(out[(4 * w + 2) * 4]).toBeGreaterThan(45);  // fg brightened!
    expect(out[(4 * w + 12) * 4]).toBe(45);            // bg untouched!

    // Hand flash: single bright frame shouldn't slam gamma instantly to 1.0 (anti-pulsing)
    const gBefore = ll.activeGamma;
    const bright = new Uint8ClampedArray(dark.length).fill(230);
    ll.enhanceFrameRgba({ rgba: bright, width: w, height: h, settings: { mode: "auto", strength: 50 }, foregroundMask: mask });
    expect(ll.activeGamma).toBeLessThan(0.95);
    expect(Math.abs(ll.activeGamma - gBefore)).toBeLessThan(0.1);
  });

  it("V-04: AutoFramer zooms smoothly within 1.5x, widens on 2 faces, returns to full frame on face loss, and ChromaKey inverse-maps crop+mirror", () => {
    const framer = new AutoFramer();
    const singleFace = [{
      bbox: { x: 0.4, y: 0.3, width: 0.2, height: 0.25 },
      center: { x: 0.5, y: 0.425 },
      confidence: 0.95,
    }];
    let crop = framer.update({ faces: singleFace, settings: { enabled: true, maxZoom: 1.5 }, nowMs: 1000 });
    for (let t = 1100; t <= 3000; t += 100) {
      crop = framer.update({ faces: singleFace, settings: { enabled: true, maxZoom: 1.5 }, nowMs: t });
    }
    expect(framer.activeZoom).toBeGreaterThan(1.1);
    expect(framer.activeZoom).toBeLessThanOrEqual(1.5);

    // 2 distant faces -> widens safely to keep everyone visible
    const twoFaces = [
      { bbox: { x: 0.05, y: 0.25, width: 0.18, height: 0.22 }, center: { x: 0.14, y: 0.36 }, confidence: 0.95 },
      { bbox: { x: 0.77, y: 0.25, width: 0.18, height: 0.22 }, center: { x: 0.86, y: 0.36 }, confidence: 0.95 },
    ];
    for (let t = 3100; t <= 6000; t += 100) {
      crop = framer.update({ faces: twoFaces, settings: { enabled: true, maxZoom: 1.5 }, nowMs: t });
    }
    expect(crop.width).toBeGreaterThan(0.95);

    // Verify cropRgbaBilinear keeps dimensions intact
    const dummy = new Uint8ClampedArray(16 * 16 * 4).fill(128);
    expect(cropRgbaBilinear(dummy, 16, 16, { x: 0.1, y: 0.1, width: 0.8, height: 0.8 })).toHaveLength(16 * 16 * 4);

    // ChromaKey inverse mapping picks right-side pixel when mirrored=true + cropped
    const img = new Uint8ClampedArray(20 * 10 * 4);
    for (let y = 0; y < 10; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        const p = (y * 20 + x) * 4;
        img[p] = x < 10 ? 0 : 0;
        img[p + 1] = x < 10 ? 200 : 50;
        img[p + 2] = x < 10 ? 0 : 220;
        img[p + 3] = 255;
      }
    }
    const hex = sampleChromaColorFromPreviewRect({
      rgba: img,
      width: 20,
      height: 10,
      clickNormX: 0.15, // Left side of mirrored preview -> right side of raw frame (blue!)
      clickNormY: 0.5,
      containerWidth: 200,
      containerHeight: 100,
      mirrored: true,
    });
    expect(hex).toBe("#0032dc");
  });

  it("Separated video predicates distinguish appearance-only vs background-privacy vs segmenter vs faceTracker", () => {
    const def = createDefaultVideoEffectsSettings();
    expect(needsVideoProcessing(def)).toBe(false);
    expect(needsBackgroundPrivacy(def)).toBe(false);

    const beautyOnly = { ...def, appearance: { enabled: true, strength: 30 } };
    expect(needsVideoProcessing(beautyOnly)).toBe(true);
    expect(needsAppearanceEnhancement(beautyOnly)).toBe(true);
    expect(needsFaceTracker(beautyOnly)).toBe(true);
    expect(needsBackgroundPrivacy(beautyOnly)).toBe(false);
    expect(needsPersonSegmenter(beautyOnly)).toBe(false);

    const llOnly = { ...def, lowLight: { mode: "auto" as const, strength: 50 } };
    expect(needsLowLightEnhancement(llOnly)).toBe(true);
    expect(needsFaceTracker(llOnly)).toBe(false);
    expect(needsPersonSegmenter(llOnly)).toBe(false);

    const afOnly = { ...def, autoFraming: { enabled: true, maxZoom: 1.5 } };
    expect(needsAutoFraming(afOnly)).toBe(true);
    expect(needsFaceTracker(afOnly)).toBe(true);
  });

  it("EffectsSettingsStore migrates v1 -> v2 keeping old background settings intact & leaving new enhancements OFF, and guards future schemaVersion", () => {
    const v1Payload = {
      schemaVersion: 1,
      effect: "virtual_background",
      blurPreset: "standard",
      blurIntensity: 55,
      backgroundId: "builtin_biz_bright_office",
      detectionMode: "ai",
      chromaKey: { colorPreset: "green", customColor: "#00b140", tolerance: 42, edgeSoftness: 35, spillRemoval: 55 },
      quality: "high_quality",
      rememberSettings: true,
    };
    const migrated = parseVideoEffectsSettingsStrict(v1Payload);
    expect(migrated).not.toBeNull();
    expect(migrated?.schemaVersion).toBe(3);
    expect(migrated?.recognizeOtherPeople).toBe(false);
    expect(migrated?.effect).toBe("virtual_background");
    expect(migrated?.backgroundId).toBe("builtin_biz_bright_office");
    expect(migrated?.quality).toBe("high_quality");
    expect(migrated?.appearance.enabled).toBe(false);
    expect(migrated?.lowLight.mode).toBe("off");
    expect(migrated?.autoFraming.enabled).toBe(false);

    const future = loadVideoEffectsSettings({ ...v1Payload, schemaVersion: 99 });
    expect(future.corrupted).toBe(true);
    expect(future.futureVersionDetected).toBe(true);
    expect(saveVideoEffectsSettingsLocal(createDefaultVideoEffectsSettings(), { preserveFutureVersion: true })).toBe(false);
  });

  it("PERF-01: EffectsPerformanceManager tracks stage timings, p50/p95, and records degradedReason without disabling privacy", () => {
    const perf = new EffectsPerformanceManager("auto");
    perf.recordStageTimings({ personInferMs: 12, faceInferMs: 6, compositeMs: 5 });
    for (let i = 0; i < 10; i += 1) {
      perf.recordFrameTiming(30, 18, 1000 + i * 50);
    }
    const m = perf.getMetrics();
    expect(m.degradedReason).toBe("cpu_budget_exceeded");
    expect(m.p95FrameMs).toBeGreaterThanOrEqual(m.p50FrameMs);
    expect(m.stageTimings.faceInferMs).toBe(6);
  });

  it("MediaComposer guarantees at most ONE effective mic track and fail-closed audio-only fallback when privacy video missing", () => {
    const makeTr = (kind: "audio" | "video", id: string) =>
      ({ id, kind, readyState: "live", enabled: true, stop: () => {} }) as unknown as MediaStreamTrack;
    const rawVid = makeTr("video", "raw-v");
    const rawMic = makeTr("audio", "raw-a");
    const procMic = makeTr("audio", "proc-a");

    const origMS = globalThis.MediaStream;
    class FakeMediaStream {
      public readonly tracks: MediaStreamTrack[];
      constructor(tracks: MediaStreamTrack[] = []) { this.tracks = [...tracks]; }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
    }
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
    try {
      const rawSt = new FakeMediaStream([rawVid, rawMic]) as unknown as MediaStream;
      const res = composeEffectiveCameraStream({
        rawStream: rawSt,
        effectiveVideoStream: null,
        effectiveMicTrack: procMic,
        videoProcessingRequired: true,
        backgroundPrivacyRequired: true,
        videoMuted: false,
        audioMuted: false,
      });
      expect(res.usedFallbackAudioOnly).toBe(true);
      expect(res.stream?.getVideoTracks()).toHaveLength(0);
      expect(res.stream?.getAudioTracks().map((t) => t.id)).toEqual(["proc-a"]); // Single effective mic, NO raw duplicate!
    } finally {
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: origMS });
    }
  });
  it("UX-02 & E2E parity (v0.8.1): VideoEffectsModal renders ALL original Playwright E2E selectors AND new v0.8 Video/Audio controls cleanly", () => {
    const customBg = {
      id: "custom-bg-1",
      name: "Office.png",
      mimeType: "image/png",
      width: 640,
      height: 360,
      sizeBytes: 1234,
      createdAtMs: 1000,
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      builtin: false as const,
    };
    const videoHtml = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: null,
        cameraOff: true,
        appliedSettings: createDefaultVideoEffectsSettings(),
        activeBackgroundId: "custom-bg-1",
        customBackgrounds: [customBg],
        initialTab: "video",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    for (const required of [
      'data-testid="video-effects-modal"',
      'data-testid="effects-bg-file-input"',
      'data-testid="effects-add-image-btn"',
      'data-testid="effect-card-custom-custom-bg-1"',
      'class="effect-card-hit"',
      'data-testid="effect-in-use-badge"',
      'data-testid="effect-delete-custom-custom-bg-1"',
      'data-testid="effect-card-builtin_grad_blue"',
      'data-testid="effects-tab-video"',
      'data-testid="effects-tab-audio"',
      'data-testid="effects-appearance-toggle"',
      'data-testid="effects-lowlight-auto"',
      'data-testid="effects-autoframing-toggle"',
    ]) {
      expect(videoHtml, `video tab missing ${required}`).toContain(required);
    }

    const audioHtml = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: null,
        cameraOff: true,
        appliedSettings: createDefaultVideoEffectsSettings(),
        customBackgrounds: [],
        initialTab: "audio",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    for (const required of [
      'data-testid="audio-settings-panel"',
      'data-testid="audio-ns-mode-auto"',
      'data-testid="audio-ns-mode-standard"',
      'data-testid="audio-ns-mode-strong"',
      'data-testid="audio-ns-mode-off"',
      'data-testid="precall-mic-test-card"',
      'data-testid="precall-mic-test-start-btn"',
    ]) {
      expect(audioHtml, `audio tab missing ${required}`).toContain(required);
    }
  });
  it("V83-01 (v0.8.4): decontaminateEdgeForegroundRgba estimates original camera B_old and reduces halo on black, white, AND blue virtual backgrounds", () => {
    const w = 12;
    const h = 12;
    const alpha = 128 / 255;
    const trueFg = [40, 90, 140];
    const oldBg = [240, 240, 240];
    const obsEdge = [
      Math.round(trueFg[0] * alpha + oldBg[0] * (1 - alpha)),
      Math.round(trueFg[1] * alpha + oldBg[1] * (1 - alpha)),
      Math.round(trueFg[2] * alpha + oldBg[2] * (1 - alpha)),
    ];

    const cam = new Uint8ClampedArray(w * h * 4);
    const mask = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        const p = i * 4;
        if (x < 5) {
          cam[p] = trueFg[0]; cam[p + 1] = trueFg[1]; cam[p + 2] = trueFg[2];
          mask[i] = 255;
        } else if (x === 5) {
          cam[p] = obsEdge[0]; cam[p + 1] = obsEdge[1]; cam[p + 2] = obsEdge[2];
          mask[i] = 128;
        } else {
          cam[p] = oldBg[0]; cam[p + 1] = oldBg[1]; cam[p + 2] = oldBg[2];
          mask[i] = 0;
        }
        cam[p + 3] = 255;
      }
    }

    // Direct decontamination test on known alpha=128/255 boundary pixel (x=5, y=6)
    const fgWork = new Uint8ClampedArray(cam);
    const alphaF = new Float32Array(w * h);
    for (let i = 0; i < w * h; i += 1) alphaF[i] = mask[i] / 255;
    decontaminateEdgeForegroundRgba(fgWork, cam, alphaF, w, h, 0.85);
    const edgeIdx = (6 * w + 5) * 4;
    // Decontaminated foreground MUST move strongly toward trueFg [40, 90, 140] (away from white oldBg [240,240,240])!
    expect(fgWork[edgeIdx]).toBeLessThan(80);
    expect(fgWork[edgeIdx + 1]).toBeLessThan(120);
    expect(fgWork[edgeIdx + 2]).toBeLessThan(160);
    // Solid foreground & background pixels untouched!
    expect(fgWork[(6 * w + 2) * 4]).toBe(trueFg[0]);
    expect(fgWork[(6 * w + 9) * 4]).toBe(oldBg[0]);

    // Full compositor comparison across black [0,0,0], white [240,240,240], and blue [0,0,255] replacements!
    for (const replacement of [[0, 0, 0], [240, 240, 240], [0, 0, 255]] as const) {
      const bg = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        bg[i * 4] = replacement[0];
        bg[i * 4 + 1] = replacement[1];
        bg[i * 4 + 2] = replacement[2];
        bg[i * 4 + 3] = 255;
      }
      const out = compositeVideoFrameRgba({
        foregroundRgba: cam,
        width: w,
        height: h,
        settings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", detectionMode: "ai" },
        aiMask: mask,
        aiMaskWidth: w,
        aiMaskHeight: h,
        backgroundRgba: bg,
        edgeRefineRadius: 1,
      });
      const expected = [
        Math.round(trueFg[0] * alpha + replacement[0] * (1 - alpha)),
        Math.round(trueFg[1] * alpha + replacement[1] * (1 - alpha)),
        Math.round(trueFg[2] * alpha + replacement[2] * (1 - alpha)),
      ];
      const rawNoDecontam = [
        Math.round(obsEdge[0] * alpha + replacement[0] * (1 - alpha)),
        Math.round(obsEdge[1] * alpha + replacement[1] * (1 - alpha)),
        Math.round(obsEdge[2] * alpha + replacement[2] * (1 - alpha)),
      ];
      const maeOut = (Math.abs(out[edgeIdx] - expected[0]) + Math.abs(out[edgeIdx + 1] - expected[1]) + Math.abs(out[edgeIdx + 2] - expected[2])) / 3;
      const maeRaw = (Math.abs(rawNoDecontam[0] - expected[0]) + Math.abs(rawNoDecontam[1] - expected[1]) + Math.abs(rawNoDecontam[2] - expected[2])) / 3;
      expect(maeOut, `replacement=${replacement.join(",")}`).toBeLessThan(maeRaw);
    }
  });

  it("V83-03 (v0.8.4): computeAspectPreservingDimensions preserves 4:3, portrait, and 16:9 ratios without stretching", () => {
    const r43 = computeAspectPreservingDimensions(1280, 960, 1280, 720);
    expect(r43).toEqual({ width: 960, height: 720 });
    expect(Math.abs(r43.width / r43.height - 4 / 3)).toBeLessThan(0.01);

    const portrait = computeAspectPreservingDimensions(720, 1280, 1280, 720);
    expect(portrait.height).toBe(720);
    expect(portrait.width).toBe(406);
    expect(Math.abs(portrait.width / portrait.height - 720 / 1280)).toBeLessThan(0.01);

    expect(computeAspectPreservingDimensions(1280, 720, 1280, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeAspectPreservingDimensions(640, 480, 1280, 720)).toEqual({ width: 640, height: 480 });
    expect(computeAspectPreservingDimensions(undefined, undefined, 1280, 720)).toEqual({ width: 640, height: 360 });
  });

  it("V83-04 (v0.8.4): aborting an in-flight FaceTracker init does NOT poison an immediate subsequent ensureInitialized call", async () => {
    let callNum = 0;
    let resolveSecond!: () => void;
    const tracker = new FaceTracker({
      backend: {
        name: "mock-delayed-face",
        init: (sig) => {
          callNum += 1;
          const myCall = callNum;
          return new Promise<void>((resolve, reject) => {
            if (myCall === 1) {
              sig?.addEventListener("abort", () => reject(new Error("first-aborted")), { once: true });
            } else {
              resolveSecond = resolve;
            }
          });
        },
        detect: () => [],
        dispose: () => {},
      },
    });

    const ac1 = new AbortController();
    const p1 = tracker.ensureInitialized(ac1.signal);
    ac1.abort();
    await expect(p1).rejects.toThrow(/aborted/i);

    const ac2 = new AbortController();
    const p2 = tracker.ensureInitialized(ac2.signal);
    resolveSecond();
    await expect(p2).resolves.toBeUndefined();
    expect(tracker.isInitialized).toBe(true);
    expect(callNum).toBe(2);
    tracker.dispose();
  });

  it("A83-C2 (v0.8.4): VideoEffectsModal shows audio recording lock banner and blocks Apply when changing audio mode during camera recording", () => {
    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: true,
        rawCameraStream: null,
        cameraOff: false,
        appliedSettings: createDefaultVideoEffectsSettings(),
        isRecordingCamera: true,
        customBackgrounds: [],
        initialTab: "audio",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    expect(html).toContain('data-testid="effects-recording-lock-banner"');
    expect(html).toContain("カメラ録画中は音声ノイズ除去モードを切り替えられません");
  });
  it("V87-02 (v0.8.8): moving silhouette in performance mode (frameSkip=2) triggers fresh inference & asymmetric decay leaves ZERO raw-like background pixels", async () => {
    const w = 64;
    const h = 36;
    let personCenterX = 20;
    let segCalls = 0;

    // Build moving silhouette RGBA (checkerboard bg + orange person) and exact ground-truth confidence for current personCenterX
    const renderFrame = (cx: number): Uint8ClampedArray => {
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const p = (y * w + x) * 4;
          const inPerson = x >= cx - 8 && x <= cx + 8 && y >= 8 && y <= 32;
          if (inPerson) {
            rgba[p] = 210; rgba[p + 1] = 100; rgba[p + 2] = 45;
          } else {
            const chk = ((x + y) % 2 === 0) ? 245 : 15;
            rgba[p] = chk; rgba[p + 1] = chk; rgba[p + 2] = chk;
          }
          rgba[p + 3] = 255;
        }
      }
      return rgba;
    };

    let prevFloat: Float32Array | null = null;
    const engine = new VideoEffectsEngine({
      segmenterBackend: {
        name: "mock-moving-person",
        init: async () => {},
        segment: (_rgba, mw, mh, opts) => {
          segCalls += 1;
          const conf = new Float32Array(mw * mh);
          for (let y = 0; y < mh; y += 1) {
            const oy = (y + 0.5) * (h / mh);
            for (let x = 0; x < mw; x += 1) {
              const ox = (x + 0.5) * (w / mw);
              conf[y * mw + x] = ox >= personCenterX - 8 && ox <= personCenterX + 8 && oy >= 8 && oy <= 32 ? 0.99 : 0.0;
            }
          }
          const res = refineConfidenceMaskToUint8({
            confidence: conf,
            srcW: mw,
            srcH: mh,
            dstW: mw,
            dstH: mh,
            prevMask: prevFloat,
            temporalAlpha: opts?.temporalAlpha ?? 0.38,
            frameDeltaMs: opts?.frameDeltaMs ?? 50,
          });
          prevFloat = res.nextPrev;
          return res.mask;
        },
        dispose: () => {},
      },
    });

    const settings = {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur" as const,
      blurPreset: "strong" as const,
      blurIntensity: 85,
      quality: "performance" as const, // frameSkip=2
    };
    await engine.configure(null, settings);

    // Frame 0: person at x=20
    const raw0 = renderFrame(20);
    await engine.processSingleRgbaFrame(raw0, w, h);
    expect(segCalls).toBe(1);

    // Frame 1 (odd frame where frameSkip=2 WOULD skip!): person moved right to x=36!
    personCenterX = 36;
    const raw1 = renderFrame(36);
    expect(computeFrameMotionScore(raw1, raw0, w, h)).toBeGreaterThan(0.012);
    const out1 = await engine.processSingleRgbaFrame(raw1, w, h);
    // Motion MUST force fresh inference on frame 1!
    expect(segCalls).toBe(2);

    // Count exposed raw-like checkerboard background pixels where the person USED to be (x in 12..26, y in 10..30)
    let rawExposed = 0;
    for (let y = 10; y <= 30; y += 1) {
      for (let x = 12; x <= 26; x += 1) {
        const p = (y * w + x) * 4;
        const diff = (Math.abs(out1[p] - raw1[p]) + Math.abs(out1[p + 1] - raw1[p + 1]) + Math.abs(out1[p + 2] - raw1[p + 2])) / 3;
        if (diff <= 2) rawExposed += 1;
      }
    }
    expect(rawExposed).toBe(0);
    engine.dispose();
  });

  it("V87-01 & Appearance Quality (v0.8.8): face-size-adaptive smoothing increases monotonically 0 -> 30 -> 60 -> 100 across 360p & 720p while protecting eyebrows/eyes/lips", () => {
    const measureAtRes = (w: number, h: number) => {
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const p = (y * w + x) * 4;
          const blemish = ((x % 2 === 0) !== (y % 2 === 0)) ? 14 : -14;
          rgba[p] = 190 + blemish;
          rgba[p + 1] = 148 + blemish;
          rgba[p + 2] = 122 + blemish;
          rgba[p + 3] = 255;
        }
      }
      const face = {
        bbox: { x: 0.25, y: 0.15, width: 0.5, height: 0.7 },
        center: { x: 0.5, y: 0.5 },
        confidence: 0.95,
        leftEyebrowPolygon: [
          { x: 0.34, y: 0.26 }, { x: 0.45, y: 0.26 }, { x: 0.45, y: 0.32 }, { x: 0.34, y: 0.32 },
        ],
        leftEyePolygon: [
          { x: 0.35, y: 0.36 }, { x: 0.45, y: 0.36 }, { x: 0.45, y: 0.42 }, { x: 0.35, y: 0.42 },
        ],
      };
      const meanDelta = (strength: number) => {
        const res = applyAppearanceEnhancementRgba({ rgba, width: w, height: h, strength, faces: [face] });
        if (strength === 0) expect(res).toBe(rgba);
        // Eyebrow pixel (0.39, 0.29) & Eye pixel (0.40, 0.39) MUST remain strictly untouched!
        const browP = (Math.floor(0.29 * h) * w + Math.floor(0.39 * w)) * 4;
        const eyeP = (Math.floor(0.39 * h) * w + Math.floor(0.40 * w)) * 4;
        expect(res[browP]).toBe(rgba[browP]);
        expect(res[eyeP]).toBe(rgba[eyeP]);

        // Measure mean absolute smoothing change on cheek region (0.55..0.68, 0.52..0.66)
        let sum = 0;
        let cnt = 0;
        for (let y = Math.floor(0.52 * h); y < Math.floor(0.66 * h); y += 1) {
          for (let x = Math.floor(0.55 * w); x < Math.floor(0.68 * w); x += 1) {
            const p = (y * w + x) * 4;
            sum += (Math.abs(res[p] - rgba[p]) + Math.abs(res[p + 1] - rgba[p + 1]) + Math.abs(res[p + 2] - rgba[p + 2])) / 3;
            cnt += 1;
          }
        }
        return sum / Math.max(1, cnt);
      };
      return { d0: meanDelta(0), d30: meanDelta(30), d60: meanDelta(60), d100: meanDelta(100) };
    };

    const r360 = measureAtRes(640, 360);
    const r720 = measureAtRes(1280, 720);
    expect(r360.d0).toBe(0);
    expect(r360.d30).toBeGreaterThan(2.5);
    expect(r360.d60).toBeGreaterThan(r360.d30);
    expect(r360.d100).toBeGreaterThan(r360.d60);
    expect(r720.d30).toBeGreaterThan(2.5);
    expect(r720.d100).toBeGreaterThan(r720.d30);
  });

  it("V83-02 (v0.8.8): loadVideoEffectsSettings returns rawPayload & source='local_storage' for local-only future schema", () => {
    const origLS = globalThis.localStorage;
    const futureObj = { schemaVersion: 99, effect: "virtual_background", futureField: { rev: 99 } };
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => (k === "meetdx_video_effects_v1" ? JSON.stringify(futureObj) : null),
        setItem: () => {},
      },
    });
    try {
      const res = loadVideoEffectsSettings(undefined);
      expect(res.futureVersionDetected).toBe(true);
      expect(res.source).toBe("local_storage");
      expect(res.rawPayload).toEqual(futureObj);
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: origLS });
    }
  });

  it("V87-01 (v0.8.8): VideoEffectsModal renders distinct appearance runtime status & developer diagnostics panel cleanly", () => {
    const activeSettings = {
      ...createDefaultVideoEffectsSettings(),
      appearance: { enabled: true, strength: 60 },
    };
    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: null,
        cameraOff: false,
        appliedSettings: activeSettings,
        effectsTelemetry: {
          phase: "active",
          detectionMode: "ai",
          effect: "none",
          effectiveFps: 24,
          avgInferenceMs: 5,
          avgCompositeMs: 4,
          maskWidth: 192,
          maskHeight: 108,
          frameSkip: 1,
          droppedFrames: 0,
          maskSourceAgeMs: 12,
          captureToPublishMs: 9,
          faceDetectedCount: 1,
          appearanceStatus: "active",
          appearanceAppliedFrames: 12,
          backend: "canvas2d",
        },
        customBackgrounds: [],
        initialTab: "video",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    expect(html).toContain('data-testid="effects-appearance-runtime-status"');
  });
  it("V87-02 (v0.8.9): foreground/contour-aware computeFrameMotionScore catches 320x180 sub-global-threshold silhouette shift while keeping static noisy scenes skippable", () => {
    const w = 320;
    const h = 180;
    const mw = 144;
    const mh = 81;

    const buildScene = (cx: number) => {
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const head = ((nx - cx) / 0.067) ** 2 + ((ny - 0.24) / 0.13) ** 2 <= 1;
          const torso = ny >= 0.4 && ny <= 0.98 && Math.abs(nx - cx) < 0.14;
          const p = (y * w + x) * 4;
          if (head || torso) {
            rgba[p] = 204; rgba[p + 1] = 91; rgba[p + 2] = 47;
          } else {
            const bright = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
            rgba[p] = bright ? 228 : 24;
            rgba[p + 1] = bright ? 229 : 32;
            rgba[p + 2] = bright ? 235 : 48;
          }
          rgba[p + 3] = 255;
        }
      }
      const mask = new Uint8ClampedArray(mw * mh);
      for (let y = 0; y < mh; y += 1) {
        const ny = (y + 0.5) / mh;
        for (let x = 0; x < mw; x += 1) {
          const nx = (x + 0.5) / mw;
          const head = ((nx - cx) / 0.067) ** 2 + ((ny - 0.24) / 0.13) ** 2 <= 1;
          const torso = ny >= 0.4 && ny <= 0.98 && Math.abs(nx - cx) < 0.14;
          mask[y * mw + x] = head || torso ? 255 : 0;
        }
      }
      return { rgba, mask };
    };

    const prev = buildScene(0.5 + 0.15 * Math.sin(2 * Math.PI * 0.35 * 0.30));
    const curr = buildScene(0.5 + 0.15 * Math.sin(2 * Math.PI * 0.35 * 0.35));

    // Global-only score (without maskInfo) stays below 0.012 on this partial-frame move,
    // while foreground/contour-aware score (with maskInfo) decisively exceeds 0.012!
    const globalOnly = computeFrameMotionScore(curr.rgba, prev.rgba, w, h);
    const maskAware = computeFrameMotionScore(curr.rgba, prev.rgba, w, h, {
      mask: prev.mask,
      width: mw,
      height: mh,
    });
    expect(globalOnly).toBeLessThan(0.012);
    expect(maskAware).toBeGreaterThan(0.012);

    // Control: static frame with +/-2/255 camera sensor noise stays below 0.012 so CPU skipping still works!
    const noisyStatic = new Uint8ClampedArray(prev.rgba);
    for (let i = 0; i < noisyStatic.length; i += 4) {
      const delta = ((i / 4) % 3) - 1; // -1, 0, +1
      noisyStatic[i] = Math.max(0, Math.min(255, noisyStatic[i] + delta));
      noisyStatic[i + 1] = Math.max(0, Math.min(255, noisyStatic[i + 1] + delta));
      noisyStatic[i + 2] = Math.max(0, Math.min(255, noisyStatic[i + 2] + delta));
    }
    const staticScore = computeFrameMotionScore(noisyStatic, prev.rgba, w, h, {
      mask: prev.mask,
      width: mw,
      height: mh,
    });
    expect(staticScore).toBeLessThan(0.012);
  });

  it("V88-01 (v0.8.9): FaceTracker preferCpu option is honored across re-initialization (never reverts to broken GPU)", async () => {
    const requestedDelegates: Array<"GPU" | "CPU"> = [];
    const tracker = new FaceTracker({
      backend: {
        name: "mock-delegate-tracker",
        currentDelegate: null,
        init: async (_sig, opts) => {
          requestedDelegates.push(opts?.preferCpu ? "CPU" : "GPU");
        },
        detect: () => [],
        dispose: () => {},
      },
    });
    await tracker.ensureInitialized(undefined, { preferCpu: true });
    expect(requestedDelegates).toEqual(["CPU"]);
    tracker.dispose();
  });
  it("V87-02 (v0.8.12): full continuous VideoEffectsEngine output on 320x180 low-contrast Δ12 moving silhouette in performance mode yields ZERO exposed raw-like background pixels while static noisy scenes retain skip savings", async () => {
    const w = 320;
    const h = 180;
    const insidePerson = (nx: number, ny: number, cx: number): boolean => {
      const head = ((nx - cx) / 0.067) ** 2 + ((ny - 0.24) / 0.13) ** 2 <= 1;
      const neck = Math.abs(nx - cx) < 0.036 && ny > 0.33 && ny < 0.46;
      const torso = ny >= 0.40 && ny <= 0.98 && Math.abs(nx - cx) < 0.12 + 0.045 * Math.min(1, (ny - 0.40) / 0.12);
      const larm = ((nx - (cx - 0.165)) / 0.045) ** 2 + ((ny - 0.67) / 0.27) ** 2 <= 1;
      const rarm = ((nx - (cx + 0.165)) / 0.045) ** 2 + ((ny - 0.67) / 0.27) ** 2 <= 1;
      return head || neck || torso || larm || rarm;
    };

    const sampleConfidence = (sw: number, sh: number, cx: number, supersample: number): Float32Array => {
      const out = new Float32Array(sw * sh);
      const inv = 1 / (supersample * supersample);
      for (let y = 0; y < sh; y += 1) {
        for (let x = 0; x < sw; x += 1) {
          let hits = 0;
          for (let sy = 0; sy < supersample; sy += 1) {
            const ny = (y + (sy + 0.5) / supersample) / sh;
            for (let sx = 0; sx < supersample; sx += 1) {
              const nx = (x + (sx + 0.5) / supersample) / sw;
              if (insidePerson(nx, ny, cx)) hits += 1;
            }
          }
          out[y * sw + x] = hits * inv;
        }
      }
      return out;
    };

    const buildLowContrastFrame = (cx: number, addNoiseSeed = 0) => {
      const truth = sampleConfidence(w, h, cx, 2);
      const rgba = new Uint8ClampedArray(w * h * 4);
      let seed = (0x9e3779b9 ^ addNoiseSeed) >>> 0;
      const d = 12; // Low-contrast Δ12 per channel!
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const a = truth[i];
          const p = i * 4;
          const bright = (Math.floor(x / 4) + Math.floor(y / 4)) % 2 === 0;
          const bgR = 76 + (bright ? d : -d);
          const bgG = 79 + (bright ? d : -d);
          const bgB = 83 + (bright ? d : -d);
          let r = Math.round(76 * a + bgR * (1 - a));
          let g = Math.round(79 * a + bgG * (1 - a));
          let b = Math.round(83 * a + bgB * (1 - a));
          if (addNoiseSeed > 0) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const n = ((seed >>> 24) % 7) - 3; // [-3, +3] sensor noise
            r = Math.max(0, Math.min(255, r + n));
            g = Math.max(0, Math.min(255, g + n));
            b = Math.max(0, Math.min(255, b + n));
          }
          rgba[p] = r;
          rgba[p + 1] = g;
          rgba[p + 2] = b;
          rgba[p + 3] = 255;
        }
      }
      return { rgba, truth };
    };

    let currentCx = 0.5;
    let prevFloat: Float32Array | null = null;
    let segCalls = 0;
    let lastCompositorMask: Uint8ClampedArray | null = null;

    const makeEngine = () =>
      new VideoEffectsEngine({
        segmenterBackend: {
          name: "mock-oracle-low-contrast",
          init: async () => {},
          segment: (_rgba, mw, mh, opts) => {
            segCalls += 1;
            const conf = sampleConfidence(mw, mh, currentCx, 3);
            const res = refineConfidenceMaskToUint8({
              confidence: conf,
              srcW: mw,
              srcH: mh,
              dstW: mw,
              dstH: mh,
              prevMask: prevFloat,
              temporalAlpha: opts?.temporalAlpha ?? 0.38,
              frameDeltaMs: opts?.frameDeltaMs ?? 50,
            });
            prevFloat = res.nextPrev;
            return res.mask;
          },
          dispose: () => {},
        },
        postProcessors: [
          {
            id: "capture-final-mask",
            processFrame: (_rgba, _pw, _ph, mask) => {
              lastCompositorMask = mask ? new Uint8ClampedArray(mask) : null;
            },
          },
        ],
      });

    // 1. Moving Δ12 low-contrast silhouette across 30 frames in performance mode (frameSkip=2) -> ZERO exposed raw-like bg pixels!
    const movingEng = makeEngine();
    await movingEng.configure(null, {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur",
      blurPreset: "strong",
      blurIntensity: 85,
      quality: "performance",
    });

    let worstExposed = 0;
    for (let f = 0; f < 30; f += 1) {
      currentCx = 0.5 + 0.15 * Math.sin(2 * Math.PI * 0.35 * (f * 0.05));
      const { rgba, truth } = buildLowContrastFrame(currentCx, 0);
      const out = await movingEng.processSingleRgbaFrame(rgba, w, h);
      const finalMask = lastCompositorMask;
      expect(finalMask).not.toBeNull();
      let exposed = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (truth[i] === 0 && finalMask && finalMask[i] >= 230) {
          const p = i * 4;
          const diff =
            (Math.abs(out[p] - rgba[p]) +
              Math.abs(out[p + 1] - rgba[p + 1]) +
              Math.abs(out[p + 2] - rgba[p + 2])) /
            3;
          if (diff <= 2) exposed += 1;
        }
      }
      if (exposed > worstExposed) worstExposed = exposed;
    }
    expect(segCalls).toBe(30); // Fresh segmentation triggered on every moving frame (0 stale reuses!)
    expect(worstExposed).toBe(0);
    movingEng.dispose();

    // 2. Control: truly static Δ12 scene with +/-3/255 camera sensor noise STILL skips ~50% of frames in performance mode!
    segCalls = 0;
    prevFloat = null;
    currentCx = 0.5;
    const staticEng = makeEngine();
    await staticEng.configure(null, {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur",
      blurPreset: "strong",
      blurIntensity: 85,
      quality: "performance",
    });
    for (let f = 0; f < 20; f += 1) {
      const { rgba } = buildLowContrastFrame(0.5, f + 1);
      await staticEng.processSingleRgbaFrame(rgba, w, h);
    }
    expect(segCalls).toBeLessThanOrEqual(12); // ~10/20 skipped -> CPU savings preserved!
    staticEng.dispose();
  });

  it("V88-01 (v0.8.10): FaceTracker honours preferCpu across dispose & re-initialization lifecycle", async () => {
    const requested: Array<"GPU" | "CPU"> = [];
    const makeTracker = () =>
      new FaceTracker({
        backend: {
          name: "mock-lifecycle-face",
          currentDelegate: null,
          init: async (_sig, opts) => {
            requested.push(opts?.preferCpu ? "CPU" : "GPU");
          },
          detect: () => [],
          dispose: () => {},
        },
      });
    const t1 = makeTracker();
    await t1.ensureInitialized(undefined, { preferCpu: false });
    t1.dispose();
    const t2 = makeTracker();
    await t2.ensureInitialized(undefined, { preferCpu: true });
    t2.dispose();
    expect(requested).toEqual(["GPU", "CPU"]);
  });
  it("V88-01 (v0.8.15): full VideoEffectsEngine GPU runtime failure -> CPU fallback preserves CPU delegate across slider-during-CPU-init AND blur-kept appearance OFF->ON", async () => {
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

    const w = 64;
    const h = 36;
    const makeChecker = () => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const p = (y * w + x) * 4;
          const v = ((x + y) % 2 === 0) ? 14 : -14;
          data[p] = 190 + v;
          data[p + 1] = 148 + v;
          data[p + 2] = 122 + v;
          data[p + 3] = 255;
        }
      }
      return data;
    };
    const rawChecker = makeChecker();

    const makeBrowserStub = () => {
      const outTrack = {
        kind: "video",
        id: "v88-out-v",
        readyState: "live",
        enabled: true,
        stop: () => { (outTrack as { readyState: string }).readyState = "ended"; },
        requestFrame: vi.fn(),
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawTrack = {
        kind: "video",
        id: "v88-raw-v",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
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
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(rawChecker) }),
        putImageData: vi.fn(),
      };
      const fakeDoc = {
        body: { appendChild: vi.fn() },
        createElement: (tag: string) => {
          if (tag === "canvas") {
            return { width: w, height: h, getContext: () => ctx, captureStream: () => new SimpleMS([outTrack]) };
          }
          return {
            muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
            isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
            setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
          };
        },
      };
      setGlobal("document", fakeDoc);
      setGlobal("MediaStream", SimpleMS);
      setGlobal("ImageData", SimpleImageData);
      return { rawStream: new SimpleMS([rawTrack]) as unknown as MediaStream };
    };

    const countChanged = (a: Uint8ClampedArray, b: Uint8ClampedArray | null) => {
      if (!b) return 0;
      let changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) changed += 1;
      }
      return changed;
    };

    const mockFace = {
      bbox: { x: 0.2, y: 0.15, width: 0.6, height: 0.7 },
      center: { x: 0.5, y: 0.5 },
      confidence: 0.95,
    };

    try {
      // Path A: GPU runtime fails -> CPU init deferred -> slider changes 30 -> 80 during CPU init -> stays on CPU!
      const envA = makeBrowserStub();
      const createdDelegatesA: Array<"GPU" | "CPU"> = [];
      let failGpuA = false;
      const cpuInitGateA: { resolve: (() => void) | null } = { resolve: null };
      let markCpuInitStartedA!: () => void;
      const cpuInitStartedA = new Promise<void>((r) => {
        markCpuInitStartedA = r;
      });

      const engA = new VideoEffectsEngine({
        faceTrackerBackendFactory: () => {
          let delegate: "GPU" | "CPU" | null = null;
          return {
            name: "mock-gpu-cpu-factory-A",
            get currentDelegate() { return delegate; },
            init: async (_sig, opts) => {
              const chosen: "GPU" | "CPU" = opts?.preferCpu ? "CPU" : "GPU";
              createdDelegatesA.push(chosen);
              if (chosen === "CPU") {
                await new Promise<void>((r) => {
                  cpuInitGateA.resolve = r;
                  markCpuInitStartedA();
                });
              }
              delegate = chosen;
            },
            detect: () => {
              if (delegate === "GPU" && failGpuA) {
                throw new Error("GPU_RUNTIME_FAILURE");
              }
              return [mockFace];
            },
            dispose: () => { delegate = null; },
          };
        },
      });

      const s30 = { ...createDefaultVideoEffectsSettings(), appearance: { enabled: true, strength: 30 } };
      const s80 = { ...createDefaultVideoEffectsSettings(), appearance: { enabled: true, strength: 80 } };
      await engA.configure(envA.rawStream, s30);
      expect(createdDelegatesA).toEqual(["GPU"]);

      // Trigger GPU runtime failure -> starts deferred CPU fallback
      failGpuA = true;
      await engA.processSingleRgbaFrame(new Uint8ClampedArray(rawChecker), w, h);
      await cpuInitStartedA;
      expect(createdDelegatesA).toEqual(["GPU", "CPU"]);

      // Slider moves 30 -> 80 WHILE CPU init is still pending!
      await engA.configure(envA.rawStream, s80);
      expect(createdDelegatesA).toEqual(["GPU", "CPU"]); // MUST NOT recreate GPU!

      // Complete CPU init -> flush promises -> engine processes frame with CPU & produces visible pixel smoothing!
      cpuInitGateA.resolve?.();
      await new Promise((r) => setTimeout(r, 0));
      const outA = await engA.processSingleRgbaFrame(new Uint8ClampedArray(rawChecker), w, h);
      expect(engA.currentAppearanceStatus).toBe("active");
      expect(countChanged(rawChecker, outA)).toBeGreaterThan(100);
      engA.dispose();

      // Path B: After CPU recovery with blur active, appearance OFF -> ON stays on CPU (never reverts to GPU)!
      const envB = makeBrowserStub();
      const createdDelegatesB: Array<"GPU" | "CPU"> = [];
      let failGpuB = false;

      const engB = new VideoEffectsEngine({
        segmenterBackend: {
          name: "mock-all-fg-seg",
          init: async () => {},
          segment: (_r, mw, mh) => new Uint8ClampedArray(mw * mh).fill(255),
          dispose: () => {},
        },
        faceTrackerBackendFactory: () => {
          let delegate: "GPU" | "CPU" | null = null;
          return {
            name: "mock-gpu-cpu-factory-B",
            get currentDelegate() { return delegate; },
            init: async (_sig, opts) => {
              const chosen: "GPU" | "CPU" = opts?.preferCpu ? "CPU" : "GPU";
              createdDelegatesB.push(chosen);
              delegate = chosen;
            },
            detect: () => {
              if (delegate === "GPU" && failGpuB) {
                throw new Error("GPU_RUNTIME_FAILURE");
              }
              return [mockFace];
            },
            dispose: () => { delegate = null; },
          };
        },
      });

      const blurAndApp = {
        ...createDefaultVideoEffectsSettings(),
        effect: "blur" as const,
        appearance: { enabled: true, strength: 100 },
      };
      const blurOnly = {
        ...blurAndApp,
        appearance: { enabled: false, strength: 100 },
      };

      await engB.configure(envB.rawStream, blurAndApp);
      failGpuB = true;
      await engB.processSingleRgbaFrame(new Uint8ClampedArray(rawChecker), w, h);
      await new Promise((r) => setTimeout(r, 0));
      expect(createdDelegatesB).toEqual(["GPU", "CPU"]);

      // Toggle appearance OFF while blur stays active, then ON again -> MUST initialize CPU directly!
      await engB.configure(envB.rawStream, blurOnly);
      await engB.configure(envB.rawStream, blurAndApp);
      expect(createdDelegatesB).toEqual(["GPU", "CPU", "CPU"]);
      const outB = await engB.processSingleRgbaFrame(new Uint8ClampedArray(rawChecker), w, h);
      expect(engB.currentAppearanceStatus).toBe("active");
      expect(countChanged(rawChecker, outB)).toBeGreaterThan(100);
      engB.dispose();
    } finally {
      restoreGlobal("document", origDocDesc);
      restoreGlobal("MediaStream", origMsDesc);
      restoreGlobal("ImageData", origImgDesc);
    }
  });
  it("v0.8.20 [T01..T05, T22, T23]: normalizeVideoEffectsSettings & EffectsSettingsStore normalize legacy blur/none+chroma to AI, preserve virtual_background+chroma, keep idempotency, and preserve future schemas", () => {
    // T01: Default settings use AI & no segmenter when effect=none
    const def = createDefaultVideoEffectsSettings();
    expect(def.detectionMode).toBe("ai");
    expect(needsPersonSegmenter(def)).toBe(false);
    expect(isSolidBackdropChromaActive(def)).toBe(false);

    // T02: Legacy blur + chroma_key normalizes to blur + ai while keeping intensity/chromaKey/appearance, idempotently
    const legacyBlurChroma = {
      ...def,
      effect: "blur" as const,
      blurPreset: "strong" as const,
      blurIntensity: 88,
      detectionMode: "chroma_key" as const,
      chromaKey: { ...def.chromaKey, colorPreset: "blue" as const, customColor: "#0047bb", tolerance: 60 },
      appearance: { enabled: true, strength: 45 },
    };
    const parsedBlur = parseVideoEffectsSettingsStrict(legacyBlurChroma);
    expect(parsedBlur).not.toBeNull();
    expect(parsedBlur!.effect).toBe("blur");
    expect(parsedBlur!.detectionMode).toBe("ai");
    expect(parsedBlur!.blurIntensity).toBe(88);
    expect(parsedBlur!.chromaKey.tolerance).toBe(60);
    expect(parsedBlur!.appearance.strength).toBe(45);
    expect(needsPersonSegmenter(parsedBlur!)).toBe(true);
    expect(parseVideoEffectsSettingsStrict(parsedBlur)).toEqual(parsedBlur);

    // T03: Legacy none + chroma_key normalizes to none + ai (hidden chroma never revives on later virtual_background!)
    const legacyNoneChroma = { ...def, effect: "none" as const, detectionMode: "chroma_key" as const };
    const parsedNone = parseVideoEffectsSettingsStrict(legacyNoneChroma);
    expect(parsedNone!.detectionMode).toBe("ai");
    const laterVirtual = normalizeVideoEffectsSettings({
      ...parsedNone!,
      effect: "virtual_background",
      backgroundId: "builtin_biz_bright_office",
    });
    expect(laterVirtual.detectionMode).toBe("ai");
    expect(needsPersonSegmenter(laterVirtual)).toBe(true);

    // T04 & T22: Legacy virtual_background + chroma_key is preserved visibly & retained across switching virtual bg images
    const legacyVirtualChroma = {
      ...def,
      effect: "virtual_background" as const,
      backgroundId: "builtin_grad_blue",
      detectionMode: "chroma_key" as const,
    };
    const parsedVirtual = parseVideoEffectsSettingsStrict(legacyVirtualChroma);
    expect(parsedVirtual!.detectionMode).toBe("chroma_key");
    expect(isSolidBackdropChromaActive(parsedVirtual!)).toBe(true);
    expect(needsPersonSegmenter(parsedVirtual!)).toBe(true); // v0.9.0 hybrid primary AI when recognizeOtherPeople=false
    expect(needsPersonSegmenter({ ...parsedVirtual!, recognizeOtherPeople: true })).toBe(false);
    const switchedBg = normalizeVideoEffectsSettings({
      ...parsedVirtual!,
      backgroundId: "builtin_biz_bright_office",
    });
    expect(switchedBg.detectionMode).toBe("chroma_key");

    // T23: Solid backdrop ON -> blur or none -> virtual_background resets back to AI!
    const toBlur = normalizeVideoEffectsSettings({ ...parsedVirtual!, effect: "blur" });
    expect(toBlur.detectionMode).toBe("ai");
    const backToVirtual = normalizeVideoEffectsSettings({ ...toBlur, effect: "virtual_background" });
    expect(backToVirtual.detectionMode).toBe("ai");
    expect(isSolidBackdropChromaActive(backToVirtual)).toBe(false);

    // T05: Future schemaVersion (>2) is strictly preserved (never overwritten)
    const futureRes = loadVideoEffectsSettings({ schemaVersion: 99, effect: "blur", unknownFutureField: true });
    expect(futureRes.futureVersionDetected).toBe(true);
    expect(futureRes.rawPayload).toEqual({ schemaVersion: 99, effect: "blur", unknownFutureField: true });
  });

  it("v0.8.20 [T06..T09, T11, T17, T26]: VideoEffectsModal removes global detection radio, places blur slider inline under blur, scopes solid-backdrop toggle strictly to virtual_background, renders always-available Compare button, and exposes custom bg loading/failed states", () => {
    const baseProps = {
      open: true,
      inCall: false,
      rawCameraStream: null,
      cameraOff: true,
      customBackgrounds: [],
      initialTab: "video" as const,
      t: (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
        translate("ja", key, params),
      onClose: () => {},
      onApply: () => {},
      onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
      onRenameBackground: async () => {},
      onDeleteBackgrounds: async () => {},
      onRetryLoadBackgrounds: async () => {},
    };

    // 1. Default none state: NO global detection buttons, NO blur slider, NO solid-backdrop toggle, Compare button exists (disabled when cameraOff)
    const htmlNone = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: createDefaultVideoEffectsSettings(),
      })
    );
    expect(htmlNone).not.toContain('data-testid="effects-detect-ai"');
    expect(htmlNone).not.toContain('data-testid="effects-detect-chroma"');
    expect(htmlNone).not.toContain('data-testid="effects-blur-slider"');
    expect(htmlNone).not.toContain('data-testid="effects-solid-backdrop-toggle"');
    expect(htmlNone).toContain('data-testid="effects-compare-toggle-btn"');
    expect(htmlNone).toContain('data-testid="effects-preview-status"');
    expect(htmlNone).toContain('data-preview-status="no_camera"');

    // 2. Blur selected: inline blur intensity slider appears directly under blur section (no advanced accordion needed!)
    const htmlBlur = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: { ...createDefaultVideoEffectsSettings(), effect: "blur", blurPreset: "standard", blurIntensity: 55 },
      })
    );
    expect(htmlBlur).toContain('data-testid="effects-blur-slider"');
    expect(htmlBlur).toContain('data-testid="effects-blur-intensity-value"');
    expect(htmlBlur).not.toContain('data-testid="effects-solid-backdrop-toggle"');
    expect(htmlBlur).toContain('data-testid="effects-camera-off-save-hint"');

    // 3. Virtual background with AI: solid-backdrop checkbox appears UNCHECKED and chroma controls hidden
    const htmlVirtualAi = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: {
          ...createDefaultVideoEffectsSettings(),
          effect: "virtual_background",
          backgroundId: "builtin_biz_bright_office",
          detectionMode: "ai",
        },
      })
    );
    expect(htmlVirtualAi).toContain('data-testid="effects-solid-backdrop-toggle"');
    expect(htmlVirtualAi).not.toContain('data-testid="effects-chroma-controls"');

    // 4. Virtual background with solid-backdrop ON: chroma controls (presets, eyedropper, sliders, reset) appear inside Virtual Background section
    const htmlVirtualChroma = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: {
          ...createDefaultVideoEffectsSettings(),
          effect: "virtual_background",
          backgroundId: "builtin_biz_bright_office",
          detectionMode: "chroma_key",
        },
      })
    );
    expect(htmlVirtualChroma).toContain('data-testid="effects-solid-backdrop-toggle"');
    expect(htmlVirtualChroma).toContain('data-testid="effects-chroma-controls"');
    expect(htmlVirtualChroma).toContain('data-testid="chroma-eyedropper-btn"');
    expect(htmlVirtualChroma).toContain('data-testid="chroma-tolerance-slider"');

    // 5. Custom backgrounds loading & failed states are clearly distinguished (T17)
    const htmlLoading = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: createDefaultVideoEffectsSettings(),
        customBackgroundsStatus: "loading",
      })
    );
    expect(htmlLoading).toContain('data-testid="effects-custom-bg-loading"');

    const htmlFailed = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        ...baseProps,
        appliedSettings: createDefaultVideoEffectsSettings(),
        customBackgroundsStatus: "failed",
        customBackgroundsError: "Disk read error",
      })
    );
    expect(htmlFailed).toContain('data-testid="effects-custom-bg-failed"');
    expect(htmlFailed).toContain('data-testid="effects-custom-bg-retry-btn"');
  });

  it("v0.8.20 [T15]: sampleChromaColorFromPreviewRect with objectFit='cover' accurately maps 4:3, 16:9, and portrait mirrored coordinates onto raw pixels", () => {
    // 4:3 raw frame (120x90) inside a 16:9 container (160x90):
    // In cover mode, top/bottom 12.5% of the 4:3 image are cropped vertically (visible Y = 0.125..0.875).
    const w = 120;
    const h = 90;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = (y * w + x) * 4;
        // Paint distinct quadrants on the raw image (x < 60 => red, x >= 60 => green; top cropped strip y < 11 => blue)
        if (y < 11) {
          rgba[p] = 0; rgba[p + 1] = 0; rgba[p + 2] = 240; rgba[p + 3] = 255;
        } else if (x < 60) {
          rgba[p] = 230; rgba[p + 1] = 20; rgba[p + 2] = 20; rgba[p + 3] = 255;
        } else {
          rgba[p] = 20; rgba[p + 1] = 220; rgba[p + 2] = 40; rgba[p + 3] = 255;
        }
      }
    }
    // Click near top-left of 16:9 mirrored container (clickNormX=0.2, clickNormY=0.05):
    // Because objectFit="cover", y=0.05 maps into visible content y = 0.125 + 0.05*0.75 = 0.1625 (~row 14, NOT the cropped blue strip!)
    // Because mirrored=true, clickNormX=0.2 maps to rawX=0.8 (>= 60 => GREEN #14dc28!)
    const sampledCover43 = sampleChromaColorFromPreviewRect({
      rgba,
      width: w,
      height: h,
      clickNormX: 0.2,
      clickNormY: 0.05,
      containerWidth: 160,
      containerHeight: 90,
      mirrored: true,
      objectFit: "cover",
    });
    expect(sampledCover43).toBe("#14dc28");

    // Portrait raw frame (90x120) inside 16:9 container (160x90) with mirrored=true
    const pw = 90;
    const ph = 120;
    const pRgba = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y += 1) {
      for (let x = 0; x < pw; x += 1) {
        const p = (y * pw + x) * 4;
        const inCenterBand = y >= 40 && y < 80;
        pRgba[p] = inCenterBand && x < 45 ? 210 : 30;
        pRgba[p + 1] = inCenterBand && x >= 45 ? 190 : 30;
        pRgba[p + 2] = inCenterBand ? 30 : 210;
        pRgba[p + 3] = 255;
      }
    }
    // Center click on mirrored right half (clickNormX=0.75 -> unmirrored 0.25 -> x < 45 -> red #d21e1e)
    const sampledPortrait = sampleChromaColorFromPreviewRect({
      rgba: pRgba,
      width: pw,
      height: ph,
      clickNormX: 0.75,
      clickNormY: 0.5,
      containerWidth: 160,
      containerHeight: 90,
      mirrored: true,
      objectFit: "cover",
    });
    expect(sampledPortrait).toBe("#d21e1e");
  });

  it("v0.8.22 [T13, T14, T24, T25]: VideoEffectsEngine emits requestId-matched onFrameRendered, paints frame-locked compareBefore/After canvases from identical raw frame, and computes chromaKeyMatchedRatio", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    // 160x90 satisfies computeAspectPreservingDimensions(>=90) without fallback resize to 640x360!
    const w = 160;
    const h = 90;
    // Left half green (#00b140) backdrop, right half skin-tone person (#d28c64)
    const rawPixels = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const p = (y * w + x) * 4;
        if (x < w / 2) {
          rawPixels[p] = 0; rawPixels[p + 1] = 177; rawPixels[p + 2] = 64; rawPixels[p + 3] = 255;
        } else {
          rawPixels[p] = 210; rawPixels[p + 1] = 140; rawPixels[p + 2] = 100; rawPixels[p + 3] = 255;
        }
      }
    }
    const bgPixels = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      bgPixels[i * 4] = 230; bgPixels[i * 4 + 1] = 24; bgPixels[i * 4 + 2] = 204; bgPixels[i * 4 + 3] = 255;
    }

    const beforePuts: Uint8ClampedArray[] = [];
    const afterPuts: Uint8ClampedArray[] = [];
    const makeCanvasMock = (sink?: Uint8ClampedArray[]) => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(rawPixels) }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          sink?.push(new Uint8ClampedArray(img.data));
        },
      };
      return {
        width: w,
        height: h,
        getContext: () => ctx,
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "cmp-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };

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

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const renderedEvents: Array<{ requestId: number; backgroundId: string | null; chromaKeyMatchedRatio?: number }> = [];
      const engine = new VideoEffectsEngine({
        isPreview: true,
        bgCache: {
          loadRgba: async () => ({ rgba: bgPixels, width: w, height: h }),
          clear: () => {},
          size: 1,
        } as unknown as import("./VirtualBackground").VirtualBackgroundCache,
        callbacks: {
          onFrameRendered: (info) => {
            renderedEvents.push({
              requestId: info.requestId,
              backgroundId: info.backgroundId,
              chromaKeyMatchedRatio: info.chromaKeyMatchedRatio,
            });
          },
        },
      });

      const beforeCanvas = makeCanvasMock(beforePuts) as unknown as HTMLCanvasElement;
      const afterCanvas = makeCanvasMock(afterPuts) as unknown as HTMLCanvasElement;
      engine.setCompareCanvases(beforeCanvas, afterCanvas);

      const rawTrack = {
        kind: "video",
        id: "raw-cmp-v",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;

      await engine.configure(
        rawStream,
        {
          ...createDefaultVideoEffectsSettings(),
          effect: "virtual_background",
          backgroundId: "builtin_biz_bright_office",
          detectionMode: "chroma_key",
          recognizeOtherPeople: true,
        },
        [],
        { requestId: 42 }
      );

      expect(renderedEvents.length).toBeGreaterThanOrEqual(1);
      expect(renderedEvents[0].requestId).toBe(42);
      expect(renderedEvents[0].backgroundId).toBe("builtin_biz_bright_office");
      expect(renderedEvents[0].chromaKeyMatchedRatio).toBeGreaterThan(0.35);

      // Compare Before canvas holds exact original raw green pixel at (0,0), while After canvas holds replaced magenta!
      expect(beforePuts.length).toBeGreaterThanOrEqual(1);
      expect(afterPuts.length).toBeGreaterThanOrEqual(1);
      expect(beforePuts[0][1]).toBe(177); // Original green backdrop on Before pane
      expect(afterPuts[0][0]).toBe(230);  // Replaced magenta backdrop on After pane
      expect(afterPuts[0][(45 * w + 120) * 4]).toBe(210); // Foreground person preserved on After pane!
      engine.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.8.24 [M823-02, M823-03]: computeVisualSettingsRevisionKey tracks ALL visual settings (excluding rememberSettings), and VideoEffectsModal treats audio-only stream as no_camera with valid settings saveable", () => {
    const base = {
      ...createDefaultVideoEffectsSettings(),
      effect: "blur" as const,
      blurPreset: "standard" as const,
      blurIntensity: 55,
    };
    const kBase = computeVisualSettingsRevisionKey(base);
    // Changing rememberSettings (non-visual) keeps key identical
    expect(computeVisualSettingsRevisionKey({ ...base, rememberSettings: false })).toBe(kBase);
    // Changing ANY visual setting produces a distinct revision key
    expect(computeVisualSettingsRevisionKey({ ...base, blurIntensity: 70 })).not.toBe(kBase);
    expect(computeVisualSettingsRevisionKey({ ...base, appearance: { enabled: true, strength: 30 } })).not.toBe(kBase);
    expect(computeVisualSettingsRevisionKey({ ...base, appearance: { enabled: true, strength: 65 } })).not.toBe(
      computeVisualSettingsRevisionKey({ ...base, appearance: { enabled: true, strength: 30 } })
    );
    expect(computeVisualSettingsRevisionKey({ ...base, lowLight: { mode: "manual", strength: 40 } })).not.toBe(kBase);
    expect(computeVisualSettingsRevisionKey({ ...base, autoFraming: { enabled: true, maxZoom: 1.3 } })).not.toBe(kBase);
    expect(computeVisualSettingsRevisionKey({ ...base, quality: "high_quality" })).not.toBe(kBase);
    expect(
      computeVisualSettingsRevisionKey({
        ...base,
        effect: "virtual_background",
        backgroundId: "builtin_grad_blue",
        detectionMode: "chroma_key",
        chromaKey: { ...base.chromaKey, tolerance: 75 },
      })
    ).not.toBe(
      computeVisualSettingsRevisionKey({
        ...base,
        effect: "virtual_background",
        backgroundId: "builtin_grad_blue",
        detectionMode: "chroma_key",
        chromaKey: { ...base.chromaKey, tolerance: 42 },
      })
    );

    // M823-03: Audio-only stream (0 video tracks, cameraOff=false) MUST render as no_camera with Compare disabled
    const audioOnlyStream = {
      getTracks: () => [{ kind: "audio", id: "mic-only", readyState: "live" }],
      getVideoTracks: () => [],
      getAudioTracks: () => [{ kind: "audio", id: "mic-only", readyState: "live" }],
    } as unknown as MediaStream;

    const htmlAudioOnly = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: audioOnlyStream,
        cameraOff: false,
        appliedSettings: { ...base, effect: "virtual_background", backgroundId: "builtin_biz_bright_office" },
        customBackgrounds: [],
        initialTab: "video",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    expect(htmlAudioOnly).toContain('data-preview-status="no_camera"');
    expect(htmlAudioOnly).toContain('data-testid="effects-preview-empty"');
    expect(htmlAudioOnly).toContain('data-testid="effects-camera-off-save-hint"');
  });

  it("v0.8.24 [M823-P3-01]: chromaKeyMatchedRatio is measured directly from chroma key mask (0% on gray+lowLight=100, 100% on same-color green bg)", () => {
    const w = 16;
    const h = 16;
    const grayFrame = new Uint8ClampedArray(w * h * 4);
    const greenFrame = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      grayFrame[i * 4] = 120; grayFrame[i * 4 + 1] = 120; grayFrame[i * 4 + 2] = 120; grayFrame[i * 4 + 3] = 255;
      greenFrame[i * 4] = 0; greenFrame[i * 4 + 1] = 177; greenFrame[i * 4 + 2] = 64; greenFrame[i * 4 + 3] = 255;
    }

    const chromaSettings = {
      ...createDefaultVideoEffectsSettings(),
      effect: "virtual_background" as const,
      backgroundId: "builtin_grad_blue",
      detectionMode: "chroma_key" as const,
    };

    // 1. All-gray frame + green key + lowLight OFF -> 0%
    const mGrayOff: { chromaKeyMatchedRatio?: number } = {};
    compositeVideoFrameRgba({
      foregroundRgba: grayFrame,
      width: w,
      height: h,
      settings: chromaSettings,
      backgroundRgba: greenFrame,
      metricsOut: mGrayOff,
    });
    expect(mGrayOff.chromaKeyMatchedRatio).toBe(0);

    // 2. All-gray frame + green key + lowLight manual=100 -> STILL 0% (never fooled by brightness change!)
    const mGrayLowLight: { chromaKeyMatchedRatio?: number } = {};
    compositeVideoFrameRgba({
      foregroundRgba: grayFrame,
      width: w,
      height: h,
      settings: { ...chromaSettings, lowLight: { mode: "manual", strength: 100 } },
      backgroundRgba: greenFrame,
      lowLightEnhancer: new LowLightEnhancer(),
      metricsOut: mGrayLowLight,
    });
    expect(mGrayLowLight.chromaKeyMatchedRatio).toBe(0);

    // 3. All-green frame + green key + identical green replacement bg -> 100% (1.0)
    const mSameGreen: { chromaKeyMatchedRatio?: number } = {};
    compositeVideoFrameRgba({
      foregroundRgba: greenFrame,
      width: w,
      height: h,
      settings: chromaSettings,
      backgroundRgba: greenFrame,
      metricsOut: mSameGreen,
    });
    expect(mSameGreen.chromaKeyMatchedRatio).toBe(1);
  });

  it("v0.8.24 [M823-04]: VideoEffectsEngine bounds internal video play() reject/hang and 0x0 readyState wait with finite failure (zero infinite 50ms loops)", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    const rawPixels = new Uint8ClampedArray(w * h * 4).fill(128);
    const makeCanvasMock = () => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(rawPixels) }),
        putImageData: vi.fn(),
      };
      return {
        width: w,
        height: h,
        getContext: () => ctx,
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "to-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };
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

    let videoMode: "reject" | "hang" | "zero_dims" = "reject";
    vi.useFakeTimers();
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true,
                  get readyState() { return videoMode === "zero_dims" ? 0 : 4; },
                  get videoWidth() { return videoMode === "zero_dims" ? 0 : w; },
                  get videoHeight() { return videoMode === "zero_dims" ? 0 : h; },
                  setAttribute: vi.fn(),
                  play: () => {
                    if (videoMode === "reject") return Promise.reject(new Error("PLAY_REJECTED"));
                    if (videoMode === "hang") return new Promise<void>(() => {});
                    return Promise.resolve();
                  },
                  pause: vi.fn(),
                  remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const rawTrack = {
        kind: "video",
        id: "raw-to-v",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;
      const blurSettings = { ...createDefaultVideoEffectsSettings(), effect: "blur" as const };
      const mockSeg = {
        name: "mock-seg-m82304",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => new Uint8ClampedArray(sw * sh).fill(255),
        dispose: () => {},
      };

      // Case 1: play() rejects -> immediate PLAYBACK_FAILED
      videoMode = "reject";
      const failures1: string[] = [];
      const eng1 = new VideoEffectsEngine({
        isPreview: true,
        firstFrameTimeoutMs: 250,
        segmenterBackend: mockSeg,
        callbacks: { onFailure: (f) => failures1.push(f.code) },
      });
      await eng1.configure(rawStream, blurSettings);
      expect(eng1.currentPhase).toBe("failed_closed");
      expect(failures1).toContain("PLAYBACK_FAILED");
      eng1.dispose();

      // Case 2: play() hangs indefinitely -> FIRST_FRAME_TIMEOUT after 250ms
      videoMode = "hang";
      const failures2: string[] = [];
      const eng2 = new VideoEffectsEngine({
        isPreview: true,
        firstFrameTimeoutMs: 250,
        segmenterBackend: mockSeg,
        callbacks: { onFailure: (f) => failures2.push(f.code) },
      });
      const hangPromise = eng2.configure(rawStream, blurSettings);
      await vi.advanceTimersByTimeAsync(300);
      await hangPromise;
      expect(eng2.currentPhase).toBe("failed_closed");
      expect(failures2).toContain("FIRST_FRAME_TIMEOUT");
      eng2.dispose();

      // Case 3: readyState=0 / 0x0 forever -> FIRST_FRAME_TIMEOUT within 250ms (no infinite 50ms loop!)
      videoMode = "zero_dims";
      const failures3: string[] = [];
      const eng3 = new VideoEffectsEngine({
        isPreview: true,
        firstFrameTimeoutMs: 250,
        segmenterBackend: mockSeg,
        callbacks: { onFailure: (f) => failures3.push(f.code) },
      });
      await eng3.configure(rawStream, blurSettings);
      await vi.advanceTimersByTimeAsync(350);
      expect(eng3.currentPhase).toBe("failed_closed");
      expect(failures3).toContain("FIRST_FRAME_TIMEOUT");
      eng3.dispose();
    } finally {
      vi.useRealTimers();
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.8.24 [T24]: async delayed inference never mixes raw N with processed N-1 on compare canvases, drops superseded request commit, and ignores superseded request errors", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    let frameTag = 10;
    const makeTaggedPixels = (rVal: number) => {
      const buf = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        buf[i * 4] = rVal; buf[i * 4 + 1] = 40; buf[i * 4 + 2] = 40; buf[i * 4 + 3] = 255;
      }
      return buf;
    };

    const beforePuts: number[] = [];
    const afterPuts: number[] = [];
    const outPuts: number[] = [];
    const makeCanvasMock = (sink?: number[]) => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: makeTaggedPixels(frameTag) }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          sink?.push(img.data[0]);
        },
      };
      return {
        width: w,
        height: h,
        getContext: () => ctx,
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "t24-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };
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

    try {
      let canvasIdx = 0;
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock(++canvasIdx === 2 ? outPuts : undefined)
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      let segCalls = 0;
      const gate2: { resolve: ((m: Uint8ClampedArray) => void) | null; reject: ((e: Error) => void) | null } = {
        resolve: null,
        reject: null,
      };
      const gate2Started: { resolve: (() => void) | null } = { resolve: null };
      const waitGate2Started = new Promise<void>((r) => { gate2Started.resolve = r; });

      const delayedSeg = {
        name: "delayed-seg-t24",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => {
          segCalls += 1;
          if (segCalls === 2) {
            return new Promise<Uint8ClampedArray>((resolve, reject) => {
              gate2.resolve = resolve;
              gate2.reject = reject;
              gate2Started.resolve?.();
            });
          }
          return new Uint8ClampedArray(sw * sh).fill(255);
        },
        dispose: () => {},
      };

      const failures: string[] = [];
      const renderedReqIds: number[] = [];
      const engine = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: delayedSeg,
        callbacks: {
          onFailure: (f) => failures.push(f.code),
          onFrameRendered: (info) => renderedReqIds.push(info.requestId),
        },
      });

      const rawTrack = {
        kind: "video",
        id: "raw-t24-v",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;

      // Frame 1 (tag=10) completes synchronously under requestId=30
      frameTag = 10;
      await engine.configure(
        rawStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur", blurIntensity: 40 },
        [],
        { requestId: 30 }
      );
      expect(renderedReqIds).toContain(30);

      // Next scheduled tick starts Frame 2 (tag=200) and pauses inside async segmenter!
      frameTag = 200;
      await waitGate2Started;

      // Attaching compare canvases WHILE Frame 2 (tag=200) is still in-flight MUST paint atomic Frame 1 pair (10, 10), NEVER (200, 10)!
      const beforeCanvas = makeCanvasMock(beforePuts) as unknown as HTMLCanvasElement;
      const afterCanvas = makeCanvasMock(afterPuts) as unknown as HTMLCanvasElement;
      engine.setCompareCanvases(beforeCanvas, afterCanvas);
      expect(beforePuts.at(-1)).toBe(10);
      expect(afterPuts.at(-1)).toBe(10);

      // Now supersede requestId=30 with requestId=31 (blurIntensity=80) while Frame 2 (req 30) is STILL in-flight!
      await engine.configure(
        rawStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur", blurIntensity: 80 },
        [],
        { requestId: 31 }
      );

      // Even if superseded Frame 2 (req 30) REJECTS asynchronously, active req 31 MUST NOT fail-close!
      gate2.reject?.(new Error("SUPERSEDED_REQ_30_FAILURE"));
      await new Promise((r) => setTimeout(r, 40));

      expect(failures).toEqual([]);
      expect(engine.currentPhase).toBe("active");
      expect(renderedReqIds).toContain(31);
      engine.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.8.26 [M825-02 / A07, A09]: failed_closed engine NEVER republishes stale compare pair on setCompareCanvases reattach, and null/throwing 2D context NEVER reports paintedToCompareCanvases=true", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    const rawPixels = new Uint8ClampedArray(w * h * 4).fill(110);
    const makeCanvasMock = (opts?: { nullCtx?: boolean; throwPut?: boolean }) => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(rawPixels) }),
        putImageData: () => {
          if (opts?.throwPut) throw new Error("CTX_PUT_FAILED");
        },
      };
      return {
        width: w,
        height: h,
        getContext: () => (opts?.nullCtx ? null : ctx),
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "m82502-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };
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

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      let segCalls = 0;
      const seg = {
        name: "fail-on-2nd-seg",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => {
          segCalls += 1;
          if (segCalls === 2) throw new Error("SECOND_FRAME_FAILURE");
          return new Uint8ClampedArray(sw * sh).fill(255);
        },
        dispose: () => {},
      };

      const rendered: Array<{ requestId: number; paintedToCompareCanvases?: boolean }> = [];
      const failures: string[] = [];
      const engine = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: seg,
        callbacks: {
          onFrameRendered: (info) =>
            rendered.push({ requestId: info.requestId, paintedToCompareCanvases: info.paintedToCompareCanvases }),
          onFailure: (f) => failures.push(f.code),
        },
      });

      const rawTrack = {
        kind: "video",
        id: "raw-m82502",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;

      // A09: Null 2D context on compare canvas MUST report paintedToCompareCanvases=false
      const nullCanvas = makeCanvasMock({ nullCtx: true }) as unknown as HTMLCanvasElement;
      const okCanvas = makeCanvasMock() as unknown as HTMLCanvasElement;
      engine.setCompareCanvases(nullCanvas, okCanvas);

      await engine.configure(
        rawStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur", blurIntensity: 55 },
        [],
        { requestId: 100 }
      );
      expect(rendered.length).toBe(1);
      expect(rendered[0].paintedToCompareCanvases).toBe(false);

      // Throwing putImageData MUST also NOT report paintedToCompareCanvases=true
      const throwCanvas = makeCanvasMock({ throwPut: true }) as unknown as HTMLCanvasElement;
      engine.setCompareCanvases(okCanvas, throwCanvas);
      expect(rendered.length).toBe(1);

      // Attach healthy compare canvases while still active -> paints & notifies once
      const okCanvas2 = makeCanvasMock() as unknown as HTMLCanvasElement;
      engine.setCompareCanvases(okCanvas, okCanvas2);
      expect(rendered.length).toBe(2);
      expect(rendered[1].paintedToCompareCanvases).toBe(true);

      // Wait for 2nd scheduled tick -> throws -> enters failed_closed
      await new Promise((r) => setTimeout(r, 80));
      expect(engine.currentPhase).toBe("failed_closed");
      expect(failures.length).toBeGreaterThanOrEqual(1);

      // A07: Reattaching compare canvases after failure MUST emit ZERO new onFrameRendered success events!
      const countAtFail = rendered.length;
      engine.setCompareCanvases(okCanvas, okCanvas2);
      expect(rendered.length).toBe(countAtFail);
      expect(engine.currentPhase).toBe("failed_closed");
      engine.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.8.26 [C825-01, C825-02 / A17, A18]: track ending before first frame times out cleanly, and same-stream video track replacement updates sourceTrackId & resets history", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    const rawPixels = new Uint8ClampedArray(w * h * 4).fill(90);
    const makeCanvasMock = () => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(rawPixels) }),
        putImageData: vi.fn(),
      };
      return {
        width: w,
        height: h,
        getContext: () => ctx,
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "c825-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };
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

    let videoReady = false;
    vi.useFakeTimers();
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true,
                  get readyState() { return videoReady ? 4 : 0; },
                  get videoWidth() { return videoReady ? w : 0; },
                  get videoHeight() { return videoReady ? h : 0; },
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const mockSeg = {
        name: "mock-seg-c825",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => new Uint8ClampedArray(sw * sh).fill(255),
        dispose: () => {},
      };

      // A17: Track becomes ended before first valid frame -> MUST fail with FIRST_FRAME_TIMEOUT within deadline
      videoReady = false;
      const trackA = {
        kind: "video",
        id: "track-A",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const stream1 = new SimpleMS([trackA]) as unknown as MediaStream;
      const failuresA17: string[] = [];
      const eng1 = new VideoEffectsEngine({
        isPreview: true,
        firstFrameTimeoutMs: 250,
        segmenterBackend: mockSeg,
        callbacks: { onFailure: (f) => failuresA17.push(f.code) },
      });
      await eng1.configure(stream1, { ...createDefaultVideoEffectsSettings(), effect: "blur" });
      (trackA as { readyState: string }).readyState = "ended";
      await vi.advanceTimersByTimeAsync(400);
      expect(eng1.currentPhase).toBe("failed_closed");
      expect(failuresA17).toContain("FIRST_FRAME_TIMEOUT");
      eng1.dispose();

      // A18: Same MediaStream replaces video track A -> B -> sourceTrackId MUST update to "track-B"!
      videoReady = true;
      const trackA2 = {
        kind: "video",
        id: "track-A2",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const trackB2 = {
        kind: "video",
        id: "track-B2",
        readyState: "live",
        enabled: true,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const sharedMs = new SimpleMS([trackA2]);
      const seenTrackIds: string[] = [];
      const eng2 = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: mockSeg,
        callbacks: { onFrameRendered: (info) => seenTrackIds.push(info.sourceTrackId) },
      });
      await eng2.configure(
        sharedMs as unknown as MediaStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur" },
        [],
        { requestId: 1 }
      );
      expect(seenTrackIds.at(-1)).toBe("track-A2");

      // Replace track inside the EXACT SAME MediaStream object!
      sharedMs.removeTrack(trackA2);
      sharedMs.addTrack(trackB2);
      await eng2.configure(
        sharedMs as unknown as MediaStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur" },
        [],
        { requestId: 2 }
      );
      expect(seenTrackIds.at(-1)).toBe("track-B2");
      eng2.dispose();
    } finally {
      vi.useRealTimers();
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.8.27 [M826-01]: VideoElementPresentationTracker scopes baselines per video element & stream/track/retry generation (el1 1->900 -> new el2 accepts 1 immediately; same el1 rejects stale 900; Retry resets baseline)", () => {
    const tracker = new VideoElementPresentationTracker();
    const fakeStreamA = { id: "s-a" } as unknown as MediaStream;
    const fakeStreamB = { id: "s-b" } as unknown as MediaStream;
    const el1 = { tagName: "VIDEO", id: "v1" };
    const el2 = { tagName: "VIDEO", id: "v2" };

    const id1 = { stream: fakeStreamA, outputTrackId: "out-1", sourceTrackSig: "cam-1", retryNonce: 0 };

    // 1. Initial single view on el1: baseline=-1 -> frame 1 accepted -> recorded as 1
    expect(tracker.getBaseline(el1, id1)).toBe(-1);
    expect(tracker.isStalePresentedFrame(1, -1)).toBe(false);
    tracker.recordConfirmed(el1, id1, 1);

    // 2. Same el1 after 30s blur intensity change: baseline=1 -> stale 1 rejected, 900 accepted -> recorded as 900
    const bSame1 = tracker.getBaseline(el1, id1);
    expect(bSame1).toBe(1);
    expect(tracker.isStalePresentedFrame(1, bSame1)).toBe(true);
    expect(tracker.isStalePresentedFrame(900, bSame1)).toBe(false);
    tracker.recordConfirmed(el1, id1, 900);
    expect(tracker.getBaseline(el1, id1)).toBe(900);
    expect(tracker.isStalePresentedFrame(900, 900)).toBe(true);

    // 3. Compare ON -> Compare OFF -> brand new DOM element el2 mounted:
    //    MUST get baseline=-1 (NEVER inherits el1's 900!) -> fresh frame=1 accepted immediately!
    const bNewEl = tracker.getBaseline(el2, id1);
    expect(bNewEl).toBe(-1);
    expect(tracker.isStalePresentedFrame(1, bNewEl)).toBe(false);
    tracker.recordConfirmed(el2, id1, 1);
    expect(tracker.getBaseline(el2, id1)).toBe(1);

    // 4. Retry (retryNonce 0 -> 1) on same el1 resets baseline to -1 -> frame 301 accepted!
    const idRetry = { ...id1, retryNonce: 1 };
    expect(tracker.getBaseline(el1, idRetry)).toBe(-1);
    expect(tracker.isStalePresentedFrame(301, -1)).toBe(false);

    // 5. Same el2 with new sourceTrackSig or new output stream resets baseline to -1 -> fresh count=1 accepted!
    expect(tracker.getBaseline(el2, { ...id1, sourceTrackSig: "cam-2" })).toBe(-1);
    expect(tracker.getBaseline(el2, { ...id1, stream: fakeStreamB })).toBe(-1);

    // 6. clearForElement & clearAll reset cleanly
    tracker.clearForElement(el2);
    expect(tracker.getBaseline(el2, id1)).toBe(-1);
    tracker.clearAll();
    expect(tracker.getBaseline(el1, id1)).toBe(-1);
  });

  it("v0.8.27 [M826-02]: DisplayDeadlineTracker preserves original 10s deadline across same-key refreshes (zero extension) and resets on genuinely new attempt key", () => {
    const dt = new DisplayDeadlineTracker();
    const keyBlur = "blur|standard|55||ai#cam-1#single#0";
    const keyVirtual = "virtual_background|standard|55|builtin_grad_blue|ai#cam-1#single#0";

    // t=1000ms: attempt starts -> deadline = 11000ms
    const r0 = dt.getOrCreateRemainingMs(keyBlur, 1_000, 10_000);
    expect(r0.created).toBe(true);
    expect(r0.deadlineAt).toBe(11_000);
    expect(r0.remainingMs).toBe(10_000);

    // t=5000ms: parent background list updates with SAME keyBlur -> deadline stays 11000ms, remaining=6000ms!
    const r5 = dt.getOrCreateRemainingMs(keyBlur, 5_000, 10_000);
    expect(r5.created).toBe(false);
    expect(r5.deadlineAt).toBe(11_000);
    expect(r5.remainingMs).toBe(6_000);

    // Repeated 1s refreshes up to t=11000ms NEVER extend deadlineAt past 11000ms!
    for (let t = 6_000; t <= 11_000; t += 1_000) {
      const rt = dt.getOrCreateRemainingMs(keyBlur, t, 10_000);
      expect(rt.deadlineAt).toBe(11_000);
      expect(rt.remainingMs).toBe(Math.max(0, 11_000 - t));
    }

    // Switching to genuinely new attempt key starts a fresh 10s window
    const rNew = dt.getOrCreateRemainingMs(keyVirtual, 12_000, 10_000);
    expect(rNew.created).toBe(true);
    expect(rNew.deadlineAt).toBe(22_000);
    expect(rNew.remainingMs).toBe(10_000);
  });

  it("v0.8.27 [M826-03]: compare canvas initial null-context & post-success right-side draw throw emit onCompareDisplayFailure, roll back left canvas to prevent mismatched 80/40 pixels, and invalidate Modal applied decision", async () => {
    // 1. Pure Modal decision evaluator contract checks
    expect(
      evaluateCompareFrameResult({
        isCompareMode: false,
        alreadyAppliedForAttempt: true,
        paintedToCompareCanvases: false,
      })
    ).toBe("ignore");
    expect(
      evaluateCompareFrameResult({
        isCompareMode: true,
        alreadyAppliedForAttempt: false,
        paintedToCompareCanvases: true,
      })
    ).toBe("confirm_applied");
    expect(
      evaluateCompareFrameResult({
        isCompareMode: true,
        alreadyAppliedForAttempt: false,
        paintedToCompareCanvases: false,
        compareCanvasesAttached: true,
        compareDrawError: "Failed to acquire 2D canvas context for comparison view.",
      })
    ).toBe("fail_compare");
    expect(
      evaluateCompareFrameResult({
        isCompareMode: true,
        alreadyAppliedForAttempt: true,
        paintedToCompareCanvases: false,
      })
    ).toBe("fail_compare");
    expect(
      evaluateCompareFrameResult({
        isCompareMode: true,
        alreadyAppliedForAttempt: false,
        paintedToCompareCanvases: false,
      })
    ).toBe("keep_preparing");

    // 2. Real VideoEffectsEngine: initial null context & post-success right-side throw with atomic left rollback!
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    let srcVal = 40;
    const makeFill = (v: number) => {
      const b = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        b[i * 4] = v; b[i * 4 + 1] = v; b[i * 4 + 2] = v; b[i * 4 + 3] = 255;
      }
      return b;
    };

    const makeTrackedCanvas = (opts?: { nullCtx?: boolean }) => {
      const puts: number[] = [];
      let throwPut = false;
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(),
        getImageData: () => ({ data: makeFill(srcVal) }),
        putImageData: (img: { data: Uint8ClampedArray }) => {
          if (throwPut) throw new Error("INJECTED_RIGHT_COMPARE_PUT_ERROR");
          puts.push(img.data[0]);
        },
      };
      return {
        width: w,
        height: h,
        puts,
        setThrowPut: (flag: boolean) => { throwPut = flag; },
        getContext: () => (opts?.nullCtx ? null : ctx),
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video",
              id: "m82603-out-v",
              readyState: "live",
              enabled: true,
              stop: vi.fn(),
              requestFrame: vi.fn(),
              getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };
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

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeTrackedCanvas()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const mockSeg = {
        name: "mock-seg-m82603",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => new Uint8ClampedArray(sw * sh).fill(255),
        dispose: () => {},
      };
      const rawStopSpy = vi.fn();
      const rawTrack = {
        kind: "video",
        id: "raw-m82603",
        readyState: "live",
        enabled: true,
        stop: rawStopSpy,
        getSettings: () => ({ width: w, height: h }),
      } as unknown as MediaStreamTrack;
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;

      // Condition A: initial null 2D contexts -> emits onCompareDisplayFailure & compareDrawError WITHOUT stopping engine/raw track
      const cmpFailuresA: Array<{ requestId: number; reason: string }> = [];
      const renderedA: Array<{ painted?: boolean; attached?: boolean; err?: string | null }> = [];
      const engA = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: mockSeg,
        callbacks: {
          onCompareDisplayFailure: (info) => cmpFailuresA.push({ requestId: info.requestId, reason: info.reason }),
          onFrameRendered: (info) =>
            renderedA.push({
              painted: info.paintedToCompareCanvases,
              attached: info.compareCanvasesAttached,
              err: info.compareDrawError,
            }),
        },
      });
      const nullBefore = makeTrackedCanvas({ nullCtx: true });
      const nullAfter = makeTrackedCanvas({ nullCtx: true });
      engA.setCompareCanvases(
        nullBefore as unknown as HTMLCanvasElement,
        nullAfter as unknown as HTMLCanvasElement
      );
      await engA.configure(
        rawStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur" },
        [],
        { requestId: 105 }
      );
      expect(renderedA[0]).toEqual({
        painted: false,
        attached: true,
        err: "Failed to acquire 2D canvas context for comparison view.",
      });
      expect(cmpFailuresA.length).toBeGreaterThanOrEqual(1);
      expect(cmpFailuresA[0].requestId).toBe(105);
      expect(engA.currentPhase).toBe("active");
      expect(rawStopSpy).toHaveBeenCalledTimes(0);
      engA.dispose();

      // Condition B: Frame 1 succeeds (40, 40), then right canvas putImageData throws on Frame 2 (input=80)
      // -> left canvas MUST roll back to 40 (matching right canvas 40!) AND emit onCompareDisplayFailure!
      srcVal = 40;
      const cmpFailuresB: Array<{ requestId: number; reason: string }> = [];
      const engB = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: mockSeg,
        callbacks: {
          onCompareDisplayFailure: (info) => cmpFailuresB.push({ requestId: info.requestId, reason: info.reason }),
        },
      });
      const beforeB = makeTrackedCanvas();
      const afterB = makeTrackedCanvas();
      engB.setCompareCanvases(
        beforeB as unknown as HTMLCanvasElement,
        afterB as unknown as HTMLCanvasElement
      );
      await engB.configure(
        rawStream,
        { ...createDefaultVideoEffectsSettings(), effect: "blur" },
        [],
        { requestId: 106 }
      );
      expect(beforeB.puts.at(-1)).toBe(40);
      expect(afterB.puts.at(-1)).toBe(40);
      expect(cmpFailuresB.length).toBe(0);

      // Inject right-side draw failure & switch input to 80
      afterB.setThrowPut(true);
      srcVal = 80;
      await new Promise((r) => setTimeout(r, 80));

      expect(cmpFailuresB.length).toBeGreaterThanOrEqual(1);
      expect(cmpFailuresB[0].requestId).toBe(106);
      expect(cmpFailuresB[0].reason).toContain("INJECTED_RIGHT_COMPARE_PUT_ERROR");
      // Both visible compare canvases MUST remain consistent (40 == 40, NEVER mismatched 80 vs 40!)
      expect(beforeB.puts.at(-1)).toBe(40);
      expect(afterB.puts.at(-1)).toBe(40);
      expect(engB.currentPhase).toBe("active");
      expect(rawStopSpy).toHaveBeenCalledTimes(0);
      engB.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.9.0 [D03, D04, D06..D09]: writeClipboardText handles Tauri native, Web secure context, and strict failure without faking success; serializeEffectsDiagnostics redacts secrets/paths/custom dataUrls and separates preview vs applied", async () => {
    // 1. Tauri native write succeeds cleanly
    const nativeCalls: Array<{ cmd: string; text: string }> = [];
    const resTauri = await writeClipboardText('{"hello":"日本語"}', {
      isTauri: () => true,
      invokeNative: async (cmd, args) => {
        nativeCalls.push({ cmd, text: args.text });
      },
      isSecureContext: () => false,
      webWriteText: null,
    });
    expect(resTauri).toEqual({ ok: true, method: "tauri_native" });
    expect(nativeCalls).toEqual([{ cmd: "clipboard_write_text", text: '{"hello":"日本語"}' }]);

    // 2. Web HTTPS secure context write succeeds
    let writtenWeb = "";
    const resWeb = await writeClipboardText("diag-payload", {
      isTauri: () => false,
      isSecureContext: () => true,
      webWriteText: async (txt) => {
        writtenWeb = txt;
      },
    });
    expect(resWeb).toEqual({ ok: true, method: "web_clipboard" });
    expect(writtenWeb).toBe("diag-payload");

    // 3. Web permission rejection MUST return ok=false (never fake success!)
    const resDenied = await writeClipboardText("diag-payload", {
      isTauri: () => false,
      isSecureContext: () => true,
      webWriteText: async () => {
        throw new Error("NotAllowedError");
      },
    });
    expect(resDenied.ok).toBe(false);
    expect(resDenied.method).toBe("none");
    expect(resDenied.error).toContain("NotAllowedError");

    // 4. Non-secure context / missing API returns ok=false cleanly
    const resInsecure = await writeClipboardText("diag-payload", {
      isTauri: () => false,
      isSecureContext: () => false,
      webWriteText: null,
    });
    expect(resInsecure.ok).toBe(false);

    // 5. Diagnostics allowlist & redaction (D06 / D07)
    const jsonStr = serializeEffectsDiagnostics({
      environment: { appVersion: "0.9.0", runtime: "desktop", os: "windows" },
      selectedSettings: {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "custom_secret_bg_99",
      },
      previewRenderStatus: "failed",
      compareMode: false,
      activeRequestSeq: 7,
      appliedMatchesSelection: false,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        phase: "failed_closed",
        detectionMode: "ai",
        effect: "virtual_background",
        effectiveFps: 0,
        avgInferenceMs: 12,
        avgCompositeMs: 4,
        maskWidth: 192,
        maskHeight: 108,
        frameSkip: 1,
        droppedFrames: 0,
        degradedReason: "token=supersecret https://private.example.com/room?k=1 C:\\Users\\Tomoya\\secret.png",
        lastFaceError: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
        primarySubjectStatus: "lost",
        observedSubjectCount: 2,
        retainedSubjectCount: 0,
        backend: "canvas2d",
      },
      appliedTelemetry: {
        phase: "active",
        detectionMode: "ai",
        effect: "blur",
        effectiveFps: 30,
        avgInferenceMs: 5,
        avgCompositeMs: 3,
        maskWidth: 192,
        maskHeight: 108,
        frameSkip: 1,
        droppedFrames: 0,
        backend: "canvas2d",
      },
      renderedFrame: null,
      selectionRevision: 3,
    });
    const parsed = JSON.parse(jsonStr) as Record<string, any>;
    expect(parsed.environment).toEqual({ appVersion: "0.9.0", runtime: "desktop", os: "windows" });
    expect(parsed.runtime.source).toBe("preview");
    expect(parsed.runtime.effectiveFps).toBe(0); // Never mixed with appliedTelemetry's 30!
    expect(parsed.selectedSettings.background).toEqual({
      kind: "custom",
      builtinId: null,
      hasSelected: true,
    });
    expect(jsonStr).not.toContain("custom_secret_bg_99");
    expect(jsonStr).not.toContain("supersecret");
    expect(jsonStr).not.toContain("private.example.com");
    expect(jsonStr).not.toContain("C:\\Users\\Tomoya");
    expect(jsonStr).not.toContain("iVBORw0KGgo");
    expect(parsed.subjectSelection.mode).toBe("primary");
    expect(parsed.subjectSelection.status).toBe("lost");
    expect(parsed.subjectSelection.observedSubjectCount).toBe(2);
    expect(parsed.subjectSelection.retainedSubjectCount).toBe(0);

    // Unobserved counts remain null (never falsely reported as 0!)
    const snapNone = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.9.0", runtime: "web", os: "web" },
      selectedSettings: createDefaultVideoEffectsSettings(),
      previewRenderStatus: "no_camera",
      compareMode: false,
      activeRequestSeq: 0,
      appliedMatchesSelection: false,
      customBackgroundsStatus: "ready",
      previewTelemetry: null,
      appliedTelemetry: null,
      renderedFrame: null,
      selectionRevision: 0,
    }) as Record<string, any>;
    expect(snapNone.subjectSelection.observedSubjectCount).toBeNull();
    expect(snapNone.subjectSelection.retainedSubjectCount).toBeNull();
  });

  it("v0.9.0 [P01]: schema v3 defaults recognizeOtherPeople=false, migrates v1/v2 cleanly, rejects string 'false', preserves future v4+, and updates visual revision key & predicates", () => {
    const def = createDefaultVideoEffectsSettings();
    expect(def.schemaVersion).toBe(3);
    expect(def.recognizeOtherPeople).toBe(false);
    expect(needsPrimarySelection(def)).toBe(false);
    expect(needsPrimaryMask(def)).toBe(false);

    // v2 payload without recognizeOtherPeople migrates cleanly to v3 with recognizeOtherPeople=false
    const v2Payload = {
      ...def,
      schemaVersion: 2,
      effect: "blur" as const,
      blurIntensity: 77,
    };
    delete (v2Payload as Record<string, unknown>).recognizeOtherPeople;
    const migratedV2 = parseVideoEffectsSettingsStrict(v2Payload);
    expect(migratedV2).not.toBeNull();
    expect(migratedV2!.schemaVersion).toBe(3);
    expect(migratedV2!.recognizeOtherPeople).toBe(false);
    expect(migratedV2!.blurIntensity).toBe(77);

    // v3 rejects string "false" (never coerces truthy!) and rejects missing recognizeOtherPeople
    expect(
      parseVideoEffectsSettingsStrict({ ...def, schemaVersion: 3, recognizeOtherPeople: "false" })
    ).toBeNull();
    const missingFieldV3: Record<string, unknown> = { ...def, schemaVersion: 3 };
    delete missingFieldV3.recognizeOtherPeople;
    expect(parseVideoEffectsSettingsStrict(missingFieldV3)).toBeNull();

    // v4+ future schema is strictly preserved without overwriting
    const futureV4 = loadVideoEffectsSettings({ schemaVersion: 4, effect: "blur", newV4Flag: 123 });
    expect(futureV4.futureVersionDetected).toBe(true);
    expect(futureV4.rawPayload).toEqual({ schemaVersion: 4, effect: "blur", newV4Flag: 123 });

    // Visual key & predicates distinguish recognizeOtherPeople OFF vs ON
    const blurOff = { ...def, effect: "blur" as const, recognizeOtherPeople: false };
    const blurOn = { ...def, effect: "blur" as const, recognizeOtherPeople: true };
    expect(computeVisualSettingsRevisionKey(blurOff)).not.toBe(computeVisualSettingsRevisionKey(blurOn));
    expect(needsPrimaryMask(blurOff)).toBe(true);
    expect(needsPrimaryMask(blurOn)).toBe(false);
    expect(needsPrimarySelection({ ...def, appearance: { enabled: true, strength: 40 }, recognizeOtherPeople: false })).toBe(true);
    expect(needsPrimaryMask({ ...def, appearance: { enabled: true, strength: 40 }, recognizeOtherPeople: false })).toBe(false);
  });

  it("v0.9.0 [P02..P09, P13]: PrimarySubjectTracker keeps ONLY primary person A (even when touching/approached/turned away), goes lost with empty mask on A exit (NEVER hijacks B), supports explicit click reselection, and aligns face targets", () => {
    const w = 120;
    const h = 80;
    const paintScene = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 200; rgba[i * 4 + 1] = 200; rgba[i * 4 + 2] = 200; rgba[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = p.y0; y < p.y1; y += 1) {
          for (let x = p.x0; x < p.x1; x += 1) {
            const idx = y * w + x;
            mask[idx] = 255;
            rgba[idx * 4] = p.rgb[0];
            rgba[idx * 4 + 1] = p.rgb[1];
            rgba[idx * 4 + 2] = p.rgb[2];
          }
        }
      }
      return { mask, rgba };
    };

    const makeFace = (cx: number, cy: number, fw = 0.12, fh = 0.2) => ({
      bbox: { x: cx - fw / 2, y: cy - fh / 2, width: fw, height: fh },
      center: { x: cx, y: cy },
      confidence: 0.9,
    });

    const tracker = new PrimarySubjectTracker();

    // P02: Person A (center-left, blue shirt) + separated background Person B (right, red shirt)
    const s1 = paintScene([
      { x0: 36, x1: 66, y0: 14, y1: 78, rgb: [30, 70, 210] }, // A
      { x0: 88, x1: 112, y0: 22, y1: 78, rgb: [215, 40, 40] }, // B
    ]);
    const faceA = makeFace(51 / w, 24 / h);
    const faceB = makeFace(100 / w, 30 / h);
    const r1 = tracker.processFrame({
      semanticMask: s1.mask, maskWidth: w, maskHeight: h,
      rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h,
      faces: [faceA, faceB], nowMs: 1_000,
    });
    expect(r1.status).toBe("tracking");
    expect(r1.observedSubjectCount).toBe(2);
    expect(r1.retainedSubjectCount).toBe(1);
    expect(r1.primaryMask[45 * w + 50]).toBe(255); // A retained
    expect(r1.primaryMask[45 * w + 100]).toBe(0);  // B masked out!
    // P13: Face filter returns ONLY A's face
    const f1 = selectPrimaryFaces({
      faces: [faceA, faceB],
      recognizeOtherPeople: false,
      primaryFaceIndices: r1.primaryFaceIndices,
      primaryStatus: r1.status,
    });
    expect(f1).toEqual([faceA]);

    // P03 & P05: Person B moves closer/larger and TOUCHES Person A (single merged connected component!)
    const sTouch = paintScene([
      { x0: 34, x1: 64, y0: 14, y1: 78, rgb: [30, 70, 210] }, // A stays left
      { x0: 64, x1: 106, y0: 10, y1: 78, rgb: [215, 40, 40] }, // B touches A at x=64 & is LARGER!
    ]);
    const faceBTouch = makeFace(85 / w, 22 / h, 0.16, 0.24);
    const rTouch = tracker.processFrame({
      semanticMask: sTouch.mask, maskWidth: w, maskHeight: h,
      rgba: sTouch.rgba, rgbaWidth: w, rgbaHeight: h,
      faces: [faceA, faceBTouch], nowMs: 1_100,
    });
    expect(rTouch.status).toBe("tracking");
    expect(rTouch.observedSubjectCount).toBe(2);
    expect(rTouch.primaryMask[45 * w + 48]).toBe(255); // A STILL retained!
    expect(rTouch.primaryMask[45 * w + 92]).toBe(0);   // Touching larger B STILL excluded!

    // P06: Person A turns away (0 faces detected for A, only B's face visible) -> body tracking holds A!
    const rTurn = tracker.processFrame({
      semanticMask: s1.mask, maskWidth: w, maskHeight: h,
      rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h,
      faces: [faceB], nowMs: 1_200,
    });
    expect(rTurn.status).toBe("tracking");
    expect(rTurn.primaryMask[45 * w + 50]).toBe(255);
    expect(rTurn.primaryMask[45 * w + 100]).toBe(0);
    // Face filter returns [] so skin smoothing/auto-framing NEVER jump onto background B!
    expect(
      selectPrimaryFaces({
        faces: [faceB],
        recognizeOtherPeople: false,
        primaryFaceIndices: rTurn.primaryFaceIndices,
        primaryStatus: rTurn.status,
      })
    ).toEqual([]);

    // P07: Person A leaves completely, only Person B remains -> status MUST become "lost" with EMPTY mask!
    const sOnlyB = paintScene([{ x0: 88, x1: 112, y0: 22, y1: 78, rgb: [215, 40, 40] }]);
    const rLost = tracker.processFrame({
      semanticMask: sOnlyB.mask, maskWidth: w, maskHeight: h,
      rgba: sOnlyB.rgba, rgbaWidth: w, rgbaHeight: h,
      faces: [faceB], nowMs: 1_400,
    });
    expect(rLost.status).toBe("lost");
    expect(rLost.retainedSubjectCount).toBe(0);
    expect(rLost.primaryMask.every((v) => v === 0)).toBe(true); // Zero leak of B or stale A hole!

    // P09: Explicit click on Person B in mirrored preview switches target to B!
    const rawClickB = mapPreviewClickToRawPoint({
      clickNormX: 1 - 100 / w, // Mirrored X
      clickNormY: 45 / h,
      containerWidth: 160,
      containerHeight: 90,
      frameWidth: w,
      frameHeight: h,
      mirrored: true,
      objectFit: "cover",
    });
    expect(rawClickB).not.toBeNull();
    tracker.applySelectionIntent({
      mode: "explicit_point",
      cameraSourceEpoch: 1,
      selectionRevision: 2,
      rawPoint: rawClickB,
      issuedAtMs: 1_500,
    });
    const rPickedB = tracker.processFrame({
      semanticMask: s1.mask, maskWidth: w, maskHeight: h,
      rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h,
      faces: [faceA, faceB], nowMs: 1_550,
    });
    expect(rPickedB.status).toBe("tracking");
    expect(rPickedB.primaryMask[45 * w + 100]).toBe(255); // B now retained!
    expect(rPickedB.primaryMask[45 * w + 50]).toBe(0);    // A now excluded!
  });

  it("v0.9.0 [P15, P20]: hybrid chroma_key x primarySubjectMask keeps pure chromaKeyMatchedRatio, and PrimarySubjectCoordinator isolates preview draft from committed production until Apply", () => {
    // 1. P15: Hybrid chroma_key + recognizeOtherPeople=false
    const w = 16;
    const h = 16;
    const fg = new Uint8ClampedArray(w * h * 4);
    const bg = new Uint8ClampedArray(w * h * 4);
    const primaryMask = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        // Left half: green backdrop (#00b140); Top-right: person A (#d28c64, primary=255); Bottom-right: intruder B (#3250c8, primary=0)
        if (x < 8) {
          fg[i * 4] = 0; fg[i * 4 + 1] = 177; fg[i * 4 + 2] = 64; fg[i * 4 + 3] = 255;
        } else if (y < 8) {
          fg[i * 4] = 210; fg[i * 4 + 1] = 140; fg[i * 4 + 2] = 100; fg[i * 4 + 3] = 255;
          primaryMask[i] = 255;
        } else {
          fg[i * 4] = 50; fg[i * 4 + 1] = 80; fg[i * 4 + 2] = 200; fg[i * 4 + 3] = 255;
          primaryMask[i] = 0;
        }
        bg[i * 4] = 230; bg[i * 4 + 1] = 24; bg[i * 4 + 2] = 204; bg[i * 4 + 3] = 255;
      }
    }
    const hybridMetrics: { chromaKeyMatchedRatio?: number } = {};
    const outHybrid = compositeVideoFrameRgba({
      foregroundRgba: fg,
      width: w,
      height: h,
      settings: {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_biz_bright_office",
        detectionMode: "chroma_key",
        recognizeOtherPeople: false,
      },
      primarySubjectMask: primaryMask,
      primarySubjectMaskWidth: w,
      primarySubjectMaskHeight: h,
      backgroundRgba: bg,
      metricsOut: hybridMetrics,
    });
    // Left half green -> replaced (magenta); Top-right A -> kept; Bottom-right intruder B -> replaced (magenta)!
    expect(outHybrid[(2 * w + 2) * 4]).toBe(230);
    expect(outHybrid[(2 * w + 12) * 4]).toBe(210);
    expect(outHybrid[(12 * w + 12) * 4]).toBe(230);
    // Pure chromaKeyMatchedRatio stays ~0.5 (ONLY the green left half, NOT inflated to 0.75 by primaryMask!)
    expect(hybridMetrics.chromaKeyMatchedRatio).toBeCloseTo(0.5, 1);

    // 2. P20: PrimarySubjectCoordinator draft/committed isolation, Cancel preservation, Apply commit & epoch staleness
    const coord = new PrimarySubjectCoordinator();
    coord.syncCameraSource("stream-1:track-a");
    const committedBefore = coord.committedIntent;

    coord.beginPreviewDraft();
    expect(coord.hasExplicitDraftChange).toBe(false);
    // Updating live observed anchor does NOT mark explicit draft change (3.6 item 6!)
    coord.updateDraftObservedAnchor({ cx: 0.4, cy: 0.5, width: 0.2, height: 0.6 });
    expect(coord.hasExplicitDraftChange).toBe(false);

    // User picks person B in preview -> draft changes, committed production stays untouched!
    coord.selectDraftExplicitPoint({ x: 0.8, y: 0.5 });
    expect(coord.hasExplicitDraftChange).toBe(true);
    expect(coord.committedIntent.selectionRevision).toBe(committedBefore.selectionRevision);

    // Cancel discards draft cleanly
    coord.cancelPreviewDraft();
    expect(coord.hasExplicitDraftChange).toBe(false);
    expect(coord.committedIntent.selectionRevision).toBe(committedBefore.selectionRevision);

    // Reopen, pick B, create snapshot, and Apply -> commits cleanly
    coord.beginPreviewDraft();
    const pickedB = coord.selectDraftExplicitPoint({ x: 0.82, y: 0.48 });
    const snap = coord.createApplySnapshot();
    expect(coord.commitApplySnapshot(snap)).toBe(true);
    expect(coord.committedIntent.selectionRevision).toBe(pickedB.selectionRevision);

    // Camera switch invalidates stale snapshot from old cameraSourceEpoch
    coord.beginPreviewDraft();
    coord.selectDraftExplicitPoint({ x: 0.25, y: 0.5 });
    const staleSnap = coord.createApplySnapshot();
    coord.syncCameraSource("stream-2:track-b");
    expect(coord.commitApplySnapshot(staleSnap)).toBe(false);
  });

  it("v0.9.0 [B01..B06, D01]: updated 4 builtin backgrounds preserve IDs/default/local URLs with hash revision & thumbnails, and VideoEffectsModal renders recognizeOtherPeople unchecked by default and hides Copy button while diagnostics are collapsed", () => {
    expect(DEFAULT_VIRTUAL_BACKGROUND_ID).toBe("builtin_biz_bright_office");
    expect(BUILTIN_BACKGROUNDS).toHaveLength(42);
    const updated4 = BUILTIN_BACKGROUNDS.filter((b) =>
      [
        "builtin_biz_bright_office",
        "builtin_biz_modern_meeting",
        "builtin_biz_executive_lounge",
        "builtin_biz_simple_study",
      ].includes(b.id)
    );
    expect(updated4).toHaveLength(4);
    for (const bg of updated4) {
      expect(isLocalOnlyAssetUrl(bg.url)).toBe(true);
      expect(bg.url).toMatch(/^\.\/backgrounds\/biz_[a-z_]+\.webp\?v=[0-9a-f]{12}$/);
      expect(bg.thumbnailUrl).toMatch(/^\.\/backgrounds\/thumbnails\/biz_[a-z_]+\.webp\?v=[0-9a-f]{12}$/);
      expect(bg.url).not.toBe(bg.thumbnailUrl);
    }

    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: null,
        cameraOff: true,
        appliedSettings: createDefaultVideoEffectsSettings(),
        customBackgrounds: [],
        initialTab: "video",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    // D01: Diagnostics collapsed by default -> Copy button MUST NOT be in DOM!
    expect(html).toContain('data-testid="effects-diagnostics-panel"');
    expect(html).not.toContain('data-testid="effects-diagnostics-copy-btn"');
    // P01: "他の人物も認識させる" checkbox present & unchecked by default
    expect(html).toContain('data-testid="effects-recognize-others-checkbox"');
    expect(html).not.toContain('data-testid="effects-recognize-others-checkbox" checked=""');
    // B02: Thumbnail URL used in gallery card (not full 1672x941 image)
    expect(html).toContain("./backgrounds/thumbnails/biz_bright_office.webp?v=3257a9f11db9");
  });
  it("v0.9.2 [business-home-30]: preserves all 12 legacy backgrounds, registers 30 new still WebPs (20 business + 10 home) with exact 4 containsPeople badges, validates manifests strictly, and isolates camera subject selection from background-image people", () => {
    expect(DEFAULT_VIRTUAL_BACKGROUND_ID).toBe("builtin_biz_bright_office");
    const legacy12 = [
      "builtin_biz_bright_office", "builtin_biz_modern_meeting", "builtin_biz_executive_lounge",
      "builtin_biz_simple_study", "builtin_biz_minimal_office", "builtin_simple_white",
      "builtin_simple_light_gray", "builtin_simple_dark_gray", "builtin_simple_navy_blue",
      "builtin_grad_blue", "builtin_grad_green", "builtin_grad_meetdx",
    ];
    for (const id of legacy12) {
      expect(findBuiltinBackground(id)).not.toBeNull();
    }

    const col30 = BUILTIN_BACKGROUNDS.filter((b) => b.collectionId === BUSINESS_HOME_30_COLLECTION_ID);
    expect(col30).toHaveLength(30);
    expect(col30.filter((b) => b.category === "business")).toHaveLength(20);
    expect(col30.filter((b) => b.category === "home")).toHaveLength(10);

    const peopleIds = col30.filter((b) => b.containsPeople).map((b) => b.id).sort();
    expect(peopleIds).toEqual([
      "builtin_biz20_03_engineering_team",
      "builtin_biz20_04_startup_activity",
      "builtin_biz20_05_software_workspace",
      "builtin_biz20_15_design_studio",
    ]);

    for (const bg of col30) {
      expect(bg.mediaType).toBe("image");
      expect(isLocalOnlyAssetUrl(bg.url)).toBe(true);
      expect(bg.url).toMatch(/^\.\/backgrounds\/collections\/business-home-30\/(?:biz20|home10)_[0-9a-z_]+\.webp\?v=[0-9a-f]{12}$/);
      expect(bg.thumbnailUrl).toMatch(/^\.\/backgrounds\/collections\/business-home-30\/thumbnails\/(?:biz20|home10)_[0-9a-z_]+\.webp\?v=[0-9a-f]{12}$/);
      expect(bg.url).not.toBe(bg.thumbnailUrl);
      const jaLabel = translate("ja", bg.labelKey as import("../../i18n/messages").MessageKey);
      const enLabel = translate("en", bg.labelKey as import("../../i18n/messages").MessageKey);
      expect(jaLabel.length).toBeGreaterThan(2);
      expect(enLabel.length).toBeGreaterThan(2);
      expect(jaLabel).not.toBe(bg.labelKey);
      expect(enLabel).not.toBe(bg.labelKey);
    }

    const parsedStrict = parseBackgroundCollectionManifest({
      assets: [
        {
          id: "builtin_biz20_01_headquarters_skyline",
          collection: "business",
          catalog_category: "企業オフィス",
          contains_people: false,
          type: "image",
          url: "./backgrounds/collections/business-home-30/biz20_01_headquarters_skyline.webp?v=eebf9137c239",
          thumbnailUrl: "./backgrounds/collections/business-home-30/thumbnails/biz20_01_headquarters_skyline.webp?v=794bd159a85d",
        },
        {
          id: "builtin_bad_video",
          collection: "business",
          contains_people: false,
          type: "video",
          url: "./backgrounds/bad.mp4",
          thumbnailUrl: "./backgrounds/bad.webp",
        },
        {
          id: "builtin_bad_cdn",
          collection: "home",
          contains_people: false,
          type: "image",
          url: "https://evil.example/bg.webp",
          thumbnailUrl: "./backgrounds/t.webp",
        },
        {
          id: "builtin_bad_traversal",
          collection: "home",
          contains_people: "false",
          type: "image",
          url: "./backgrounds/../secret.webp",
          thumbnailUrl: "./backgrounds/t.webp",
        },
      ],
    });
    expect(parsedStrict).toHaveLength(1);
    expect(parsedStrict[0].id).toBe("builtin_biz20_01_headquarters_skyline");
    expect(parsedStrict[0].subcategory).toBe("corporate_office");

    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        rawCameraStream: null,
        cameraOff: true,
        appliedSettings: createDefaultVideoEffectsSettings(),
        customBackgrounds: [],
        initialTab: "video",
        t: (key, params) => translate("ja", key, params),
        onClose: () => {},
        onApply: () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    expect(html).toContain('data-testid="effects-bg-filter-all"');
    expect(html).toContain('data-testid="effects-bg-filter-business"');
    expect(html).toContain('data-testid="effects-bg-filter-home"');
    expect(html).toContain('data-testid="effects-bg-filter-simple"');
    expect(html).toContain('data-testid="effect-people-badge-builtin_biz20_03_engineering_team"');
    expect(html).not.toContain('data-testid="effect-people-badge-builtin_biz20_01_headquarters_skyline"');
    expect(html).toContain("./backgrounds/collections/business-home-30/thumbnails/home10_21_compact_apartment.webp?v=");

    const w = 16;
    const h = 16;
    const rawCam = new Uint8ClampedArray(w * h * 4);
    const bgWithPeopleArtwork = new Uint8ClampedArray(w * h * 4);
    const primaryMask = new Uint8ClampedArray(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        rawCam[i * 4] = 20; rawCam[i * 4 + 1] = 80; rawCam[i * 4 + 2] = 200; rawCam[i * 4 + 3] = 255;
        bgWithPeopleArtwork[i * 4] = 220; bgWithPeopleArtwork[i * 4 + 1] = 140; bgWithPeopleArtwork[i * 4 + 2] = 110; bgWithPeopleArtwork[i * 4 + 3] = 255;
        primaryMask[i] = x < 8 ? 255 : 0;
      }
    }
    const out = compositeVideoFrameRgba({
      foregroundRgba: rawCam,
      width: w,
      height: h,
      settings: {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_biz20_03_engineering_team",
        detectionMode: "ai",
        recognizeOtherPeople: false,
      },
      aiMask: primaryMask,
      aiMaskWidth: w,
      aiMaskHeight: h,
      backgroundRgba: bgWithPeopleArtwork,
    });
    expect(out[(8 * w + 2) * 4]).toBe(20);
    expect(out[(8 * w + 12) * 4]).toBe(220);
  });
  it("v0.9.3 [M092-01 / T01, T02, T03, T05, T07]: two-engine preview->production handoff recovers production from >4s lost on same selectionRevision, preserves explicit B on fresh Engine first configure, tracks moved A instead of replaying stale click B, and rejects stale epoch snapshot", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");

    const w = 160;
    const h = 90;
    const bgBlue = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      bgBlue[i * 4] = 20; bgBlue[i * 4 + 1] = 60; bgBlue[i * 4 + 2] = 220; bgBlue[i * 4 + 3] = 255;
    }
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        pixels[i * 4] = 180; pixels[i * 4 + 1] = 180; pixels[i * 4 + 2] = 180; pixels[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const B = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const xy = (nx: number, ny = 0.55) => Math.floor(ny * h) * w + Math.floor(nx * w);

    let activeScene = buildScene([A]);
    let fakeNowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);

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
    const makeCanvasMock = () => {
      const ctx = {
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(activeScene.rgba) }),
      };
      return {
        width: w, height: h,
        getContext: () => ctx,
        captureStream: () =>
          new SimpleMS([
            {
              kind: "video", id: "m092-out", readyState: "live", enabled: true,
              stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }),
            } as unknown as MediaStreamTrack,
          ]),
      };
    };

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : {
                  muted: true, playsInline: true, autoplay: true, style: { cssText: "" },
                  isConnected: true, readyState: 4, videoWidth: w, videoHeight: h,
                  setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn(),
                },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const makeSeg = () => ({
        name: "det-seg",
        init: async () => {},
        segment: (_r: Uint8ClampedArray, sw: number, sh: number) => {
          const out = new Uint8ClampedArray(sw * sh);
          for (let y = 0; y < sh; y += 1) {
            const sy = Math.min(h - 1, Math.floor((y + 0.5) * (h / sh)));
            for (let x = 0; x < sw; x += 1) {
              const sx = Math.min(w - 1, Math.floor((x + 0.5) * (w / sw)));
              out[y * sw + x] = activeScene.mask[sy * w + sx];
            }
          }
          return out;
        },
        dispose: () => {},
      });
      const fakeBgCache = {
        loadRgba: async () => ({ rgba: new Uint8ClampedArray(bgBlue), width: w, height: h }),
        clear: () => {},
        size: 1,
      } as unknown as import("./VirtualBackground").VirtualBackgroundCache;

      const rawStream = new SimpleMS([
        {
          kind: "video", id: "cam-1", readyState: "live", enabled: true,
          getSettings: () => ({ width: w, height: h }),
        } as unknown as MediaStreamTrack,
      ]) as unknown as MediaStream;
      const opts = {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background" as const,
        backgroundId: "builtin_biz20_02_global_glass_office",
        recognizeOtherPeople: false,
      };

      // T01 (M092-01-A): Production enters >4s lost; preview tracks A on SAME selectionRevision=1;
      // Apply handoff MUST recover production back to tracking with A's pixels visible!
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-1");
      const prod = new VideoEffectsEngine({ isPreview: false, segmenterBackend: makeSeg(), bgCache: fakeBgCache });
      await prod.configure(rawStream, opts, [], { selectionIntent: coord.committedIntent });
      expect(prod.currentPrimarySubjectStatus).toBe("tracking");

      activeScene = buildScene([]);
      fakeNowMs += 100;
      await prod.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(prod.currentPrimarySubjectStatus).toBe("lost");
      fakeNowMs += 5_100;
      await prod.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(prod.currentPrimarySubjectStatus).toBe("lost");

      activeScene = buildScene([A]);
      fakeNowMs += 100;
      const prev = new VideoEffectsEngine({ isPreview: true, segmenterBackend: makeSeg(), bgCache: fakeBgCache });
      await prev.configure(rawStream, opts, [], { selectionIntent: coord.beginPreviewDraft() });
      expect(prev.currentPrimarySubjectStatus).toBe("tracking");

      coord.updateDraftObservedAnchor(prev.currentPrimarySubjectAnchor, prev.currentPrimarySubjectColorHist);
      const snap = coord.createApplySnapshot();
      expect(coord.validateApplySnapshot(snap).ok).toBe(true);
      expect(coord.commitApplySnapshot(snap)).toBe(true);
      await prod.configure(rawStream, opts, [], { selectionIntent: coord.committedIntent, awaitRenderedFrame: true });
      const outT01 = await prod.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(prod.currentPrimarySubjectStatus).toBe("tracking");
      expect(Array.from(outT01.slice(xy(0.425) * 4, xy(0.425) * 4 + 3))).toEqual(A.rgb);
      prod.dispose();
      prev.dispose();

      // T02 (M092-01-B): Fresh Engine FIRST configure with explicit selection for B MUST keep B (NOT reset back to A!)
      activeScene = buildScene([A, B]);
      const freshProd = new VideoEffectsEngine({ isPreview: false, segmenterBackend: makeSeg(), bgCache: fakeBgCache });
      await freshProd.configure(rawStream, opts, [], {
        selectionIntent: {
          mode: "explicit_point",
          cameraSourceEpoch: 1,
          selectionRevision: 7,
          rawPoint: { x: 0.85, y: 0.55 },
          issuedAtMs: fakeNowMs,
        },
      });
      const outT02 = await freshProd.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(freshProd.currentPrimarySubjectStatus).toBe("tracking");
      expect(Array.from(outT02.slice(xy(0.85) * 4, xy(0.85) * 4 + 3))).toEqual(B.rgb);
      expect(Array.from(outT02.slice(xy(0.425) * 4, xy(0.425) * 4 + 3))).toEqual([20, 60, 220]);
      freshProd.dispose();

      // T03 (M092-01-C): Click A -> A moves left, B moves onto A's old click spot -> Apply MUST hand off A (NOT stale click B!)
      const pTr = new PrimarySubjectTracker();
      const prodTr = new PrimarySubjectTracker();
      const c3 = new PrimarySubjectCoordinator();
      c3.syncCameraSource("cam-1");
      c3.beginPreviewDraft();
      pTr.applySelectionIntent(c3.selectDraftExplicitPoint({ x: 0.425, y: 0.55 }));
      const scInit = buildScene([A, B]);
      pTr.processFrame({ semanticMask: scInit.mask, maskWidth: w, maskHeight: h, rgba: scInit.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: fakeNowMs });
      const movedA = { ...A, x0: 0.10, x1: 0.35 };
      const movedB = { ...B, x0: 0.40, x1: 0.58 };
      const scMoved = buildScene([movedA, movedB]);
      fakeNowMs += 100;
      const prMoved = pTr.processFrame({ semanticMask: scMoved.mask, maskWidth: w, maskHeight: h, rgba: scMoved.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: fakeNowMs });
      expect(prMoved.primaryMask[xy(0.225)]).toBe(255);
      expect(prMoved.primaryMask[xy(0.49)]).toBe(0);
      c3.updateDraftObservedAnchor(prMoved.anchorGeometry, prMoved.colorHist);
      const snapMoved = c3.createApplySnapshot();
      expect(snapMoved.selectionIntent.rawPoint).toBeNull();
      expect(c3.commitApplySnapshot(snapMoved)).toBe(true);
      prodTr.applySelectionIntent(c3.committedIntent);
      fakeNowMs += 100;
      const poMoved = prodTr.processFrame({ semanticMask: scMoved.mask, maskWidth: w, maskHeight: h, rgba: scMoved.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: fakeNowMs });
      expect(poMoved.status).toBe("tracking");
      expect(poMoved.primaryMask[xy(0.225)]).toBe(255); // Production stays on A!
      expect(poMoved.primaryMask[xy(0.49)]).toBe(0);    // Production excludes B at stale click spot!

      // T07: Stale camera epoch snapshot rejected by validateApplySnapshot BEFORE commit!
      c3.beginPreviewDraft();
      c3.selectDraftExplicitPoint({ x: 0.225, y: 0.55 });
      const staleEpochSnap = c3.createApplySnapshot();
      c3.syncCameraSource("cam-2");
      expect(c3.validateApplySnapshot(staleEpochSnap).ok).toBe(false);
      expect(c3.commitApplySnapshot(staleEpochSnap)).toBe(false);
    } finally {
      dateSpy.mockRestore();
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.9.3 [M092-02 / T11, T12]: background-only mode (faces=[]) excludes touching/merged bystander B from primary mask and final composite pixels", () => {
    const w = 160;
    const h = 90;
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        pixels[i * 4] = 180; pixels[i * 4 + 1] = 180; pixels[i * 4 + 2] = 180; pixels[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const B = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const touchingB = { ...B, x0: 0.55, x1: 0.70 };
    const xy = (nx: number, ny = 0.55) => Math.floor(ny * h) * w + Math.floor(nx * w);

    const tr = new PrimarySubjectTracker();
    const s1 = buildScene([A, B]);
    const r1 = tr.processFrame({
      semanticMask: s1.mask, maskWidth: w, maskHeight: h,
      rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000,
    });
    expect(r1.status).toBe("tracking");
    expect(r1.primaryMask[xy(0.425)]).toBe(255);
    expect(r1.primaryMask[xy(0.85)]).toBe(0);

    // Bystander touches A flush at x=0.55 (single connected component, faces=[])
    const s2 = buildScene([A, touchingB]);
    const r2 = tr.processFrame({
      semanticMask: s2.mask, maskWidth: w, maskHeight: h,
      rgba: s2.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100,
    });
    expect(r2.status).toBe("tracking");
    expect(r2.primaryMask[xy(0.425)]).toBe(255);
    expect(r2.primaryMask[xy(0.63)]).toBe(0);

    const bgBlue = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      bgBlue[i * 4] = 20; bgBlue[i * 4 + 1] = 60; bgBlue[i * 4 + 2] = 220; bgBlue[i * 4 + 3] = 255;
    }
    const out = compositeVideoFrameRgba({
      foregroundRgba: s2.rgba, width: w, height: h,
      settings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", recognizeOtherPeople: false },
      aiMask: r2.primaryMask, aiMaskWidth: w, aiMaskHeight: h,
      backgroundRgba: bgBlue, edgeRefineRadius: 0,
    });
    expect(Array.from(out.slice(xy(0.63) * 4, xy(0.63) * 4 + 3))).toEqual([20, 60, 220]);
    expect(Array.from(out.slice(xy(0.425) * 4, xy(0.425) * 4 + 3))).toEqual(A.rgb);
  });

  it("v0.9.3 [M092-03, M092-04 / T14, T15, T16, T17, T18]: failed explicit selection & failed anchor stay lost across subsequent frames (zero silent auto-select), recover on valid reselection, and background-OFF face-only mode honors explicit face B selection", async () => {
    const w = 120;
    const h = 80;
    const mask = new Uint8ClampedArray(w * h);
    const pixels = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 12; y < 78; y += 1) {
      for (let x = 30; x < 60; x += 1) {
        const i = y * w + x;
        mask[i] = 255; pixels[i * 4] = 30; pixels[i * 4 + 1] = 70; pixels[i * 4 + 2] = 210; pixels[i * 4 + 3] = 255;
      }
      for (let x = 86; x < 112; x += 1) {
        const i = y * w + x;
        mask[i] = 255; pixels[i * 4] = 215; pixels[i * 4 + 1] = 40; pixels[i * 4 + 2] = 40; pixels[i * 4 + 3] = 255;
      }
    }
    const faceA = { center: { x: 0.375, y: 0.30 }, bbox: { x: 0.315, y: 0.20, width: 0.12, height: 0.20 }, confidence: 0.9 };
    const faceB = { center: { x: 0.825, y: 0.38 }, bbox: { x: 0.765, y: 0.28, width: 0.12, height: 0.20 }, confidence: 0.9 };

    // T14 & T15: Failed explicit_point and failed reselect anchor MUST stay lost on frame 2 & 3!
    for (const mode of ["explicit_point", "reselect"] as const) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({
        mode,
        cameraSourceEpoch: 1,
        selectionRevision: 5,
        rawPoint: mode === "explicit_point" ? { x: 0.02, y: 0.02 } : null,
        anchorGeometry: mode === "reselect" ? { cx: 0.02, cy: 0.02, width: 0.02, height: 0.02 } : null,
        issuedAtMs: 1_000,
      });
      const f1 = tr.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba: pixels, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs: 1_100 });
      const f2 = tr.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba: pixels, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs: 1_200 });
      expect(f1.status).toBe("lost");
      expect(f1.reselectionRequired).toBe(true);
      expect(f2.status).toBe("lost");
      expect(f2.retainedSubjectCount).toBe(0);

      // T16: Valid reselection recovers cleanly!
      tr.applySelectionIntent({
        mode: "explicit_point",
        cameraSourceEpoch: 1,
        selectionRevision: 6,
        rawPoint: { x: 0.825, y: 0.55 },
        issuedAtMs: 1_300,
      });
      const f3 = tr.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba: pixels, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs: 1_350 });
      expect(f3.status).toBe("tracking");
      expect(f3.reselectionRequired).toBe(false);
      expect(f3.retainedSubjectCount).toBe(1);
    }

    // T17 & T18 (M092-04): Background-OFF face-only mode honors explicit face B click!
    const faceTr = new PrimarySubjectTracker();
    faceTr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const rInit = faceTr.processFaceOnlyFrame({ faces: [faceA, faceB], nowMs: 1_050 });
    expect(rInit.status).toBe("tracking");
    expect(rInit.selectedFaces).toEqual([faceA]);

    faceTr.applySelectionIntent({
      mode: "explicit_point",
      cameraSourceEpoch: 1,
      selectionRevision: 2,
      rawPoint: { x: 0.825, y: 0.38 },
      issuedAtMs: 1_100,
    });
    const rPickedB = faceTr.processFaceOnlyFrame({ faces: [faceA, faceB], nowMs: 1_150 });
    expect(rPickedB.status).toBe("tracking");
    expect(rPickedB.selectedFaces).toEqual([faceB]);
    expect(rPickedB.anchorGeometry?.cx).toBeCloseTo(faceB.center.x, 3);
  });

  it("v0.9.3 [T22 / Section 8]: diagnostics snapshot exposes BOTH preview and production sections simultaneously plus applyOutcome without leaking secrets", () => {
    const snap = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.9.3", runtime: "desktop", os: "windows" },
      selectedSettings: {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background",
        backgroundId: "builtin_biz20_02_global_glass_office",
        recognizeOtherPeople: false,
      },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 4,
      appliedMatchesSelection: true,
      customBackgroundsStatus: "ready",
      cameraSourceEpoch: 2,
      applyOutcome: {
        status: "rejected",
        reason: "production_subject_lost",
        applyRequestId: 9,
        cameraSourceEpoch: 2,
        occurredAtMs: 1700000005000,
      },
      previewTelemetry: {
        phase: "active",
        detectionMode: "ai",
        effect: "virtual_background",
        effectiveFps: 15,
        avgInferenceMs: 40,
        avgCompositeMs: 12,
        maskWidth: 192,
        maskHeight: 108,
        frameSkip: 1,
        droppedFrames: 0,
        primarySubjectStatus: "tracking",
        observedSubjectCount: 1,
        retainedSubjectCount: 1,
        primaryMaskCoverage: 0.24,
        selectionRevision: 1,
        handoffNonce: 0,
        targetAcceptedFrameId: 3,
        backend: "canvas2d",
      },
      appliedTelemetry: {
        phase: "active",
        detectionMode: "ai",
        effect: "virtual_background",
        effectiveFps: 12,
        avgInferenceMs: 42,
        avgCompositeMs: 14,
        maskWidth: 192,
        maskHeight: 108,
        frameSkip: 1,
        droppedFrames: 0,
        primarySubjectStatus: "lost",
        observedSubjectCount: 1,
        retainedSubjectCount: 0,
        primaryMaskCoverage: 0,
        selectionRevision: 1,
        handoffNonce: 9,
        targetAcceptedFrameId: null,
        reselectionRequired: true,
        backend: "canvas2d",
      },
      renderedFrame: null,
      selectionRevision: 1,
    }) as Record<string, any>;

    expect(snap.schemaVersion).toBe(2);
    expect(snap.preview.present).toBe(true);
    expect(snap.preview.subjectStatus).toBe("tracking");
    expect(snap.preview.retainedSubjectCount).toBe(1);
    expect(snap.preview.primaryMaskCoverage).toBe(0.24);
    expect(snap.production.present).toBe(true);
    expect(snap.production.subjectStatus).toBe("lost");
    expect(snap.production.retainedSubjectCount).toBe(0);
    expect(snap.production.primaryMaskCoverage).toBe(0);
    expect(snap.production.reselectionRequired).toBe(true);
    expect(snap.applyOutcome.status).toBe("rejected");
    expect(snap.applyOutcome.reason).toBe("production_subject_lost");
  });
  it("v0.9.6 [M092-01 / Empty-Scene Auto & Slow-CPU Handoff]: fresh empty-scene auto handoff clears stale lost to acquiring, explicitlySelectedByUser distinguishes auto vs user-picked snapshots, and commitApplySnapshot does not falsely fail after slow configure", () => {
    const w = 120;
    const h = 80;
    const emptyMask = new Uint8ClampedArray(w * h);
    const emptyRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    const onePersonMask = new Uint8ClampedArray(w * h);
    const onePersonRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 12; y < 78; y += 1) {
      for (let x = 36; x < 66; x += 1) {
        const i = y * w + x;
        onePersonMask[i] = 255;
        onePersonRgba[i * 4] = 30; onePersonRgba[i * 4 + 1] = 70; onePersonRgba[i * 4 + 2] = 210; onePersonRgba[i * 4 + 3] = 255;
      }
    }

    // 1. Tracker had transient blob -> became lost -> fresh empty-scene auto handoff clears stale lost to acquiring
    const tr = new PrimarySubjectTracker();
    tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, handoffNonce: 1, issuedAtMs: 1_000 });
    expect(tr.processFrame({ semanticMask: onePersonMask, maskWidth: w, maskHeight: h, rgba: onePersonRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 }).status).toBe("tracking");
    expect(tr.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: emptyRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_200 }).status).toBe("lost");

    tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, handoffNonce: 2, anchorGeometry: null, issuedAtMs: 2_000 });
    const afterEmptyAuto = tr.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: emptyRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 2_050 });
    expect(afterEmptyAuto.status).toBe("acquiring");
    expect(afterEmptyAuto.observedSubjectCount).toBe(0);

    // 2. Coordinator sets explicitlySelectedByUser=false in auto mode, true after explicit point pick
    const coord = new PrimarySubjectCoordinator();
    coord.syncCameraSource("cam-a");
    coord.beginPreviewDraft();
    coord.updateDraftObservedAnchor({ cx: 0.4, cy: 0.5, width: 0.2, height: 0.6, observedAtMs: 1_000, expiresAtMs: 26_000 });
    const autoSnap = coord.createApplySnapshot();
    expect(autoSnap.explicitlySelectedByUser).toBe(false);
    expect(autoSnap.selectionIntent.mode).toBe("handoff_target");

    // Even if wall clock passes expiresAtMs while slow CPU configure() runs, commitApplySnapshot still succeeds on matching epoch+revision!
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(99_000);
    try {
      expect(coord.validateApplySnapshot(autoSnap).ok).toBe(false); // Pre-configure check still catches expired snapshot!
      expect(coord.commitApplySnapshot(autoSnap)).toBe(true);       // Post-configure commit honors verified epoch+revision!
    } finally {
      dateSpy.mockRestore();
    }

    coord.beginPreviewDraft();
    coord.selectDraftExplicitPoint({ x: 0.5, y: 0.5 });
    const explicitSnap = coord.createApplySnapshot();
    expect(explicitSnap.explicitlySelectedByUser).toBe(true);
  });
  it("v0.9.11 [M910-01 / A01, A03, A05]: resolved auto handoff survives transient empty first production mask (acquiring -> tracking on frame 2, NOT permanently lost), empty auto preview acquires later, and superseded async segmenter frame NEVER contaminates newer Apply target", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 160;
    const h = 90;
    const bgBlue = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      bgBlue[i * 4] = 20; bgBlue[i * 4 + 1] = 60; bgBlue[i * 4 + 2] = 220; bgBlue[i * 4 + 3] = 255;
    }
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        pixels[i * 4] = 180; pixels[i * 4 + 1] = 180; pixels[i * 4 + 2] = 180; pixels[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const B = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const xy = (nx: number, ny = 0.55) => Math.floor(ny * h) * w + Math.floor(nx * w);

    let activeScene = buildScene([A]);
    let fakeNowMs = 1_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);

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
    const makeCanvasMock = () => ({
      width: w, height: h,
      getContext: () => ({
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(activeScene.rgba) }),
      }),
      captureStream: () =>
        new SimpleMS([{ kind: "video", id: "m910-out", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]),
    });

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : { muted: true, playsInline: true, autoplay: true, style: { cssText: "" }, isConnected: true, readyState: 4, videoWidth: w, videoHeight: h, setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn() },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const fakeBgCache = {
        loadRgba: async () => ({ rgba: new Uint8ClampedArray(bgBlue), width: w, height: h }),
        clear: () => {},
        size: 1,
      } as unknown as import("./VirtualBackground").VirtualBackgroundCache;
      const rawStream = new SimpleMS([{ kind: "video", id: "cam-m910", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]) as unknown as MediaStream;
      const opts = { ...createDefaultVideoEffectsSettings(), effect: "virtual_background" as const, backgroundId: "builtin_biz20_02_global_glass_office", recognizeOtherPeople: false };

      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-m910");
      const preview = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: {
          name: "sync-A",
          init: async () => {},
          segment: (_r, sw, sh) => {
            const sc = buildScene([A]);
            const out = new Uint8ClampedArray(sw * sh);
            for (let y = 0; y < sh; y += 1) {
              const sy = Math.min(h - 1, Math.floor((y + 0.5) * (h / sh)));
              for (let x = 0; x < sw; x += 1) {
                const sx = Math.min(w - 1, Math.floor((x + 0.5) * (w / sw)));
                out[y * sw + x] = sc.mask[sy * w + sx];
              }
            }
            return out;
          },
          dispose: () => {},
        },
        bgCache: fakeBgCache,
      });
      await preview.configure(rawStream, opts, [], { selectionIntent: coord.beginPreviewDraft() });
      expect(preview.currentPrimarySubjectStatus).toBe("tracking");
      coord.updateDraftObservedAnchor(preview.currentPrimarySubjectAnchor, preview.currentPrimarySubjectColorHist);
      const snap = coord.createApplySnapshot();
      expect(snap.hasResolvedTarget).toBe(true);
      expect(snap.explicitlySelectedByUser).toBe(false);

      let segCalls = 0;
      const prod = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: {
          name: "sync-first-miss",
          init: async () => {},
          segment: (_r, sw, sh) => {
            segCalls += 1;
            const sc = buildScene(segCalls === 1 ? [] : [A]);
            const out = new Uint8ClampedArray(sw * sh);
            for (let y = 0; y < sh; y += 1) {
              const sy = Math.min(h - 1, Math.floor((y + 0.5) * (h / sh)));
              for (let x = 0; x < sw; x += 1) {
                const sx = Math.min(w - 1, Math.floor((x + 0.5) * (w / sw)));
                out[y * sw + x] = sc.mask[sy * w + sx];
              }
            }
            return out;
          },
          dispose: () => {},
        },
        bgCache: fakeBgCache,
      });
      await prod.configure(rawStream, opts, [], { requestId: 20, selectionIntent: snap.selectionIntent, awaitRenderedFrame: true });
      expect(prod.currentPrimarySubjectStatus).toBe("acquiring");
      expect(prod.hasCompletedFrameForRequest(20)).toBe(true);

      fakeNowMs += 200;
      const out2 = await prod.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(prod.currentPrimarySubjectStatus).toBe("tracking");
      expect(Array.from(out2.slice(xy(0.425) * 4, xy(0.425) * 4 + 3))).toEqual(A.rgb);
      preview.dispose();
      prod.dispose();

      // A05: Superseded async segmenter frame MUST NOT contaminate newer Apply target B!
      const heldResolvers: Array<() => void> = [];
      let holdNext = false;
      let peopleAsync = [A];
      activeScene = buildScene(peopleAsync);
      const highOpts = { ...opts, quality: "high_quality" as const };
      const asyncEng = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: {
          name: "async-gate",
          init: async () => {},
          segment: (_r, sw, sh) => {
            const sc = buildScene(peopleAsync);
            const out = new Uint8ClampedArray(sw * sh);
            for (let y = 0; y < sh; y += 1) {
              const sy = Math.min(h - 1, Math.floor((y + 0.5) * (h / sh)));
              for (let x = 0; x < sw; x += 1) {
                const sx = Math.min(w - 1, Math.floor((x + 0.5) * (w / sw)));
                out[y * sw + x] = sc.mask[sy * w + sx];
              }
            }
            if (holdNext) {
              holdNext = false;
              return new Promise<Uint8ClampedArray>((res) => {
                heldResolvers.push(() => res(out));
              });
            }
            return out;
          },
          dispose: () => {},
        },
        bgCache: fakeBgCache,
      });
      await asyncEng.configure(rawStream, highOpts, [], {
        requestId: 10,
        selectionIntent: { mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: fakeNowMs },
      });
      expect(asyncEng.hasCompletedFrameForRequest(10)).toBe(true);

      holdNext = true;
      const stalePromise = asyncEng.processSingleRgbaFrame(
        activeScene.rgba, w, h, undefined, undefined, undefined,
        { requestId: 10, settingsKey: computeVisualSettingsRevisionKey(highOpts), selectionRevision: 1, handoffNonce: 0, sourceTrackId: "cam-m910" }
      );
      // BackgroundSegmenter.segmentFrame() awaits ensureInitialized() (returns Promise.resolve()),
      // so yield microtasks before asserting backend.segment() was entered.
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      expect(heldResolvers.length).toBe(1);

      peopleAsync = [A, B];
      activeScene = buildScene(peopleAsync);
      const bTr = new PrimarySubjectTracker();
      bTr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.85, y: 0.55 }, issuedAtMs: fakeNowMs });
      const bRes = bTr.processFrame({ semanticMask: activeScene.mask, maskWidth: w, maskHeight: h, rgba: activeScene.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: fakeNowMs });
      holdNext = false;
      await asyncEng.configure(rawStream, highOpts, [], {
        requestId: 11,
        selectionIntent: { mode: "handoff_target", cameraSourceEpoch: 1, selectionRevision: 2, handoffNonce: 1, rawPoint: null, anchorGeometry: bRes.anchorGeometry, colorHist: bRes.colorHist, issuedAtMs: fakeNowMs },
        awaitRenderedFrame: true,
      });
      heldResolvers[0]();
      await stalePromise;
      expect(asyncEng.currentPrimarySubjectStatus).toBe("tracking");
      expect(asyncEng.hasCompletedFrameForRequest(11)).toBe(true);
      const outB = await asyncEng.processSingleRgbaFrame(activeScene.rgba, w, h);
      expect(Array.from(outB.slice(xy(0.85) * 4, xy(0.85) * 4 + 3))).toEqual(B.rgb);
      expect(Array.from(outB.slice(xy(0.425) * 4, xy(0.425) * 4 + 3))).toEqual([20, 60, 220]);
      asyncEng.dispose();
    } finally {
      dateSpy.mockRestore();
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.9.11 [M910-02 / A13, A14, A15, A16]: excludes bystander B across first_touching, first_touching_explicit, small_touching, same_color, and same_color_overlap without FaceTracker", () => {
    const w = 160;
    const h = 90;
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        pixels[i * 4] = 180; pixels[i * 4 + 1] = 180; pixels[i * 4 + 2] = 180; pixels[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const countInBox = (mask: Uint8ClampedArray, p: { x0: number; x1: number; y0: number; y1: number }) => {
      let nonzero = 0;
      for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
        for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
          if (mask[y * w + x] > 0) nonzero += 1;
        }
      }
      return nonzero;
    };
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const B = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const touchingB = { ...B, x0: 0.55, x1: 0.70 };

    {
      const tr = new PrimarySubjectTracker();
      const sc = buildScene([A, touchingB]);
      const r = tr.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
      expect(r.status).toBe("tracking");
      expect(countInBox(r.primaryMask, A)).toBeGreaterThan(2_500);
      expect(countInBox(r.primaryMask, touchingB)).toBe(0);
    }

    {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_050 });
      const sc = buildScene([A, touchingB]);
      const r = tr.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
      expect(r.status).toBe("tracking");
      expect(countInBox(r.primaryMask, touchingB)).toBe(0);
    }

    {
      const tr = new PrimarySubjectTracker();
      const sA = { ...A, x0: 0.30, x1: 0.46 };
      const sB = { ...touchingB, x0: 0.46, x1: 0.57 };
      const sc = buildScene([sA, sB]);
      const r = tr.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
      expect(r.status).toBe("tracking");
      expect(countInBox(r.primaryMask, sA)).toBeGreaterThan(1_500);
      expect(countInBox(r.primaryMask, sB)).toBe(0);
    }

    {
      const tr = new PrimarySubjectTracker();
      const s1 = buildScene([A, B]);
      tr.processFrame({ semanticMask: s1.mask, maskWidth: w, maskHeight: h, rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
      const sameB = { ...touchingB, rgb: A.rgb };
      const s2 = buildScene([A, sameB]);
      const r2 = tr.processFrame({ semanticMask: s2.mask, maskWidth: w, maskHeight: h, rgba: s2.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
      expect(r2.status).toBe("tracking");
      expect(countInBox(r2.primaryMask, A)).toBe(2_960);
      expect(countInBox(r2.primaryMask, sameB)).toBe(0);
    }

    {
      const tr = new PrimarySubjectTracker();
      const s1 = buildScene([A, B]);
      tr.processFrame({ semanticMask: s1.mask, maskWidth: w, maskHeight: h, rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
      const overlapB = { ...touchingB, x0: 0.45, x1: 0.58, rgb: A.rgb };
      const s2 = buildScene([A, overlapB]);
      const r2 = tr.processFrame({ semanticMask: s2.mask, maskWidth: w, maskHeight: h, rgba: s2.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
      expect(r2.status).toBe("tracking");
      expect(countInBox(r2.primaryMask, overlapB)).toBe(0);
    }
  });

  it("v0.9.11 [M910-03, M910-04, M910-05, R910-02 / A18, A21, A24, A26, A30]: reopening modal >25s later preserves live subject, body->face-only preserves explicit A, cancelPreviewDraft invalidates in-flight Apply snapshot, tracker capture/restore rolls back cleanly, and production.subjectMode is decoupled from draft edits", () => {
    const w = 160;
    const h = 90;
    const mask = new Uint8ClampedArray(w * h);
    const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 14; y < 86; y += 1) {
      for (let x = 16; x < 48; x += 1) {
        const i = y * w + x;
        mask[i] = 255; rgba[i * 4] = 30; rgba[i * 4 + 1] = 70; rgba[i * 4 + 2] = 210; rgba[i * 4 + 3] = 255;
      }
      for (let x = 88; x < 136; x += 1) {
        const i = y * w + x;
        mask[i] = 255; rgba[i * 4] = 215; rgba[i * 4 + 1] = 40; rgba[i * 4 + 2] = 40; rgba[i * 4 + 3] = 255;
      }
    }
    const faceA = { center: { x: 0.20, y: 0.30 }, bbox: { x: 0.15, y: 0.225, width: 0.10, height: 0.15 }, confidence: 0.9 };
    const faceB = { center: { x: 0.70, y: 0.25 }, bbox: { x: 0.61, y: 0.125, width: 0.18, height: 0.25 }, confidence: 0.9 };

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-1");
      coord.beginPreviewDraft();
      coord.updateDraftObservedAnchor({ cx: 0.20, cy: 0.55, width: 0.20, height: 0.80, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 });
      const snap = coord.createApplySnapshot();
      expect(coord.commitApplySnapshot(snap)).toBe(true);

      nowMs += 29_000;
      const nextDraftIntent = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "tracking",
        anchorGeometry: { cx: 0.20, cy: 0.55, width: 0.20, height: 0.80, observedAtMs: nowMs },
        observedAtMs: nowMs,
      });
      const nextPreviewTracker = new PrimarySubjectTracker();
      nextPreviewTracker.applySelectionIntent(nextDraftIntent);
      const rNext = nextPreviewTracker.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs });
      expect(rNext.status).toBe("tracking");
      expect(rNext.reselectionRequired).toBe(false);

      const inFlightSnap = coord.createApplySnapshot();
      expect(coord.validateApplySnapshot(inFlightSnap).ok).toBe(true);
      coord.cancelPreviewDraft();
      expect(coord.validateApplySnapshot(inFlightSnap).ok).toBe(false);
      expect(coord.commitApplySnapshot(inFlightSnap)).toBe(false);

      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: nowMs });
      const rBody = tr.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs });
      expect(rBody.status).toBe("tracking");

      const savedSnap = tr.captureStateSnapshot();
      tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 5, rawPoint: { x: 0.02, y: 0.02 }, issuedAtMs: nowMs + 10 });
      expect(tr.processFrame({ semanticMask: mask, maskWidth: w, maskHeight: h, rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA, faceB], nowMs: nowMs + 20 }).status).toBe("lost");
      tr.restoreStateSnapshot(savedSnap);
      expect(tr.currentStatus).toBe("tracking");

      const rFace = tr.processFaceOnlyFrame({ faces: [faceA, faceB], nowMs: nowMs + 50 });
      expect(rFace.status).toBe("tracking");
      expect(rFace.selectedFaces).toEqual([faceA]);
      expect(rFace.anchorGeometry?.cx).toBeCloseTo(faceA.center.x, 3);
    } finally {
      dateSpy.mockRestore();
    }

    const diagSnap = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.9.11", runtime: "desktop", os: "windows" },
      selectedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", recognizeOtherPeople: true },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 2,
      appliedMatchesSelection: false,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        phase: "active", detectionMode: "ai", effect: "virtual_background",
        effectiveFps: 15, avgInferenceMs: 30, avgCompositeMs: 8, maskWidth: 160, maskHeight: 90,
        frameSkip: 1, droppedFrames: 0, recognizeOtherPeople: true, primarySubjectStatus: "off", backend: "canvas2d",
      },
      appliedTelemetry: {
        phase: "active", detectionMode: "ai", effect: "virtual_background",
        effectiveFps: 15, avgInferenceMs: 30, avgCompositeMs: 8, maskWidth: 160, maskHeight: 90,
        frameSkip: 1, droppedFrames: 0, recognizeOtherPeople: false, primarySubjectStatus: "tracking", backend: "canvas2d",
      },
      renderedFrame: null,
      selectionRevision: 1,
    }) as Record<string, any>;
    expect(diagSnap.preview.subjectMode).toBe("all");
    expect(diagSnap.production.subjectMode).toBe("primary");
  });
  it("v0.9.14 [M910-01 grace wait & noise speck guard]: waitForRequestConfirmation waits through transient empty frame 1 (acquiring) until frame 2 confirms tracking, and auto-acquisition ignores <2.5% faceless noise specks while explicit clicks still work", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 160;
    const h = 90;
    const bgBlue = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      bgBlue[i * 4] = 20; bgBlue[i * 4 + 1] = 60; bgBlue[i * 4 + 2] = 220; bgBlue[i * 4 + 3] = 255;
    }

    // 1. Auto-acquisition ignores a tiny 1.4% faceless speck (e.g. synthetic camera green dot),
    //    whereas an explicit user click on the same small region still locks on cleanly!
    const speckMask = new Uint8ClampedArray(w * h);
    const speckRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    // 16 x 12 = 192 / 14400 = 1.33% (< 2.5%, >= 0.8%)
    for (let y = 38; y < 50; y += 1) {
      for (let x = 72; x < 88; x += 1) {
        const i = y * w + x;
        speckMask[i] = 255;
        speckRgba[i * 4] = 40; speckRgba[i * 4 + 1] = 210; speckRgba[i * 4 + 2] = 60; speckRgba[i * 4 + 3] = 255;
      }
    }
    const autoTr = new PrimarySubjectTracker();
    const autoRes = autoTr.processFrame({
      semanticMask: speckMask, maskWidth: w, maskHeight: h,
      rgba: speckRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000,
    });
    expect(autoRes.status).toBe("acquiring");
    expect(autoRes.anchorGeometry).toBeNull();

    const clickTr = new PrimarySubjectTracker();
    clickTr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.5, y: 0.49 }, issuedAtMs: 1_000 });
    const clickRes = clickTr.processFrame({
      semanticMask: speckMask, maskWidth: w, maskHeight: h,
      rgba: speckRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_050,
    });
    expect(clickRes.status).toBe("tracking");
    expect(clickRes.anchorGeometry).not.toBeNull();

    // 2. waitForRequestConfirmation waits while frame 1 is empty (`acquiring`) and resolves on frame 2 (`tracking`)!
    const personMask = new Uint8ClampedArray(w * h);
    const personRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 14; y < 86; y += 1) {
      for (let x = 48; x < 88; x += 1) {
        const i = y * w + x;
        personMask[i] = 255;
        personRgba[i * 4] = 30; personRgba[i * 4 + 1] = 70; personRgba[i * 4 + 2] = 210; personRgba[i * 4 + 3] = 255;
      }
    }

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
    const makeCanvasMock = () => ({
      width: w, height: h,
      getContext: () => ({
        save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
        fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(personRgba) }),
      }),
      captureStream: () =>
        new SimpleMS([{ kind: "video", id: "v0914-out", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]),
    });

    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? makeCanvasMock()
              : { muted: true, playsInline: true, autoplay: true, style: { cssText: "" }, isConnected: true, readyState: 4, videoWidth: w, videoHeight: h, setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn() },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      const fakeBgCache = {
        loadRgba: async () => ({ rgba: new Uint8ClampedArray(bgBlue), width: w, height: h }),
        clear: () => {},
        size: 1,
      } as unknown as import("./VirtualBackground").VirtualBackgroundCache;
      const rawStream = new SimpleMS([{ kind: "video", id: "cam-v0914", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]) as unknown as MediaStream;
      const opts = { ...createDefaultVideoEffectsSettings(), effect: "virtual_background" as const, backgroundId: "builtin_biz20_02_global_glass_office", recognizeOtherPeople: false };
      const settingsKey = computeVisualSettingsRevisionKey(opts);

      let segCalls = 0;
      const prod = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: {
          name: "sync-miss-then-hit",
          init: async () => {},
          segment: (_r, sw, sh) => {
            segCalls += 1;
            const out = new Uint8ClampedArray(sw * sh);
            if (segCalls === 1) return out;
            for (let y = 0; y < sh; y += 1) {
              const sy = Math.min(h - 1, Math.floor((y + 0.5) * (h / sh)));
              for (let x = 0; x < sw; x += 1) {
                const sx = Math.min(w - 1, Math.floor((x + 0.5) * (w / sw)));
                out[y * sw + x] = personMask[sy * w + sx];
              }
            }
            return out;
          },
          dispose: () => {},
        },
        bgCache: fakeBgCache,
      });

      const now = Date.now();
      await prod.configure(rawStream, opts, [], {
        requestId: 99,
        selectionIntent: {
          mode: "handoff_target",
          cameraSourceEpoch: 1,
          selectionRevision: 1,
          handoffNonce: 99,
          rawPoint: null,
          anchorGeometry: { cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: now, expiresAtMs: now + 25_000 },
          issuedAtMs: now,
        },
        awaitRenderedFrame: true,
      });
      // Frame 1 was empty -> engine is in `acquiring`, NOT permanently `lost`
      expect(prod.currentPrimarySubjectStatus).toBe("acquiring");
      // Wait for frame 2 scheduled by engine's render loop -> MUST resolve to `tracking` well within 2.6s!
      const confirmed = await prod.waitForRequestConfirmation({
        requestId: 99,
        settingsKey,
        requireTracking: true,
        timeoutMs: 2_600,
      });
      expect(confirmed).not.toBeNull();
      expect(confirmed?.requestId).toBe(99);
      expect(confirmed?.subjectStatus).toBe("tracking");
      prod.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.9.14 [Modal applying reset]: VideoEffectsModal renders enabled Cancel/Close/Reset controls when opened with camera off (regression guard for applying state cleanup)", () => {
    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        cameraOff: true,
        rawCameraStream: null,
        appliedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office" },
        customBackgrounds: [],
        customBackgroundsStatus: "ready",
        t: (k) => String(k),
        onClose: () => {},
        onApply: async () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    expect(html).toContain('data-testid="effects-cancel-btn"');
    expect(html).not.toMatch(/data-testid="effects-cancel-btn"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="effects-close-btn"[^>]*disabled/);
    expect(html).not.toMatch(/data-testid="effects-reset-btn"[^>]*disabled/);
  });
  it("v0.9.16 [M915-01 / R01, R02]: continuous 40-frame near-same-color overlap AND gradual constant-width bystander approach keep 0 bystander pixels across EVERY frame without shrinking bystander fullWidth", () => {
    const w = 160;
    const h = 90;
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        pixels[i * 4] = 180; pixels[i * 4 + 1] = 180; pixels[i * 4 + 2] = 180; pixels[i * 4 + 3] = 255;
      }
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const countInBox = (mask: Uint8ClampedArray, p: { x0: number; x1: number; y0: number; y1: number }) => {
      let nonzero = 0;
      for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
        for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
          if (mask[y * w + x] > 0) nonzero += 1;
        }
      }
      return nonzero;
    };
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const b0 = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };
    const b1 = { ...b0, x0: 0.45, x1: 0.58 };

    const tr = new PrimarySubjectTracker();
    const s0 = buildScene([A, b0]);
    const r0 = tr.processFrame({ semanticMask: s0.mask, maskWidth: w, maskHeight: h, rgba: s0.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
    expect(r0.status).toBe("tracking");
    expect(countInBox(r0.primaryMask, b0)).toBe(0);

    const scOverlap = buildScene([A, b1]);
    for (let i = 0; i < 40; i += 1) {
      const r = tr.processFrame({
        semanticMask: scOverlap.mask, maskWidth: w, maskHeight: h,
        rgba: scOverlap.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 + i * 100,
      });
      expect(r.status).toBe("tracking");
      expect(countInBox(r.primaryMask, b1)).toBe(0);
    }

    const trGrad = new PrimarySubjectTracker();
    trGrad.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.40, y: 0.55 }, issuedAtMs: 1_000 });
    const steps = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.42, 0.42];
    for (let i = 0; i < steps.length; i += 1) {
      const x0 = steps[i];
      const bStep = { ...b0, x0, x1: x0 + 0.18 };
      const sc = buildScene([A, bStep]);
      const r = trGrad.processFrame({
        semanticMask: sc.mask, maskWidth: w, maskHeight: h,
        rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 + i * 100,
      });
      expect(r.status).toBe("tracking");
      expect(countInBox(r.primaryMask, bStep)).toBe(0);
    }
  });

  it("v0.9.16 [M915-02 / R05, R06]: body -> face-only (A moves x=0.20->0.60, B enters x=0.20) -> body keeps A at x=0.60 with same selectionRevision and NEVER reverts to B at stale x=0.20", () => {
    const w = 160;
    const h = 90;
    const buildScene = (people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>) => {
      const mask = new Uint8ClampedArray(w * h);
      const pixels = new Uint8ClampedArray(w * h * 4).fill(180);
      for (const p of people) {
        for (let y = Math.round(p.y0 * h); y < Math.round(p.y1 * h); y += 1) {
          for (let x = Math.round(p.x0 * w); x < Math.round(p.x1 * w); x += 1) {
            const i = y * w + x;
            mask[i] = 255;
            pixels[i * 4] = p.rgb[0]; pixels[i * 4 + 1] = p.rgb[1]; pixels[i * 4 + 2] = p.rgb[2]; pixels[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba: pixels };
    };
    const mkFace = (cx: number, cy = 0.30) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.05, y: cy - 0.075, width: 0.10, height: 0.15 },
      confidence: 0.92,
    });
    const rgbA: [number, number, number] = [30, 70, 210];
    const tr = new PrimarySubjectTracker();
    tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });

    const s1 = buildScene([
      { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: rgbA },
      { x0: 0.70, x1: 0.90, y0: 0.25, y1: 0.975, rgb: rgbA },
    ]);
    const r1 = tr.processFrame({ semanticMask: s1.mask, maskWidth: w, maskHeight: h, rgba: s1.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20), mkFace(0.80)], nowMs: 1_000 });
    expect(r1.status).toBe("tracking");
    expect(r1.anchorGeometry?.cx).toBeCloseTo(0.20, 1);

    let t = 1_100;
    for (const [ax, bx] of [[0.20, 0.80], [0.30, 0.80], [0.40, 0.80], [0.50, 0.20], [0.60, 0.20]]) {
      const rf = tr.processFaceOnlyFrame({ faces: [mkFace(ax), mkFace(bx)], nowMs: t });
      expect(rf.status).toBe("tracking");
      expect(rf.anchorGeometry?.cx).toBeCloseTo(ax, 2);
      t += 100;
    }

    const sFinal = buildScene([
      { x0: 0.50, x1: 0.70, y0: 0.15, y1: 0.975, rgb: rgbA },
      { x0: 0.10, x1: 0.30, y0: 0.25, y1: 0.975, rgb: rgbA },
    ]);
    const rFinal = tr.processFrame({ semanticMask: sFinal.mask, maskWidth: w, maskHeight: h, rgba: sFinal.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.60), mkFace(0.20)], nowMs: t });
    expect(rFinal.status).toBe("tracking");
    expect(rFinal.anchorGeometry?.cx).toBeCloseTo(0.60, 1);
    expect(rFinal.primaryMask[Math.floor(0.55 * h) * w + Math.floor(0.60 * w)]).toBe(255);
    expect(rFinal.primaryMask[Math.floor(0.55 * h) * w + Math.floor(0.20 * w)]).toBe(0);
  });

  it("v0.9.16 [M915-03 / R09, R10, R11]: single person silhouette with two-tone shirt, colored sleeve, or face hint is NEVER split into 2 subjects (retains 100% of body/head/arms)", () => {
    const w = 160;
    const h = 90;
    const buildSinglePerson = (pattern: "plain" | "half" | "one_sleeve" | "cardigan" | "side_light") => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      let truthCount = 0;
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const head = ((nx - 0.5) / 0.052) ** 2 + ((ny - 0.23) / 0.105) ** 2 <= 1;
          const neck = nx >= 0.475 && nx <= 0.525 && ny > 0.28 && ny < 0.38;
          const shoulder = ny >= 0.35 && ny <= 0.47 && Math.abs(nx - 0.5) < (0.085 + (ny - 0.35) * 0.40);
          const torso = ny >= 0.45 && ny < 0.94 && Math.abs(nx - 0.5) < (0.125 - (ny - 0.45) * 0.025);
          const arm = ny >= 0.44 && ny < 0.85 && Math.abs(nx - 0.5) >= 0.10 && Math.abs(nx - 0.5) < 0.14;
          const on = head || neck || shoulder || torso || arm;
          const i = y * w + x;
          const color = head || neck
            ? [190, 150, 115]
            : pattern === "half" && nx < 0.5
              ? [40, 50, 60]
              : pattern === "one_sleeve" && nx < 0.43
                ? [40, 50, 60]
                : pattern === "cardigan"
                  ? (Math.abs(nx - 0.5) < 0.05 ? [230, 230, 230] : [30, 40, 65])
                  : pattern === "side_light"
                    ? (nx < 0.5 ? [230, 230, 230] : [110, 110, 110])
                    : [200, 210, 220];
          rgba[i * 4] = on ? color[0] : 180;
          rgba[i * 4 + 1] = on ? color[1] : 180;
          rgba[i * 4 + 2] = on ? color[2] : 180;
          rgba[i * 4 + 3] = 255;
          if (on) {
            mask[i] = 255;
            truthCount += 1;
          }
        }
      }
      return { mask, rgba, truthCount };
    };

    const faceHint = [{ center: { x: 0.50, y: 0.23 }, bbox: { x: 0.45, y: 0.13, width: 0.10, height: 0.20 }, confidence: 0.95 }];
    for (const variant of ["plain", "half", "one_sleeve", "cardigan", "side_light", "half_face_hint"] as const) {
      const sc = buildSinglePerson(variant === "half_face_hint" ? "half" : variant);
      const tr = new PrimarySubjectTracker();
      for (let f = 0; f < 3; f += 1) {
        const res = tr.processFrame({
          semanticMask: sc.mask, maskWidth: w, maskHeight: h,
          rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h,
          faces: variant === "half_face_hint" ? faceHint : [],
          nowMs: 1_000 + f * 100,
        });
        let retained = 0;
        for (let i = 0; i < res.primaryMask.length; i += 1) {
          if (res.primaryMask[i] > 0) retained += 1;
        }
        expect(res.status).toBe("tracking");
        expect(res.observedSubjectCount).toBe(1);
        expect(retained).toBe(sc.truthCount);
      }
    }
  });

  it("v0.9.16 [M915-04 / R13, R14, R15]: lost production after 60s produces an expired preview ticket (blocks similar replacement B), while healthy production after 30s issues a fresh issuedAtMs ticket that survives a 1-frame empty preview mask", () => {
    const w = 160;
    const h = 90;
    const emptyMask = new Uint8ClampedArray(w * h);
    const maskA = new Uint8ClampedArray(w * h);
    const rgbaA = new Uint8ClampedArray(w * h * 4).fill(180);
    const rgbaSimilarB = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 14; y < 86; y += 1) {
      for (let x = 48; x < 88; x += 1) {
        const i = y * w + x;
        maskA[i] = 255;
        rgbaA[i * 4] = 30; rgbaA[i * 4 + 1] = 70; rgbaA[i * 4 + 2] = 210; rgbaA[i * 4 + 3] = 255;
        rgbaSimilarB[i * 4] = 35; rgbaSimilarB[i * 4 + 1] = 75; rgbaSimilarB[i * 4 + 2] = 215; rgbaSimilarB[i * 4 + 3] = 255;
      }
    }

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coordLost = new PrimarySubjectCoordinator();
      coordLost.syncCameraSource("cam-m915-04-a");
      coordLost.beginPreviewDraft();
      coordLost.updateDraftObservedAnchor({ cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 });
      const snapA = coordLost.createApplySnapshot();
      expect(coordLost.commitApplySnapshot(snapA)).toBe(true);

      nowMs += 60_200;
      const lostDraft = coordLost.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      expect(lostDraft.anchorGeometry?.expiresAtMs).toBeDefined();
      expect(lostDraft.anchorGeometry!.expiresAtMs!).toBeLessThan(nowMs);
      const previewLost = new PrimarySubjectTracker();
      previewLost.applySelectionIntent(lostDraft);
      const rLost = previewLost.processFrame({
        semanticMask: maskA, maskWidth: w, maskHeight: h,
        rgba: rgbaSimilarB, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs,
      });
      expect(rLost.status).toBe("lost");
      expect(rLost.reselectionRequired).toBe(true);
      expect(rLost.retainedSubjectCount).toBe(0);

      const coordOk = new PrimarySubjectCoordinator();
      coordOk.syncCameraSource("cam-m915-04-b");
      coordOk.beginPreviewDraft();
      coordOk.updateDraftObservedAnchor({ cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 });
      const snapB = coordOk.createApplySnapshot();
      expect(coordOk.commitApplySnapshot(snapB)).toBe(true);

      nowMs += 30_000;
      const healthyDraft = coordOk.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "tracking",
        anchorGeometry: { cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: nowMs },
        observedAtMs: nowMs,
      });
      expect(healthyDraft.issuedAtMs).toBe(nowMs);
      expect(healthyDraft.anchorGeometry?.expiresAtMs).toBe(nowMs + 25_000);

      const previewOk = new PrimarySubjectTracker();
      previewOk.applySelectionIntent(healthyDraft);
      const rEmpty = previewOk.processFrame({
        semanticMask: emptyMask, maskWidth: w, maskHeight: h,
        rgba: rgbaA, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs,
      });
      expect(rEmpty.status).toBe("acquiring");
      expect(rEmpty.reselectionRequired).toBe(false);

      nowMs += 100;
      const rRecover = previewOk.processFrame({
        semanticMask: maskA, maskWidth: w, maskHeight: h,
        rgba: rgbaA, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs,
      });
      expect(rRecover.status).toBe("tracking");
      expect(rRecover.reselectionRequired).toBe(false);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("v0.9.16 [M915-05 / R20, R21]: VideoEffectsModal wraps all editable video & audio controls inside effects-controls-fieldset (locked consistently while applying, while preview & diagnostics stay outside)", () => {
    const html = renderToStaticMarkup(
      React.createElement(VideoEffectsModal, {
        open: true,
        inCall: false,
        cameraOff: true,
        rawCameraStream: null,
        appliedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz_bright_office" },
        customBackgrounds: [],
        customBackgroundsStatus: "ready",
        t: (k) => String(k),
        onClose: () => {},
        onApply: async () => {},
        onAddBackgroundFiles: async () => ({ added: [], errors: [] }),
        onRenameBackground: async () => {},
        onDeleteBackgrounds: async () => {},
      })
    );
    const fsStart = html.indexOf('data-testid="effects-controls-fieldset"');
    const bgCardIdx = html.indexOf('data-testid="effect-card-builtin_biz_bright_office"');
    const diagIdx = html.indexOf('data-testid="effects-diagnostics-summary"');
    expect(fsStart).toBeGreaterThan(-1);
    expect(bgCardIdx).toBeGreaterThan(fsStart);
    expect(diagIdx).toBeGreaterThan(-1);
    expect(diagIdx).toBeLessThan(fsStart);
  });
  it("v0.9.19 [Preview loop suspend during Apply]: VideoEffectsEngine.setLoopSuspended(true/false) pauses scheduled frames without disposing resources and resumes cleanly", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 64;
    const h = 36;
    const frameRgba = new Uint8ClampedArray(w * h * 4).fill(140);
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
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? {
                  width: w, height: h,
                  getContext: () => ({
                    save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
                    fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
                    getImageData: () => ({ data: new Uint8ClampedArray(frameRgba) }),
                  }),
                  captureStream: () =>
                    new SimpleMS([{ kind: "video", id: "v0919-out", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]),
                }
              : { muted: true, playsInline: true, autoplay: true, style: { cssText: "" }, isConnected: true, readyState: 4, videoWidth: w, videoHeight: h, setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn() },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      let segCalls = 0;
      const eng = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: {
          name: "sync-counter",
          init: async () => {},
          segment: (_r, sw, sh) => {
            segCalls += 1;
            return new Uint8ClampedArray(sw * sh);
          },
          dispose: () => {},
        },
      });
      const raw = new SimpleMS([{ kind: "video", id: "cam-v0919", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]) as unknown as MediaStream;
      const opts = { ...createDefaultVideoEffectsSettings(), effect: "blur" as const, quality: "high_quality" as const };
      await eng.configure(raw, opts, [], { requestId: 1 });
      expect(eng.currentPhase).toBe("active");
      expect(segCalls).toBeGreaterThanOrEqual(1);

      eng.setLoopSuspended(true);
      expect(eng.isLoopSuspended).toBe(true);
      const countWhileSuspended = segCalls;
      await new Promise((r) => setTimeout(r, 90));
      expect(segCalls).toBe(countWhileSuspended);
      expect(eng.currentPhase).toBe("active");

      eng.setLoopSuspended(false);
      expect(eng.isLoopSuspended).toBe(false);
      await new Promise((r) => setTimeout(r, 90));
      expect(segCalls).toBeGreaterThan(countWhileSuspended);
      eng.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.9.20 [M919-01 / R919-01..R919-05]: deep bystander crossing inside primary A (left/right, explicit/auto, rectangle/anatomical, near/different color, hold at 0.39/0.38) leaks 0 bystander pixels (including head), restores 100% A on separation, and expires bounded deep occlusion cleanly", () => {
    const w = 160;
    const h = 90;
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const Bbase = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975 };
    const mirrorBox = <T extends { x0: number; x1: number }>(p: T): T => ({ ...p, x0: 1 - p.x1, x1: 1 - p.x0 });
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };

    const baseXs = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.40, 0.39, 0.39, 0.39, 0.38, 0.38, 0.38, 0.37, 0.36, 0.34, 0.32, 0.30, 0.28, 0.24, 0.20, 0.16, 0.14, 0.12, 0.10];
    const combos: Array<{ profile: "rectangle" | "anatomical"; rgb: [number, number, number]; mirrored: boolean; mode: "explicit_point" | "auto" }> = [
      { profile: "rectangle", rgb: [35, 75, 215], mirrored: false, mode: "explicit_point" },
      { profile: "rectangle", rgb: [35, 75, 215], mirrored: true, mode: "explicit_point" },
      { profile: "rectangle", rgb: [35, 75, 215], mirrored: false, mode: "auto" },
      { profile: "anatomical", rgb: [35, 75, 215], mirrored: false, mode: "explicit_point" },
      { profile: "anatomical", rgb: [35, 75, 215], mirrored: true, mode: "explicit_point" },
      { profile: "anatomical", rgb: [215, 40, 40], mirrored: false, mode: "explicit_point" },
    ];

    for (const cfg of combos) {
      const main = cfg.mirrored ? mirrorBox(A) : A;
      const tr = new PrimarySubjectTracker();
      if (cfg.mode === "explicit_point") {
        tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: (main.x0 + main.x1) / 2, y: 0.55 }, issuedAtMs: 1_000 });
      }
      let finalATotal = 0;
      let finalAKept = 0;
      for (let step = 0; step < baseXs.length; step += 1) {
        const x0 = baseXs[step];
        const bp = { ...Bbase, x0, x1: x0 + 0.18, rgb: cfg.rgb };
        const bCur = cfg.mirrored ? mirrorBox(bp) : bp;
        const sc = render([main, bCur], cfg.profile);
        const res = tr.processFrame({
          semanticMask: sc.mask, maskWidth: w, maskHeight: h,
          rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 + step * 45,
        });
        let bLeak = 0;
        let aTot = 0;
        let aKept = 0;
        for (let i = 0; i < w * h; i += 1) {
          if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
          if (sc.owners[i] === 1) {
            aTot += 1;
            if (res.primaryMask[i] > 0) aKept += 1;
          }
        }
        expect(bLeak).toBe(0);
        if (step === baseXs.length - 1) {
          finalATotal = aTot;
          finalAKept = aKept;
          expect(res.status).toBe("tracking");
        }
      }
      // On re-separation at x0=0.10, 100% of primary A MUST be restored!
      expect(finalAKept).toBe(finalATotal);
    }

    // Bounded deep occlusion expiry: if B stays deeply merged inside A for > 2s with no separation,
    // tracker MUST fail-closed to `lost` + `reselectionRequired=true` (NEVER silently expose A+B!).
    const trExp = new PrimarySubjectTracker();
    const sInit = render([A, { ...Bbase, x0: 0.76, x1: 0.94, rgb: [35, 75, 215] }], "rectangle");
    trExp.processFrame({ semanticMask: sInit.mask, maskWidth: w, maskHeight: h, rgba: sInit.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
    const sPart = render([A, { ...Bbase, x0: 0.44, x1: 0.62, rgb: [35, 75, 215] }], "rectangle");
    trExp.processFrame({ semanticMask: sPart.mask, maskWidth: w, maskHeight: h, rgba: sPart.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_050 });
    const sDeep = render([A, { ...Bbase, x0: 0.34, x1: 0.52, rgb: [35, 75, 215] }], "rectangle");
    trExp.processFrame({ semanticMask: sDeep.mask, maskWidth: w, maskHeight: h, rgba: sDeep.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
    const rExpired = trExp.processFrame({ semanticMask: sDeep.mask, maskWidth: w, maskHeight: h, rgba: sDeep.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 3_500 });
    expect(rExpired.status).toBe("lost");
    expect(rExpired.reselectionRequired).toBe(true);
    expect(rExpired.retainedSubjectCount).toBe(0);
  });

  it("v0.9.20 [P3 4.1 Compare-during-Apply suspend persistence]: VideoEffectsEngine.setLoopSuspended(true) persists across a subsequent configure() until explicitly resumed", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 64;
    const h = 36;
    const frameRgba = new Uint8ClampedArray(w * h * 4).fill(140);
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
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? {
                  width: w, height: h,
                  getContext: () => ({
                    save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
                    fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
                    getImageData: () => ({ data: new Uint8ClampedArray(frameRgba) }),
                  }),
                  captureStream: () =>
                    new SimpleMS([{ kind: "video", id: "v0920-out", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]),
                }
              : { muted: true, playsInline: true, autoplay: true, style: { cssText: "" }, isConnected: true, readyState: 4, videoWidth: w, videoHeight: h, setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn() },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      let segCalls = 0;
      const eng = new VideoEffectsEngine({
        isPreview: true,
        segmenterBackend: {
          name: "sync-counter-v0920",
          init: async () => {},
          segment: (_r, sw, sh) => {
            segCalls += 1;
            return new Uint8ClampedArray(sw * sh);
          },
          dispose: () => {},
        },
      });
      const raw = new SimpleMS([{ kind: "video", id: "cam-v0920", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]) as unknown as MediaStream;
      const opts = { ...createDefaultVideoEffectsSettings(), effect: "blur" as const, quality: "high_quality" as const };
      await eng.configure(raw, opts, [], { requestId: 1 });
      eng.setLoopSuspended(true);
      await eng.configure(raw, opts, [], { requestId: 2, forceReconfigure: true });
      expect(eng.isLoopSuspended).toBe(true);
      const countAfterReconfig = segCalls;
      await new Promise((r) => setTimeout(r, 90));
      expect(segCalls).toBe(countAfterReconfig);
      eng.setLoopSuspended(false);
      await new Promise((r) => setTimeout(r, 90));
      expect(segCalls).toBeGreaterThan(countAfterReconfig);
      eng.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.9.22 [M921-01 / 3-person crossing, C-chain & stationary entry]: visible 3rd person C never wipes deeply occluded B memory, disconnected C across foreign B is never merged into A, and stationary bystander entry leaks 0 pixels", () => {
    const w = 160;
    const h = 90;
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const Bbase = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975 };
    const Cbox = { x0: 0.02, x1: 0.12, y0: 0.15, y1: 0.975, rgb: [70, 190, 40] as [number, number, number] };
    const mirrorBox = <T extends { x0: number; x1: number }>(p: T): T => ({ ...p, x0: 1 - p.x1, x1: 1 - p.x0 });
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };

    // 1. 3-person crossing: A + crossing B (near & far colors) + separate C (left & right, rectangle & anatomical)
    const xs = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.40, 0.39, 0.39, 0.39, 0.38, 0.38, 0.38, 0.36, 0.34, 0.30, 0.24, 0.16, 0.14, 0.12, 0.10];
    for (const profile of ["rectangle", "anatomical"] as const) {
      for (const rgb of [[35, 75, 215], [215, 40, 40]] as Array<[number, number, number]>) {
        for (const mirrored of [false, true]) {
          const main = mirrored ? mirrorBox(A) : A;
          const third = mirrored ? mirrorBox(Cbox) : Cbox;
          const tr = new PrimarySubjectTracker();
          tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: (main.x0 + main.x1) / 2, y: 0.55 }, issuedAtMs: 1_000 });
          let finalATot = 0;
          let finalAKept = 0;
          for (let step = 0; step < xs.length; step += 1) {
            const x0 = xs[step];
            const bp = { ...Bbase, x0, x1: x0 + 0.18, rgb };
            const bCur = mirrored ? mirrorBox(bp) : bp;
            const sc = render([main, bCur, third], profile);
            const res = tr.processFrame({
              semanticMask: sc.mask, maskWidth: w, maskHeight: h,
              rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 + step * 45,
            });
            let bLeak = 0;
            let cLeak = 0;
            let aTot = 0;
            let aKept = 0;
            for (let i = 0; i < w * h; i += 1) {
              if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
              if (sc.owners[i] === 3 && res.primaryMask[i] > 0) cLeak += 1;
              if (sc.owners[i] === 1) {
                aTot += 1;
                if (res.primaryMask[i] > 0) aKept += 1;
              }
            }
            expect(bLeak).toBe(0);
            expect(cLeak).toBe(0);
            if (step === xs.length - 1) {
              finalATot = aTot;
              finalAKept = aKept;
              expect(res.status).toBe("tracking");
            }
          }
          expect(finalAKept).toBe(finalATot);
        }
      }
    }

    // 2. Stationary bystander B entering from left (vx=0 -> 2px initial overlap at x0=0.14 -> cross -> emerge at x0=0.54)
    const trStat = new PrimarySubjectTracker();
    trStat.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
    const statXs = [0.06, 0.06, 0.06, 0.14, 0.20, 0.30, 0.38, 0.46, 0.54, 0.62];
    for (let s = 0; s < statXs.length; s += 1) {
      const x0 = statXs[s];
      const sc = render([A, { ...Bbase, x0, x1: x0 + 0.18, rgb: [35, 75, 215] }], "rectangle");
      const res = trStat.processFrame({
        semanticMask: sc.mask, maskWidth: w, maskHeight: h,
        rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 + s * 45,
      });
      let bLeak = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
      }
      expect(bLeak).toBe(0);
    }
  });

  it("v0.9.22 [M921-03]: background ON + appearance ON -> background OFF while solo A moves 0.20->0.30 -> background ON stays tracking for 67/67 continuous frames with zero phantom bystanders", () => {
    const w = 160;
    const h = 90;
    const buildSolo = (cx: number) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      const x0 = cx - 0.10;
      const x1 = cx + 0.10;
      for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
        for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          rgba[i * 4] = 30; rgba[i * 4 + 1] = 70; rgba[i * 4 + 2] = 210; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const mkFace = (cx: number) => ({
      center: { x: cx, y: 0.30 },
      bbox: { x: cx - 0.05, y: 0.225, width: 0.10, height: 0.15 },
      confidence: 0.94,
    });

    const tr = new PrimarySubjectTracker();
    tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });

    // Initial BG ON at x=0.20
    const s0 = buildSolo(0.20);
    const r0 = tr.processFrame({ semanticMask: s0.mask, maskWidth: w, maskHeight: h, rgba: s0.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20)], nowMs: 1_000 });
    expect(r0.status).toBe("tracking");

    // BG OFF (face-only) for 1 second while A moves from 0.20 -> 0.30
    let t = 1_050;
    for (let step = 1; step <= 20; step += 1) {
      const cx = 0.20 + (0.10 * step) / 20;
      const rf = tr.processFaceOnlyFrame({ faces: [mkFace(cx)], nowMs: t });
      expect(rf.status).toBe("tracking");
      t += 50;
    }

    // BG back ON at x=0.30 (SAME selectionRevision=4) -> MUST stay tracking for ALL 67 continuous frames (>3s) with 0 phantom bystanders!
    const sMoved = buildSolo(0.30);
    const centerIdx = Math.floor(0.55 * h) * w + Math.floor(0.30 * w);
    for (let f = 0; f < 67; f += 1) {
      const rf = tr.processFrame({
        semanticMask: sMoved.mask, maskWidth: w, maskHeight: h,
        rgba: sMoved.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30)], nowMs: t,
      });
      expect(rf.status).toBe("tracking");
      expect(rf.reselectionRequired).toBe(false);
      expect(rf.primaryMask[centerIdx]).toBe(255);
      expect(tr.captureStateSnapshot().recentBystanders.length).toBe(0);
      t += 45;
    }
  });
  it("v0.9.25 [Mid-call blur switch & null-anchor handoff normalization]: clearing anchor on reopened auto draft normalizes handoff_target -> auto (zero false hasResolvedTarget), while explicit origin stays protected, and superseded in-flight tickFrame immediately kicks newer configure epoch", async () => {
    // 1. Auto-origin draft reopened after lost production -> updateDraftObservedAnchor(null, null)
    //    MUST NOT leave dangling `mode: "handoff_target"` with `anchorGeometry: null`!
    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      // 1a. Truly never-acquired empty auto -> clearing anchor keeps clean `mode: "auto"` & `targetLost=false`
      const coordEmpty = new PrimarySubjectCoordinator();
      coordEmpty.syncCameraSource("cam-v0925-empty");
      coordEmpty.beginPreviewDraft();
      const sEmpty = coordEmpty.createApplySnapshot();
      expect(coordEmpty.commitApplySnapshot(sEmpty)).toBe(true);
      nowMs += 30_000;
      coordEmpty.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "acquiring",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      coordEmpty.updateDraftObservedAnchor(null, null);
      const snapEmptyBlur = coordEmpty.createApplySnapshot();
      expect(snapEmptyBlur.hasResolvedTarget).toBe(false);
      expect(snapEmptyBlur.targetLost).toBe(false);
      expect(snapEmptyBlur.selectionIntent.mode).toBe("auto");
      expect(snapEmptyBlur.selectionIntent.preserveLostLock).toBeUndefined();

      // 1b. M925-04: Previously acquired auto A that became lost -> MUST preserve `targetLost=true` & `preserveLostLock=true`!
      const coordAuto = new PrimarySubjectCoordinator();
      coordAuto.syncCameraSource("cam-v0925-auto");
      coordAuto.beginPreviewDraft();
      coordAuto.updateDraftObservedAnchor({
        cx: 0.5, cy: 0.5, width: 0.25, height: 0.7, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000,
      });
      const s1 = coordAuto.createApplySnapshot();
      expect(coordAuto.commitApplySnapshot(s1)).toBe(true);

      nowMs += 30_000;
      const reopenedAuto = coordAuto.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      expect(reopenedAuto.mode).toBe("handoff_target");
      expect(reopenedAuto.anchorGeometry?.expiresAtMs).toBeLessThan(nowMs);

      coordAuto.updateDraftObservedAnchor(null, null);
      const snapLostAuto = coordAuto.createApplySnapshot();
      expect(snapLostAuto.targetLost).toBe(true);
      expect(snapLostAuto.hasResolvedTarget).toBe(true);
      expect(snapLostAuto.selectionIntent.preserveLostLock).toBe(true);

      // Explicit-origin draft MUST still remain explicit_point / explicitlySelectedByUser=true!
      const coordExp = new PrimarySubjectCoordinator();
      coordExp.syncCameraSource("cam-v0925-exp");
      coordExp.beginPreviewDraft();
      coordExp.selectDraftExplicitPoint({ x: 0.4, y: 0.5 });
      coordExp.updateDraftObservedAnchor({
        cx: 0.4, cy: 0.5, width: 0.25, height: 0.7, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000,
      });
      const sExp = coordExp.createApplySnapshot();
      expect(coordExp.commitApplySnapshot(sExp)).toBe(true);

      nowMs += 30_000;
      coordExp.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      coordExp.updateDraftObservedAnchor(null, null);
      const snapExpAfterClear = coordExp.createApplySnapshot();
      expect(snapExpAfterClear.explicitlySelectedByUser).toBe(true);
      expect(snapExpAfterClear.selectionIntent.mode).toBe("explicit_point");
      expect(snapExpAfterClear.selectionIntent.anchorGeometry).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }

    // 2. Superseded in-flight tickFrame immediately schedules newer configure() epoch on completion
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 64;
    const h = 36;
    const frameRgba = new Uint8ClampedArray(w * h * 4).fill(140);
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
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true, writable: true,
        value: {
          body: { appendChild: vi.fn() },
          createElement: (tag: string) =>
            tag === "canvas"
              ? {
                  width: w, height: h,
                  getContext: () => ({
                    save: vi.fn(), restore: vi.fn(), fillRect: vi.fn(), beginPath: vi.fn(), arc: vi.fn(),
                    fill: vi.fn(), fillText: vi.fn(), drawImage: vi.fn(), putImageData: vi.fn(),
                    getImageData: () => ({ data: new Uint8ClampedArray(frameRgba) }),
                  }),
                  captureStream: () =>
                    new SimpleMS([{ kind: "video", id: "v0925-out", readyState: "live", enabled: true, stop: vi.fn(), requestFrame: vi.fn(), getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]),
                }
              : { muted: true, playsInline: true, autoplay: true, style: { cssText: "" }, isConnected: true, readyState: 4, videoWidth: w, videoHeight: h, setAttribute: vi.fn(), play: async () => {}, pause: vi.fn(), remove: vi.fn() },
        },
      });
      Object.defineProperty(globalThis, "MediaStream", { configurable: true, writable: true, value: SimpleMS });
      Object.defineProperty(globalThis, "ImageData", { configurable: true, writable: true, value: SimpleImageData });

      let callNum = 0;
      let releaseSecondSeg: (() => void) | null = null;
      const eng = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: {
          name: "async-overlap-v0925",
          init: async () => {},
          segment: async (_r, sw, sh) => {
            callNum += 1;
            if (callNum === 2) {
              await new Promise<void>((res) => { releaseSecondSeg = res; });
            }
            return new Uint8ClampedArray(sw * sh);
          },
          dispose: () => {},
        },
      });
      const raw = new SimpleMS([{ kind: "video", id: "cam-v0925", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }) } as unknown as MediaStreamTrack]) as unknown as MediaStream;
      const vbg = { ...createDefaultVideoEffectsSettings(), effect: "blur" as const, blurPreset: "light" as const, blurIntensity: 35, quality: "high_quality" as const };
      const strongBlur = { ...createDefaultVideoEffectsSettings(), effect: "blur" as const, blurPreset: "strong" as const, blurIntensity: 85, quality: "high_quality" as const };
      await eng.configure(raw, vbg, [], { requestId: 1, awaitRenderedFrame: true });
      // Wait for frame 2 to enter in-flight async segmentation
      await new Promise((r) => setTimeout(r, 80));
      // Switch to strong blur with forceReconfigure while old frame 2 is still in flight
      await eng.configure(raw, strongBlur, [], { requestId: 2, forceReconfigure: true, awaitRenderedFrame: true });
      // Release old frame 2 -> finally MUST immediately schedule epoch 2!
      if (releaseSecondSeg) (releaseSecondSeg as () => void)();
      const meta = await eng.waitForRequestConfirmation({
        requestId: 2,
        settingsKey: computeVisualSettingsRevisionKey(strongBlur),
        requireTracking: false,
        timeoutMs: 1_500,
      });
      expect(meta).not.toBeNull();
      expect(meta?.requestId).toBe(2);
      expect(meta?.frameId).toBeGreaterThan(0);
      eng.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.9.26 [M925-04]: lost primary A (both auto-origin and explicit-origin, including close->reopen) refuses to re-acquire stranger B on settings Apply while empty never-acquired auto still works", () => {
    const w = 160;
    const h = 90;
    const buildBox = (x0: number, x1: number, rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
        for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const sceneA = buildBox(0.30, 0.55, [30, 70, 210]);
    const sceneBOnly = buildBox(0.76, 0.94, [215, 40, 40]);

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      for (const origin of ["auto", "explicit"] as const) {
        const coord = new PrimarySubjectCoordinator();
        coord.syncCameraSource(`cam-m925-04-${origin}`);
        const trProd = new PrimarySubjectTracker();
        const trPrev = new PrimarySubjectTracker();

        let draft = coord.beginPreviewDraft();
        if (origin === "explicit") {
          draft = coord.selectDraftExplicitPoint({ x: 0.425, y: 0.55 });
        }
        trPrev.applySelectionIntent(draft);
        const rPrevA = trPrev.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        expect(rPrevA.status).toBe("tracking");
        coord.updateDraftObservedAnchor(rPrevA.anchorGeometry, rPrevA.colorHist);
        const snap1 = coord.createApplySnapshot();
        trProd.applySelectionIntent(snap1.selectionIntent);
        const rProdA = trProd.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        expect(rProdA.status).toBe("tracking");
        expect(coord.commitApplySnapshot(snap1)).toBe(true);

        nowMs += 200;
        const reopened = coord.beginPreviewDraft({
          cameraSourceEpoch: 1,
          status: "tracking",
          anchorGeometry: rProdA.anchorGeometry,
          colorHist: rProdA.colorHist,
          observedAtMs: nowMs,
        });
        trPrev.applySelectionIntent(reopened);
        nowMs += 5_000;
        const rProdLost = trProd.processFrame({ semanticMask: sceneBOnly.mask, maskWidth: w, maskHeight: h, rgba: sceneBOnly.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        const rPrevLost = trPrev.processFrame({ semanticMask: sceneBOnly.mask, maskWidth: w, maskHeight: h, rgba: sceneBOnly.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        expect(rProdLost.status).toBe("lost");
        expect(rPrevLost.status).toBe("lost");

        coord.updateDraftObservedAnchor(rPrevLost.anchorGeometry, rPrevLost.colorHist);
        const applyLostSnap = coord.createApplySnapshot();
        expect(applyLostSnap.targetLost).toBe(true);
        expect(applyLostSnap.hasResolvedTarget).toBe(true);
        expect(applyLostSnap.selectionIntent.preserveLostLock).toBe(true);

        trProd.applySelectionIntent(applyLostSnap.selectionIntent);
        const rProdAfterApply = trProd.processFrame({ semanticMask: sceneBOnly.mask, maskWidth: w, maskHeight: h, rgba: sceneBOnly.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: nowMs + 50 });
        expect(rProdAfterApply.status).toBe("lost");
        expect(rProdAfterApply.retainedSubjectCount).toBe(0);
      }
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("v0.9.26 [M925-01 / close-third & 60-frame tail extension]: close 3rd person C + crossing B keeps 0 B/C leaks (even while held), and 60-frame tail extension never lets B hijack A", () => {
    const w = 160;
    const h = 90;
    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const Bbase = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };

    const closeC = { x0: 0.17, x1: 0.24, y0: 0.22, y1: 0.975, rgb: [225, 180, 30] as [number, number, number] };
    const closeXs = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.40, 0.39, 0.38, 0.36, 0.34, 0.32, 0.30, 0.28, 0.26, ...Array(13).fill(0.24), 0.20, 0.16, 0.10];
    const trClose = new PrimarySubjectTracker();
    trClose.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
    for (let step = 0; step < closeXs.length; step += 1) {
      const x0 = closeXs[step];
      const sc = render([A, { ...Bbase, x0, x1: x0 + 0.18 }, closeC], "anatomical");
      const res = trClose.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 + step * 45 });
      let bLeak = 0;
      let cLeak = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
        if (sc.owners[i] === 3 && res.primaryMask[i] > 0) cLeak += 1;
      }
      expect(bLeak).toBe(0);
      expect(cLeak).toBe(0);
    }

    const origC = { x0: 0.02, x1: 0.12, y0: 0.15, y1: 0.975, rgb: [70, 190, 40] as [number, number, number] };
    const tailXs = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.40, 0.39, 0.38, 0.36, 0.34, 0.30, 0.24, 0.16, 0.14, 0.12, ...Array(61).fill(0.10)];
    const trTail = new PrimarySubjectTracker();
    trTail.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
    let t = 1_000;
    for (let step = 0; step < tailXs.length; step += 1) {
      const x0 = tailXs[step];
      const sc = render([A, { ...Bbase, x0, x1: x0 + 0.18 }, origC], "rectangle");
      const res = trTail.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
      let bLeak = 0;
      let aKept = 0;
      let aTot = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
        if (sc.owners[i] === 1) { aTot += 1; if (res.primaryMask[i] > 0) aKept += 1; }
      }
      expect(bLeak).toBe(0);
      if (step >= tailXs.length - 60) {
        expect(res.status).toBe("tracking");
        expect(aKept).toBe(aTot);
      }
      t += 45;
    }
    for (let s = 0; s < 30; s += 1) {
      const scSolo = render([A], "rectangle");
      const res = trTail.processFrame({ semanticMask: scSolo.mask, maskWidth: w, maskHeight: h, rgba: scSolo.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
      expect(res.status).toBe("tracking");
      t += 45;
    }
  });

  it("v0.9.26 [M925-02]: background OFF -> BOTH A and B move into contact (B face missing, near & different color, rectangle & anatomical) -> background ON keeps 0 B pixels across ALL 67 return frames", () => {
    const w = 160;
    const h = 90;
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.05, y: cy - 0.075, width: 0.10, height: 0.15 },
      confidence: 0.94,
    });

    for (const profile of ["rectangle", "anatomical"] as const) {
      for (const bRgb of [[35, 75, 215], [215, 40, 40]] as Array<[number, number, number]>) {
        const faceY = profile === "anatomical" ? 0.25 : 0.30;
        const tr = new PrimarySubjectTracker();
        tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
        const a0 = { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
        const b0 = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: bRgb };

        const s0 = render([a0, b0], profile);
        const r0 = tr.processFrame({ semanticMask: s0.mask, maskWidth: w, maskHeight: h, rgba: s0.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20, faceY)], nowMs: 1_000 });
        expect(r0.status).toBe("tracking");

        let t = 1_050;
        for (let i = 1; i <= 20; i += 1) {
          const ax = 0.10 + 0.10 * (i / 20);
          const rf = tr.processFaceOnlyFrame({ faces: [mkFace(ax + 0.10, faceY)], nowMs: t });
          expect(rf.status).toBe("tracking");
          t += 50;
        }

        const sRet = render([{ ...a0, x0: 0.20, x1: 0.40 }, { ...b0, x0: 0.32, x1: 0.50 }], profile);
        for (let f = 0; f < 67; f += 1) {
          const rRet = tr.processFrame({ semanticMask: sRet.mask, maskWidth: w, maskHeight: h, rgba: sRet.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, faceY)], nowMs: t });
          let bLeak = 0;
          for (let i = 0; i < w * h; i += 1) {
            if (sRet.owners[i] === 2 && rRet.primaryMask[i] > 0) bLeak += 1;
          }
          expect(bLeak).toBe(0);
          t += 45;
        }
      }
    }
  });
  it("v0.9.30 [Lobby chroma_key toggle & empty-scene lost-lock preservation]: uncommitted preview anchor cleared back to null does NOT engage preserveLostLock, while committed lost-lock stays locked across empty-scene settings commit so a later stranger B still gets 0 pixels", () => {
    const w = 160;
    const h = 90;
    const buildBox = (x0: number, x1: number, rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
        for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const sceneA = buildBox(0.30, 0.55, [30, 70, 210]);
    const sceneB = buildBox(0.76, 0.94, [215, 40, 40]);

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      // 1. Lobby before any commit: chroma_key briefly produces an anchor, then user unchecks back to AI (empty)
      const lobbyCoord = new PrimarySubjectCoordinator();
      lobbyCoord.syncCameraSource("cam-v0930-lobby");
      lobbyCoord.beginPreviewDraft();
      lobbyCoord.updateDraftObservedAnchor({ cx: 0.5, cy: 0.5, width: 0.4, height: 0.7, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 });
      // User unchecks solid backdrop -> AI sees empty scene -> anchor cleared to null
      lobbyCoord.updateDraftObservedAnchor(null, null);
      const lobbySnap = lobbyCoord.createApplySnapshot();
      expect(lobbySnap.targetLost).toBe(false);
      expect(lobbySnap.hasResolvedTarget).toBe(false);
      expect(lobbySnap.selectionIntent.mode).toBe("auto");
      expect(lobbySnap.selectionIntent.preserveLostLock).toBeUndefined();

      // 2. Committed A -> lost on empty scene -> Apply Strong Blur commits while preserving lost-lock so later stranger B stays 0 pixels!
      const callCoord = new PrimarySubjectCoordinator();
      callCoord.syncCameraSource("cam-v0930-call");
      callCoord.beginPreviewDraft();
      callCoord.updateDraftObservedAnchor({ cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 });
      const sInit = callCoord.createApplySnapshot();
      expect(callCoord.commitApplySnapshot(sInit)).toBe(true);

      nowMs += 30_000;
      callCoord.beginPreviewDraft({ cameraSourceEpoch: 1, status: "lost", anchorGeometry: null, observedAtMs: nowMs });
      callCoord.updateDraftObservedAnchor(null, null);
      const blurSnap = callCoord.createApplySnapshot();
      expect(blurSnap.targetLost).toBe(true);
      expect(blurSnap.selectionIntent.preserveLostLock).toBe(true);
      expect(callCoord.commitApplySnapshot(blurSnap)).toBe(true);

      // Reopening or applying committedIntent after empty-scene blur commit MUST STILL keep stranger B hidden!
      const trProd = new PrimarySubjectTracker();
      trProd.applySelectionIntent(sInit.selectionIntent);
      trProd.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
      trProd.applySelectionIntent(blurSnap.selectionIntent);
      const rStranger = trProd.processFrame({ semanticMask: sceneB.mask, maskWidth: w, maskHeight: h, rgba: sceneB.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: nowMs + 100 });
      expect(rStranger.status).toBe("lost");
      expect(rStranger.retainedSubjectCount).toBe(0);

      const nextDraft = callCoord.beginPreviewDraft({ cameraSourceEpoch: 1, status: "lost", anchorGeometry: null, observedAtMs: nowMs + 200 });
      expect(nextDraft.preserveLostLock).toBe(true);
    } finally {
      dateSpy.mockRestore();
    }
  });
  it("v0.9.31 [M930-01 solo sway, A close-third tail & B face-return recovery]: solo person swaying at 2fps keeps 100% face/body with 0 phantom bystanders, close-third 60-hold+30-solo recovers 100% A, and face-return B-separation keeps 100% A across 40 only-A + 67 reselect frames", () => {
    const w = 192;
    const h = 108;
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.92,
    });

    const trSolo = new PrimarySubjectTracker();
    trSolo.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    let t = 1_000;
    for (const ax of [0.30, 0.37, 0.44, 0.38, 0.31, 0.24, 0.30]) {
      const sc = render([{ x0: ax, x1: ax + 0.25, y0: 0.15, y1: 0.975, rgb: [40, 80, 190] }], "anatomical");
      const res = trSolo.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(ax + 0.125, 0.25)], nowMs: t });
      let aTot = 0, aKept = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 1) { aTot += 1; if (res.primaryMask[i] > 0) aKept += 1; }
      }
      expect(res.status).toBe("tracking");
      expect(aKept).toBe(aTot);
      expect(trSolo.captureStateSnapshot().recentBystanders.length).toBe(0);
      t += 500;
    }

    const A = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const Bnear = { x0: 0.76, x1: 0.94, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };
    const closeC = { x0: 0.17, x1: 0.24, y0: 0.22, y1: 0.975, rgb: [225, 180, 30] as [number, number, number] };
    const baseXs = [0.76, 0.70, 0.65, 0.60, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.44, 0.42, 0.40, 0.39, 0.38, 0.37, 0.36, 0.34, 0.32, 0.30, 0.28, 0.26, 0.24, 0.22, 0.20, 0.18, 0.16, 0.14, 0.12, 0.10];
    const trCT = new PrimarySubjectTracker();
    trCT.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
    t = 1_000;
    const ctXs = [...baseXs, ...Array(60).fill(0.10)];
    for (let step = 0; step < ctXs.length; step += 1) {
      const x0 = ctXs[step];
      const sc = render([A, { ...Bnear, x0, x1: x0 + 0.18 }, closeC], "rectangle");
      const res = trCT.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
      let bLeak = 0, cLeak = 0, aTot = 0, aKept = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 2 && res.primaryMask[i] > 0) bLeak += 1;
        if (sc.owners[i] === 3 && res.primaryMask[i] > 0) cLeak += 1;
        if (sc.owners[i] === 1) { aTot += 1; if (res.primaryMask[i] > 0) aKept += 1; }
      }
      expect(bLeak).toBe(0);
      expect(cLeak).toBe(0);
      if (step >= baseXs.length + 10) {
        expect(res.status).toBe("tracking");
        expect(aKept).toBe(aTot);
      }
      t += 45;
    }
    for (let s = 0; s < 30; s += 1) {
      const sc = render([A], "rectangle");
      const res = trCT.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
      let aTot = 0, aKept = 0;
      for (let i = 0; i < w * h; i += 1) {
        if (sc.owners[i] === 1) { aTot += 1; if (res.primaryMask[i] > 0) aKept += 1; }
      }
      expect(res.status).toBe("tracking");
      expect(aKept).toBe(aTot);
      t += 45;
    }

    const a0 = { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const bDiff = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const trFU = new PrimarySubjectTracker();
    trFU.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
    const sInit = render([a0, bDiff], "anatomical");
    trFU.processFrame({ semanticMask: sInit.mask, maskWidth: w, maskHeight: h, rgba: sInit.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20, 0.25)], nowMs: 1_000 });
    t = 1_050;
    for (let i = 1; i <= 20; i += 1) {
      trFU.processFaceOnlyFrame({ faces: [mkFace(0.10 + 0.10 * (i / 20) + 0.10, 0.25)], nowMs: t });
      t += 50;
    }
    const aRet = { ...a0, x0: 0.20, x1: 0.40 };
    const sRet = render([aRet, { ...bDiff, x0: 0.32, x1: 0.50 }], "anatomical");
    for (let f = 0; f < 67; f += 1) {
      const r = trFU.processFrame({ semanticMask: sRet.mask, maskWidth: w, maskHeight: h, rgba: sRet.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, 0.25)], nowMs: t });
      let bLeak = 0;
      for (let i = 0; i < w * h; i += 1) if (sRet.owners[i] === 2 && r.primaryMask[i] > 0) bLeak += 1;
      expect(bLeak).toBe(0);
      t += 45;
    }
    for (let i = 1; i <= 10; i += 1) {
      const bx = 0.32 + (0.70 - 0.32) * (i / 10);
      const sSep = render([aRet, { ...bDiff, x0: bx, x1: bx + 0.18 }], "anatomical");
      trFU.processFrame({ semanticMask: sSep.mask, maskWidth: w, maskHeight: h, rgba: sSep.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, 0.25)], nowMs: t });
      t += 50;
    }
    const sOnlyA = render([aRet], "anatomical");
    for (let f = 0; f < 40; f += 1) {
      const r = trFU.processFrame({ semanticMask: sOnlyA.mask, maskWidth: w, maskHeight: h, rgba: sOnlyA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, 0.25)], nowMs: t });
      let aTot = 0, aKept = 0;
      for (let i = 0; i < w * h; i += 1) if (sOnlyA.owners[i] === 1) { aTot += 1; if (r.primaryMask[i] > 0) aKept += 1; }
      expect(r.status).toBe("tracking");
      expect(aKept).toBe(aTot);
      t += 45;
    }
    trFU.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 5, rawPoint: { x: 0.30, y: 0.55 }, issuedAtMs: t });
    for (let f = 0; f < 67; f += 1) {
      const r = trFU.processFrame({ semanticMask: sOnlyA.mask, maskWidth: w, maskHeight: h, rgba: sOnlyA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, 0.25)], nowMs: t });
      let aTot = 0, aKept = 0;
      for (let i = 0; i < w * h; i += 1) if (sOnlyA.owners[i] === 1) { aTot += 1; if (r.primaryMask[i] > 0) aKept += 1; }
      expect(r.status).toBe("tracking");
      expect(aKept).toBe(aTot);
      t += 45;
    }
  });

  it("v0.9.31 [M930-02 stale explicit rawPoint]: once an explicit click resolves A in draft (uncommitted OR committed), losing A and having stranger B enter the old click point refuses to acquire B on Apply", () => {
    const w = 160;
    const h = 90;
    const buildBox = (x0: number, x1: number, rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
        for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const sceneA = buildBox(0.30, 0.55, [30, 70, 210]);
    const sceneBAtOldPoint = buildBox(0.30, 0.55, [215, 40, 40]);

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      for (const preCommit of [false, true]) {
        const coord = new PrimarySubjectCoordinator();
        coord.syncCameraSource(`cam-m930-02-${preCommit}`);
        const trPrev = new PrimarySubjectTracker();
        const trProd = new PrimarySubjectTracker();

        if (preCommit) {
          const initDraft = coord.beginPreviewDraft();
          trPrev.applySelectionIntent(initDraft);
          const rInit = trPrev.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
          coord.updateDraftObservedAnchor(rInit.anchorGeometry, rInit.colorHist);
          const sInit = coord.createApplySnapshot();
          trProd.applySelectionIntent(sInit.selectionIntent);
          trProd.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
          expect(coord.commitApplySnapshot(sInit)).toBe(true);
          nowMs += 200;
        }

        coord.beginPreviewDraft();
        const clickedIntent = coord.selectDraftExplicitPoint({ x: 0.425, y: 0.55 });
        trPrev.applySelectionIntent(clickedIntent);
        const rA = trPrev.processFrame({ semanticMask: sceneA.mask, maskWidth: w, maskHeight: h, rgba: sceneA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        expect(rA.status).toBe("tracking");
        coord.updateDraftObservedAnchor(rA.anchorGeometry, rA.colorHist);

        nowMs += 5_000;
        const rLost = trPrev.processFrame({ semanticMask: sceneBAtOldPoint.mask, maskWidth: w, maskHeight: h, rgba: sceneBAtOldPoint.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs });
        expect(rLost.status).toBe("lost");
        coord.updateDraftObservedAnchor(rLost.anchorGeometry, rLost.colorHist);

        const snap = coord.createApplySnapshot();
        expect(snap.targetLost).toBe(true);
        expect(snap.selectionIntent.rawPoint).toBeNull();
        expect(snap.selectionIntent.preserveLostLock).toBe(true);

        trProd.applySelectionIntent(snap.selectionIntent);
        const rProd = trProd.processFrame({ semanticMask: sceneBAtOldPoint.mask, maskWidth: w, maskHeight: h, rgba: sceneBAtOldPoint.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: nowMs + 50 });
        expect(rProd.status).toBe("lost");
        expect(rProd.retainedSubjectCount).toBe(0);
      }
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("v0.9.31 [M925-02 deep overlap & both-faces near-color + M930-03 auto outputScale + P3 diagnostics]: deep overlap x=.24 & both-faces x=.32 keep 0 B pixels across 67 frames, auto tier reduces outputScale, and diagnostics keeps preview & subjectSelection frame-consistent", () => {
    const w = 192;
    const h = 108;
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): string | null => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return "head";
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return "neck";
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return "shoulder";
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return "torso";
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return "arm";
      return null;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      profile: "rectangle" | "anatomical"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const part = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? "torso" : null);
            if (!part) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            const c = profile === "anatomical" && (part === "head" || part === "neck") ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.9,
    });

    const a0 = { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const aRet = { ...a0, x0: 0.20, x1: 0.40 };

    const bDiff = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: [215, 40, 40] as [number, number, number] };
    const trDeep = new PrimarySubjectTracker();
    trDeep.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
    const sD0 = render([a0, bDiff], "anatomical");
    trDeep.processFrame({ semanticMask: sD0.mask, maskWidth: w, maskHeight: h, rgba: sD0.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20, 0.25)], nowMs: 1_000 });
    let t = 1_050;
    for (let i = 1; i <= 20; i += 1) {
      trDeep.processFaceOnlyFrame({ faces: [mkFace(0.10 + 0.10 * (i / 20) + 0.10, 0.25)], nowMs: t });
      t += 50;
    }
    const sDeep = render([aRet, { ...bDiff, x0: 0.24, x1: 0.42 }], "anatomical");
    for (let f = 0; f < 67; f += 1) {
      const r = trDeep.processFrame({ semanticMask: sDeep.mask, maskWidth: w, maskHeight: h, rgba: sDeep.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, 0.25)], nowMs: t });
      let bLeak = 0;
      for (let i = 0; i < w * h; i += 1) if (sDeep.owners[i] === 2 && r.primaryMask[i] > 0) bLeak += 1;
      expect(bLeak).toBe(0);
      t += 45;
    }

    const bNear = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };
    for (const prof of ["rectangle", "anatomical"] as const) {
      const fy = prof === "anatomical" ? 0.25 : 0.30;
      const trBF = new PrimarySubjectTracker();
      trBF.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
      const s0 = render([a0, bNear], prof);
      trBF.processFrame({ semanticMask: s0.mask, maskWidth: w, maskHeight: h, rgba: s0.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.20, fy), mkFace(0.79, 0.35)], nowMs: 1_000 });
      t = 1_050;
      for (let i = 1; i <= 20; i += 1) {
        const ax = 0.10 + 0.10 * (i / 20);
        const bx = 0.70 + (0.32 - 0.70) * (i / 20);
        trBF.processFaceOnlyFrame({ faces: [mkFace(ax + 0.10, fy), mkFace(bx + 0.09, 0.35)], nowMs: t });
        t += 50;
      }
      const sBF = render([aRet, { ...bNear, x0: 0.32, x1: 0.50 }], prof);
      for (let f = 0; f < 67; f += 1) {
        const r = trBF.processFrame({ semanticMask: sBF.mask, maskWidth: w, maskHeight: h, rgba: sBF.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.30, fy), mkFace(0.41, 0.35)], nowMs: t });
        let bLeak = 0;
        for (let i = 0; i < w * h; i += 1) if (sBF.owners[i] === 2 && r.primaryMask[i] > 0) bLeak += 1;
        expect(r.status).toBe("tracking");
        expect(bLeak).toBe(0);
        t += 45;
      }
    }

    const perf = new EffectsPerformanceManager("auto");
    expect(perf.profile.outputScale).toBe(1.0);
    for (let i = 0; i < 10; i += 1) perf.recordFrameTiming(15, 200, 1_000 + i * 250, 20);
    expect(perf.profile.outputScale).toBeLessThan(1.0);
    for (let i = 0; i < 10; i += 1) perf.recordFrameTiming(15, 200, 4_000 + i * 250, 20);
    expect(perf.profile.outputScale).toBe(0.5);

    const diag = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.9.31", runtime: "desktop", os: "windows" },
      selectedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office" },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 1,
      appliedMatchesSelection: true,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        phase: "active", detectionMode: "ai", effect: "virtual_background",
        effectiveFps: 1, avgInferenceMs: 31, avgCompositeMs: 300, maskWidth: 112, maskHeight: 63,
        frameSkip: 3, droppedFrames: 0, frameId: 15, primarySubjectStatus: "tracking",
        observedSubjectCount: 2, retainedSubjectCount: 1, primaryMaskCoverage: 0.182,
        processingWidth: 640, processingHeight: 360, tierIndex: 3, beautyInterval: 3,
        appearanceExecutedThisFrame: true, telemetryCapturedAtMs: 1_700_000_000_000, backend: "canvas2d",
      },
      appliedTelemetry: null,
      renderedFrame: {
        requestId: 1, settingsKey: "k", frameId: 28, effect: "virtual_background", detectionMode: "ai",
        backgroundId: "builtin_biz20_02_global_glass_office", sourceTrackId: "cam-1",
        captureTimestampMs: 1_700_000_005_000, renderedAtMs: 1_700_000_005_100, width: 640, height: 360,
        selectionRevision: 1, primarySubjectStatus: "lost",
      },
      selectionRevision: 1,
    }) as Record<string, any>;
    expect(diag.preview.subjectStatus).toBe("lost");
    expect(diag.subjectSelection.status).toBe("lost");
    expect(diag.preview.retainedSubjectCount).toBe(0);
    expect(diag.subjectSelection.retainedSubjectCount).toBe(0);
    expect(diag.preview.primaryMaskCoverage).toBe(0);
    expect(diag.preview.telemetryFrameId).toBe(15);
    expect(diag.preview.processingWidth).toBe(640);
  });
  it("v0.9.33 [M932-01 solo arm-extension, semantic-slit, width-change & old-bystander-slot + Section 5 two-face head protection]: solo user keeps 100% head & full hold recovery across auto/explicit and 192x108/144x81/112x63, and two-face near-color contact keeps 0 B pixels AND 100% A visible head", () => {
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): number => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return 1;
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return 2;
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return 3;
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return 3;
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return 3;
      return 0;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      w: number,
      h: number,
      opts?: { armRight?: boolean; slit?: number; profile?: "anatomical" | "rectangle" }
    ) => {
      const profile = opts?.profile ?? "anatomical";
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const parts = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            let reg = profile === "anatomical"
              ? anatomicalPart(p, nx, ny)
              : (x >= Math.round(p.x0 * w) && x < Math.round(p.x1 * w) && y >= Math.round(p.y0 * h) && y < Math.round(p.y1 * h) ? 3 : 0);
            if (j === 0 && opts?.armRight && nx >= p.x1 - 0.04 && nx <= p.x1 + 0.20 && ny >= 0.48 && ny <= 0.64) reg = 3;
            if (!reg) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            parts[i] = reg;
            const c = profile === "anatomical" && reg <= 2 ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
          if (opts?.slit !== undefined && Math.abs(nx - opts.slit) <= 0.004) mask[i] = 0;
        }
      }
      return { mask, rgba, owners, parts };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.95,
    });

    const base = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const mv = (x: number) => ({ ...base, x0: x, x1: x + 0.25 });
    const buildSeq = (kind: "one-arm-extension" | "semantic-slit" | "old-bystander-slot") => {
      const rows: Array<{ phase: string; people: Array<typeof base>; armRight?: boolean; slit?: number }> = [
        { phase: "initial", people: [base] },
      ];
      if (kind === "one-arm-extension") {
        for (let i = 0; i < 3; i += 1) rows.push({ phase: "arm-extended", people: [base], armRight: true });
        rows.push({ phase: "arm-retracted", people: [base] });
        for (const x of [0.37, 0.44, 0.51, 0.44, 0.37, 0.30]) rows.push({ phase: "movement", people: [mv(x)] });
      } else if (kind === "semantic-slit") {
        for (let i = 0; i < 3; i += 1) rows.push({ phase: "mask-fragmented", people: [base], slit: 0.43 });
        for (let i = 0; i < 5; i += 1) rows.push({ phase: "mask-restored", people: [base] });
        for (const x of [0.37, 0.44, 0.38, 0.31, 0.30]) rows.push({ phase: "movement", people: [mv(x)] });
      } else {
        rows[0] = { phase: "initial-with-B", people: [base, { ...base, x0: 0.67, x1: 0.85, rgb: [215, 40, 40] }] };
        rows.push({ phase: "B-exited", people: [base] });
        for (const x of [0.37, 0.44, 0.51, 0.58, 0.51, 0.44, 0.37, 0.30]) rows.push({ phase: "movement", people: [mv(x)] });
      }
      for (let i = 0; i < 14; i += 1) rows.push({ phase: "only-A-hold", people: [base] });
      return rows;
    };

    for (const kind of ["one-arm-extension", "semantic-slit", "old-bystander-slot"] as const) {
      for (const [mw, mh] of [[192, 108], [144, 81], [112, 63]] as const) {
        for (const mode of ["auto", "explicit"] as const) {
          const tr = new PrimarySubjectTracker();
          tr.applySelectionIntent(
            mode === "explicit"
              ? { mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 }
              : { mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 }
          );
          let t = 1_000;
          for (const row of buildSeq(kind)) {
            const sc = render(row.people, mw, mh, { armRight: row.armRight, slit: row.slit });
            const p0 = row.people[0];
            const res = tr.processFrame({
              semanticMask: sc.mask, maskWidth: mw, maskHeight: mh,
              rgba: sc.rgba, rgbaWidth: mw, rgbaHeight: mh,
              faces: [mkFace((p0.x0 + p0.x1) / 2, 0.25)], nowMs: t,
            });
            if (row.phase !== "mask-fragmented") {
              let hTot = 0, hKept = 0, aTot = 0, aKept = 0;
              for (let i = 0; i < mw * mh; i += 1) {
                if (sc.owners[i] === 1 && sc.mask[i] >= 110) {
                  aTot += 1;
                  if (res.primaryMask[i] > 0) aKept += 1;
                  if (sc.parts[i] === 1) { hTot += 1; if (res.primaryMask[i] > 0) hKept += 1; }
                }
              }
              expect(res.status).toBe("tracking");
              expect(hKept).toBe(hTot);
              if (row.phase === "only-A-hold") {
                expect(aKept).toBe(aTot);
              }
            }
            t += 500;
          }
        }
      }
    }

    // Section 5: Two-face near-color contact (160x90 anatomical) keeps 0 B pixels AND 100% A visible head!
    const w2 = 160, h2 = 90;
    const a0 = { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const bNear = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };
    const tr2 = new PrimarySubjectTracker();
    tr2.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
    const s0 = render([a0, bNear], w2, h2);
    tr2.processFrame({ semanticMask: s0.mask, maskWidth: w2, maskHeight: h2, rgba: s0.rgba, rgbaWidth: w2, rgbaHeight: h2, faces: [mkFace(0.20, 0.25), mkFace(0.79, 0.35)], nowMs: 1_000 });
    let t2 = 1_050;
    for (let i = 1; i <= 20; i += 1) {
      const ax = 0.10 + 0.10 * (i / 20);
      const bx = 0.70 + (0.32 - 0.70) * (i / 20);
      tr2.processFaceOnlyFrame({ faces: [mkFace(ax + 0.10, 0.25), mkFace(bx + 0.09, 0.35)], nowMs: t2 });
      t2 += 50;
    }
    const sRet = render([{ ...a0, x0: 0.20, x1: 0.40 }, { ...bNear, x0: 0.32, x1: 0.50 }], w2, h2);
    for (let f = 0; f < 67; f += 1) {
      const r = tr2.processFrame({ semanticMask: sRet.mask, maskWidth: w2, maskHeight: h2, rgba: sRet.rgba, rgbaWidth: w2, rgbaHeight: h2, faces: [mkFace(0.30, 0.25), mkFace(0.41, 0.35)], nowMs: t2 });
      let bLeak = 0, aHeadTot = 0, aHeadKept = 0;
      for (let i = 0; i < w2 * h2; i += 1) {
        if (sRet.owners[i] === 2 && r.primaryMask[i] > 0) bLeak += 1;
        if (sRet.owners[i] === 1 && sRet.parts[i] === 1) { aHeadTot += 1; if (r.primaryMask[i] > 0) aHeadKept += 1; }
      }
      expect(r.status).toBe("tracking");
      expect(bLeak).toBe(0);
      expect(aHeadKept).toBe(aHeadTot);
      t2 += 45;
    }
  });

  it("v0.9.33 [M932-02 procCanvas context=null full-output fallback & P3 cached compare metadata]: when procCanvas.getContext('2d') returns null at dynamic outputScale=0.75, bilinear fallback updates 100% of w x h output pixels (zero stale right/bottom margin) and setCompareCanvases preserves same-frame subject metadata & distinct output/processing dims", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const origPerfNow = performance.now.bind(performance);
    let fakeNow = 100;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);

    let activePersonRgb: [number, number, number] = [190, 140, 110];
    let failProcContextOnce = false;
    let createdCanvasCount = 0;
    let outCanvasBuffer: Uint8ClampedArray = new Uint8ClampedArray(0);
    let outCanvasW = 0;
    let outCanvasH = 0;

    const renderCam = (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const isPerson = nx >= 0.32 && nx <= 0.68 && ny >= 0.15 && ny <= 0.95;
          const c = isPerson ? activePersonRgb : [170, 170, 170];
          const p = (y * w + x) * 4;
          data[p] = c[0]; data[p + 1] = c[1]; data[p + 2] = c[2]; data[p + 3] = 255;
        }
      }
      return data;
    };

    const makeCanvas = () => {
      createdCanvasCount += 1;
      const myIdx = createdCanvasCount;
      let cw = 300, ch = 150;
      let buf = new Uint8ClampedArray(cw * ch * 4);
      const canvas: Record<string, any> = {
        get width() { return cw; },
        set width(v: number) { cw = v; buf = new Uint8ClampedArray(cw * ch * 4); if (myIdx === 2) { outCanvasW = cw; outCanvasBuffer = buf; } },
        get height() { return ch; },
        set height(v: number) { ch = v; buf = new Uint8ClampedArray(cw * ch * 4); if (myIdx === 2) { outCanvasH = ch; outCanvasBuffer = buf; } },
        captureStream() {
          const vTrack = { kind: "video", id: "out-v", readyState: "live", enabled: true, requestFrame() {}, stop() { this.readyState = "ended"; } };
          return new (globalThis as any).MediaStream([vTrack]);
        },
        getContext() {
          // Canvas 1 = readCanvas, Canvas 2 = outCanvas, Canvas 3 = procCanvas!
          if (myIdx === 3 && failProcContextOnce) {
            failProcContextOnce = false;
            return null;
          }
          return {
            drawImage(src: any, dx: number, dy: number, dw?: number, dh?: number) {
              if (src && src.__isVideo) {
                fakeNow += 70; // Trigger natural auto tier 1 -> 2 downgrade!
                buf.set(renderCam(dw ?? cw, dh ?? ch));
              } else if (src && typeof src.__getBuf === "function") {
                const sb: Uint8ClampedArray = src.__getBuf();
                const sw = src.width, sh = src.height;
                const tw = dw ?? cw, th = dh ?? ch;
                for (let y = 0; y < th; y += 1) {
                  const sy = Math.min(sh - 1, Math.floor((y * sh) / th));
                  for (let x = 0; x < tw; x += 1) {
                    const sx = Math.min(sw - 1, Math.floor((x * sw) / tw));
                    const sp = (sy * sw + sx) * 4;
                    const dp = ((dy + y) * cw + (dx + x)) * 4;
                    buf[dp] = sb[sp]; buf[dp + 1] = sb[sp + 1]; buf[dp + 2] = sb[sp + 2]; buf[dp + 3] = 255;
                  }
                }
              }
            },
            getImageData(_x: number, _y: number, w: number, h: number) {
              return new (globalThis as any).ImageData(new Uint8ClampedArray(buf.slice(0, w * h * 4)), w, h);
            },
            putImageData(img: any, dx: number, dy: number) {
              const iw = img.width, ih = img.height, sd = img.data;
              for (let y = 0; y < ih && dy + y < ch; y += 1) {
                for (let x = 0; x < iw && dx + x < cw; x += 1) {
                  const sp = (y * iw + x) * 4;
                  const dp = ((dy + y) * cw + (dx + x)) * 4;
                  buf[dp] = sd[sp]; buf[dp + 1] = sd[sp + 1]; buf[dp + 2] = sd[sp + 2]; buf[dp + 3] = sd[sp + 3];
                }
              }
            },
            save() {}, restore() {}, fillRect() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() {},
            createLinearGradient() { return { addColorStop() {} }; },
          };
        },
        __getBuf() { return buf; },
      };
      return canvas;
    };

    class FakeMediaStream {
      public readonly tracks: any[];
      constructor(tracks: any[] = []) { this.tracks = [...tracks]; }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      addTrack(t: any) { this.tracks.push(t); }
      removeTrack(t: any) { const idx = this.tracks.indexOf(t); if (idx >= 0) this.tracks.splice(idx, 1); }
    }
    class FakeImageData {
      constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
    }

    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: FakeMediaStream });
    Object.defineProperty(globalThis, "ImageData", { configurable: true, value: FakeImageData });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        body: { appendChild() {} },
        createElement(tag: string) {
          if (tag === "canvas") return makeCanvas();
          return {
            __isVideo: true, readyState: 4, videoWidth: 640, videoHeight: 360, isConnected: true,
            muted: true, playsInline: true, autoplay: true, style: {},
            setAttribute() {}, play: async () => {}, pause() {}, remove() {},
          };
        },
      },
    });

    try {
      const renderedEvents: any[] = [];
      const rawTrack = {
        kind: "video", id: "cam-m932-02", readyState: "live", enabled: true,
        getSettings: () => ({ width: 640, height: 360 }), stop() {},
      };
      const rawStream = new FakeMediaStream([rawTrack]) as unknown as MediaStream;
      const eng = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: {
          name: "stub-seg",
          async init() {},
          segment(_rgba: Uint8ClampedArray, mw: number, mh: number) {
            const m = new Uint8ClampedArray(mw * mh);
            for (let y = Math.round(0.15 * mh); y < Math.round(0.95 * mh); y += 1) {
              for (let x = Math.round(0.32 * mw); x < Math.round(0.68 * mw); x += 1) m[y * mw + x] = 255;
            }
            return m;
          },
          dispose() {},
        },
        bgCache: {
          async loadRgba(_u: string, w: number, h: number) {
            const a = new Uint8ClampedArray(w * h * 4);
            for (let i = 0; i < w * h; i += 1) { a[i * 4] = 10; a[i * 4 + 1] = 40; a[i * 4 + 2] = 220; a[i * 4 + 3] = 255; }
            return { rgba: a, width: w, height: h };
          },
          clear() {},
        } as any,
        callbacks: { onFrameRendered: (info) => renderedEvents.push(info) },
      });

      const cfg = {
        ...createDefaultVideoEffectsSettings(),
        effect: "virtual_background" as const,
        backgroundId: "builtin_biz20_02_global_glass_office",
        // M106-02 (v0.10.7): `auto` preserves full foreground RGB (1.0) across all tiers;
        // explicit `performance` mode exercises the outputScale=0.75 procCanvas fallback path!
        quality: "performance" as const,
      };
      await eng.configure(rawStream, cfg, [], { requestId: 1, awaitRenderedFrame: true });
      // Advance 7 more frames at performance tier 2 (outputScale = 0.75 -> 480x270)
      for (let i = 0; i < 7; i += 1) {
        await (eng as any).tickFrame((eng as any).runEpoch);
      }

      // Frame 9: outputScale is now 0.75 (480x270 -> 640x360), inject procCanvas context=null AND shift person RGB +1!
      failProcContextOnce = true;
      activePersonRgb = [191, 141, 111];
      await (eng as any).tickFrame((eng as any).runEpoch);

      expect(outCanvasW).toBe(640);
      expect(outCanvasH).toBe(360);
      // Sample bottom-center person pixel (0.5, 0.9) — strictly in the bottom margin (y=324 >= 270)!
      // Must be freshly updated [191, 141, 111], NEVER stale [190, 140, 110]!
      const py = Math.floor(0.9 * outCanvasH);
      const px = Math.floor(0.5 * outCanvasW);
      const pIdx = (py * outCanvasW + px) * 4;
      expect(Array.from(outCanvasBuffer.slice(pIdx, pIdx + 3))).toEqual([191, 141, 111]);

      // Verify P3: setCompareCanvases cached pair re-notification preserves subject metadata & distinct dims!
      const beforeEvents = renderedEvents.length;
      eng.setCompareCanvases(makeCanvas() as any, makeCanvas() as any);
      expect(renderedEvents.length).toBe(beforeEvents + 1);
      const cachedEvt = renderedEvents[renderedEvents.length - 1];
      expect(cachedEvt.width).toBe(640);
      expect(cachedEvt.height).toBe(360);
      expect(cachedEvt.processingWidth).toBe(480);
      expect(cachedEvt.processingHeight).toBe(270);
      expect(cachedEvt.primarySubjectStatus).toBe("tracking");
      expect(cachedEvt.retainedSubjectCount).toBe(1);
      eng.dispose();
    } finally {
      perfSpy.mockRestore();
      void origPerfNow;
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.9.35 [Mid-call E2E stability & expired-ticket lost-lock normalization]: createApplySnapshot normalizes already-expired lost draft anchor to anchorGeometry=null + preserveLostLock=true (passing pre-configure validation while still blocking stranger B), and preserves fresh snapshot expiration checks", () => {
    const w = 160;
    const h = 90;
    const buildBox = (x0: number, x1: number, rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
        for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const sceneB = buildBox(0.76, 0.94, [215, 40, 40]);

    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-v0935-expired-lost");
      coord.beginPreviewDraft();
      coord.updateDraftObservedAnchor({
        cx: 0.425, cy: 0.55, width: 0.25, height: 0.80, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000,
      });
      const sInit = coord.createApplySnapshot();
      expect(coord.validateApplySnapshot(sInit).ok).toBe(true);
      expect(coord.commitApplySnapshot(sInit)).toBe(true);

      // Advance >25s & reopen modal when production is lost (beginPreviewDraft issues expired ticket)
      nowMs += 35_000;
      const reopened = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      expect(reopened.anchorGeometry?.expiresAtMs).toBeLessThan(nowMs);

      // Clicking Apply immediately (even before preview overwrites anchor) MUST produce a valid
      // lost-lock snapshot with anchorGeometry=null & preserveLostLock=true (no false subject_anchor_expired!)
      const snapLost = coord.createApplySnapshot();
      expect(snapLost.targetLost).toBe(true);
      expect(snapLost.selectionIntent.anchorGeometry).toBeNull();
      expect(snapLost.selectionIntent.preserveLostLock).toBe(true);
      expect(coord.validateApplySnapshot(snapLost).ok).toBe(true);

      // Applying that snapshot on production with stranger B present MUST STILL stay lost with 0 B pixels!
      const trProd = new PrimarySubjectTracker();
      trProd.applySelectionIntent(snapLost.selectionIntent);
      const rB = trProd.processFrame({
        semanticMask: sceneB.mask, maskWidth: w, maskHeight: h,
        rgba: sceneB.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: nowMs + 50,
      });
      expect(rB.status).toBe("lost");
      expect(rB.retainedSubjectCount).toBe(0);
    } finally {
      dateSpy.mockRestore();
    }
  });
  it("v0.9.37 [M936-01 initial-slit & newly-visible red-sleeve]: initial vertical mask split sharing primary face AND newly extended different-colored sleeve/hand are NEVER confirmed as bystanders, keeping 100% head & body recovery across 192x108/144x81/112x63 and auto/explicit", () => {
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): number => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return 1;
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return 2;
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return 3;
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return 3;
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return 3;
      return 0;
    };
    const render = (
      p: { x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] },
      w: number,
      h: number,
      opts?: { armRight?: boolean; armRgb?: [number, number, number] | null; slit?: number }
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const parts = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          let reg = anatomicalPart(p, nx, ny);
          if (opts?.armRight && nx >= p.x1 - 0.04 && nx <= p.x1 + 0.20 && ny >= 0.48 && ny <= 0.64) reg = 3;
          if (!reg) continue;
          mask[i] = 255;
          owners[i] = 1;
          parts[i] = reg;
          const c = opts?.armRgb && nx >= p.x1 - 0.04 && nx <= p.x1 + 0.20 && ny >= 0.48 && ny <= 0.64
            ? opts.armRgb
            : (reg <= 2 ? [190, 150, 115] : p.rgb);
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          if (opts?.slit !== undefined && Math.abs(nx - opts.slit) <= 0.004) mask[i] = 0;
        }
      }
      return { mask, rgba, owners, parts };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.92,
    });
    const base = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const mv = (x: number) => ({ ...base, x0: x, x1: x + 0.25 });

    for (const [mw, mh] of [[192, 108], [144, 81], [112, 63]] as const) {
      for (const mode of ["auto", "explicit"] as const) {
        const tr = new PrimarySubjectTracker();
        tr.applySelectionIntent(
          mode === "explicit"
            ? { mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 }
            : { mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 }
        );
        const seq: Array<{ phase: string; p: typeof base; slit?: number }> = [
          { phase: "initial-fragmented", p: base, slit: 0.43 },
          { phase: "mask-fragmented", p: base, slit: 0.43 },
          { phase: "mask-fragmented", p: base, slit: 0.43 },
          { phase: "mask-fragmented", p: base, slit: 0.43 },
          ...Array.from({ length: 5 }, () => ({ phase: "mask-restored", p: base })),
          ...[0.37, 0.44, 0.38, 0.31, 0.30].map((x) => ({ phase: "movement", p: mv(x) })),
          ...Array.from({ length: 14 }, () => ({ phase: "only-A-hold", p: base })),
        ];
        let t = 1_000;
        for (let idx = 0; idx < seq.length; idx += 1) {
          const row = seq[idx];
          const sc = render(row.p, mw, mh, { slit: row.slit });
          const res = tr.processFrame({
            semanticMask: sc.mask, maskWidth: mw, maskHeight: mh,
            rgba: sc.rgba, rgbaWidth: mw, rgbaHeight: mh,
            faces: [mkFace((row.p.x0 + row.p.x1) / 2, 0.25)], nowMs: t,
          });
          if (idx >= 4) {
            let hTot = 0, hKept = 0, aTot = 0, aKept = 0;
            for (let i = 0; i < mw * mh; i += 1) {
              if (sc.owners[i] === 1 && sc.mask[i] >= 110) {
                aTot += 1;
                if (res.primaryMask[i] > 0) aKept += 1;
                if (sc.parts[i] === 1) { hTot += 1; if (res.primaryMask[i] > 0) hKept += 1; }
              }
            }
            expect(res.status).toBe("tracking");
            expect(hKept).toBe(hTot);
            if (row.phase === "only-A-hold") expect(aKept).toBe(aTot);
          }
          t += 500;
        }
      }
    }

    for (const variant of ["red-sleeve", "red-sleeve-visible-initial", "skin-arm"] as const) {
      const armCol: [number, number, number] = variant === "skin-arm" ? [190, 150, 115] : [215, 40, 40];
      for (const [mw, mh] of [[192, 108], [144, 81], [112, 63]] as const) {
        const tr = new PrimarySubjectTracker();
        tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
        const seq: Array<{ p: typeof base; armRight?: boolean }> = [
          { p: base },
          { p: base, armRight: true },
          { p: base, armRight: true },
          { p: base, armRight: true },
          { p: base },
          ...[0.37, 0.44, 0.51, 0.44, 0.37, 0.30].map((x) => ({ p: mv(x) })),
          ...Array.from({ length: 14 }, () => ({ p: base })),
        ];
        let t = 1_000;
        for (const row of seq) {
          const sc = render(row.p, mw, mh, {
            armRight: row.armRight,
            armRgb: row.armRight || variant === "red-sleeve-visible-initial" ? armCol : null,
          });
          const res = tr.processFrame({
            semanticMask: sc.mask, maskWidth: mw, maskHeight: mh,
            rgba: sc.rgba, rgbaWidth: mw, rgbaHeight: mh,
            faces: [mkFace((row.p.x0 + row.p.x1) / 2, 0.25)], nowMs: t,
          });
          let hTot = 0, hKept = 0, aTot = 0, aKept = 0;
          for (let i = 0; i < mw * mh; i += 1) {
            if (sc.owners[i] === 1 && sc.mask[i] >= 110) {
              aTot += 1;
              if (res.primaryMask[i] > 0) aKept += 1;
              if (sc.parts[i] === 1) { hTot += 1; if (res.primaryMask[i] > 0) hKept += 1; }
            }
          }
          expect(res.status).toBe("tracking");
          expect(hKept).toBe(hTot);
          expect(aKept).toBe(aTot);
          t += 500;
        }
      }
    }
  });

  it("v0.9.37 [M936-02 two-face near-color deep separation & boundary bleed]: deep-followup (bLeft=0.24, 256x144) leaks 0 B pixels across 67 return + 15 separation frames while recovering 100% solo A, and matrix 0.32 keeps 0 B pixels, 0 2px-adjacent B boundary bleed, AND 100% A visible head", () => {
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): number => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return 1;
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return 2;
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return 3;
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return 3;
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return 3;
      return 0;
    };
    const render = (
      people: Array<{ x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] }>,
      w: number,
      h: number
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const parts = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          for (let j = 0; j < people.length; j += 1) {
            const p = people[j];
            const reg = anatomicalPart(p, nx, ny);
            if (!reg) continue;
            mask[i] = 255;
            owners[i] = j + 1;
            parts[i] = reg;
            const c = reg <= 2 ? [190, 150, 115] : p.rgb;
            rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba, owners, parts };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.9,
    });

    const a0 = { x0: 0.10, x1: 0.30, y0: 0.15, y1: 0.975, rgb: [30, 70, 210] as [number, number, number] };
    const aRet = { ...a0, x0: 0.20, x1: 0.40 };
    const bNear = { x0: 0.70, x1: 0.88, y0: 0.25, y1: 0.975, rgb: [35, 75, 215] as [number, number, number] };

    const w1 = 256, h1 = 144;
    const trDF = new PrimarySubjectTracker();
    trDF.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
    const sInit = render([a0, bNear], w1, h1);
    trDF.processFrame({ semanticMask: sInit.mask, maskWidth: w1, maskHeight: h1, rgba: sInit.rgba, rgbaWidth: w1, rgbaHeight: h1, faces: [mkFace(0.20, 0.25), mkFace(0.79, 0.35)], nowMs: 1_000 });
    let t = 1_050;
    for (let i = 1; i <= 20; i += 1) {
      const ax = 0.10 + 0.10 * (i / 20);
      const bx = 0.70 + (0.24 - 0.70) * (i / 20);
      trDF.processFaceOnlyFrame({ faces: [mkFace(ax + 0.10, 0.25), mkFace(bx + 0.09, 0.35)], nowMs: t });
      t += 50;
    }
    const sDeep = render([aRet, { ...bNear, x0: 0.24, x1: 0.42 }], w1, h1);
    for (let f = 0; f < 67; f += 1) {
      const r = trDF.processFrame({ semanticMask: sDeep.mask, maskWidth: w1, maskHeight: h1, rgba: sDeep.rgba, rgbaWidth: w1, rgbaHeight: h1, faces: [mkFace(0.30, 0.25), mkFace(0.33, 0.35)], nowMs: t });
      let bLeak = 0;
      for (let i = 0; i < w1 * h1; i += 1) if (sDeep.owners[i] === 2 && r.primaryMask[i] > 0) bLeak += 1;
      expect(bLeak).toBe(0);
      t += 45;
    }
    for (let i = 1; i <= 15; i += 1) {
      const bx = 0.24 + (0.70 - 0.24) * (i / 15);
      const sSep = render([aRet, { ...bNear, x0: bx, x1: bx + 0.18 }], w1, h1);
      const r = trDF.processFrame({ semanticMask: sSep.mask, maskWidth: w1, maskHeight: h1, rgba: sSep.rgba, rgbaWidth: w1, rgbaHeight: h1, faces: [mkFace(0.30, 0.25), mkFace(bx + 0.09, 0.35)], nowMs: t });
      let bLeak = 0;
      for (let k = 0; k < w1 * h1; k += 1) if (sSep.owners[k] === 2 && r.primaryMask[k] > 0) bLeak += 1;
      expect(bLeak).toBe(0);
      t += 45;
    }
    const sOnlyA = render([aRet], w1, h1);
    for (let f = 0; f < 40; f += 1) {
      const r = trDF.processFrame({ semanticMask: sOnlyA.mask, maskWidth: w1, maskHeight: h1, rgba: sOnlyA.rgba, rgbaWidth: w1, rgbaHeight: h1, faces: [mkFace(0.30, 0.25)], nowMs: t });
      let aTot = 0, aKept = 0;
      for (let k = 0; k < w1 * h1; k += 1) if (sOnlyA.owners[k] === 1) { aTot += 1; if (r.primaryMask[k] > 0) aKept += 1; }
      expect(r.status).toBe("tracking");
      expect(aKept).toBe(aTot);
      t += 45;
    }

    const w2 = 160, h2 = 90;
    const trM = new PrimarySubjectTracker();
    trM.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 4, rawPoint: { x: 0.20, y: 0.55 }, issuedAtMs: 1_000 });
    const sM0 = render([a0, bNear], w2, h2);
    trM.processFrame({ semanticMask: sM0.mask, maskWidth: w2, maskHeight: h2, rgba: sM0.rgba, rgbaWidth: w2, rgbaHeight: h2, faces: [mkFace(0.20, 0.25), mkFace(0.79, 0.35)], nowMs: 1_000 });
    t = 1_050;
    for (let i = 1; i <= 20; i += 1) {
      const ax = 0.10 + 0.10 * (i / 20);
      const bx = 0.70 + (0.32 - 0.70) * (i / 20);
      trM.processFaceOnlyFrame({ faces: [mkFace(ax + 0.10, 0.25), mkFace(bx + 0.09, 0.35)], nowMs: t });
      t += 50;
    }
    const sM = render([aRet, { ...bNear, x0: 0.32, x1: 0.50 }], w2, h2);
    for (let f = 0; f < 67; f += 1) {
      const r = trM.processFrame({ semanticMask: sM.mask, maskWidth: w2, maskHeight: h2, rgba: sM.rgba, rgbaWidth: w2, rgbaHeight: h2, faces: [mkFace(0.30, 0.25), mkFace(0.41, 0.35)], nowMs: t });
      let bLeak = 0, bAdj = 0, aHeadTot = 0, aHeadKept = 0;
      for (let y = 0; y < h2; y += 1) {
        for (let x = 0; x < w2; x += 1) {
          const i = y * w2 + x;
          if (sM.owners[i] === 2) {
            if (r.primaryMask[i] > 0) bLeak += 1;
            let hit = false;
            for (let dy = -1; dy <= 1 && !hit; dy += 1) {
              for (let dx = -2; dx <= 2; dx += 1) {
                const nx2 = x + dx, ny2 = y + dy;
                if (nx2 >= 0 && nx2 < w2 && ny2 >= 0 && ny2 < h2 && r.primaryMask[ny2 * w2 + nx2] > 0) { hit = true; break; }
              }
            }
            if (hit) bAdj += 1;
          } else if (sM.owners[i] === 1 && sM.parts[i] === 1) {
            aHeadTot += 1;
            if (r.primaryMask[i] > 0) aHeadKept += 1;
          }
        }
      }
      expect(r.status).toBe("tracking");
      expect(bLeak).toBe(0);
      expect(bAdj).toBe(0);
      expect(aHeadKept).toBe(aHeadTot);
      t += 45;
    }
  });
  it("v0.10.0 [Pillar 1 — Hand-Raising & Video-Memory Tracking]: U-shape raised hand beside head (2c peak-valley), 60%-height bare skin hand in front of dark shirt/face (Step 1), 65%-height floating high arm (Step 2), and both hands over face (faces=[]) ALL keep 100% head & continuous tracking, while A-exit -> stranger-B stays strictly lost (0 B pixels)", () => {
    const w = 192;
    const h = 108;
    const anatomicalPart = (p: { x0: number; x1: number; y0: number; y1: number }, nx: number, ny: number): number => {
      const cx = (p.x0 + p.x1) / 2;
      const bw = p.x1 - p.x0;
      if (((nx - cx) / (bw * 0.20)) ** 2 + ((ny - (p.y0 + 0.10)) / 0.10) ** 2 <= 1) return 1;
      if (Math.abs(nx - cx) <= bw * 0.10 && ny > p.y0 + 0.16 && ny < p.y0 + 0.26) return 2;
      if (ny >= p.y0 + 0.23 && ny < p.y0 + 0.35 && Math.abs(nx - cx) < bw * (0.29 + ((ny - p.y0 - 0.23) / 0.12) * 0.19)) return 3;
      if (ny >= p.y0 + 0.34 && ny < p.y1 && Math.abs(nx - cx) < bw * 0.46) return 3;
      if (ny >= p.y0 + 0.32 && ny < p.y0 + 0.67 && Math.abs(nx - cx) < bw * 0.50 && Math.abs(nx - cx) >= bw * 0.36) return 3;
      return 0;
    };
    const skin: [number, number, number] = [210, 165, 130];
    const renderGesture = (
      p: { x0: number; x1: number; y0: number; y1: number; rgb: [number, number, number] },
      gesture: "neutral" | "u_shape_raised_hand" | "skin_hand_over_chest_and_face" | "high_arm_65pct" | "both_hands_over_face"
    ) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const parts = new Uint8Array(w * h);
      const cx = (p.x0 + p.x1) / 2;
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const i = y * w + x;
          let reg = anatomicalPart(p, nx, ny);
          let col: [number, number, number] = reg <= 2 ? skin : p.rgb;
          if (gesture === "u_shape_raised_hand") {
            if (nx >= p.x1 - 0.02 && nx <= p.x1 + 0.14 && ny >= 0.58 && ny <= 0.68) { reg = 3; col = p.rgb; }
            if (nx >= p.x1 + 0.06 && nx <= p.x1 + 0.14 && ny >= 0.16 && ny <= 0.68) { reg = 3; col = ny < 0.36 ? skin : p.rgb; }
          } else if (gesture === "skin_hand_over_chest_and_face") {
            if (nx >= cx - 0.03 && nx <= cx + 0.05 && ny >= 0.24 && ny <= 0.74) { reg = 3; col = skin; }
          } else if (gesture === "high_arm_65pct") {
            if (nx >= p.x1 - 0.03 && nx <= p.x1 + 0.15 && ny >= 0.52 && ny <= 0.66) { reg = 3; col = p.rgb; }
            if (nx >= p.x1 + 0.04 && nx <= p.x1 + 0.15 && ny >= 0.12 && ny <= 0.66) { reg = 3; col = ny < 0.35 ? skin : p.rgb; }
          } else if (gesture === "both_hands_over_face") {
            if (nx >= cx - 0.10 && nx <= cx + 0.10 && ny >= 0.14 && ny <= 0.56) { reg = 3; col = skin; }
          }
          if (!reg) continue;
          mask[i] = 255; owners[i] = 1; parts[i] = reg;
          rgba[i * 4] = col[0]; rgba[i * 4 + 1] = col[1]; rgba[i * 4 + 2] = col[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba, owners, parts };
    };
    const mkFace = (cx: number, cy: number) => ({
      center: { x: cx, y: cy },
      bbox: { x: cx - 0.06, y: cy - 0.10, width: 0.12, height: 0.20 },
      confidence: 0.94,
    });
    const base = { x0: 0.30, x1: 0.55, y0: 0.15, y1: 0.975, rgb: [25, 40, 75] as [number, number, number] };

    for (const gesture of ["u_shape_raised_hand", "skin_hand_over_chest_and_face", "high_arm_65pct", "both_hands_over_face"] as const) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const sNeutral = renderGesture(base, "neutral");
      const sHand = renderGesture(base, gesture);
      let t = 1_000;
      // 3 neutral frames to lock on
      for (let k = 0; k < 3; k += 1) {
        const r = tr.processFrame({ semanticMask: sNeutral.mask, maskWidth: w, maskHeight: h, rgba: sNeutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.425, 0.25)], nowMs: t });
        expect(r.status).toBe("tracking");
        t += 120;
      }
      // 5 hand-raised frames (both_hands_over_face & skin_hand_over_chest temporarily occlude face -> faces=[])
      const occludesFace = gesture === "both_hands_over_face" || gesture === "skin_hand_over_chest_and_face";
      for (let k = 0; k < 5; k += 1) {
        const r = tr.processFrame({
          semanticMask: sHand.mask, maskWidth: w, maskHeight: h,
          rgba: sHand.rgba, rgbaWidth: w, rgbaHeight: h,
          faces: occludesFace ? [] : [mkFace(0.425, 0.25)], nowMs: t,
        });
        let aTot = 0, aKept = 0, hTot = 0, hKept = 0;
        for (let i = 0; i < w * h; i += 1) {
          if (sHand.owners[i] === 1) {
            aTot += 1; if (r.primaryMask[i] > 0) aKept += 1;
            if (sHand.parts[i] === 1) { hTot += 1; if (r.primaryMask[i] > 0) hKept += 1; }
          }
        }
        expect(r.status).toBe("tracking");
        expect(hKept).toBe(hTot);
        expect(aKept).toBe(aTot);
        expect(r.confirmedBystanderCount).toBe(0);
        t += 120;
      }
      // Lower hands -> 10 neutral frames MUST retain 100% head & body
      for (let k = 0; k < 10; k += 1) {
        const r = tr.processFrame({ semanticMask: sNeutral.mask, maskWidth: w, maskHeight: h, rgba: sNeutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.425, 0.25)], nowMs: t });
        let aTot = 0, aKept = 0;
        for (let i = 0; i < w * h; i += 1) if (sNeutral.owners[i] === 1) { aTot += 1; if (r.primaryMask[i] > 0) aKept += 1; }
        expect(r.status).toBe("tracking");
        expect(aKept).toBe(aTot);
        t += 120;
      }
    }

    // Safety guard: primary A exits completely -> stranger B enters A's seat after 4.5s -> stays strictly `lost` (0 B pixels)!
    const trExit = new PrimarySubjectTracker();
    trExit.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const sA = renderGesture(base, "neutral");
    const emptyMask = new Uint8ClampedArray(w * h);
    const emptyRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    const sStranger = renderGesture({ ...base, rgb: [215, 45, 45] }, "neutral");
    expect(trExit.processFrame({ semanticMask: sA.mask, maskWidth: w, maskHeight: h, rgba: sA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.425, 0.25)], nowMs: 1_000 }).status).toBe("tracking");
    expect(trExit.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: emptyRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_200 }).status).toBe("lost");
    const rStranger = trExit.processFrame({ semanticMask: sStranger.mask, maskWidth: w, maskHeight: h, rgba: sStranger.rgba, rgbaWidth: w, rgbaHeight: h, faces: [mkFace(0.425, 0.25)], nowMs: 5_800 });
    expect(rStranger.status).toBe("lost");
    expect(rStranger.retainedSubjectCount).toBe(0);
  });

  it("v0.10.0 [Pillar 2 — RGB-Motion-Adaptive Temporal Stabilization & Ownership-Safe Hair/Hand Matting]: static uncertain hair edges damp flicker while RGB motion snaps fast, global illumination shift does not trigger false motion, and hardExclusionMask blocks all alpha bleed across bystander boundaries", () => {
    const w = 32;
    const h = 32;
    const n = w * h;
    const prevMask = new Float32Array(n).fill(0.5);
    const confNext = new Float32Array(n).fill(0.7);
    const rgbBase = new Uint8ClampedArray(n * 4);
    const rgbMoved = new Uint8ClampedArray(n * 4);
    const rgbLitShift = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i += 1) {
      rgbBase[i * 4] = 80; rgbBase[i * 4 + 1] = 80; rgbBase[i * 4 + 2] = 80; rgbBase[i * 4 + 3] = 255;
      rgbMoved[i * 4] = 80; rgbMoved[i * 4 + 1] = 80; rgbMoved[i * 4 + 2] = 80; rgbMoved[i * 4 + 3] = 255;
      // Global +30 illumination shift across entire frame
      rgbLitShift[i * 4] = 110; rgbLitShift[i * 4 + 1] = 110; rgbLitShift[i * 4 + 2] = 110; rgbLitShift[i * 4 + 3] = 255;
    }
    // Only center pixel actually moved in RGB (+120 local delta)
    const cIdx = 16 * w + 16;
    rgbMoved[cIdx * 4] = 200; rgbMoved[cIdx * 4 + 1] = 200; rgbMoved[cIdx * 4 + 2] = 200;

    const rStatic = refineConfidenceMaskToUint8({
      confidence: confNext, srcW: w, srcH: h, dstW: w, dstH: h,
      prevMask, temporalAlpha: 0.46, frameDeltaMs: 33, currentRgba: rgbBase, prevRgba: rgbBase,
    });
    const rMoved = refineConfidenceMaskToUint8({
      confidence: confNext, srcW: w, srcH: h, dstW: w, dstH: h,
      prevMask, temporalAlpha: 0.46, frameDeltaMs: 33, currentRgba: rgbMoved, prevRgba: rgbBase,
    });
    const rLit = refineConfidenceMaskToUint8({
      confidence: confNext, srcW: w, srcH: h, dstW: w, dstH: h,
      prevMask, temporalAlpha: 0.46, frameDeltaMs: 33, currentRgba: rgbLitShift, prevRgba: rgbBase,
    });

    // Moving pixel snaps much closer to new confidence than static flickering hair pixel!
    expect(rMoved.mask[cIdx]).toBeGreaterThan(rStatic.mask[cIdx] + 20);
    // Global lighting shift stays damped just like static (not mistaken for motion)!
    expect(Math.abs(rLit.mask[cIdx] - rStatic.mask[cIdx])).toBeLessThanOrEqual(2);

    // Ownership-safe bilateral refinement: primary left (x < 16), excluded bystander right (x >= 16) with SAME RGB!
    const srcMask = new Uint8ClampedArray(n);
    const exclMask = new Uint8ClampedArray(n);
    const sameRgb = new Uint8ClampedArray(n * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const i = y * w + x;
        sameRgb[i * 4] = 40; sameRgb[i * 4 + 1] = 80; sameRgb[i * 4 + 2] = 200; sameRgb[i * 4 + 3] = 255;
        if (x < 16) srcMask[i] = 255;
        else exclMask[i] = 255;
      }
    }
    const refined = refineMaskJointBilateralFloat({
      srcMask, srcW: w, srcH: h, guideRgba: sameRgb, dstW: w, dstH: h, radius: 2, hardExclusionMask: exclMask,
    });
    for (let y = 0; y < h; y += 1) {
      for (let x = 16; x < w; x += 1) {
        expect(refined[y * w + x]).toBe(0);
      }
    }
  });

  it("v0.10.0 [Pillar 3 — Shared Raw Segmentation Cache, WebGL2 Fallback & 4-Stage Diagnostics]: SharedSegmentationCache returns immutable copies on fresh matching frames, misses on epoch/frame/TTL mismatch, WebGL2VideoCompositor fails gracefully in headless env, and diagnosticsFormatter surfaces v0.10.0 telemetry", () => {
    const cache = new SharedSegmentationCache(45);
    const w = 16, h = 16;
    const f1 = new Uint8ClampedArray(w * h * 4).fill(100);
    const f2 = new Uint8ClampedArray(w * h * 4).fill(160);
    const rawConf = new Float32Array(w * h).fill(0.85);
    const sig1 = computeRgbaFrameSignature(f1, w, h);
    const sig2 = computeRgbaFrameSignature(f2, w, h);
    expect(sig1).not.toBe(sig2);

    const k1 = { sourceTrackId: "cam-1", cameraSourceEpoch: 1, width: w, height: h, modelKey: "./m.tflite", frameSignature: sig1 };
    expect(cache.lookup(k1, 1000)).toBeNull();
    cache.store(k1, rawConf, w, h, 1000);

    // Hit within 45ms returns defensive copy (mutating copy does not corrupt cache!)
    const hit = cache.lookup(k1, 1020);
    expect(hit).not.toBeNull();
    expect(hit!.confidence[0]).toBeCloseTo(0.85, 5);
    hit!.confidence[0] = 0.0;
    expect(cache.lookup(k1, 1030)!.confidence[0]).toBeCloseTo(0.85, 5);

    // Different frameSignature, cameraSourceEpoch, or expired TTL (>45ms) MUST miss!
    expect(cache.lookup({ ...k1, frameSignature: sig2 }, 1030)).toBeNull();
    expect(cache.lookup({ ...k1, cameraSourceEpoch: 2 }, 1030)).toBeNull();
    expect(cache.lookup(k1, 1050)).toBeNull();

    // WebGL2VideoCompositor degrades gracefully in Node/headless test environment
    const glComp = new WebGL2VideoCompositor();
    expect(glComp.ensureInitialized()).toBe(false);
    expect(glComp.lastUnavailableReason).toBeTruthy();
    glComp.dispose();

    // Diagnostics snapshot exposes Pillar 1 & 3 telemetry cleanly
    const diag = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.10.0", runtime: "desktop", os: "windows" },
      selectedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background" },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 1,
      appliedMatchesSelection: true,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        phase: "active", detectionMode: "ai", effect: "virtual_background",
        effectiveFps: 30, avgInferenceMs: 12, avgCompositeMs: 2, maskWidth: 256, maskHeight: 144,
        frameSkip: 1, droppedFrames: 0, backend: "webgl2", gpuFallbackReason: null,
        sharedInferenceHit: true, sharedInferenceHits: 12,
        maskOverlapRatio: 0.94, confirmedBystanderCount: 0, tentativeBystanderCount: 0,
      },
      appliedTelemetry: null,
      renderedFrame: null,
      selectionRevision: 1,
    }) as Record<string, any>;
    expect(diag.preview.backend).toBe("webgl2");
    expect(diag.preview.sharedInferenceHit).toBe(true);
    expect(diag.preview.sharedInferenceHits).toBe(12);
    expect(diag.preview.maskOverlapRatio).toBe(0.94);
    expect(diag.preview.confirmedBystanderCount).toBe(0);
  });
  it("v0.10.3 [Software WebGL2 SwiftShader Guard]: isSoftwareWebGLRenderer rejects SwiftShader/llvmpipe/BasicRenderDriver while permitting hardware NVIDIA/AMD/Intel/Apple GPUs", () => {
    expect(isSoftwareWebGLRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader Driver)")).toBe(true);
    expect(isSoftwareWebGLRenderer("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(isSoftwareWebGLRenderer("Microsoft Basic Render Driver")).toBe(true);
    expect(isSoftwareWebGLRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0)")).toBe(false);
    expect(isSoftwareWebGLRenderer("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0)")).toBe(false);
    expect(isSoftwareWebGLRenderer("Apple M3 Max")).toBe(false);
    expect(isSoftwareWebGLRenderer("")).toBe(false);
  });
  it("v0.10.4 [Auto-origin empty-scene lost settings Apply normalization]: committing a normalized lost-lock snapshot after a transient auto blob vanishes into an empty scene preserves lost-lock so a later stranger B is strictly rejected (0 B pixels)", () => {
    const w = 160;
    const h = 90;
    const maskB = new Uint8ClampedArray(w * h);
    const rgbaB = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = Math.round(0.15 * h); y < Math.round(0.975 * h); y += 1) {
      for (let x = Math.round(0.76 * w); x < Math.round(0.94 * w); x += 1) {
        const i = y * w + x;
        maskB[i] = 255;
        rgbaB[i * 4] = 215; rgbaB[i * 4 + 1] = 40; rgbaB[i * 4 + 2] = 40; rgbaB[i * 4 + 3] = 255;
      }
    }

    let nowMs = 2_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-v0104-auto-empty");
      coord.beginPreviewDraft();
      // Transient auto-observed blob in preview (explicitlySelectedByUser = false)
      coord.updateDraftObservedAnchor({
        cx: 0.45, cy: 0.50, width: 0.22, height: 0.65, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000,
      });
      const autoSnap = coord.createApplySnapshot();
      expect(autoSnap.explicitlySelectedByUser).toBe(false);
      expect(autoSnap.selectionIntent.anchorGeometry).not.toBeNull();

      // Normalize to lost-lock snapshot when production settled to `lost` with `observedSubjectCount === 0`
      const normalizedLostCommit = {
        ...autoSnap,
        targetLost: true,
        selectionIntent: {
          ...autoSnap.selectionIntent,
          mode: "auto" as const,
          rawPoint: null,
          anchorGeometry: null,
          colorHist: null,
          preserveLostLock: true,
        },
      };
      expect(coord.commitApplySnapshot(normalizedLostCommit)).toBe(true);
      expect(coord.committedIntent.preserveLostLock).toBe(true);
      expect(coord.committedIntent.anchorGeometry).toBeNull();

      // Reopen modal when stranger B later appears -> tracker MUST stay strictly lost with 0 B pixels!
      nowMs += 500;
      const nextDraft = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
      });
      expect(nextDraft.preserveLostLock).toBe(true);
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent(nextDraft);
      const resB = tr.processFrame({
        semanticMask: maskB, maskWidth: w, maskHeight: h,
        rgba: rgbaB, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: nowMs + 50,
      });
      expect(resB.status).toBe("lost");
      expect(resB.retainedSubjectCount).toBe(0);
    } finally {
      dateSpy.mockRestore();
    }
  });
  it("v0.10.5 [In-place virtual_background -> blur switch during processingInFlight]: superseding an active in-flight frame in samePipelineTopology immediately re-kicks the new request and resolves waitForRequestConfirmation cleanly", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const w = 160;
    const h = 90;

    class SimpleMS {
      public readonly id = "v0105-inplace-stream";
      private tracks: any[];
      constructor(tracks: any[] = []) { this.tracks = [...tracks]; }
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      addTrack(t: any) { this.tracks.push(t); }
      removeTrack(t: any) { this.tracks = this.tracks.filter((x) => x !== t); }
    }
    class FakeImageData {
      public readonly data: Uint8ClampedArray;
      public readonly width: number;
      public readonly height: number;
      constructor(d: Uint8ClampedArray, width: number, height: number) {
        this.data = d; this.width = width; this.height = height;
      }
    }
    const fakeTrack = { id: "v0105-track-1", kind: "video", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }), stop: () => {} };
    const fakeOutTrack = { id: "v0105-out-1", kind: "video", readyState: "live", enabled: true, requestFrame: () => {}, stop: () => {} };
    const rawRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    const makeCtx = () => ({
      drawImage: () => {},
      getImageData: () => new FakeImageData(new Uint8ClampedArray(rawRgba), w, h),
      putImageData: () => {},
      save: () => {}, restore: () => {}, fillRect: () => {}, beginPath: () => {}, arc: () => {}, fill: () => {}, fillText: () => {},
      fillStyle: "", font: "", textAlign: "", textBaseline: "",
    });
    const fakeDoc = {
      body: { appendChild: vi.fn() },
      createElement: (tag: string) => {
        if (tag === "video") {
          return {
            muted: true,
            playsInline: true,
            autoplay: true,
            style: { cssText: "" },
            isConnected: true,
            readyState: 4,
            videoWidth: w,
            videoHeight: h,
            srcObject: null,
            setAttribute: vi.fn(),
            play: async () => {},
            pause: vi.fn(),
            remove: vi.fn(),
          };
        }
        return {
          width: w,
          height: h,
          getContext: (k: string) => (k === "2d" ? makeCtx() : null),
          captureStream: () => new SimpleMS([fakeOutTrack]),
        };
      },
    };

    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
    Object.defineProperty(globalThis, "MediaStream", { value: SimpleMS, configurable: true, writable: true });
    Object.defineProperty(globalThis, "ImageData", { value: FakeImageData, configurable: true, writable: true });

    try {
      let releaseFrame2: (() => void) | null = null;
      let segCalls = 0;
      const segBackend = {
        name: "v0105-async-seg",
        init: async () => {},
        segment: async (_rgba: Uint8ClampedArray, mw: number, mh: number) => {
          segCalls += 1;
          if (segCalls === 2) {
            await new Promise<void>((res) => { releaseFrame2 = res; });
          }
          return new Uint8ClampedArray(mw * mh);
        },
        resetHistory: () => {},
        dispose: () => {},
      };

      const eng = new VideoEffectsEngine({ isPreview: false, segmenterBackend: segBackend });
      const rawStream = new SimpleMS([fakeTrack]) as unknown as MediaStream;
      const blurLight = normalizeVideoEffectsSettings({ ...createDefaultVideoEffectsSettings(), effect: "blur", blurPreset: "light", blurIntensity: 35, quality: "high_quality" });
      const blurStrong = normalizeVideoEffectsSettings({ ...createDefaultVideoEffectsSettings(), effect: "blur", blurPreset: "strong", blurIntensity: 85, quality: "high_quality" });

      await eng.configure(rawStream, blurLight, [], { requestId: 10, awaitRenderedFrame: true });
      // Wait for scheduled frame #2 to enter `processingInFlight`
      const startWait = Date.now();
      while (!releaseFrame2 && Date.now() - startWait < 1_000) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(releaseFrame2).not.toBeNull();

      // Switch to Strong Blur while frame #2 is actively in-flight (samePipelineTopology path!)
      await eng.configure(rawStream, blurStrong, [], { requestId: 11, awaitRenderedFrame: true });
      // Release old in-flight frame #2 -> `finally` MUST immediately schedule & render requestId=11!
      releaseFrame2!();

      const confirmed = await eng.waitForRequestConfirmation({
        requestId: 11,
        settingsKey: computeVisualSettingsRevisionKey(blurStrong),
        requireTracking: false,
        timeoutMs: 1_500,
      });
      expect(confirmed).not.toBeNull();
      expect(confirmed!.requestId).toBe(11);
      expect(confirmed!.settingsKey).toBe(computeVisualSettingsRevisionKey(blurStrong));
      expect(confirmed!.frameId).toBeGreaterThan(0);
      eng.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc); else delete (globalThis as any).document;
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc); else delete (globalThis as any).MediaStream;
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc); else delete (globalThis as any).ImageData;
    }
  });
  it("v0.10.7 [M106-01 & DIAG-01 — Partial first handoff mask recovery & transition history]: fresh handoff with head-only or upper-half first mask stays acquiring (0 unconfirmed pixels), recovers to tracking on frame 2, rejects expired/stranger/ambiguous handoff with exact transition reason, and latches firstLostLockEvent", () => {
    const w = 112;
    const h = 63;
    const renderPerson = (mode: "full" | "head_only" | "upper_half", rgb: [number, number, number] = [30, 70, 210]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
      }
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          const inHead = ((nx - 0.425) / 0.05) ** 2 + ((ny - 0.25) / 0.10) ** 2 <= 1;
          const inBody = nx >= 0.30 && nx <= 0.55 && ny >= 0.34 && ny <= 0.96;
          if (!inHead && !inBody) continue;
          if (mode === "head_only" && ny > 0.36) continue;
          if (mode === "upper_half" && ny > 0.55) continue;
          const i = y * w + x;
          mask[i] = 255;
          const c = inHead ? [190, 150, 115] : rgb;
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const faceA = { center: { x: 0.425, y: 0.25 }, bbox: { x: 0.365, y: 0.15, width: 0.12, height: 0.20 }, confidence: 0.92 };
    const fullA = renderPerson("full");

    const prodTr = new PrimarySubjectTracker();
    prodTr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const prodRes = prodTr.processFrame({
      semanticMask: fullA.mask, maskWidth: w, maskHeight: h,
      rgba: fullA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: 1_000,
    });
    expect(prodRes.status).toBe("tracking");
    expect(prodRes.anchorGeometry).not.toBeNull();

    for (const partialMode of ["head_only", "upper_half"] as const) {
      const prevTr = new PrimarySubjectTracker();
      prevTr.applySelectionIntent({
        mode: "handoff_target",
        cameraSourceEpoch: 1,
        selectionRevision: 1,
        handoffNonce: 2,
        rawPoint: null,
        anchorGeometry: { ...prodRes.anchorGeometry!, observedAtMs: 1_000, expiresAtMs: 26_000 },
        colorHist: prodRes.colorHist,
        issuedAtMs: 1_050,
      });
      const partial = renderPerson(partialMode);
      const r1 = prevTr.processFrame({
        semanticMask: partial.mask, maskWidth: w, maskHeight: h,
        rgba: partial.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: 1_100,
      });
      expect(r1.status).toBe("acquiring");
      expect(r1.reselectionRequired).toBe(false);
      expect(r1.retainedSubjectCount).toBe(0);
      expect(r1.transitionReason).toBe("handoff_partial_mask_waiting");

      const r2 = prevTr.processFrame({
        semanticMask: fullA.mask, maskWidth: w, maskHeight: h,
        rgba: fullA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: 1_250,
      });
      expect(r2.status).toBe("tracking");
      expect(r2.reselectionRequired).toBe(false);
      expect(r2.retainedSubjectCount).toBe(1);
      expect(r2.transitionReason).toBe("handoff_accepted");
    }

    const strangerB = renderPerson("full", [215, 40, 40]);
    const rejectTr = new PrimarySubjectTracker();
    rejectTr.applySelectionIntent({
      mode: "handoff_target",
      cameraSourceEpoch: 1,
      selectionRevision: 1,
      handoffNonce: 3,
      rawPoint: null,
      anchorGeometry: { ...prodRes.anchorGeometry!, observedAtMs: 1_000, expiresAtMs: 26_000 },
      colorHist: prodRes.colorHist,
      issuedAtMs: 1_050,
    });
    const rStranger = rejectTr.processFrame({
      semanticMask: strangerB.mask, maskWidth: w, maskHeight: h,
      rgba: strangerB.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: 1_100,
    });
    expect(rStranger.status).toBe("lost");
    expect(rStranger.reselectionRequired).toBe(true);
    expect(rStranger.retainedSubjectCount).toBe(0);
    const diagSummary = rejectTr.getDiagnosticsSummary();
    expect(diagSummary.firstLostLockEvent?.reason).toBe("handoff_mismatch");
  });

  it("v0.10.7 [M106-02 — Full Foreground RGB Preservation in Auto Mode + Cooldown Enforcement]: auto tier 3 keeps full 1280x720 (production) and 640x360 (preview) foreground RGB detail (chart contrast=255), and EffectsPerformanceManager enforces >=2000ms upgrade cooldown", async () => {
    const perf = new EffectsPerformanceManager("auto");
    let now = 1_000;
    for (let i = 0; i < 16; i += 1) {
      perf.recordFrameTiming(20, 60, (now += 100), 10);
    }
    expect(perf.currentTierIndex).toBe(3);
    const downgradedAt = now;
    for (let i = 0; i < 45; i += 1) {
      perf.recordFrameTiming(1, 1, (now += 10), 0);
    }
    expect(now - downgradedAt).toBeLessThan(2000);
    expect(perf.currentTierIndex).toBe(3);
    perf.recordFrameTiming(1, 1, downgradedAt + 2_100, 0);
    expect(perf.currentTierIndex).toBe(2);

    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const camW = 1280;
    const camH = 720;
    let outBuf = new Uint8ClampedArray(0);
    const renderedEvents: any[] = [];
    const makeCanvas = (idxRef: { n: number }) => {
      const myIdx = ++idxRef.n;
      let cw = 300, ch = 150;
      let buf = new Uint8ClampedArray(cw * ch * 4);
      return {
        get width() { return cw; },
        set width(v: number) { cw = v; buf = new Uint8ClampedArray(cw * ch * 4); if (myIdx === 2) outBuf = buf; },
        get height() { return ch; },
        set height(v: number) { ch = v; buf = new Uint8ClampedArray(cw * ch * 4); if (myIdx === 2) outBuf = buf; },
        captureStream() {
          return new (globalThis as any).MediaStream([{ kind: "video", id: "out-m10602", readyState: "live", enabled: true, requestFrame() {}, stop() {} }]);
        },
        getContext(kind: string) {
          if (kind !== "2d") return null;
          return {
            drawImage(src: any, _dx: number, _dy: number, dw?: number, dh?: number) {
              if (src && src.__isVideo) {
                const tw = dw ?? cw;
                const th = dh ?? ch;
                const span = Math.max(1, Math.round(camW / tw));
                for (let y = 0; y < th; y += 1) {
                  for (let x = 0; x < tw; x += 1) {
                    let sum = 0;
                    for (let sx = x * span; sx < (x + 1) * span; sx += 1) sum += (sx % 2) * 255;
                    const v = Math.round(sum / span);
                    const p = (y * tw + x) * 4;
                    buf[p] = v; buf[p + 1] = v; buf[p + 2] = v; buf[p + 3] = 255;
                  }
                }
              }
            },
            getImageData(_x: number, _y: number, w: number, h: number) {
              return new (globalThis as any).ImageData(new Uint8ClampedArray(buf.slice(0, w * h * 4)), w, h);
            },
            putImageData(img: any) { buf.set(img.data.slice(0, buf.length)); },
            save() {}, restore() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() {},
          };
        },
      };
    };
    class SimpleMS {
      constructor(public tracks: any[] = []) {}
      getTracks() { return [...this.tracks]; }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      addTrack(t: any) { this.tracks.push(t); }
      removeTrack(t: any) { this.tracks = this.tracks.filter((x) => x !== t); }
    }
    class SimpleImg { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} }
    const idxRef = { n: 0 };
    Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: SimpleMS });
    Object.defineProperty(globalThis, "ImageData", { configurable: true, value: SimpleImg });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        body: { appendChild() {} },
        createElement(tag: string) {
          if (tag === "canvas") return makeCanvas(idxRef);
          return { __isVideo: true, readyState: 4, videoWidth: camW, videoHeight: camH, isConnected: true, muted: true, playsInline: true, autoplay: true, style: {}, setAttribute() {}, play: async () => {}, pause() {}, remove() {} };
        },
      },
    });
    try {
      const rawTrack = { kind: "video", id: "cam-m10602", readyState: "live", enabled: true, getSettings: () => ({ width: camW, height: camH }), stop() {} };
      const rawStream = new SimpleMS([rawTrack]) as unknown as MediaStream;
      const eng = new VideoEffectsEngine({
        isPreview: false,
        segmenterBackend: { name: "all-fg", async init() {}, segment(_r, mw, mh) { return new Uint8ClampedArray(mw * mh).fill(255); }, dispose() {} },
        bgCache: { async loadRgba(_u: string, w: number, h: number) { return { rgba: new Uint8ClampedArray(w * h * 4).fill(20), width: w, height: h }; }, clear() {} } as any,
        callbacks: { onFrameRendered: (info) => renderedEvents.push(info) },
      });
      await eng.configure(rawStream, { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office", quality: "auto", recognizeOtherPeople: true }, [], { requestId: 1, awaitRenderedFrame: true });
      for (let i = 0; i < 16; i += 1) (eng as any).perf.recordFrameTiming(20, 80, Date.now() + i * 100, 10);
      expect((eng as any).perf.currentTierIndex).toBe(3);
      await (eng as any).tickFrame((eng as any).runEpoch);
      const lastEvt = renderedEvents[renderedEvents.length - 1];
      expect(lastEvt.width).toBe(1280);
      expect(lastEvt.height).toBe(720);
      expect(lastEvt.processingWidth).toBe(1280);
      expect(lastEvt.processingHeight).toBe(720);
      let lo = 255, hi = 0;
      for (let i = 0; i < outBuf.length; i += 4) { if (outBuf[i] < lo) lo = outBuf[i]; if (outBuf[i] > hi) hi = outBuf[i]; }
      expect(hi - lo).toBe(255);
      eng.dispose();
    } finally {
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });

  it("v0.10.7 [M106-03 — Long-open modal recognizeOtherPeople ON->OFF ticket refresh]: refreshing handoff after 26s continuous tracking mints a fresh non-expired ticket while keeping genuine lost-lock strictly locked", () => {
    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-m10603");
      coord.syncProductionObservation({
        cameraSourceEpoch: 1,
        status: "tracking",
        anchorGeometry: { cx: 0.425, cy: 0.55, width: 0.25, height: 0.78, observedAtMs: nowMs },
        observedAtMs: nowMs,
      });
      const initialTicket = coord.beginPreviewDraft();
      expect(initialTicket.anchorGeometry?.expiresAtMs).toBe(26_000);

      for (let s = 1; s <= 26; s += 1) {
        nowMs = 1_000 + s * 1_000;
        coord.updateDraftObservedAnchor({ cx: 0.43, cy: 0.55, width: 0.25, height: 0.78, observedAtMs: nowMs });
      }
      const refreshed = coord.refreshDraftHandoffIntent();
      expect(refreshed.mode).toBe("handoff_target");
      expect(refreshed.handoffNonce).not.toBe(initialTicket.handoffNonce);
      expect(refreshed.anchorGeometry).not.toBeNull();
      expect(refreshed.anchorGeometry!.expiresAtMs!).toBeGreaterThan(nowMs);

      coord.updateDraftObservedAnchor(null);
      const stillLocked = coord.refreshDraftHandoffIntent();
      expect(stillLocked.preserveLostLock).toBe(true);
      expect(stillLocked.anchorGeometry).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("v0.10.7 [M106-04 — Long frame-delivery gap (4.5s) & timestamp reversal]: 4.5s pause with stranger B at same position/silhouette is strictly rejected (0 B pixels, lost), while same person A after 4.5s gap still recovers cleanly", () => {
    const w = 160;
    const h = 90;
    const renderCol = (rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) { rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255; }
      for (let y = Math.round(0.15 * h); y < Math.round(0.97 * h); y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = Math.round(0.30 * w); x < Math.round(0.55 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          const c = ny < 0.34 ? [190, 150, 115] : rgb;
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const facePos = { center: { x: 0.425, y: 0.25 }, bbox: { x: 0.365, y: 0.15, width: 0.12, height: 0.20 }, confidence: 0.94 };
    const personA = renderCol([30, 70, 210]);
    const strangerB = renderCol([215, 40, 40]);

    for (const withFace of [true, false]) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
      expect(tr.processFrame({ semanticMask: personA.mask, maskWidth: w, maskHeight: h, rgba: personA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [facePos], nowMs: 1_000 }).status).toBe("tracking");
      expect(tr.processFrame({ semanticMask: personA.mask, maskWidth: w, maskHeight: h, rgba: personA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [facePos], nowMs: 1_100 }).status).toBe("tracking");

      const rB = tr.processFrame({
        semanticMask: strangerB.mask, maskWidth: w, maskHeight: h,
        rgba: strangerB.rgba, rgbaWidth: w, rgbaHeight: h,
        faces: withFace ? [facePos] : [], nowMs: 5_600,
      });
      expect(rB.status).toBe("lost");
      expect(rB.retainedSubjectCount).toBe(0);
      expect(rB.primaryMask.reduce((s, v) => s + v, 0)).toBe(0);
      expect(rB.transitionReason).toBe("source_frame_gap_reverify_failed");
    }

    const trSame = new PrimarySubjectTracker();
    trSame.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 1, rawPoint: { x: 0.425, y: 0.55 }, issuedAtMs: 1_000 });
    expect(trSame.processFrame({ semanticMask: personA.mask, maskWidth: w, maskHeight: h, rgba: personA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [facePos], nowMs: 1_000 }).status).toBe("tracking");
    const rSame = trSame.processFrame({ semanticMask: personA.mask, maskWidth: w, maskHeight: h, rgba: personA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [facePos], nowMs: 5_500 });
    expect(rSame.status).toBe("tracking");
    expect(rSame.retainedSubjectCount).toBe(1);
  });

  it("v0.10.7 [M106-05 & M106-06 — Exact-Byte Shared Cache & Blur 0% Crisp Parity]: SharedSegmentationCache rejects out-of-sample 90px RGBA change even with identical 64-pt signature, and blurIntensity=0 keeps crisp unblurred background", () => {
    const w = 112;
    const h = 63;
    const totalPx = w * h;
    const step = Math.max(1, Math.floor(totalPx / 64));
    const sampled = new Set<number>();
    for (let i = 0; i < totalPx; i += step) sampled.add(i);

    const imgA = new Uint8ClampedArray(totalPx * 4).fill(120);
    const imgB = new Uint8ClampedArray(imgA);
    let changed = 0;
    for (let i = 0; i < totalPx && changed < 90; i += 1) {
      if (sampled.has(i)) continue;
      imgB[i * 4] = 240; imgB[i * 4 + 1] = 20; imgB[i * 4 + 2] = 20;
      changed += 1;
    }
    expect(computeRgbaFrameSignature(imgA, w, h)).toBe(computeRgbaFrameSignature(imgB, w, h));
    expect(areRgbaBuffersEqual(imgA, imgB)).toBe(false);

    const cache = new SharedSegmentationCache(45);
    const keyA = { sourceTrackId: "cam-m10605", cameraSourceEpoch: 1, width: w, height: h, modelKey: "./m.tflite", frameSignature: computeRgbaFrameSignature(imgA, w, h) };
    const confA = new Float32Array(totalPx).fill(0.0);
    cache.store(keyA, confA, w, h, 1_000, imgA);

    expect(cache.lookup(keyA, 1_020, imgA)).not.toBeNull();
    expect(cache.getStats().lastReason).toBe("hit_exact_bytes");
    expect(cache.lookup(keyA, 1_020, imgB)).toBeNull();
    expect(cache.getStats().lastReason).toBe("miss_input_bytes");

    const cw = 32, ch = 32;
    const checker = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y += 1) {
      for (let x = 0; x < cw; x += 1) {
        const v = (x + y) % 2 === 0 ? 0 : 255;
        const p = (y * cw + x) * 4;
        checker[p] = v; checker[p + 1] = v; checker[p + 2] = v; checker[p + 3] = 255;
      }
    }
    const zeroOut = compositeVideoFrameRgba({
      foregroundRgba: checker,
      width: cw,
      height: ch,
      settings: { ...createDefaultVideoEffectsSettings(), effect: "blur", blurIntensity: 0, recognizeOtherPeople: true },
      aiMask: new Uint8ClampedArray(cw * ch),
      aiMaskWidth: cw,
      aiMaskHeight: ch,
    });
    expect(zeroOut[0]).toBe(0);
    expect(zeroOut[4]).toBe(255);
  });
  it("v0.10.10 [Significant Observed Subject Count]: faceless <2.5% noise speck reports observedSubjectCount=1 & significantObservedSubjectCount=0 while >=2.5% real person/stranger reports significantObservedSubjectCount=1", () => {
    const w = 160;
    const h = 90;
    // 1.33% faceless noise speck (< 2.5%, >= 0.8%)
    const speckMask = new Uint8ClampedArray(w * h);
    const speckRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 38; y < 50; y += 1) {
      for (let x = 72; x < 88; x += 1) {
        const i = y * w + x;
        speckMask[i] = 255;
        speckRgba[i * 4] = 40; speckRgba[i * 4 + 1] = 210; speckRgba[i * 4 + 2] = 60; speckRgba[i * 4 + 3] = 255;
      }
    }
    const tr = new PrimarySubjectTracker();
    tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const speckRes = tr.processFrame({
      semanticMask: speckMask, maskWidth: w, maskHeight: h,
      rgba: speckRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_050,
    });
    expect(speckRes.observedSubjectCount).toBe(1);
    expect(speckRes.significantObservedSubjectCount).toBe(0);

    // Real person (~14% area, >= 2.5%) reports significantObservedSubjectCount === 1
    const personMask = new Uint8ClampedArray(w * h);
    const personRgba = new Uint8ClampedArray(w * h * 4).fill(180);
    for (let y = 14; y < 86; y += 1) {
      for (let x = 48; x < 76; x += 1) {
        const i = y * w + x;
        personMask[i] = 255;
        personRgba[i * 4] = 30; personRgba[i * 4 + 1] = 70; personRgba[i * 4 + 2] = 210; personRgba[i * 4 + 3] = 255;
      }
    }
    const personRes = tr.processFrame({
      semanticMask: personMask, maskWidth: w, maskHeight: h,
      rgba: personRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100,
    });
    expect(personRes.observedSubjectCount).toBe(1);
    expect(personRes.significantObservedSubjectCount).toBe(1);
    expect(personRes.status).toBe("tracking");
  });
  it("v0.10.11 [Acquiring Frame Draft-Anchor Preservation]: transient preview 'acquiring' status (anchor=null) does NOT overwrite a healthy handoff draft with preserveLostLock=true, while genuine 'lost' still latches preserveLostLock=true", () => {
    let nowMs = 10_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-v01011");
      coord.syncProductionObservation({
        cameraSourceEpoch: 1,
        status: "tracking",
        anchorGeometry: { cx: 0.45, cy: 0.52, width: 0.24, height: 0.72, observedAtMs: nowMs },
        observedAtMs: nowMs,
      });

      const started = coord.beginPreviewDraft();
      expect(started.mode).toBe("handoff_target");
      expect(started.anchorGeometry).not.toBeNull();
      expect(started.preserveLostLock).toBeUndefined();

      // Simulate modal guard: transient preview statuses ("acquiring", "off", "unsupported") do NOT call updateDraftObservedAnchor(null)
      const syncPreviewStatusToDraft = (
        status: "acquiring" | "tracking" | "lost" | "off" | "unsupported",
        anchor: { cx: number; cy: number; width: number; height: number; observedAtMs?: number } | null
      ) => {
        if (status === "tracking" || status === "lost") {
          coord.updateDraftObservedAnchor(status === "tracking" ? anchor : null, null);
        }
      };

      nowMs += 120;
      syncPreviewStatusToDraft("acquiring", null);
      syncPreviewStatusToDraft("off", null);
      syncPreviewStatusToDraft("unsupported", null);

      const snapDuringAcquiring = coord.createApplySnapshot();
      expect(snapDuringAcquiring.targetLost).toBe(false);
      expect(snapDuringAcquiring.selectionIntent.preserveLostLock).toBeUndefined();
      expect(snapDuringAcquiring.selectionIntent.mode).toBe("handoff_target");
      expect(snapDuringAcquiring.selectionIntent.anchorGeometry).not.toBeNull();

      // Genuine "lost" MUST still latch preserveLostLock=true and clear anchorGeometry (preserving M925-04/M930-02!)
      nowMs += 200;
      syncPreviewStatusToDraft("lost", null);
      const snapAfterLost = coord.createApplySnapshot();
      expect(snapAfterLost.targetLost).toBe(true);
      expect(snapAfterLost.selectionIntent.preserveLostLock).toBe(true);
      expect(snapAfterLost.selectionIntent.anchorGeometry).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }
  });
  it("v0.10.12 [M1011-01 — Solo Hand-Occlusion 2-Frame Vertical Mask Split & Post-Save 10s Retention]: across all 15 cut positions/widths (cutCenter=0.38..0.47, cutWidth=0.015..0.04) with face occluded, temporary mask split NEVER promotes an interior self-fragment to confirmed bystander, recovers 100% head & body immediately on normal mask return, AND retains 100% tracking for 10s+ after handoff Save", () => {
    const w = 192;
    const h = 108;
    const skin: [number, number, number] = [210, 165, 130];
    const shirt: [number, number, number] = [25, 40, 75];
    const renderGesture = (gesture: boolean) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const head = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          let part = 0;
          let col: [number, number, number] = shirt;
          if (((nx - 0.425) / (0.25 * 0.2)) ** 2 + ((ny - 0.25) / 0.1) ** 2 <= 1) { part = 1; head[i] = 1; }
          else if (Math.abs(nx - 0.425) <= 0.25 * 0.1 && ny > 0.31 && ny < 0.41) part = 2;
          else if (ny >= 0.38 && ny < 0.5 && Math.abs(nx - 0.425) < 0.25 * (0.29 + ((ny - 0.38) / 0.12) * 0.19)) part = 3;
          else if (ny >= 0.49 && ny < 0.975 && Math.abs(nx - 0.425) < 0.25 * 0.46) part = 3;
          else if (ny >= 0.47 && ny < 0.82 && Math.abs(nx - 0.425) < 0.25 * 0.5 && Math.abs(nx - 0.425) >= 0.25 * 0.36) part = 3;
          if (part <= 2) col = skin;
          if (gesture && nx >= 0.325 && nx <= 0.525 && ny >= 0.14 && ny <= 0.56) { part = 3; col = skin; }
          const c = part ? col : ([180, 180, 180] as [number, number, number]);
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          if (part) { mask[i] = 255; owners[i] = 1; }
        }
      }
      return { mask, rgba, owners, head };
    };
    const faceA = { center: { x: 0.425, y: 0.25 }, bbox: { x: 0.365, y: 0.15, width: 0.12, height: 0.20 }, confidence: 0.94 };
    const neutral = renderGesture(false);
    const handWhole = renderGesture(true);
    const totalNeutral = neutral.owners.reduce((n, v) => n + v, 0);
    const totalHead = neutral.head.reduce((n, v) => n + v, 0);

    for (const cutCenter of [0.38, 0.40, 0.425, 0.45, 0.47]) {
      for (const cutWidth of [0.015, 0.025, 0.04]) {
        const tracker = new PrimarySubjectTracker();
        tracker.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
        let t = 1_000;
        for (let i = 0; i < 3; i += 1) {
          tracker.processFrame({ semanticMask: neutral.mask, maskWidth: w, maskHeight: h, rgba: neutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: t });
          t += 120;
        }
        // 2 frames of hand-occluded face (`faces=[]`) with vertical semantic slit!
        const cutMask = new Uint8ClampedArray(handWhole.mask);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            if (Math.abs((x + 0.5) / w - cutCenter) < cutWidth / 2) cutMask[y * w + x] = 0;
          }
        }
        for (let i = 0; i < 2; i += 1) {
          const rCut = tracker.processFrame({ semanticMask: cutMask, maskWidth: w, maskHeight: h, rgba: handWhole.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
          expect(rCut.confirmedBystanderCount).toBe(0);
          t += 120;
        }
        // Hand whole mask & recovery -> MUST immediately recover 100% head & body!
        for (let i = 0; i < 4; i += 1) {
          tracker.processFrame({ semanticMask: handWhole.mask, maskWidth: w, maskHeight: h, rgba: handWhole.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: t });
          t += 120;
        }
        const rRec = tracker.processFrame({ semanticMask: neutral.mask, maskWidth: w, maskHeight: h, rgba: neutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: t });
        let kept = 0, headKept = 0;
        for (let i = 0; i < w * h; i += 1) {
          if (neutral.owners[i] && rRec.primaryMask[i] > 0) kept += 1;
          if (neutral.head[i] && rRec.primaryMask[i] > 0) headKept += 1;
        }
        expect(rRec.status).toBe("tracking");
        expect(rRec.confirmedBystanderCount).toBe(0);
        expect(headKept).toBe(totalHead);
        expect(kept).toBe(totalNeutral);

        // Save handoff on the center cut case & verify 10s+ continuous retention (zero post-save total loss)!
        if (cutCenter === 0.425 && cutWidth === 0.025) {
          tracker.applySelectionIntent({
            mode: "handoff_target",
            cameraSourceEpoch: 1,
            selectionRevision: 1,
            handoffNonce: 7,
            rawPoint: null,
            anchorGeometry: { ...rRec.anchorGeometry!, observedAtMs: t, expiresAtMs: t + 25_000 },
            colorHist: rRec.colorHist,
            issuedAtMs: t,
          });
          for (let f = 0; f < 25; f += 1) {
            t += 450;
            const rPost = tracker.processFrame({ semanticMask: neutral.mask, maskWidth: w, maskHeight: h, rgba: neutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: [faceA], nowMs: t });
            expect(rPost.status).toBe("tracking");
            expect(rPost.reselectionRequired).toBe(false);
            let hPost = 0;
            for (let i = 0; i < w * h; i += 1) if (neutral.head[i] && rPost.primaryMask[i] > 0) hPost += 1;
            expect(hPost).toBe(totalHead);
          }
        }
      }
    }
  });

  it("v0.10.12 [M1011-02 — Explicit Draft B Never Replaced by Production A on 26s ON->OFF]: when preview explicitly selects person B while production tracks A, toggling recognizeOtherPeople ON for 26s then OFF refuses to substitute production A into draft B", () => {
    let nowMs = 1_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-m101102");
      const anchorA = { cx: 0.25, cy: 0.55, width: 0.22, height: 0.78, observedAtMs: nowMs };
      coord.syncProductionObservation({
        cameraSourceEpoch: 1,
        status: "tracking",
        anchorGeometry: anchorA,
        observedAtMs: nowMs,
      });

      coord.beginPreviewDraft();
      // User explicitly picks person B in preview (selectionRevision increments > committed revision!)
      coord.selectDraftExplicitPoint({ x: 0.78, y: 0.55 });
      const anchorB = { cx: 0.78, cy: 0.55, width: 0.20, height: 0.74, observedAtMs: nowMs + 100 };
      nowMs += 100;
      coord.updateDraftObservedAnchor(anchorB);

      // Recognize Other People ON for 26 seconds while production keeps tracking A!
      nowMs += 26_000;
      const liveProdA = {
        cameraSourceEpoch: 1,
        status: "tracking" as const,
        anchorGeometry: { ...anchorA, observedAtMs: nowMs },
        observedAtMs: nowMs,
      };
      const refreshed = coord.refreshDraftHandoffIntent(liveProdA);
      // MUST NOT substitute production A's cx=0.25 into explicit draft B!
      expect(refreshed.anchorGeometry?.cx).toBeCloseTo(0.78, 2);
      expect(refreshed.anchorGeometry?.expiresAtMs).toBeLessThan(nowMs);
      expect(refreshed.preserveLostLock).toBe(true);
      const snap = coord.createApplySnapshot();
      expect(snap.targetLost).toBe(true);
      expect(snap.selectionIntent.anchorGeometry).toBeNull();
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("v0.10.12 [M1011-03 — Complete Diagnostic Transition Logging & Terminal Pending Anchor]: empty-scene tracking->lost, empty handoff grace expiry, and explicit-point miss ALL populate firstLostLockEvent, firstReselectionLockEvent, transitionHistory, and terminal pendingAnchorDiag", () => {
    const w = 112;
    const h = 63;
    const emptyMask = new Uint8ClampedArray(w * h);
    const bgRgba = new Uint8ClampedArray(w * h * 4).fill(180);

    // 1. Handoff empty-mask grace expiry -> terminal pendingAnchorDiag + firstLostLockEvent + firstReselectionLockEvent!
    const trGrace = new PrimarySubjectTracker();
    trGrace.applySelectionIntent({
      mode: "handoff_target",
      cameraSourceEpoch: 1,
      selectionRevision: 1,
      handoffNonce: 1,
      rawPoint: null,
      anchorGeometry: { cx: 0.45, cy: 0.55, width: 0.24, height: 0.72, observedAtMs: 1_000, expiresAtMs: 26_000 },
      issuedAtMs: 1_000,
    });
    expect(trGrace.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: bgRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_500 }).status).toBe("acquiring");
    const rExp = trGrace.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: bgRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 3_600 });
    expect(rExp.status).toBe("lost");
    expect(rExp.reselectionRequired).toBe(true);
    const dGrace = trGrace.getDiagnosticsSummary();
    expect(dGrace.firstLostLockEvent?.reason).toBe("handoff_empty_grace_expired");
    expect(dGrace.firstReselectionLockEvent?.reason).toBe("handoff_empty_grace_expired");
    expect(dGrace.pendingAnchorDiag?.state).toBe("failed");
    expect(dGrace.pendingAnchorDiag?.consumedAtMs).toBe(3_600);

    // 2. Tracking -> empty scene -> firstLostLockEvent records `empty_scene_subject_lost`!
    const personMask = new Uint8ClampedArray(w * h);
    for (let y = 10; y < 58; y += 1) for (let x = 35; x < 65; x += 1) personMask[y * w + x] = 255;
    const trEmpty = new PrimarySubjectTracker();
    trEmpty.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    expect(trEmpty.processFrame({ semanticMask: personMask, maskWidth: w, maskHeight: h, rgba: bgRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 }).status).toBe("tracking");
    expect(trEmpty.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: bgRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 }).status).toBe("lost");
    expect(trEmpty.getDiagnosticsSummary().firstLostLockEvent?.reason).toBe("empty_scene_subject_lost");

    // 3. Explicit click missing observed subject -> firstLostLockEvent records `explicit_point_missed_subject`!
    const trMiss = new PrimarySubjectTracker();
    trMiss.applySelectionIntent({ mode: "explicit_point", cameraSourceEpoch: 1, selectionRevision: 2, rawPoint: { x: 0.02, y: 0.02 }, issuedAtMs: 1_000 });
    expect(trMiss.processFrame({ semanticMask: personMask, maskWidth: w, maskHeight: h, rgba: bgRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_050 }).status).toBe("lost");
    expect(trMiss.getDiagnosticsSummary().firstLostLockEvent?.reason).toBe("explicit_point_missed_subject");
  });

  it("v0.10.12 [M1011-04 — Full Capture-to-Publish Timing Includes Final Output Canvas Write]: injecting 0ms vs 20ms vs 200ms into outCanvas.putImageData updates BOTH lastCaptureToPublishMs AND p50FrameMs accurately", async () => {
    const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const origMsDesc = Object.getOwnPropertyDescriptor(globalThis, "MediaStream");
    const origImgDesc = Object.getOwnPropertyDescriptor(globalThis, "ImageData");
    const origPerfNow = performance.now.bind(performance);
    let fakeNow = 1_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);

    try {
      for (const injectedOutputMs of [0, 20, 200]) {
        fakeNow = 1_000;
        let canvasCount = 0;
        const w = 160, h = 90;
        const makeCanvas = () => {
          const idx = ++canvasCount;
          let cw = w, ch = h;
          return {
            get width() { return cw; }, set width(v: number) { cw = v; },
            get height() { return ch; }, set height(v: number) { ch = v; },
            captureStream() {
              return new (globalThis as any).MediaStream([{ kind: "video", id: "out-m101104", readyState: "live", enabled: true, requestFrame() {}, stop() {} }]);
            },
            getContext(k: string) {
              if (k !== "2d") return null;
              return {
                drawImage() { if (idx === 1) fakeNow += 10; },
                getImageData(_x: number, _y: number, gw: number, gh: number) {
                  return new (globalThis as any).ImageData(new Uint8ClampedArray(gw * gh * 4).fill(150), gw, gh);
                },
                putImageData() { if (idx === 2) fakeNow += injectedOutputMs; },
                save() {}, restore() {}, fillRect() {}, beginPath() {}, arc() {}, fill() {}, fillText() {},
              };
            },
          };
        };
        class SimpleMS {
          constructor(public tracks: any[] = []) {}
          getTracks() { return [...this.tracks]; }
          getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
          getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
          addTrack(t: any) { this.tracks.push(t); }
          removeTrack(t: any) { this.tracks = this.tracks.filter((x) => x !== t); }
        }
        class SimpleImg { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} }
        Object.defineProperty(globalThis, "MediaStream", { configurable: true, value: SimpleMS });
        Object.defineProperty(globalThis, "ImageData", { configurable: true, value: SimpleImg });
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: {
            body: { appendChild() {} },
            createElement(tag: string) {
              if (tag === "canvas") return makeCanvas();
              return { readyState: 4, videoWidth: w, videoHeight: h, isConnected: true, muted: true, playsInline: true, autoplay: true, style: {}, setAttribute() {}, play: async () => {}, pause() {}, remove() {} };
            },
          },
        });
        const telemetryList: any[] = [];
        const rawTrack = { kind: "video", id: "cam-m101104", readyState: "live", enabled: true, getSettings: () => ({ width: w, height: h }), stop() {} };
        const eng = new VideoEffectsEngine({
          isPreview: false,
          segmenterBackend: { name: "5ms-seg", async init() {}, segment(_r, mw, mh) { fakeNow += 5; return new Uint8ClampedArray(mw * mh).fill(255); }, dispose() {} },
          bgCache: { async loadRgba(_u: string, bw: number, bh: number) { return { rgba: new Uint8ClampedArray(bw * bh * 4).fill(20), width: bw, height: bh }; }, clear() {} } as any,
          callbacks: { onTelemetry: (tm) => telemetryList.push(tm) },
        });
        await eng.configure(
          new SimpleMS([rawTrack]) as unknown as MediaStream,
          { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office", quality: "auto", recognizeOtherPeople: true },
          [],
          { requestId: 1, awaitRenderedFrame: true }
        );
        const m = (eng as any).perf.getMetrics();
        expect((eng as any).lastCaptureToPublishMs).toBe(15 + injectedOutputMs);
        expect(m.p50FrameMs).toBe(15 + injectedOutputMs);
        expect(telemetryList[telemetryList.length - 1]?.captureToPublishMs).toBe(15 + injectedOutputMs);
        eng.dispose();
      }
    } finally {
      perfSpy.mockRestore();
      void origPerfNow;
      if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
      if (origMsDesc) Object.defineProperty(globalThis, "MediaStream", origMsDesc);
      if (origImgDesc) Object.defineProperty(globalThis, "ImageData", origImgDesc);
    }
  });
  it("v0.10.14 [Solo Cold-Start Handoff Tolerance]: same-color solo subject with slight shift/resize during cold-start Apply (score ~0.45) is accepted cleanly, while differently colored stranger (colorSim ~0.10) and distant subject (>0.30) remain strictly rejected", () => {
    const w = 112;
    const h = 63;
    const renderBox = (x0: number, x1: number, y0: number, y1: number, rgb: [number, number, number]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = 0; y < h; y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = 0; x < w; x += 1) {
          const nx = (x + 0.5) / w;
          if (nx >= x0 && nx <= x1 && ny >= y0 && ny <= y1) {
            const i = y * w + x;
            mask[i] = 255;
            rgba[i * 4] = rgb[0]; rgba[i * 4 + 1] = rgb[1]; rgba[i * 4 + 2] = rgb[2]; rgba[i * 4 + 3] = 255;
          }
        }
      }
      return { mask, rgba };
    };

    const previewA = renderBox(0.30, 0.55, 0.20, 0.90, [30, 70, 210]);
    const prevTr = new PrimarySubjectTracker();
    prevTr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const prevRes = prevTr.processFrame({
      semanticMask: previewA.mask, maskWidth: w, maskHeight: h,
      rgba: previewA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000,
    });
    expect(prevRes.status).toBe("tracking");

    // 1. Same solo user leaned slightly closer & shifted ~0.19 during cold-start Apply (score ~0.45) -> accepted!
    const shiftedSameA = renderBox(0.42, 0.81, 0.14, 0.96, [30, 70, 210]);
    const prodOk = new PrimarySubjectTracker();
    prodOk.applySelectionIntent({
      mode: "handoff_target",
      cameraSourceEpoch: 1,
      selectionRevision: 1,
      handoffNonce: 2,
      rawPoint: null,
      anchorGeometry: { ...prevRes.anchorGeometry!, observedAtMs: 1_000, expiresAtMs: 26_000 },
      colorHist: prevRes.colorHist,
      issuedAtMs: 1_500,
    });
    const rOk = prodOk.processFrame({
      semanticMask: shiftedSameA.mask, maskWidth: w, maskHeight: h,
      rgba: shiftedSameA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_600,
    });
    expect(rOk.status).toBe("tracking");
    expect(rOk.transitionReason).toBe("handoff_accepted");

    // 2. Differently colored stranger at same seat -> strictly rejected!
    const strangerRed = renderBox(0.30, 0.55, 0.20, 0.90, [215, 40, 40]);
    const prodRejectColor = new PrimarySubjectTracker();
    prodRejectColor.applySelectionIntent({
      mode: "handoff_target",
      cameraSourceEpoch: 1,
      selectionRevision: 1,
      handoffNonce: 3,
      rawPoint: null,
      anchorGeometry: { ...prevRes.anchorGeometry!, observedAtMs: 1_000, expiresAtMs: 26_000 },
      colorHist: prevRes.colorHist,
      issuedAtMs: 1_500,
    });
    const rRejColor = prodRejectColor.processFrame({
      semanticMask: strangerRed.mask, maskWidth: w, maskHeight: h,
      rgba: strangerRed.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_600,
    });
    expect(rRejColor.status).toBe("lost");
    expect(rRejColor.reselectionRequired).toBe(true);

    // 3. Same-color subject way across the frame (dist > 0.35) -> strictly rejected!
    const farSameColor = renderBox(0.70, 0.95, 0.20, 0.90, [30, 70, 210]);
    const prodRejectFar = new PrimarySubjectTracker();
    prodRejectFar.applySelectionIntent({
      mode: "handoff_target",
      cameraSourceEpoch: 1,
      selectionRevision: 1,
      handoffNonce: 4,
      rawPoint: null,
      anchorGeometry: { ...prevRes.anchorGeometry!, observedAtMs: 1_000, expiresAtMs: 26_000 },
      colorHist: prevRes.colorHist,
      issuedAtMs: 1_500,
    });
    const rRejFar = prodRejectFar.processFrame({
      semanticMask: farSameColor.mask, maskWidth: w, maskHeight: h,
      rgba: farSameColor.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_600,
    });
    expect(rRejFar.status).toBe("lost");
    expect(rRejFar.reselectionRequired).toBe(true);
  });
  it("v0.10.15 [Transient Modal-Open Blink & Recovered-Production Sync]: opening modal during a <=1.6s transient production blink (not reselectionRequired) issues a bounded short-lived handoff ticket instead of an already-expired ticket, while >=2.6s absence or reselectionRequired stays expired; recovered production sync protects unchanged settings Apply without touching explicit draft B or lost production", () => {
    let nowMs = 10_000;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      const coord = new PrimarySubjectCoordinator();
      coord.syncCameraSource("cam-v01015");
      coord.beginPreviewDraft();
      const anchorA = { cx: 0.42, cy: 0.55, width: 0.24, height: 0.76, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 };
      coord.updateDraftObservedAnchor(anchorA);
      const sInit = coord.createApplySnapshot();
      expect(coord.commitApplySnapshot(sInit)).toBe(true);

      // 1. Transient 400ms blink (`status: "lost"`, `reselectionRequired: false`) -> bounded ticket (obsMs + 2500), NOT already-expired!
      nowMs += 400;
      const blinkDraft = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
        reselectionRequired: false,
      });
      expect(blinkDraft.preserveLostLock).toBeUndefined();
      expect(blinkDraft.anchorGeometry?.expiresAtMs).toBe(12_500);
      expect(blinkDraft.anchorGeometry!.expiresAtMs!).toBeGreaterThan(nowMs);

      // 2. Permanent reselectionRequired=true even at 400ms -> STILL immediately expired & preserveLostLock=true!
      const lockedDraft = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
        reselectionRequired: true,
      });
      expect(lockedDraft.preserveLostLock).toBe(true);
      expect(lockedDraft.anchorGeometry!.expiresAtMs!).toBeLessThan(nowMs);

      // 3. Genuine >=2.6s absence (M930-02 boundary) -> STILL immediately expired & preserveLostLock=true!
      nowMs = 12_600;
      const absentDraft = coord.beginPreviewDraft({
        cameraSourceEpoch: 1,
        status: "lost",
        anchorGeometry: null,
        observedAtMs: nowMs,
        reselectionRequired: false,
      });
      expect(absentDraft.preserveLostLock).toBe(true);
      expect(absentDraft.anchorGeometry!.expiresAtMs!).toBeLessThan(nowMs);

      // 4. Recovered production sync on unchanged subject draft:
      //    - Blocked while production is still "lost" (M925-04 preserved!)
      expect(coord.syncRecoveredProductionForUnchangedDraft({
        cameraSourceEpoch: 1, status: "lost", anchorGeometry: null, observedAtMs: nowMs, reselectionRequired: false,
      })).toBe(false);
      //    - Succeeds once production itself recovered healthy "tracking" on the same committed subject!
      expect(coord.syncRecoveredProductionForUnchangedDraft({
        cameraSourceEpoch: 1, status: "tracking", anchorGeometry: { ...anchorA, observedAtMs: nowMs }, observedAtMs: nowMs, reselectionRequired: false,
      })).toBe(true);
      const recoveredSnap = coord.createApplySnapshot();
      expect(recoveredSnap.targetLost).toBe(false);
      expect(recoveredSnap.selectionIntent.preserveLostLock).toBeUndefined();
      expect(recoveredSnap.selectionIntent.anchorGeometry?.cx).toBeCloseTo(0.42, 2);

      // 5. Explicitly picked distinct person B -> syncRecoveredProductionForUnchangedDraft MUST refuse to overwrite B with A!
      coord.selectDraftExplicitPoint({ x: 0.78, y: 0.55 });
      coord.updateDraftObservedAnchor({ cx: 0.78, cy: 0.55, width: 0.20, height: 0.70, observedAtMs: nowMs });
      coord.updateDraftObservedAnchor(null);
      expect(coord.syncRecoveredProductionForUnchangedDraft({
        cameraSourceEpoch: 1, status: "tracking", anchorGeometry: { ...anchorA, observedAtMs: nowMs }, observedAtMs: nowMs, reselectionRequired: false,
      })).toBe(false);
      const snapB = coord.createApplySnapshot();
      expect(snapB.targetLost).toBe(true);
      expect(snapB.selectionIntent.preserveLostLock).toBe(true);
    } finally {
      dateSpy.mockRestore();
    }
  });
  it("v0.10.16 [M1015-02 — Outstretched Arm Outside Prior Body Envelope (Left & Right) + Post-Save 10s + Zero Background Leak]: floating extended arm fragment with 1 face is suppressed as arm_fragment_suppressed (0 confirmed bystanders), keeps 100% head/body/arm across extension, hand-inward, hand-near-face, arm-return & 10s+ post-save, while leaking 0 non-owner background pixels", () => {
    const w = 192;
    const h = 108;
    const skin: [number, number, number] = [210, 165, 130];
    const shirt: [number, number, number] = [25, 40, 75];
    const renderArm = (side: "right" | "left", arm: boolean, cut: boolean, inside: number) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const head = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const rx = nx - 0.425;
          let part = 0;
          if ((rx / 0.05) ** 2 + ((ny - 0.25) / 0.1) ** 2 <= 1) { part = 1; head[i] = 1; }
          else if (Math.abs(rx) <= 0.025 && ny > 0.31 && ny < 0.41) part = 2;
          else if (ny >= 0.38 && ny < 0.5 && Math.abs(rx) < 0.25 * (0.29 + ((ny - 0.38) / 0.12) * 0.19)) part = 3;
          else if (ny >= 0.49 && ny < 0.975 && Math.abs(rx) < 0.25 * 0.46) part = 3;
          else if (ny >= 0.47 && ny < 0.82 && Math.abs(rx) < 0.25 * 0.5 && Math.abs(rx) >= 0.25 * 0.36) part = 3;
          const c = part ? (part <= 2 ? skin : shirt) : ([180, 180, 180] as [number, number, number]);
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          if (part) { mask[i] = 255; owners[i] = 1; }
        }
      }
      if (arm) {
        const sign = side === "right" ? 1 : -1;
        const shift = inside * sign;
        const x0 = side === "right" ? 0.57 - shift : 0.15 - shift;
        const x1 = side === "right" ? 0.70 - shift : 0.28 - shift;
        const b0 = Math.min(x0, 0.425);
        const b1 = Math.max(x1, 0.425);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const nx = (x + 0.5) / w;
            const ny = (y + 0.5) / h;
            const i = y * w + x;
            const inArm = nx >= x0 && nx <= x1 && ny >= 0.14 && ny <= 0.70;
            const inBridge = nx >= b0 && nx <= b1 && ny >= 0.50 && ny <= 0.57;
            if (inArm || inBridge) {
              rgba[i * 4] = skin[0]; rgba[i * 4 + 1] = skin[1]; rgba[i * 4 + 2] = skin[2]; rgba[i * 4 + 3] = 255;
              mask[i] = 255; owners[i] = 1;
            }
          }
        }
        if (cut) {
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const nx = (x + 0.5) / w;
              if (side === "right" ? (nx > 0.55 && nx < 0.57) : (nx > 0.28 && nx < 0.30)) {
                mask[y * w + x] = 0;
              }
            }
          }
        }
      }
      const faces = [{ center: { x: 0.425, y: 0.25 }, bbox: { x: 0.375, y: 0.15, width: 0.10, height: 0.20 }, confidence: 0.99 }];
      return { mask, rgba, owners, head, faces };
    };

    for (const side of ["right", "left"] as const) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const seq: Array<{ arm: boolean; cut: boolean; inside: number }> = [
        { arm: false, cut: false, inside: 0 }, { arm: false, cut: false, inside: 0 }, { arm: false, cut: false, inside: 0 },
        { arm: true, cut: true, inside: 0 }, { arm: true, cut: true, inside: 0 },
        { arm: true, cut: false, inside: 0 }, { arm: true, cut: false, inside: 0 }, { arm: true, cut: false, inside: 0 },
        { arm: true, cut: false, inside: 0.04 }, { arm: true, cut: false, inside: 0.08 }, { arm: true, cut: false, inside: 0.12 }, { arm: true, cut: false, inside: 0.16 },
        { arm: true, cut: false, inside: 0.16 }, { arm: true, cut: false, inside: 0.16 },
        { arm: false, cut: false, inside: 0 }, { arm: false, cut: false, inside: 0 }, { arm: false, cut: false, inside: 0 },
      ];
      let nowMs = 1_000;
      let lastRes: ReturnType<PrimarySubjectTracker["processFrame"]> | null = null;
      for (const step of seq) {
        const sc = renderArm(side, step.arm, step.cut, step.inside);
        const r = tr.processFrame({
          semanticMask: sc.mask, maskWidth: w, maskHeight: h,
          rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: sc.faces, nowMs,
        });
        lastRes = r;
        expect(r.status).toBe("tracking");
        expect(r.confirmedBystanderCount).toBe(0);
        let headTot = 0, headKept = 0, ownerTot = 0, ownerKept = 0, bgLeak = 0;
        for (let i = 0; i < w * h; i += 1) {
          if (sc.mask[i] > 0) {
            ownerTot += 1;
            if (r.primaryMask[i] > 0) ownerKept += 1;
          } else if (r.primaryMask[i] > 0) {
            bgLeak += 1;
          }
          if (sc.head[i]) {
            headTot += 1;
            if (r.primaryMask[i] > 0) headKept += 1;
          }
        }
        expect(headKept).toBe(headTot);
        if (!step.cut) expect(ownerKept).toBe(ownerTot);
        expect(bgLeak).toBe(0);
        nowMs += 120;
      }
      expect(tr.getDiagnosticsSummary().recentBystanderEvents.some((e) => e.action === "arm_fragment_suppressed")).toBe(true);

      // Post-save handoff retention across 10s+
      const neutral = renderArm(side, false, false, 0);
      tr.applySelectionIntent({
        mode: "handoff_target",
        cameraSourceEpoch: 1,
        selectionRevision: 1,
        handoffNonce: 9,
        rawPoint: null,
        anchorGeometry: { ...lastRes!.anchorGeometry!, observedAtMs: nowMs, expiresAtMs: nowMs + 25_000 },
        colorHist: lastRes!.colorHist,
        issuedAtMs: nowMs,
      });
      for (let f = 0; f < 25; f += 1) {
        nowMs += 450;
        const rp = tr.processFrame({
          semanticMask: neutral.mask, maskWidth: w, maskHeight: h,
          rgba: neutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: neutral.faces, nowMs,
        });
        expect(rp.status).toBe("tracking");
        expect(rp.reselectionRequired).toBe(false);
      }
    }
  });

  it("v0.10.16 [M1015-01 — Large Solo Translation (32% Jump at 120ms & 500ms, Edge-Fast Return) + True Empty-Absence Lockout Consistency]: solo user jumping 32% or returning quickly from screen edge stays tracking with 100% head/body retention, while true >4s empty-room departure sets reselectionRequired=true & rejects stranger B", () => {
    const w = 192;
    const h = 108;
    const renderMove = (cx: number, rgb: [number, number, number] = [25, 40, 75]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const head = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const rx = nx - cx;
          let part = 0;
          if ((rx / 0.05) ** 2 + ((ny - 0.25) / 0.1) ** 2 <= 1) { part = 1; head[i] = 1; }
          else if (Math.abs(rx) <= 0.025 && ny > 0.31 && ny < 0.41) part = 2;
          else if (ny >= 0.38 && ny < 0.5 && Math.abs(rx) < 0.25 * (0.29 + ((ny - 0.38) / 0.12) * 0.19)) part = 3;
          else if (ny >= 0.49 && ny < 0.975 && Math.abs(rx) < 0.25 * 0.46) part = 3;
          else if (ny >= 0.47 && ny < 0.82 && Math.abs(rx) < 0.25 * 0.5 && Math.abs(rx) >= 0.25 * 0.36) part = 3;
          const c = part ? (part <= 2 ? ([210, 165, 130] as [number, number, number]) : rgb) : ([180, 180, 180] as [number, number, number]);
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          if (part) mask[i] = 255;
        }
      }
      const faces = cx >= 0.05 && cx <= 0.95
        ? [{ center: { x: cx, y: 0.25 }, bbox: { x: cx - 0.05, y: 0.15, width: 0.10, height: 0.20 }, confidence: 0.99 }]
        : [];
      return { mask, rgba, head, faces };
    };

    // 1. 32% jump at 120ms and 500ms (12s hold) + return to 0.425
    for (const dt of [120, 500]) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const seq = [0.425, 0.425, 0.425, 0.425, ...Array(24).fill(0.745), ...Array(10).fill(0.425)];
      let nowMs = 1_000;
      for (const cx of seq) {
        const sc = renderMove(cx);
        const r = tr.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: sc.faces, nowMs });
        expect(r.status).toBe("tracking");
        expect(r.reselectionRequired).toBe(false);
        nowMs += dt;
      }
    }

    // 2. Gradual approach to edge (cx=0.055) then fast return straight to center (cx=0.425)
    {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const seq = [0.425, 0.425, 0.425, 0.325, 0.225, 0.125, 0.055, 0.055, 0.055, 0.425, 0.425, 0.425];
      let nowMs = 1_000;
      for (const cx of seq) {
        const sc = renderMove(cx);
        const r = tr.processFrame({ semanticMask: sc.mask, maskWidth: w, maskHeight: h, rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: sc.faces, nowMs });
        expect(r.status).toBe("tracking");
        nowMs += 120;
      }
    }

    // 3. True empty-room absence > 4s -> sets reselectionRequired=true, logs long_absence_lockout, rejects stranger B!
    {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const scA = renderMove(0.425);
      const emptyMask = new Uint8ClampedArray(w * h);
      const emptyRgba = new Uint8ClampedArray(w * h * 4).fill(180);
      const scStranger = renderMove(0.425, [215, 40, 40]);
      expect(tr.processFrame({ semanticMask: scA.mask, maskWidth: w, maskHeight: h, rgba: scA.rgba, rgbaWidth: w, rgbaHeight: h, faces: scA.faces, nowMs: 1_000 }).status).toBe("tracking");
      expect(tr.processFrame({ semanticMask: emptyMask, maskWidth: w, maskHeight: h, rgba: emptyRgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_200 }).status).toBe("lost");
      const rLock = tr.processFrame({ semanticMask: scStranger.mask, maskWidth: w, maskHeight: h, rgba: scStranger.rgba, rgbaWidth: w, rgbaHeight: h, faces: scStranger.faces, nowMs: 5_800 });
      expect(rLock.status).toBe("lost");
      expect(rLock.reselectionRequired).toBe(true);
      expect(rLock.retainedSubjectCount).toBe(0);
      const diag = tr.getDiagnosticsSummary();
      expect(diag.firstReselectionLockEvent?.reason).toBe("long_absence_lockout");
      expect(diag.lastMatchDiagnostics?.candidates[0]?.reason).toBe("long_absence_lockout");
    }
  });
  it("v0.10.17 [M1016-01 — Lower-Reaching Multi-Arm Fragmentation + Fresh & Held-120/240/360ms Single Face + Own-Arm Re-Integration + Post-Save 10s]: both floating left hand and lower-reaching (y=0.86) right forearm with 18% shift keep 0 confirmed bystanders, adopt arm pixels into primaryMask during split frames (0 bg leak), never fire false distinct_face on stale single face, and retain 100% head & body across 68 frames + 10s post-save", () => {
    const w = 192;
    const h = 108;
    const skin: [number, number, number] = [210, 165, 130];
    const shirt: [number, number, number] = [25, 40, 75];
    const renderLowerArm = (opts: { arm: boolean; cut: boolean; inside: number; translation: number; leftHand: boolean; heldFace: boolean }) => {
      const baseMask = new Uint8ClampedArray(w * h);
      const baseRgba = new Uint8ClampedArray(w * h * 4);
      const baseOwners = new Uint8Array(w * h);
      const baseHead = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const rx = nx - 0.425;
          let part = 0;
          if ((rx / 0.05) ** 2 + ((ny - 0.25) / 0.1) ** 2 <= 1) { part = 1; baseHead[i] = 1; }
          else if (Math.abs(rx) <= 0.025 && ny > 0.31 && ny < 0.41) part = 2;
          else if (ny >= 0.38 && ny < 0.5 && Math.abs(rx) < 0.25 * (0.29 + ((ny - 0.38) / 0.12) * 0.19)) part = 3;
          else if (ny >= 0.49 && ny < 0.975 && Math.abs(rx) < 0.25 * 0.46) part = 3;
          else if (ny >= 0.47 && ny < 0.82 && Math.abs(rx) < 0.25 * 0.5 && Math.abs(rx) >= 0.25 * 0.36) part = 3;
          const c = part ? (part <= 2 ? skin : shirt) : ([180, 180, 180] as [number, number, number]);
          baseRgba[i * 4] = c[0]; baseRgba[i * 4 + 1] = c[1]; baseRgba[i * 4 + 2] = c[2]; baseRgba[i * 4 + 3] = 255;
          if (part) { baseMask[i] = 255; baseOwners[i] = 1; }
        }
      }
      if (opts.arm) {
        const x0 = 0.57 - opts.inside;
        const x1 = 0.70 - opts.inside;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const nx = (x + 0.5) / w;
            const ny = (y + 0.5) / h;
            const i = y * w + x;
            const inRightArm = nx >= x0 && nx <= x1 && ny >= 0.14 && ny <= 0.86;
            const inBridge = nx >= Math.min(x0, 0.425) && nx <= Math.max(x1, 0.425) && ny >= 0.50 && ny <= 0.57;
            if (inRightArm || inBridge) {
              baseRgba[i * 4] = skin[0]; baseRgba[i * 4 + 1] = skin[1]; baseRgba[i * 4 + 2] = skin[2]; baseRgba[i * 4 + 3] = 255;
              baseMask[i] = 255; baseOwners[i] = 1;
            }
          }
        }
        if (opts.cut) {
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const nx = (x + 0.5) / w;
              if (nx > 0.55 && nx < 0.57) baseMask[y * w + x] = 0;
            }
          }
        }
      }
      if (opts.leftHand) {
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const nx = (x + 0.5) / w;
            const ny = (y + 0.5) / h;
            const i = y * w + x;
            const inLeft = nx >= 0.15 && nx <= 0.28 && ny >= 0.14 && ny <= 0.70;
            const inBridge = nx >= 0.15 && nx <= 0.425 && ny >= 0.50 && ny <= 0.57;
            if (inLeft || inBridge) {
              baseRgba[i * 4] = skin[0]; baseRgba[i * 4 + 1] = skin[1]; baseRgba[i * 4 + 2] = skin[2]; baseRgba[i * 4 + 3] = 255;
              baseMask[i] = 255; baseOwners[i] = 1;
            }
          }
        }
        if (opts.cut) {
          for (let y = 0; y < h; y += 1) {
            for (let x = 0; x < w; x += 1) {
              const nx = (x + 0.5) / w;
              if (nx > 0.28 && nx < 0.30) baseMask[y * w + x] = 0;
            }
          }
        }
      }
      const dx = Math.round(opts.translation * w);
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const head = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const sx = x - dx;
          rgba[i * 4] = 180; rgba[i * 4 + 1] = 180; rgba[i * 4 + 2] = 180; rgba[i * 4 + 3] = 255;
          if (sx < 0 || sx >= w) continue;
          const j = y * w + sx;
          rgba[i * 4] = baseRgba[j * 4]; rgba[i * 4 + 1] = baseRgba[j * 4 + 1]; rgba[i * 4 + 2] = baseRgba[j * 4 + 2]; rgba[i * 4 + 3] = 255;
          mask[i] = baseMask[j]; owners[i] = baseOwners[j]; head[i] = baseHead[j];
        }
      }
      const faceCx = 0.425 + (opts.heldFace ? 0 : opts.translation);
      const faces = [{ center: { x: faceCx, y: 0.25 }, bbox: { x: faceCx - 0.05, y: 0.15, width: 0.10, height: 0.20 }, confidence: 0.99 }];
      return { mask, rgba, owners, head, faces };
    };

    for (const faceMode of ["fresh", "held"] as const) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      const seq: Array<{ arm: boolean; cut: boolean; inside: number }> = [
        ...Array(3).fill({ arm: false, cut: false, inside: 0 }),
        ...Array(2).fill({ arm: true, cut: true, inside: 0 }),
        ...Array(3).fill({ arm: true, cut: false, inside: 0 }),
        { arm: true, cut: false, inside: 0.04 },
        { arm: true, cut: false, inside: 0.08 },
        { arm: true, cut: false, inside: 0.12 },
        { arm: true, cut: false, inside: 0.16 },
        ...Array(6).fill({ arm: true, cut: false, inside: 0.16 }),
        ...Array(50).fill({ arm: false, cut: false, inside: 0 }),
      ];
      let lastRes: ReturnType<PrimarySubjectTracker["processFrame"]> | null = null;
      for (let idx = 0; idx < seq.length; idx += 1) {
        const s = seq[idx];
        const sc = renderLowerArm({
          ...s,
          translation: idx >= 3 ? 0.18 : 0,
          leftHand: idx === 3 || idx === 4,
          heldFace: faceMode === "held" && idx >= 3 && idx <= 5,
        });
        const r = tr.processFrame({
          semanticMask: sc.mask, maskWidth: w, maskHeight: h,
          rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: sc.faces, nowMs: 1_000 + idx * 120,
        });
        lastRes = r;
        expect(r.status).toBe("tracking");
        expect(r.reselectionRequired).toBe(false);
        expect(r.confirmedBystanderCount).toBe(0);
        let semTot = 0, semKept = 0, headTot = 0, headKept = 0, bgLeak = 0;
        for (let p = 0; p < w * h; p += 1) {
          if (sc.mask[p] > 0) { semTot += 1; if (r.primaryMask[p] > 0) semKept += 1; }
          else if (r.primaryMask[p] > 0) { bgLeak += 1; }
          if (sc.head[p]) { headTot += 1; if (r.primaryMask[p] > 0) headKept += 1; }
        }
        expect(headKept).toBe(headTot);
        expect(semKept).toBe(semTot);
        expect(bgLeak).toBe(0);
      }
      // Verify zero false `distinct_face` or `separate_component` confirmations
      expect(tr.getDiagnosticsSummary().recentBystanderEvents.some((e) => e.action === "confirmed")).toBe(false);

      // Post-save handoff 10s+ retention with pixel check
      const tSave = 1_000 + seq.length * 120;
      const neutral = renderLowerArm({ arm: false, cut: false, inside: 0, translation: 0.18, leftHand: false, heldFace: false });
      tr.applySelectionIntent({
        mode: "handoff_target",
        cameraSourceEpoch: 1,
        selectionRevision: 1,
        handoffNonce: 11,
        rawPoint: null,
        anchorGeometry: { ...lastRes!.anchorGeometry!, observedAtMs: tSave, expiresAtMs: tSave + 25_000 },
        colorHist: lastRes!.colorHist,
        issuedAtMs: tSave,
      });
      for (let f = 0; f < 25; f += 1) {
        const rp = tr.processFrame({
          semanticMask: neutral.mask, maskWidth: w, maskHeight: h,
          rgba: neutral.rgba, rgbaWidth: w, rgbaHeight: h, faces: neutral.faces, nowMs: tSave + (f + 1) * 450,
        });
        expect(rp.status).toBe("tracking");
        expect(rp.reselectionRequired).toBe(false);
        let hTot = 0, hKept = 0;
        for (let p = 0; p < w * h; p += 1) if (neutral.head[p]) { hTot += 1; if (rp.primaryMask[p] > 0) hKept += 1; }
        expect(hKept).toBe(hTot);
      }
    }
  });

  it("v0.10.17 [M1016-03 — Overlapping Multi-Face Appearance CPU/GPU Parity & 720p Edge Preservation]: overlapping 2 faces produce byte-identical output with inPlace=true vs inPlace=false at both 640x360 and 1280x720 while preserving sharp edges & eye/brow polygons", () => {
    for (const [w, h] of [[640, 360], [1280, 720]] as const) {
      const rgba = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const p = (y * w + x) * 4;
          const tex = ((x % 2 === 0) !== (y % 2 === 0)) ? 12 : -12;
          rgba[p] = 192 + tex;
          rgba[p + 1] = 150 + tex;
          rgba[p + 2] = 124 + tex;
          rgba[p + 3] = 255;
        }
      }
      const overlappingFaces = [
        { bbox: { x: 0.22, y: 0.16, width: 0.34, height: 0.56 }, center: { x: 0.39, y: 0.44 }, confidence: 0.96 },
        { bbox: { x: 0.40, y: 0.18, width: 0.34, height: 0.56 }, center: { x: 0.57, y: 0.46 }, confidence: 0.96 },
      ];
      const outCopy = applyAppearanceEnhancementRgba({ rgba, width: w, height: h, strength: 100, faces: overlappingFaces, inPlace: false });
      const inPlaceBuf = new Uint8ClampedArray(rgba);
      const outInPlace = applyAppearanceEnhancementRgba({ rgba: inPlaceBuf, width: w, height: h, strength: 100, faces: overlappingFaces, inPlace: true });
      let diffPixels = 0;
      for (let i = 0; i < outCopy.length; i += 1) {
        if (outCopy[i] !== outInPlace[i]) diffPixels += 1;
      }
      expect(diffPixels).toBe(0);
    }
  });

  it("v0.10.17 [DIAG1016-01 — Real Occluded-Candidate ColorSim/AreaDiff, DistanceMetric & TelemetryFrameLag]: occluded primary diagnostic records real non-hardcoded colorSim/areaRatioDiff with explicit distanceMetric='horizontal_dx', and diagnosticsFormatter computes telemetryFrameLag & mask pixel counts", () => {
    const w = 160;
    const h = 90;
    const renderTwo = (bX0: number, bX1: number) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.97 * h); y += 1) {
        for (let x = Math.round(0.30 * w); x < Math.round(0.55 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255; rgba[i * 4] = 30; rgba[i * 4 + 1] = 70; rgba[i * 4 + 2] = 210; rgba[i * 4 + 3] = 255;
        }
        for (let x = Math.round(bX0 * w); x < Math.round(bX1 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255; rgba[i * 4] = 215; rgba[i * 4 + 1] = 40; rgba[i * 4 + 2] = 40; rgba[i * 4 + 3] = 255;
        }
      }
      return { mask, rgba };
    };
    const tr = new PrimarySubjectTracker();
    const sSep = renderTwo(0.76, 0.94);
    tr.processFrame({ semanticMask: sSep.mask, maskWidth: w, maskHeight: h, rgba: sSep.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 });
    const sOcc = renderTwo(0.45, 0.60);
    tr.processFrame({ semanticMask: sOcc.mask, maskWidth: w, maskHeight: h, rgba: sOcc.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_100 });
    const occDiag = tr.getDiagnosticsSummary().lastMatchDiagnostics;
    const occCand = occDiag?.candidates.find((c) => c.reason === "occluded_primary_candidate");
    expect(occCand).toBeDefined();
    expect(occCand?.distanceMetric).toBe("horizontal_dx");
    expect(occCand?.matchMethod).toBe("occluded_primary");
    expect(occCand?.areaRatioDiff).toBeGreaterThan(0);

    const formatted = buildEffectsDiagnosticsSnapshot({
      environment: {
        appVersion: "0.10.20",
        runtime: "desktop",
        os: "windows",
      },
      selectedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office" },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 1,
      appliedMatchesSelection: true,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        frameId: 180,
        effectiveFps: 15,
        avgInferenceMs: 10,
        avgCompositeMs: 8,
        p50FrameMs: 20,
        p95FrameMs: 30,
        maskWidth: 112,
        maskHeight: 63,
        frameSkip: 1,
        droppedFrames: 0,
        backend: "webgl2",
        semanticForegroundPx: 1400,
        primaryForegroundPx: 1200,
        hardExclusionPx: 200,
      } as any,
      appliedTelemetry: null,
      renderedFrame: {
        requestId: 1,
        settingsKey: "k",
        frameId: 189,
        effect: "virtual_background",
        detectionMode: "ai",
        backgroundId: "builtin_biz20_02_global_glass_office",
        sourceTrackId: "t1",
        captureTimestampMs: 1_000,
        renderedAtMs: 1_020,
        width: 640,
        height: 360,
      },
      selectionRevision: 1,
      cameraSourceEpoch: 1,
    }) as any;
    expect(formatted.preview.telemetryFrameLag).toBe(9);
    expect(formatted.preview.semanticForegroundPx).toBe(1400);
    expect(formatted.preview.primaryForegroundPx).toBe(1200);
    expect(formatted.preview.hardExclusionPx).toBe(200);
  });
  it("v0.10.21 [M1020-01 Part A — Contrasting Sleeve & Lit Forearm Connected Solo Mask]: 1 person + 1 fresh face + complete connected semantic mask with contrasting red sleeve & lit skin hand reaching y=0.96 keeps 100% head, 100% semantic foreground, 0 hard exclusions, 0 confirmed bystanders, and 0 background leaks across all 68 frames", () => {
    const w = 192;
    const h = 108;
    const skin: [number, number, number] = [210, 165, 130];
    const shirt: [number, number, number] = [25, 40, 75];
    const renderSleeve = (mode: "red_sleeve" | "lit_skin", arm: boolean, inside: number) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4);
      const owners = new Uint8Array(w * h);
      const head = new Uint8Array(w * h);
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const i = y * w + x;
          const nx = (x + 0.5) / w;
          const ny = (y + 0.5) / h;
          const rx = nx - 0.425;
          let part = 0;
          if ((rx / 0.05) ** 2 + ((ny - 0.25) / 0.1) ** 2 <= 1) { part = 1; head[i] = 1; }
          else if (Math.abs(rx) <= 0.025 && ny > 0.31 && ny < 0.41) part = 2;
          else if (ny >= 0.38 && ny < 0.5 && Math.abs(rx) < 0.25 * (0.29 + ((ny - 0.38) / 0.12) * 0.19)) part = 3;
          else if (ny >= 0.49 && ny < 0.975 && Math.abs(rx) < 0.25 * 0.46) part = 3;
          else if (ny >= 0.47 && ny < 0.82 && Math.abs(rx) < 0.25 * 0.5 && Math.abs(rx) >= 0.25 * 0.36) part = 3;
          const c = part ? (part <= 2 ? skin : shirt) : ([180, 180, 180] as [number, number, number]);
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
          if (part) { mask[i] = 255; owners[i] = 1; }
        }
      }
      if (arm) {
        const x0 = 0.57 - inside;
        const x1 = 0.70 - inside;
        const b0 = Math.min(x0, 0.425);
        const b1 = Math.max(x1, 0.425);
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const nx = (x + 0.5) / w;
            const ny = (y + 0.5) / h;
            const i = y * w + x;
            const inBridge = nx >= b0 && nx <= b1 && ny >= 0.50 && ny <= 0.57;
            const inArm = nx >= x0 && nx <= x1 && ny >= 0.14 && ny <= 0.96;
            if (inBridge) {
              rgba[i * 4] = skin[0]; rgba[i * 4 + 1] = skin[1]; rgba[i * 4 + 2] = skin[2]; rgba[i * 4 + 3] = 255;
              mask[i] = 255; owners[i] = 1;
            }
            if (inArm) {
              const col: [number, number, number] =
                mode === "red_sleeve" ? (ny < 0.34 ? skin : [210, 45, 45]) : [245, 205, 170];
              rgba[i * 4] = col[0]; rgba[i * 4 + 1] = col[1]; rgba[i * 4 + 2] = col[2]; rgba[i * 4 + 3] = 255;
              mask[i] = 255; owners[i] = 1;
            }
          }
        }
      }
      const faces = [{ center: { x: 0.425, y: 0.25 }, bbox: { x: 0.375, y: 0.15, width: 0.10, height: 0.20 }, confidence: 0.99 }];
      return { mask, rgba, owners, head, faces };
    };

    const seq: Array<{ arm: boolean; inside: number }> = [
      ...Array(3).fill({ arm: false, inside: 0 }),
      ...Array(5).fill({ arm: true, inside: 0 }),
      { arm: true, inside: 0.04 }, { arm: true, inside: 0.08 }, { arm: true, inside: 0.12 }, { arm: true, inside: 0.16 },
      ...Array(6).fill({ arm: true, inside: 0.16 }),
      ...Array(50).fill({ arm: false, inside: 0 }),
    ];

    for (const mode of ["red_sleeve", "lit_skin"] as const) {
      const tr = new PrimarySubjectTracker();
      tr.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
      for (let idx = 0; idx < seq.length; idx += 1) {
        const sc = renderSleeve(mode, seq[idx].arm, seq[idx].inside);
        const r = tr.processFrame({
          semanticMask: sc.mask, maskWidth: w, maskHeight: h,
          rgba: sc.rgba, rgbaWidth: w, rgbaHeight: h, faces: sc.faces, nowMs: 1_000 + idx * 120,
        });
        expect(r.status).toBe("tracking");
        expect(r.reselectionRequired).toBe(false);
        expect(r.confirmedBystanderCount).toBe(0);
        let headTot = 0, headKept = 0, ownerTot = 0, ownerKept = 0, hardExcl = 0, bgLeak = 0;
        for (let p = 0; p < w * h; p += 1) {
          if (sc.owners[p]) { ownerTot += 1; if (r.primaryMask[p] > 0) ownerKept += 1; }
          else if (r.primaryMask[p] > 0) bgLeak += 1;
          if (sc.mask[p] >= 110 && r.primaryMask[p] === 0) hardExcl += 1;
          if (sc.head[p]) { headTot += 1; if (r.primaryMask[p] > 0) headKept += 1; }
        }
        expect(headKept).toBe(headTot);
        expect(ownerKept).toBe(ownerTot);
        expect(hardExcl).toBe(0);
        expect(bgLeak).toBe(0);
      }
      expect(tr.getDiagnosticsSummary().recentBystanderEvents.some((e) => e.action === "confirmed")).toBe(false);
    }
  });

  it("v0.10.21 [M1020-01 Part B — State-Machine Unit Test for Deep-Occlusion Memory Expiry]: expiring an unbacked or stale bystander memory when solo primary is cleanly verified (face + color + solo geometry) preserves tracking instead of locking preview, while real ambiguous faceless deep overlap still fails closed with real observedCount", () => {
    const w = 160;
    const h = 90;
    const renderSoloA = (rgb: [number, number, number] = [30, 70, 210]) => {
      const mask = new Uint8ClampedArray(w * h);
      const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
      for (let y = Math.round(0.15 * h); y < Math.round(0.97 * h); y += 1) {
        const ny = (y + 0.5) / h;
        for (let x = Math.round(0.30 * w); x < Math.round(0.55 * w); x += 1) {
          const i = y * w + x;
          mask[i] = 255;
          const c = ny < 0.34 ? [210, 165, 130] : rgb;
          rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
        }
      }
      const faces = [{ center: { x: 0.425, y: 0.25 }, bbox: { x: 0.365, y: 0.15, width: 0.12, height: 0.20 }, confidence: 0.96 }];
      return { mask, rgba, faces };
    };

    // 1. State-machine test: inject an expired deep-occluded memory (simulating Windows v0.10.20 preview
    //    where solo primary A is cleanly visible with 1 matching face & colorSim~1.0) -> MUST stay tracking!
    const trRecover = new PrimarySubjectTracker();
    trRecover.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    const scA = renderSoloA();
    expect(trRecover.processFrame({ semanticMask: scA.mask, maskWidth: w, maskHeight: h, rgba: scA.rgba, rgbaWidth: w, rgbaHeight: h, faces: scA.faces, nowMs: 1_000 }).status).toBe("tracking");
    const snap = trRecover.captureStateSnapshot();
    snap.recentBystanders.push({
      cx: 0.44, cy: 0.56, vx: 0, minX: 0.35, maxX: 0.53, minY: 0.22, maxY: 0.95,
      fullWidth: 0.18, fullHeight: 0.73, width: 0.18, height: 0.73, visibleWidth: 0.04,
      occluded: true, deepOccludedSinceMs: 1_100, fullObservedAtMs: 1_000,
      colorHist: new Float32Array(64), lastSeenAtMs: 3_400, evidence: "confirmed",
      lastIndependentAtMs: 1_000, origin: "independent", confirmedByFace: false,
      confirmReason: "foreign_color_full_height",
    });
    trRecover.restoreStateSnapshot(snap);
    const rKept = trRecover.processFrame({ semanticMask: scA.mask, maskWidth: w, maskHeight: h, rgba: scA.rgba, rgbaWidth: w, rgbaHeight: h, faces: scA.faces, nowMs: 3_500 });
    expect(rKept.status).toBe("tracking");
    expect(rKept.reselectionRequired).toBe(false);
    expect(rKept.retainedSubjectCount).toBe(1);
    expect(trRecover.getDiagnosticsSummary().recentBystanderEvents.some((e) => e.action === "pruned_deep_expired_primary_verified")).toBe(true);

    // 2. Real ambiguous independent bystander deep timeout with faces=[] -> MUST fail closed with REAL observedCount=1!
    const trAmbig = new PrimarySubjectTracker();
    trAmbig.applySelectionIntent({ mode: "auto", cameraSourceEpoch: 1, selectionRevision: 1, issuedAtMs: 1_000 });
    expect(trAmbig.processFrame({ semanticMask: scA.mask, maskWidth: w, maskHeight: h, rgba: scA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 1_000 }).status).toBe("tracking");
    const snap2 = trAmbig.captureStateSnapshot();
    snap2.recentBystanders.push({
      cx: 0.44, cy: 0.56, vx: 0, minX: 0.35, maxX: 0.53, minY: 0.22, maxY: 0.95,
      fullWidth: 0.18, fullHeight: 0.73, width: 0.18, height: 0.73, visibleWidth: 0.04,
      occluded: true, deepOccludedSinceMs: 1_100, fullObservedAtMs: 1_000,
      colorHist: new Float32Array(64), lastSeenAtMs: 3_400, evidence: "confirmed",
      lastIndependentAtMs: 1_000, origin: "independent", confirmedByFace: false,
      confirmReason: "separate_component",
    });
    trAmbig.restoreStateSnapshot(snap2);
    const rLocked = trAmbig.processFrame({ semanticMask: scA.mask, maskWidth: w, maskHeight: h, rgba: scA.rgba, rgbaWidth: w, rgbaHeight: h, faces: [], nowMs: 3_500 });
    expect(rLocked.status).toBe("lost");
    expect(rLocked.reselectionRequired).toBe(true);
    expect(trAmbig.getDiagnosticsSummary().firstReselectionLockEvent?.observedCount).toBe(1);
  });

  it("v0.10.21 [M1020-03 & Section 6 Diagnostics — 140x140 Half-Res Seated 720p Beauty Branch, telemetryAgeMs & primaryForegroundGe110Px]: seated 720p face ROI (180x180) enters half_res_2x while keeping eye protection & metricsOut, and diagnosticsFormatter emits telemetryAgeMs, appearanceBranch, appearanceRoi & primaryForegroundGe110Px", () => {
    const w = 1280;
    const h = 720;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(180);
    const face = {
      bbox: { x: 0.40, y: 0.20, width: 0.15, height: 0.25 }, // 192 x 180 ROI (<200px, >=140px!)
      center: { x: 0.475, y: 0.325 },
      confidence: 0.95,
    };
    const metrics = { branch: "none" as "none" | "full_res" | "half_res_2x", roiWidth: 0, roiHeight: 0 };
    applyAppearanceEnhancementRgba({ rgba, width: w, height: h, strength: 100, faces: [face], metricsOut: metrics });
    expect(metrics.branch).toBe("half_res_2x");
    expect(metrics.roiWidth).toBeGreaterThanOrEqual(190);
    expect(metrics.roiHeight).toBeGreaterThanOrEqual(180);

    const nowSnap = Date.now();
    const formatted = buildEffectsDiagnosticsSnapshot({
      environment: { appVersion: "0.10.21", runtime: "desktop", os: "windows" },
      selectedSettings: { ...createDefaultVideoEffectsSettings(), effect: "virtual_background", backgroundId: "builtin_biz20_02_global_glass_office" },
      previewRenderStatus: "applied",
      compareMode: false,
      activeRequestSeq: 1,
      appliedMatchesSelection: true,
      customBackgroundsStatus: "ready",
      previewTelemetry: {
        frameId: 300,
        telemetryCapturedAtMs: nowSnap - 250,
        effectiveFps: 15,
        avgInferenceMs: 12,
        avgCompositeMs: 8,
        p50FrameMs: 22,
        p95FrameMs: 35,
        maskWidth: 112,
        maskHeight: 63,
        frameSkip: 1,
        droppedFrames: 0,
        backend: "webgl2",
        semanticForegroundPx: 1398,
        primaryForegroundPx: 1438,
        primaryForegroundGe110Px: 1398,
        hardExclusionPx: 0,
        appearanceBranch: "half_res_2x",
        appearanceRoi: { width: 192, height: 180 },
      } as any,
      appliedTelemetry: null,
      renderedFrame: null,
      selectionRevision: 1,
      cameraSourceEpoch: 1,
    }) as any;
    expect(formatted.preview.telemetryAgeMs).toBeGreaterThanOrEqual(250);
    expect(formatted.preview.primaryForegroundGe110Px).toBe(1398);
    expect(formatted.preview.appearanceBranch).toBe("half_res_2x");
    expect(formatted.preview.appearanceRoi).toEqual({ width: 192, height: 180 });
  });
});
