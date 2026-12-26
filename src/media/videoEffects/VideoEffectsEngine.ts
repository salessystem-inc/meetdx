import { BackgroundSegmenter, type SegmentationBackend } from "./BackgroundSegmenter";
import { findBuiltinBackground } from "./builtinBackgrounds";
import { sampleChromaColorFromRgba } from "./ChromaKey";
import { EffectsPerformanceManager } from "./EffectsPerformanceManager";
import {
  createDefaultVideoEffectsSettings,
  isEffectActive,
  type CustomBackgroundItem,
  type VideoEffectPostProcessor,
  type VideoEffectsEnginePhase,
  type VideoEffectsErrorCode,
  type VideoEffectsFailureInfo,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "./types";
import {
  compositeVideoFrameRgba,
  downsampleRgba,
  renderPrivacySafeCanvasFrame,
} from "./VideoCompositor";
import { VirtualBackgroundCache, type DecodedBackgroundRgba } from "./VirtualBackground";

const DEFAULT_OUTPUT_WIDTH = 640;
const DEFAULT_OUTPUT_HEIGHT = 360;
const FRAME_TIMEOUT_MS = 4000;

/**
 * P1-01 (v0.5.4): Authoritative Fail-Closed Outbound Stream Resolver.
 * Used across Join, Camera Switch, Camera Unmute, Mid-Call Apply, Recording, and Reconnect.
 *
 * Rules:
 *  - When `effectsActive === false`: returns `rawStream` normally.
 *  - When `effectsActive === true`:
 *      * If `processedStream` exists and has a live video track -> returns `processedStream`.
 *      * Otherwise (Canvas unsupported, captureStream() failed, model failed before canvas, etc.) ->
 *        NEVER falls back to `rawStream`! Returns an AUDIO-ONLY MediaStream (zero video tracks)
 *        so microphone audio and chat continue without ever leaking raw camera pixels!
 */
export function resolveSafeOutboundCameraStream(params: {
  rawStream: MediaStream | null;
  processedStream: MediaStream | null;
  effectsActive: boolean;
}): MediaStream | null {
  const { rawStream, processedStream, effectsActive } = params;
  if (!effectsActive) {
    return rawStream;
  }

  const hasLiveProcessedVideo = Boolean(
    processedStream
      ?.getVideoTracks()
      .some((tr) => tr.readyState === "live")
  );
  if (processedStream && hasLiveProcessedVideo) {
    return processedStream;
  }

  // FAIL-CLOSED PRIVACY: strip ALL raw video tracks, retain audio tracks only!
  if (typeof MediaStream === "undefined") {
    return null;
  }
  const audioTracks = rawStream ? rawStream.getAudioTracks() : [];
  return new MediaStream(audioTracks);
}

/**
 * P2-02 (v0.5.4): Determines whether switching between `currentSettings` and `nextSettings`
 * is safe while a local camera recording is active.
 * - Active -> Active (e.g., blur <-> virtual_background <-> chroma_key): SAFE! Updates the SAME
 *   `outCanvas` & `outputVideoTrack` continuously so `MediaRecorder` records the new effect seamlessly.
 * - None -> Active or Active -> None during camera recording: BLOCKED to prevent recording raw
 *   unprocessed video or abruptly killing the active canvas video track.
 */
export function isCameraRecordingEffectToggleBlocked(params: {
  isRecordingCamera: boolean;
  currentSettings: VideoEffectsSettings;
  nextSettings: VideoEffectsSettings;
}): boolean {
  if (!params.isRecordingCamera) {
    return false;
  }
  return isEffectActive(params.currentSettings) !== isEffectActive(params.nextSettings);
}

export interface VideoEffectsEngineCallbacks {
  onPhaseChange?: (phase: VideoEffectsEnginePhase) => void;
  onFailure?: (failure: VideoEffectsFailureInfo) => void;
  onTelemetry?: (telemetry: VideoEffectsTelemetry) => void;
}

export interface VideoEffectsEngineOptions {
  isPreview?: boolean;
  callbacks?: VideoEffectsEngineCallbacks;
  segmenterBackend?: SegmentationBackend;
  localModelUrl?: string;
  localWasmDirUrl?: string;
  initTimeoutMs?: number;
  bgCache?: VirtualBackgroundCache;
  postProcessors?: VideoEffectPostProcessor[];
  privacyPausedLabel?: string;
}

export class VideoEffectsEngine {
  private readonly isPreview: boolean;
  private readonly callbacks: VideoEffectsEngineCallbacks;
  private readonly segmenterBackend?: SegmentationBackend;
  private readonly localModelUrl?: string;
  private readonly localWasmDirUrl?: string;
  private readonly initTimeoutMs?: number;
  private readonly postProcessors: VideoEffectPostProcessor[];
  private readonly perf: EffectsPerformanceManager;
  private readonly bgCache: VirtualBackgroundCache;

  private privacyPausedLabel: string;
  private settings: VideoEffectsSettings = createDefaultVideoEffectsSettings();
  private customBackgrounds: ReadonlyArray<CustomBackgroundItem> = [];
  private phase: VideoEffectsEnginePhase = "idle";
  private lastFailure: VideoEffectsFailureInfo | null = null;

  private rawStream: MediaStream | null = null;
  private outputStream: MediaStream | null = null;
  private outputVideoTrack: MediaStreamTrack | null = null;
  private sourceVideoEl: HTMLVideoElement | null = null;
  private readCanvas: HTMLCanvasElement | null = null;
  private readCtx: CanvasRenderingContext2D | null = null;
  private outCanvas: HTMLCanvasElement | null = null;
  private outCtx: CanvasRenderingContext2D | null = null;

  private segmenter: BackgroundSegmenter | null = null;
  private activeBgRgba: DecodedBackgroundRgba | null = null;
  private cachedAiMask: Uint8ClampedArray | null = null;
  private cachedAiMaskW = 0;
  private cachedAiMaskH = 0;
  private lastRawRgba: Uint8ClampedArray | null = null;
  private lastRawW = 0;
  private lastRawH = 0;

  private frameCounter = 0;
  private processingInFlight = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private pauseKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private pausedForCameraOff = false;
  private initAbortController: AbortController | null = null;
  private runEpoch = 0;
  private disposed = false;

  constructor(options: VideoEffectsEngineOptions = {}) {
    this.isPreview = Boolean(options.isPreview);
    this.callbacks = options.callbacks ?? {};
    this.segmenterBackend = options.segmenterBackend;
    this.localModelUrl = options.localModelUrl;
    this.localWasmDirUrl = options.localWasmDirUrl;
    this.initTimeoutMs = options.initTimeoutMs;
    this.bgCache = options.bgCache ?? new VirtualBackgroundCache();
    this.postProcessors = [...(options.postProcessors ?? [])];
    this.perf = new EffectsPerformanceManager("auto");
    this.privacyPausedLabel = options.privacyPausedLabel ?? "Camera paused for privacy";
  }

  public get currentPhase(): VideoEffectsEnginePhase {
    return this.phase;
  }

  public get currentFailure(): VideoEffectsFailureInfo | null {
    return this.lastFailure;
  }

  public get currentSettings(): VideoEffectsSettings {
    return this.settings;
  }

  public get processedStream(): MediaStream | null {
    return this.outputStream;
  }

  public get isPreviewEngine(): boolean {
    return this.isPreview;
  }

  public get hasActiveSegmenter(): boolean {
    return this.segmenter !== null && this.segmenter.isInitialized;
  }

  public get isPausedForCameraOff(): boolean {
    return this.pausedForCameraOff;
  }

  public get hasActiveKeepaliveTimer(): boolean {
    return this.pauseKeepaliveTimer !== null;
  }

  public get hasActiveRenderLoop(): boolean {
    return this.loopTimer !== null || this.processingInFlight;
  }

  public get activeBackgroundDebugInfo(): { width: number; height: number; firstPixel: number[] } | null {
    if (!this.activeBgRgba || this.activeBgRgba.rgba.length < 4) return null;
    return {
      width: this.activeBgRgba.width,
      height: this.activeBgRgba.height,
      firstPixel: [
        this.activeBgRgba.rgba[0],
        this.activeBgRgba.rgba[1],
        this.activeBgRgba.rgba[2],
        this.activeBgRgba.rgba[3],
      ],
    };
  }

  public setPrivacyPausedLabel(label: string): void {
    this.privacyPausedLabel = label;
  }

  public setCustomBackgrounds(items: ReadonlyArray<CustomBackgroundItem>): void {
    this.customBackgrounds = items;
  }

  public sampleColorAt(normX: number, normY: number, mirrored = true): string | null {
    if (!this.lastRawRgba || this.lastRawW <= 0 || this.lastRawH <= 0) {
      return null;
    }
    return sampleChromaColorFromRgba(
      this.lastRawRgba,
      this.lastRawW,
      this.lastRawH,
      normX,
      normY,
      mirrored
    );
  }

  /**
   * P2-03 (v0.5.4): Strictly epoch-guarded async `configure()`.
   * Every async step writes into local variables FIRST and verifies `this.runEpoch === myEpoch && !this.disposed`
   * BEFORE mutating shared engine state (`activeBgRgba`, `rawStream`, `phase`, timers).
   */
  public async configure(
    rawStream: MediaStream | null,
    nextSettings: VideoEffectsSettings,
    customBackgrounds?: ReadonlyArray<CustomBackgroundItem>
  ): Promise<MediaStream | null> {
    if (this.disposed) return null;
    if (customBackgrounds) this.customBackgrounds = customBackgrounds;

    const normalizedNext: VideoEffectsSettings = {
      ...nextSettings,
      chromaKey: { ...nextSettings.chromaKey },
    };

    // P2-01 (v0.5.14): NEVER early-return while paused for camera OFF or when render loop is stopped!
    if (
      !this.pausedForCameraOff &&
      this.phase === "active" &&
      (this.loopTimer !== null || this.processingInFlight) &&
      rawStream !== null &&
      this.rawStream === rawStream &&
      this.outputStream !== null &&
      this.outputVideoTrack !== null &&
      this.outputVideoTrack.readyState === "live" &&
      this.isSameSettings(this.settings, normalizedNext)
    ) {
      this.syncAudioTracksFrom(rawStream);
      return this.outputStream;
    }

    this.initAbortController?.abort();
    const myInitAbort = new AbortController();
    this.initAbortController = myInitAbort;

    this.pausedForCameraOff = false;
    this.clearPauseKeepalive();
    const myEpoch = ++this.runEpoch;
    this.settings = normalizedNext;
    this.perf.setQualityMode(normalizedNext.quality);

    const liveVideoTrack = rawStream
      ?.getVideoTracks()
      .find((t) => t.readyState === "live" && t.enabled);

    if (!isEffectActive(normalizedNext) || !rawStream || !liveVideoTrack) {
      this.stopProcessingResources();
      this.rawStream = rawStream;
      this.lastFailure = null;
      this.setPhase("idle");
      return null;
    }

    this.lastFailure = null;
    this.setPhase("initializing");

    if (normalizedNext.detectionMode === "chroma_key" && this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
      this.cachedAiMask = null;
    }

    const trackSettings =
      typeof liveVideoTrack.getSettings === "function" ? liveVideoTrack.getSettings() : {};
    const outW =
      typeof trackSettings.width === "number" && trackSettings.width >= 160
        ? Math.min(1280, trackSettings.width)
        : DEFAULT_OUTPUT_WIDTH;
    const outH =
      typeof trackSettings.height === "number" && trackSettings.height >= 90
        ? Math.min(720, trackSettings.height)
        : DEFAULT_OUTPUT_HEIGHT;

    if (!this.ensureCanvasesAndOutputStream(outW, outH, rawStream)) {
      this.enterFailedClosed(
        "CANVAS_UNSUPPORTED",
        "Canvas 2D or captureStream() is not supported in this environment."
      );
      return null;
    }

    if (this.outCtx && this.outCanvas) {
      renderPrivacySafeCanvasFrame(
        this.outCtx,
        this.outCanvas.width,
        this.outCanvas.height,
        this.privacyPausedLabel
      );
      this.requestCapturedFrame();
    }

    try {
      await this.attachSourceVideo(rawStream);
    } catch (err) {
      if (this.runEpoch !== myEpoch || this.disposed) return null;
      this.enterFailedClosed(
        "ENGINE_ERROR",
        `Failed to read camera video stream: ${err instanceof Error ? err.message : String(err)}`
      );
      return this.outputStream;
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    if (normalizedNext.detectionMode === "ai") {
      try {
        if (!this.segmenter) {
          this.segmenter = new BackgroundSegmenter({
            backend: this.segmenterBackend,
            localModelUrl: this.localModelUrl,
            localWasmDirUrl: this.localWasmDirUrl,
            initTimeoutMs: this.initTimeoutMs,
          });
        }
        await this.segmenter.ensureInitialized(myInitAbort.signal);
      } catch (err) {
        if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) {
          return null;
        }
        this.segmenter?.dispose();
        this.segmenter = null;
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = (err instanceof Error && err.name === "TimeoutError") || msg.includes("timed out");
        this.enterFailedClosed(
          isTimeout ? "PROCESSING_TIMEOUT" : "MODEL_LOAD_FAILED",
          `AI person segmentation initialization failed: ${msg}`
        );
        return this.outputStream;
      }
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    // P2-03 (v0.5.4): Load into local variable FIRST; commit ONLY if myEpoch is still current!
    let nextBgRgba: DecodedBackgroundRgba | null = null;
    if (normalizedNext.effect === "virtual_background") {
      const bgUrl = this.resolveBackgroundUrl(normalizedNext.backgroundId);
      if (!bgUrl) {
        this.enterFailedClosed("BACKGROUND_IMAGE_FAILED", "No valid local background image is selected.");
        return this.outputStream;
      }
      try {
        const decoded = await this.bgCache.loadRgba(bgUrl, outW, outH, { signal: myInitAbort.signal });
        if (this.runEpoch !== myEpoch || this.disposed) {
          return null;
        }
        nextBgRgba = decoded;
      } catch (err) {
        if (this.runEpoch !== myEpoch || this.disposed || myInitAbort.signal.aborted) return null;
        this.enterFailedClosed(
          "BACKGROUND_IMAGE_FAILED",
          `Failed to load background image: ${err instanceof Error ? err.message : String(err)}`
        );
        return this.outputStream;
      }
    }
    if (this.runEpoch !== myEpoch || this.disposed) return null;

    this.activeBgRgba = nextBgRgba;
    this.rawStream = rawStream;
    this.frameCounter = 0;
    this.cachedAiMask = null;
    this.setPhase("active");

    if (
      this.sourceVideoEl &&
      this.sourceVideoEl.readyState >= 2 &&
      this.sourceVideoEl.videoWidth > 0 &&
      this.sourceVideoEl.videoHeight > 0
    ) {
      await this.tickFrame(myEpoch);
      if (this.runEpoch !== myEpoch || this.disposed) return null;
      return this.outputStream;
    }

    this.scheduleNextFrame(myEpoch, 0);
    return this.outputStream;
  }

  /**
   * P2-03 (v0.5.8): Diff-only audio track synchronization.
   * Performs ZERO `removeTrack` / `addTrack` calls when the audio track list is unchanged,
   * preventing `MediaRecorder` `InvalidModificationError` during mid-recording effect switches.
   */
  public syncAudioTracksFrom(rawStream: MediaStream | null): void {
    if (!this.outputStream) return;
    const current = this.outputStream.getAudioTracks();
    const desired = rawStream ? rawStream.getAudioTracks() : [];

    if (
      current.length === desired.length &&
      current.every((tr, idx) => tr === desired[idx])
    ) {
      return;
    }

    const desiredSet = new Set(desired);
    for (const oldAudio of current) {
      if (!desiredSet.has(oldAudio)) {
        this.outputStream.removeTrack(oldAudio);
      }
    }
    const afterRemSet = new Set(this.outputStream.getAudioTracks());
    for (const audioTr of desired) {
      if (!afterRemSet.has(audioTr)) {
        this.outputStream.addTrack(audioTr);
      }
    }
  }

  /**
   * P2-03 (v0.5.8): Creates a dedicated MediaStream for MediaRecorder separated from the WebRTC
   * outbound `outputStream`. Shares the continuous `outputVideoTrack` (so background/blur/chroma
   * updates appear seamlessly in the recording) while isolating MediaRecorder from any future
   * `addTrack`/`removeTrack` mutations on the outbound stream.
   */
  public createRecordingStreamSnapshot(rawStream: MediaStream | null): MediaStream | null {
    if (
      !this.outputVideoTrack ||
      this.outputVideoTrack.readyState !== "live" ||
      typeof MediaStream === "undefined"
    ) {
      return this.outputStream;
    }
    const audioTracks = rawStream
      ? rawStream.getAudioTracks()
      : (this.outputStream?.getAudioTracks() ?? []);
    return new MediaStream([this.outputVideoTrack, ...audioTracks]);
  }

  public triggerFailClosed(code: VideoEffectsErrorCode, message: string): void {
    this.runEpoch += 1;
    this.enterFailedClosed(code, message);
  }

  public async processSingleRgbaFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    overrideBackgroundRgba?: Uint8ClampedArray | null,
    expectedEpoch?: number
  ): Promise<Uint8ClampedArray> {
    if (this.disposed) throw new Error("VideoEffectsEngine is disposed.");
    const activeEpoch = expectedEpoch ?? this.runEpoch;
    const snapSettings = this.settings;
    const snapBgRgba = overrideBackgroundRgba ?? this.activeBgRgba?.rgba ?? null;
    if (!isEffectActive(snapSettings)) return rgba;

    const t0 = performance.now();
    this.lastRawRgba = rgba;
    this.lastRawW = width;
    this.lastRawH = height;

    let aiMask: Uint8ClampedArray | null = null;
    let aiMaskW = 0;
    let aiMaskH = 0;
    let inferMs = 0;

    if (snapSettings.detectionMode === "ai") {
      if (!this.segmenter) {
        this.segmenter = new BackgroundSegmenter({
          backend: this.segmenterBackend,
          localModelUrl: this.localModelUrl,
          localWasmDirUrl: this.localWasmDirUrl,
        });
      }
      const profile = this.perf.profile;
      const shouldRunInference =
        !this.cachedAiMask ||
        this.cachedAiMaskW !== profile.maskWidth ||
        this.cachedAiMaskH !== profile.maskHeight ||
        this.frameCounter % profile.frameSkip === 0;

      if (shouldRunInference) {
        const small = downsampleRgba(rgba, width, height, profile.maskWidth, profile.maskHeight);
        const mask = await this.withTimeout(
          this.segmenter.segmentFrame(small, profile.maskWidth, profile.maskHeight),
          FRAME_TIMEOUT_MS
        );
        // P2-03 (v0.5.4): Discard stale AI mask if engine epoch changed while inferring!
        if (this.disposed || this.runEpoch !== activeEpoch) {
          return rgba;
        }
        this.cachedAiMask = mask;
        this.cachedAiMaskW = profile.maskWidth;
        this.cachedAiMaskH = profile.maskHeight;
      }
      aiMask = this.cachedAiMask;
      aiMaskW = this.cachedAiMaskW;
      aiMaskH = this.cachedAiMaskH;
      inferMs = performance.now() - t0;
    }

    const tc0 = performance.now();
    const out = compositeVideoFrameRgba({
      foregroundRgba: rgba,
      width,
      height,
      settings: snapSettings,
      aiMask,
      aiMaskWidth: aiMaskW,
      aiMaskHeight: aiMaskH,
      backgroundRgba: snapBgRgba,
      postProcessors: this.postProcessors,
    });
    const compMs = performance.now() - tc0;
    if (!this.disposed && this.runEpoch === activeEpoch) {
      this.frameCounter += 1;
      this.perf.recordFrameTiming(inferMs, compMs);
    }
    return out;
  }

  /**
   * P2-02 (v0.5.11): Pauses camera reading & AI inference during a camera-OFF toggle while
   * keeping `outCanvas` and `outputVideoTrack` ALIVE (painting a safe dark "Camera Off" frame)
   * so an active MediaRecorder continues smoothly and resumes processed video on the EXACT SAME
   * track when the camera is turned back ON!
   */
  /**
   * P2-03 (v0.5.16): Updates pending background/blur/chroma-key settings while paused for
   * camera OFF during an active camera recording, WITHOUT stopping `outputVideoTrack` or
   * interrupting the keepalive "Camera Off" frame. The updated settings take effect immediately
   * when the camera is turned back ON and `configure()` resumes the render loop.
   */
  public updatePendingSettingsWhilePaused(
    nextSettings: VideoEffectsSettings,
    customBackgrounds?: ReadonlyArray<CustomBackgroundItem>
  ): void {
    if (this.disposed) return;
    const normalized: VideoEffectsSettings = {
      ...nextSettings,
      chromaKey: { ...nextSettings.chromaKey },
    };
    this.settings = normalized;
    this.perf.setQualityMode(normalized.quality);
    if (customBackgrounds) {
      this.customBackgrounds = customBackgrounds;
    }
    if (normalized.detectionMode === "chroma_key" && this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
      this.cachedAiMask = null;
    }
  }

  public pauseForCameraOff(label?: string): MediaStream | null {
    if (this.disposed) return null;
    const myPauseEpoch = ++this.runEpoch;
    this.initAbortController?.abort();
    this.initAbortController = null;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.clearPauseKeepalive();

    if (!this.outputStream || !this.outputVideoTrack || this.outputVideoTrack.readyState !== "live") {
      this.pausedForCameraOff = false;
      this.setPhase("idle");
      return null;
    }

    // P2-01 (v0.5.14): Explicitly transition to "paused" so configure() NEVER skips resuming!
    this.pausedForCameraOff = true;
    this.setPhase("paused");

    const displayLabel = label ?? this.privacyPausedLabel;
    const paintSafe = () => {
      if (
        this.disposed ||
        this.runEpoch !== myPauseEpoch ||
        !this.pausedForCameraOff ||
        this.phase !== "paused" ||
        !this.outCtx ||
        !this.outCanvas
      ) {
        return;
      }
      try {
        renderPrivacySafeCanvasFrame(
          this.outCtx,
          this.outCanvas.width,
          this.outCanvas.height,
          displayLabel
        );
        this.requestCapturedFrame();
      } catch {
        // ignore
      }
    };
    paintSafe();
    this.pauseKeepaliveTimer = setInterval(paintSafe, 1_000);
    return this.outputStream;
  }

  private clearPauseKeepalive(): void {
    if (this.pauseKeepaliveTimer) {
      clearInterval(this.pauseKeepaliveTimer);
      this.pauseKeepaliveTimer = null;
    }
  }

  public stop(): void {
    this.runEpoch += 1;
    this.stopProcessingResources();
    this.lastFailure = null;
    this.setPhase("idle");
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.runEpoch += 1;
    this.stopProcessingResources();
    this.bgCache.clear();
    for (const proc of this.postProcessors) proc.dispose?.();
    this.postProcessors.length = 0;
  }

  private resolveBackgroundUrl(backgroundId: string | null): string | null {
    if (!backgroundId) return null;
    const builtin = findBuiltinBackground(backgroundId);
    if (builtin) return builtin.url;
    const custom = this.customBackgrounds.find((b) => b.id === backgroundId);
    return custom ? custom.dataUrl : null;
  }

  private ensureCanvasesAndOutputStream(
    width: number,
    height: number,
    rawStream: MediaStream
  ): boolean {
    if (typeof document === "undefined") return false;
    try {
      if (!this.readCanvas) this.readCanvas = document.createElement("canvas");
      if (this.readCanvas.width !== width || this.readCanvas.height !== height) {
        this.readCanvas.width = width;
        this.readCanvas.height = height;
      }
      if (!this.readCtx) this.readCtx = this.readCanvas.getContext("2d", { willReadFrequently: true });

      if (!this.outCanvas) this.outCanvas = document.createElement("canvas");
      if (this.outCanvas.width !== width || this.outCanvas.height !== height) {
        this.outCanvas.width = width;
        this.outCanvas.height = height;
      }
      if (!this.outCtx) this.outCtx = this.outCanvas.getContext("2d");
      if (!this.readCtx || !this.outCtx) return false;

      if (!this.outputStream || !this.outputVideoTrack || this.outputVideoTrack.readyState !== "live") {
        const captureFn = (
          this.outCanvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }
        ).captureStream;
        if (typeof captureFn !== "function") return false;
        const captured = captureFn.call(this.outCanvas, this.perf.profile.targetFps);
        const vTrack = captured.getVideoTracks()[0];
        if (!vTrack) return false;
        this.outputVideoTrack = vTrack;
        this.outputStream = new MediaStream([vTrack, ...rawStream.getAudioTracks()]);
      } else {
        this.syncAudioTracksFrom(rawStream);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async attachSourceVideo(rawStream: MediaStream): Promise<void> {
    if (typeof document === "undefined") return;
    if (!this.sourceVideoEl) {
      const v = document.createElement("video");
      v.muted = true;
      v.playsInline = true;
      v.autoplay = true;
      v.setAttribute("aria-hidden", "true");
      v.style.cssText =
        "position:fixed;width:2px;height:2px;opacity:0.001;pointer-events:none;left:-9999px;top:-9999px;";
      if (document.body) {
        document.body.appendChild(v);
      }
      this.sourceVideoEl = v;
    } else if (!this.sourceVideoEl.isConnected && document.body) {
      document.body.appendChild(this.sourceVideoEl);
    }
    if (this.sourceVideoEl.srcObject !== rawStream) {
      this.sourceVideoEl.srcObject = rawStream;
    }
    try {
      await this.sourceVideoEl.play();
    } catch {
      // ignore autoplay restriction on muted offscreen video
    }
  }

  private scheduleNextFrame(epoch: number, delayMs?: number): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.disposed || this.runEpoch !== epoch || this.phase !== "active") return;
    const wait = delayMs ?? Math.max(16, Math.round(1000 / this.perf.profile.targetFps));
    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.tickFrame(epoch);
    }, wait);
  }

  private async tickFrame(epoch: number): Promise<void> {
    if (this.disposed || this.runEpoch !== epoch || this.phase !== "active") return;
    if (this.processingInFlight) {
      this.perf.recordDroppedFrame();
      this.scheduleNextFrame(epoch);
      return;
    }

    const videoEl = this.sourceVideoEl;
    const readCtx = this.readCtx;
    const outCtx = this.outCtx;
    const outCanvas = this.outCanvas;
    if (!videoEl || !readCtx || !outCtx || !outCanvas) {
      this.enterFailedClosed("GPU_CONTEXT_LOST", "Canvas 2D rendering context was lost.");
      return;
    }

    const liveTrack = this.rawStream
      ?.getVideoTracks()
      .find((t) => t.readyState === "live" && t.enabled);
    if (!liveTrack) {
      renderPrivacySafeCanvasFrame(outCtx, outCanvas.width, outCanvas.height, this.privacyPausedLabel);
      this.requestCapturedFrame();
      this.scheduleNextFrame(epoch, 120);
      return;
    }

    if (videoEl.readyState < 2 || videoEl.videoWidth === 0 || videoEl.videoHeight === 0) {
      renderPrivacySafeCanvasFrame(outCtx, outCanvas.width, outCanvas.height, this.privacyPausedLabel);
      this.requestCapturedFrame();
      this.scheduleNextFrame(epoch, 50);
      return;
    }

    this.processingInFlight = true;
    try {
      const w = outCanvas.width;
      const h = outCanvas.height;
      readCtx.drawImage(videoEl, 0, 0, w, h);
      const frame = readCtx.getImageData(0, 0, w, h);
      const composited = await this.processSingleRgbaFrame(frame.data, w, h, undefined, epoch);
      if (this.disposed || this.runEpoch !== epoch || this.phase !== "active") return;
      outCtx.putImageData(new ImageData(new Uint8ClampedArray(composited), w, h), 0, 0);
      this.requestCapturedFrame();

      if (this.frameCounter % 15 === 0) {
        const m = this.perf.getMetrics();
        const p = this.perf.profile;
        this.callbacks.onTelemetry?.({
          phase: this.phase,
          detectionMode: this.settings.detectionMode,
          effect: this.settings.effect,
          effectiveFps: m.effectiveFps,
          avgInferenceMs: m.avgInferenceMs,
          avgCompositeMs: m.avgCompositeMs,
          maskWidth: p.maskWidth,
          maskHeight: p.maskHeight,
          frameSkip: p.frameSkip,
          droppedFrames: m.droppedFrames,
          backend: "canvas2d",
        });
      }
    } catch (err) {
      if (this.disposed || this.runEpoch !== epoch) return;
      const msg = err instanceof Error ? err.message : String(err);
      const code: VideoEffectsErrorCode = msg.includes("timed out")
        ? "PROCESSING_TIMEOUT"
        : msg.includes("mask")
          ? "MASK_UNAVAILABLE"
          : "SEGMENTATION_FAILED";
      this.enterFailedClosed(code, msg);
      return;
    } finally {
      this.processingInFlight = false;
    }

    this.scheduleNextFrame(epoch);
  }

  private enterFailedClosed(code: VideoEffectsErrorCode, message: string): void {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.cachedAiMask = null;
    if (this.outCtx && this.outCanvas) {
      try {
        renderPrivacySafeCanvasFrame(
          this.outCtx,
          this.outCanvas.width,
          this.outCanvas.height,
          this.privacyPausedLabel
        );
        this.requestCapturedFrame();
      } catch {
        // Context lost -> stop output video track so caller drops video track cleanly
        if (this.outputVideoTrack) {
          try {
            this.outputVideoTrack.stop();
          } catch {
            // ignore
          }
          this.outputVideoTrack = null;
        }
        this.outputStream = null;
      }
    }
    const info: VideoEffectsFailureInfo = { code, message, occurredAtMs: Date.now() };
    this.lastFailure = info;
    this.setPhase("failed_closed");
    this.callbacks.onFailure?.(info);
  }

  private stopProcessingResources(): void {
    this.pausedForCameraOff = false;
    this.clearPauseKeepalive();
    this.initAbortController?.abort();
    this.initAbortController = null;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.processingInFlight = false;
    this.cachedAiMask = null;
    this.activeBgRgba = null;
    this.lastRawRgba = null;
    this.lastRawW = 0;
    this.lastRawH = 0;
    if (this.segmenter) {
      this.segmenter.dispose();
      this.segmenter = null;
    }
    if (this.sourceVideoEl) {
      try {
        this.sourceVideoEl.pause();
        this.sourceVideoEl.srcObject = null;
        this.sourceVideoEl.remove();
      } catch {
        // ignore
      }
      this.sourceVideoEl = null;
    }
    if (this.outputVideoTrack) {
      try {
        this.outputVideoTrack.stop();
      } catch {
        // ignore
      }
      this.outputVideoTrack = null;
    }
    this.outputStream = null;
    this.readCtx = null;
    this.readCanvas = null;
    this.outCtx = null;
    this.outCanvas = null;
    this.perf.reset();
  }

  private isSameSettings(a: VideoEffectsSettings, b: VideoEffectsSettings): boolean {
    return (
      a.effect === b.effect &&
      a.blurPreset === b.blurPreset &&
      a.blurIntensity === b.blurIntensity &&
      a.backgroundId === b.backgroundId &&
      a.detectionMode === b.detectionMode &&
      a.quality === b.quality &&
      a.chromaKey.colorPreset === b.chromaKey.colorPreset &&
      a.chromaKey.customColor === b.chromaKey.customColor &&
      a.chromaKey.tolerance === b.chromaKey.tolerance &&
      a.chromaKey.edgeSoftness === b.chromaKey.edgeSoftness &&
      a.chromaKey.spillRemoval === b.chromaKey.spillRemoval
    );
  }

  private requestCapturedFrame(): void {
    const tr = this.outputVideoTrack as (MediaStreamTrack & { requestFrame?: () => void }) | null;
    if (tr && typeof tr.requestFrame === "function") {
      try {
        tr.requestFrame();
      } catch {
        // ignore
      }
    }
  }

  private setPhase(next: VideoEffectsEnginePhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Video effects processing timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
}
