export interface VideoPresentationIdentity {
  stream: MediaStream;
  outputTrackId: string;
  sourceTrackSig: string;
  retryNonce: number;
}

interface StoredVideoPresentationRecord extends VideoPresentationIdentity {
  presentedFrames: number;
}

/**
 * M826-01 (v0.8.27): Tracks confirmed `presentedFrames` strictly per actual HTMLVideoElement
 * AND (stream, outputTrackId, sourceTrackSig, retryNonce) generation.
 *
 * - A newly mounted `<video>` (e.g. after returning from Compare or Eyedropper view) ALWAYS starts
 *   with baseline `-1`, so its fresh `presentedFrames = 1` is accepted immediately.
 * - On the SAME `<video>` with the SAME stream/track/retry generation, stale buffered callbacks
 *   with `presentedFrames <= baseline` are still rejected until a newer frame is presented.
 * - Clicking Retry or changing camera/output track invalidates prior baselines cleanly.
 */
export class VideoElementPresentationTracker {
  private records = new WeakMap<object, StoredVideoPresentationRecord>();

  public getBaseline(
    videoEl: object | null | undefined,
    identity: VideoPresentationIdentity
  ): number {
    if (!videoEl) return -1;
    const rec = this.records.get(videoEl);
    if (!rec) return -1;
    if (
      rec.stream !== identity.stream ||
      rec.outputTrackId !== identity.outputTrackId ||
      rec.sourceTrackSig !== identity.sourceTrackSig ||
      rec.retryNonce !== identity.retryNonce
    ) {
      return -1;
    }
    return rec.presentedFrames;
  }

  public isStalePresentedFrame(
    presentedFrames: number | undefined,
    baseline: number
  ): boolean {
    return (
      typeof presentedFrames === "number" &&
      Number.isFinite(presentedFrames) &&
      baseline >= 0 &&
      presentedFrames <= baseline
    );
  }

  public recordConfirmed(
    videoEl: object | null | undefined,
    identity: VideoPresentationIdentity,
    presentedFrames: number | undefined
  ): void {
    if (
      !videoEl ||
      typeof presentedFrames !== "number" ||
      !Number.isFinite(presentedFrames)
    ) {
      return;
    }
    this.records.set(videoEl, {
      ...identity,
      presentedFrames,
    });
  }

  public clearForElement(videoEl: object | null | undefined): void {
    if (!videoEl) return;
    this.records.delete(videoEl);
  }

  public clearAll(): void {
    this.records = new WeakMap();
  }
}

/**
 * M826-02 (v0.8.27): Non-extendable absolute deadline tracker keyed by logical `draftPreviewKey`.
 * Preserves the original `deadlineAt` across same-key request refreshes (such as background list
 * updates) so a display wait can neither be orphaned nor extended indefinitely.
 */
export class DisplayDeadlineTracker {
  private key = "";
  private deadlineAt = 0;

  public getOrCreateRemainingMs(
    attemptKey: string,
    nowMs: number,
    timeoutMs: number
  ): { deadlineAt: number; remainingMs: number; created: boolean } {
    if (this.key !== attemptKey || this.deadlineAt <= 0) {
      this.key = attemptKey;
      this.deadlineAt = nowMs + timeoutMs;
      return { deadlineAt: this.deadlineAt, remainingMs: timeoutMs, created: true };
    }
    return {
      deadlineAt: this.deadlineAt,
      remainingMs: Math.max(0, this.deadlineAt - nowMs),
      created: false,
    };
  }

  public reset(): void {
    this.key = "";
    this.deadlineAt = 0;
  }

  public get currentKey(): string {
    return this.key;
  }

  public get currentDeadlineAt(): number {
    return this.deadlineAt;
  }
}

export type CompareFrameDecision =
  | "confirm_applied"
  | "fail_compare"
  | "keep_preparing"
  | "ignore";

/**
 * M826-03 (v0.8.27): Unified comparison-mode frame outcome evaluator.
 * - Immediately fails if an explicit compare canvas error occurred, if compare canvases were
 *   attached and drawing failed, OR if drawing failed after a prior applied pair on the same attempt.
 * - Keeps preparing (bounded by DisplayDeadlineTracker) when a mock/unattached frame reports
 *   `paintedToCompareCanvases: false` before initial attachment.
 */
export function evaluateCompareFrameResult(params: {
  isCompareMode: boolean;
  alreadyAppliedForAttempt: boolean;
  paintedToCompareCanvases?: boolean;
  compareCanvasesAttached?: boolean;
  compareDrawError?: string | null;
}): CompareFrameDecision {
  if (!params.isCompareMode) return "ignore";
  if (params.paintedToCompareCanvases === true) return "confirm_applied";
  if (params.compareDrawError) return "fail_compare";
  if (params.alreadyAppliedForAttempt && params.paintedToCompareCanvases === false) {
    return "fail_compare";
  }
  if (params.compareCanvasesAttached && params.paintedToCompareCanvases === false) {
    return "fail_compare";
  }
  return "keep_preparing";
}

export function getFirstLiveVideoTrackId(stream: MediaStream | null): string {
  if (!stream || typeof stream.getVideoTracks !== "function") return "";
  const live = stream.getVideoTracks().find((tr) => tr.readyState === "live");
  return live?.id ?? "";
}
