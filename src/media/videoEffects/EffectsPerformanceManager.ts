import type { ProcessingQualityMode, StageTimingBreakdown } from "./types";

export interface PerformanceProfile {
  maskWidth: number;
  maskHeight: number;
  frameSkip: number;
  targetFps: number;
  temporalAlpha: number;
  edgeRefineRadius: number;
  beautyInterval: number;
  /**
   * M930-03 / M106-02 (v0.10.7): Scale factor used for background blur resolution & explicit
   * `quality === "performance"` downscaling. In `auto` and `high_quality` modes, foreground
   * person RGB stays at 1.0 (full output resolution) across ALL tiers!
   */
  outputScale: number;
}

const PROFILES: ReadonlyArray<PerformanceProfile> = [
  { maskWidth: 256, maskHeight: 144, frameSkip: 1, targetFps: 30, temporalAlpha: 0.52, edgeRefineRadius: 3, beautyInterval: 1, outputScale: 1.0 },
  { maskWidth: 192, maskHeight: 108, frameSkip: 1, targetFps: 24, temporalAlpha: 0.46, edgeRefineRadius: 2, beautyInterval: 1, outputScale: 1.0 },
  { maskWidth: 144, maskHeight: 81, frameSkip: 2, targetFps: 20, temporalAlpha: 0.38, edgeRefineRadius: 2, beautyInterval: 2, outputScale: 0.75 },
  { maskWidth: 112, maskHeight: 63, frameSkip: 3, targetFps: 15, temporalAlpha: 0.32, edgeRefineRadius: 1, beautyInterval: 3, outputScale: 0.5 },
];

const MAX_TIMING_SAMPLES = 120;

export class EffectsPerformanceManager {
  private qualityMode: ProcessingQualityMode;
  private tierIndex: number;
  private avgInferenceMs = 0;
  private avgCompositeMs = 0;
  private droppedFrames = 0;
  private processedFrames = 0;
  private windowStartMs = Date.now();
  private effectiveFps = 0;
  private consecutiveSlowFrames = 0;
  private consecutiveFastFrames = 0;
  private lastTierChangeMs = 0;
  private degradedReason: string | null = null;
  private frameSamplesMs: number[] = [];
  private lastStageTimings: StageTimingBreakdown = {
    captureMs: 0,
    personInferMs: 0,
    faceInferMs: 0,
    primarySubjectMs: 0,
    edgeRefineMs: 0,
    appearanceMs: 0,
    lowLightMs: 0,
    cropMs: 0,
    compositeMs: 0,
  };

  constructor(qualityMode: ProcessingQualityMode = "auto") {
    this.qualityMode = qualityMode;
    this.tierIndex = this.defaultTierForMode(qualityMode);
  }

  private defaultTierForMode(mode: ProcessingQualityMode): number {
    if (mode === "high_quality") return 0;
    if (mode === "performance") return 2;
    return 1;
  }

  public setQualityMode(mode: ProcessingQualityMode): void {
    this.qualityMode = mode;
    this.tierIndex = this.defaultTierForMode(mode);
    this.consecutiveSlowFrames = 0;
    this.consecutiveFastFrames = 0;
    this.degradedReason = null;
  }

  public get profile(): PerformanceProfile {
    return PROFILES[this.tierIndex] ?? PROFILES[1];
  }

  public get currentTierIndex(): number {
    return this.tierIndex;
  }

  public get currentDegradedReason(): string | null {
    return this.degradedReason;
  }

  public recordStageTimings(timings: Partial<StageTimingBreakdown>): void {
    this.lastStageTimings = {
      ...this.lastStageTimings,
      ...timings,
    };
  }

  public recordFrameTiming(
    inferenceMs: number,
    compositeMs: number,
    nowMs = Date.now(),
    extraStageMs = 0
  ): void {
    const alpha = 0.2;
    this.avgInferenceMs =
      this.processedFrames === 0 ? inferenceMs : this.avgInferenceMs * (1 - alpha) + inferenceMs * alpha;
    this.avgCompositeMs =
      this.processedFrames === 0 ? compositeMs : this.avgCompositeMs * (1 - alpha) + compositeMs * alpha;
    this.processedFrames += 1;

    const totalMs = inferenceMs + compositeMs + Math.max(0, extraStageMs);
    this.frameSamplesMs.push(totalMs);
    if (this.frameSamplesMs.length > MAX_TIMING_SAMPLES) {
      this.frameSamplesMs.shift();
    }

    const elapsed = nowMs - this.windowStartMs;
    if (elapsed >= 1000) {
      this.effectiveFps = Math.round((this.processedFrames * 1000) / elapsed);
      this.processedFrames = 0;
      this.windowStartMs = nowMs;
    }

    if (this.qualityMode !== "auto") return;

    const budgetMs = 1000 / this.profile.targetFps;
    // Allow immediate downgrade after 8 slow frames; enforce cooldown on upgrades to avoid oscillation
    if (totalMs > budgetMs * 0.85) {
      this.consecutiveSlowFrames += 1;
      this.consecutiveFastFrames = 0;
      if (this.consecutiveSlowFrames >= 8 && this.tierIndex < PROFILES.length - 1) {
        this.tierIndex += 1;
        this.consecutiveSlowFrames = 0;
        this.lastTierChangeMs = nowMs;
        this.degradedReason = "cpu_budget_exceeded";
      }
    } else if (totalMs < budgetMs * 0.58) {
      this.consecutiveFastFrames += 1;
      this.consecutiveSlowFrames = 0;
      // M106-02 (v0.10.7): Enforce real >=2000ms upgrade cooldown (no short-circuit bypass)
      const cooldownOk = this.lastTierChangeMs === 0 || nowMs - this.lastTierChangeMs >= 2000;
      if (this.consecutiveFastFrames >= 45 && cooldownOk && this.tierIndex > 0) {
        this.tierIndex -= 1;
        this.consecutiveFastFrames = 0;
        this.lastTierChangeMs = nowMs;
        if (this.tierIndex <= this.defaultTierForMode("auto")) {
          this.degradedReason = null;
        }
      }
    } else {
      this.consecutiveSlowFrames = 0;
      this.consecutiveFastFrames = 0;
    }
  }

  public recordDroppedFrame(): void {
    this.droppedFrames += 1;
    if (this.qualityMode === "auto") {
      this.consecutiveSlowFrames += 2;
      if (this.consecutiveSlowFrames >= 8 && this.tierIndex < PROFILES.length - 1) {
        this.tierIndex += 1;
        this.consecutiveSlowFrames = 0;
        this.degradedReason = "dropped_frames";
      }
    }
  }

  private computePercentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
    return Math.round(sorted[idx] * 10) / 10;
  }

  public getMetrics(): {
    effectiveFps: number;
    avgInferenceMs: number;
    avgCompositeMs: number;
    p50FrameMs: number;
    p95FrameMs: number;
    droppedFrames: number;
    tierIndex: number;
    degradedReason: string | null;
    stageTimings: StageTimingBreakdown;
  } {
    const sorted = [...this.frameSamplesMs].sort((a, b) => a - b);
    return {
      effectiveFps: this.effectiveFps,
      avgInferenceMs: Math.round(this.avgInferenceMs * 10) / 10,
      avgCompositeMs: Math.round(this.avgCompositeMs * 10) / 10,
      p50FrameMs: this.computePercentile(sorted, 0.5),
      p95FrameMs: this.computePercentile(sorted, 0.95),
      droppedFrames: this.droppedFrames,
      tierIndex: this.tierIndex,
      degradedReason: this.degradedReason,
      stageTimings: { ...this.lastStageTimings },
    };
  }

  public reset(): void {
    this.tierIndex = this.defaultTierForMode(this.qualityMode);
    this.avgInferenceMs = 0;
    this.avgCompositeMs = 0;
    this.droppedFrames = 0;
    this.processedFrames = 0;
    this.effectiveFps = 0;
    this.consecutiveSlowFrames = 0;
    this.consecutiveFastFrames = 0;
    this.lastTierChangeMs = 0;
    this.degradedReason = null;
    this.frameSamplesMs = [];
    this.lastStageTimings = {
      captureMs: 0,
      personInferMs: 0,
      faceInferMs: 0,
      primarySubjectMs: 0,
      edgeRefineMs: 0,
      appearanceMs: 0,
      lowLightMs: 0,
      cropMs: 0,
      compositeMs: 0,
    };
    this.windowStartMs = Date.now();
  }
}
