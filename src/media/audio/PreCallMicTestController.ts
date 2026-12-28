import type { EffectiveNoiseSuppressionMode } from "./audioTypes";

export const PRE_CALL_MIC_TEST_DEFAULT_SEC = 5;
export const PRE_CALL_MIC_TEST_MAX_SEC = 10;

export type PreCallMicTestPhase =
  | "idle"
  | "recording"
  | "ready_playback"
  | "error";

export interface PreCallMicTestSnapshot {
  phase: PreCallMicTestPhase;
  elapsedSec: number;
  maxSec: number;
  playbackUrl: string | null;
  effectiveMode: EffectiveNoiseSuppressionMode;
  error: string | null;
}

/**
 * UX-01 (v0.8.0): Strictly local-only pre-call microphone test recorder.
 * - ONLY starts on explicit user click (never auto-records).
 * - Capped strictly at <= 10s (default 5s).
 * - NEVER uploads to signaling server or sends over WebRTC.
 * - NEVER enables live speaker monitoring (prevents acoustic feedback).
 * - Immediately releases Blob & Object URL on retry, close, join, leave, or dispose!
 */
export class PreCallMicTestController {
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackUrl: string | null = null;
  private phase: PreCallMicTestPhase = "idle";
  private elapsedSec = 0;
  private maxSec = PRE_CALL_MIC_TEST_DEFAULT_SEC;
  private effectiveMode: EffectiveNoiseSuppressionMode = "standard";
  private error: string | null = null;
  private readonly onChange: (snap: PreCallMicTestSnapshot) => void;

  constructor(onChange: (snap: PreCallMicTestSnapshot) => void) {
    this.onChange = onChange;
  }

  public get snapshot(): PreCallMicTestSnapshot {
    return {
      phase: this.phase,
      elapsedSec: this.elapsedSec,
      maxSec: this.maxSec,
      playbackUrl: this.playbackUrl,
      effectiveMode: this.effectiveMode,
      error: this.error,
    };
  }

  public start(params: {
    track: MediaStreamTrack | null;
    effectiveMode: EffectiveNoiseSuppressionMode;
    durationSec?: number;
  }): boolean {
    this.discard();
    const { track, effectiveMode } = params;
    const durationSec = Math.max(1, Math.min(PRE_CALL_MIC_TEST_MAX_SEC, Math.round(params.durationSec ?? PRE_CALL_MIC_TEST_DEFAULT_SEC)));
    this.maxSec = durationSec;
    this.effectiveMode = effectiveMode;

    if (!track || track.readyState !== "live") {
      this.phase = "error";
      this.error = "mic_unavailable";
      this.emit();
      return false;
    }
    if (typeof MediaRecorder === "undefined" || typeof MediaStream === "undefined") {
      this.phase = "error";
      this.error = "recorder_unsupported";
      this.emit();
      return false;
    }

    try {
      const testStream = new MediaStream([track]);
      const recorder = new MediaRecorder(testStream);
      this.recorder = recorder;
      this.chunks = [];
      this.elapsedSec = 0;
      this.error = null;
      this.phase = "recording";

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          this.chunks.push(ev.data);
        }
      };
      recorder.onstop = () => {
        this.clearTimers();
        if (this.recorder !== recorder) return;
        this.recorder = null;
        if (this.chunks.length === 0) {
          this.phase = "error";
          this.error = "mic_silent_or_empty";
          this.emit();
          return;
        }
        const blob = new Blob(this.chunks, { type: recorder.mimeType || "audio/webm" });
        this.chunks = [];
        if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          this.playbackUrl = URL.createObjectURL(blob);
          this.phase = "ready_playback";
        } else {
          this.phase = "error";
          this.error = "playback_unsupported";
        }
        this.emit();
      };
      recorder.start();
      this.timer = setInterval(() => {
        this.elapsedSec = Math.min(this.maxSec, this.elapsedSec + 1);
        this.emit();
      }, 1000);
      this.stopTimer = setTimeout(() => {
        this.stop();
      }, durationSec * 1000);
      this.emit();
      return true;
    } catch (err) {
      this.clearTimers();
      this.recorder = null;
      this.chunks = [];
      this.phase = "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.emit();
      return false;
    }
  }

  public stop(): void {
    this.clearTimers();
    if (this.recorder && this.recorder.state !== "inactive") {
      try {
        this.recorder.stop();
      } catch {
        this.discard();
      }
    }
  }

  public discard(): void {
    this.clearTimers();
    const rec = this.recorder;
    this.recorder = null;
    if (rec && rec.state !== "inactive") {
      try {
        rec.onstop = null;
        rec.ondataavailable = null;
        rec.stop();
      } catch {
        // ignore
      }
    }
    this.chunks = [];
    if (this.playbackUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(this.playbackUrl);
      } catch {
        // ignore
      }
    }
    this.playbackUrl = null;
    this.elapsedSec = 0;
    this.error = null;
    this.phase = "idle";
    this.emit();
  }

  private clearTimers(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private emit(): void {
    this.onChange(this.snapshot);
  }
}
