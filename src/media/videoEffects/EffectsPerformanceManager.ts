import type { ProcessingQualityMode } from "./types";

export interface PerformanceProfile {
  maskWidth: number;
  maskHeight: number;
  frameSkip: number;
  targetFps: number;
  temporalAlpha: number;
}

const PROFILES: ReadonlyArray<PerformanceProfile> = [
  { maskWidth: 256, maskHeight: 144, frameSkip: 1, targetFps: 30, temporalAlpha: 0.48 },
  { maskWidth: 192, maskHeight: 108, frameSkip: 1, targetFps: 24, temporalAlpha: 0.42 },
  { maskWidth: 144, maskHeight: 81, frameSkip: 2, targetFps: 20, temporalAlpha: 0.36 },
  { maskWidth: 112, maskHeight: 63, frameSkip: 3, targetFps: 15, temporalAlpha: 0.32 },
];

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
  }

  public get profile(): PerformanceProfile {
    return PROFILES[this.tierIndex] ?? PROFILES[1];
  }

  public recordFrameTiming(inferenceMs: number, compositeMs: number, nowMs = Date.now()): void {
    const alpha = 0.2;
    this.avgInferenceMs =
      this.processedFrames === 0 ? inferenceMs : this.avgInferenceMs * (1 - alpha) + inferenceMs * alpha;
    this.avgCompositeMs =
      this.processedFrames === 0 ? compositeMs : this.avgCompositeMs * (1 - alpha) + compositeMs * alpha;
    this.processedFrames += 1;

    const elapsed = nowMs - this.windowStartMs;
    if (elapsed >= 1000) {
      this.effectiveFps = Math.round((this.processedFrames * 1000) / elapsed);
      this.processedFrames = 0;
      this.windowStartMs = nowMs;
    }

    if (this.qualityMode !== "auto") return;

    const totalMs = inferenceMs + compositeMs;
    const budgetMs = 1000 / this.profile.targetFps;

    if (totalMs > budgetMs * 0.85) {
      this.consecutiveSlowFrames += 1;
      this.consecutiveFastFrames = 0;
      if (this.consecutiveSlowFrames >= 8 && this.tierIndex < PROFILES.length - 1) {
        this.tierIndex += 1;
        this.consecutiveSlowFrames = 0;
      }
    } else if (totalMs < budgetMs * 0.4) {
      this.consecutiveFastFrames += 1;
      this.consecutiveSlowFrames = 0;
      if (this.consecutiveFastFrames >= 45 && this.tierIndex > 0) {
        this.tierIndex -= 1;
        this.consecutiveFastFrames = 0;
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
      }
    }
  }

  public getMetrics(): {
    effectiveFps: number;
    avgInferenceMs: number;
    avgCompositeMs: number;
    droppedFrames: number;
  } {
    return {
      effectiveFps: this.effectiveFps,
      avgInferenceMs: Math.round(this.avgInferenceMs * 10) / 10,
      avgCompositeMs: Math.round(this.avgCompositeMs * 10) / 10,
      droppedFrames: this.droppedFrames,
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
    this.windowStartMs = Date.now();
  }
}
