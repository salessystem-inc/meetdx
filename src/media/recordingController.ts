import {
  queryNativeRecordingStatus,
  startPlatformRecording,
  type ActiveLocalRecording,
  type NativeRecordingStatus,
  type RecordingOutcomeKind,
  type RecordingStopOutput,
  type StartRecordingOptions,
} from "./platformMedia";

export type RecordingPhase = "idle" | "starting" | "recording" | "stopping";

export interface RecordingControllerCallbacks {
  onPhaseChange?: (phase: RecordingPhase) => void;
  onAutoStop?: (reason: string, result: RecordingStopOutput) => void;
  /**
   * P2-04 (v0.2.30): Fires when a `pending_salvage` (or detached leave-stop) recording reaches
   * its final outcome (`saved` | `partial` | `failed`), even after the user has left the call.
   */
  onSalvageResolved?: (result: RecordingStopOutput) => void;
  onError?: (err: Error) => void;
}

export interface RecordingControllerDeps {
  startRecording?: (
    roomId: string,
    stream: MediaStream,
    options?: StartRecordingOptions
  ) => Promise<ActiveLocalRecording>;
  queryStatus?: (recordingId: string) => Promise<NativeRecordingStatus | null>;
  salvagePollIntervalMs?: number;
  salvagePollMaxAttempts?: number;
}

export type ToggleRecordingResult =
  | { kind: "started" }
  | {
      kind: "stopped";
      outcome: RecordingOutcomeKind;
      recordingId?: string;
      location: string;
      totalBytes: number;
      partial?: boolean;
      error?: string;
    }
  | { kind: "ignored" };

const DEFAULT_SALVAGE_POLL_INTERVAL_MS = 1000;
const DEFAULT_SALVAGE_POLL_MAX_ATTEMPTS = 30;

function normalizeOutput(
  res: RecordingStopOutput,
  fallbackId?: string
): RecordingStopOutput {
  const outcome: RecordingOutcomeKind =
    res.outcome ??
    (res.totalBytes <= 0 && !res.location
      ? "failed"
      : res.partial
        ? "partial"
        : "saved");
  return {
    outcome,
    recordingId: res.recordingId ?? fallbackId,
    location: res.location,
    totalBytes: res.totalBytes,
    ...(res.partial ? { partial: true } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}

/**
 * Strict state machine (`idle -> starting -> recording -> stopping`) with persistent
 * post-leave salvage tracking (P2-04 v0.2.30).
 */
export class RecordingController {
  private readonly callbacks: RecordingControllerCallbacks;
  private readonly startFn: (
    roomId: string,
    stream: MediaStream,
    options?: StartRecordingOptions
  ) => Promise<ActiveLocalRecording>;
  private readonly queryStatusFn: (
    recordingId: string
  ) => Promise<NativeRecordingStatus | null>;
  private readonly salvagePollIntervalMs: number;
  private readonly salvagePollMaxAttempts: number;

  private phase: RecordingPhase = "idle";
  private activeRec: ActiveLocalRecording | null = null;
  private recordingEpoch = 0;
  private salvageTimersById = new Map<string, ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(
    callbacks: RecordingControllerCallbacks = {},
    deps: RecordingControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.startFn = deps.startRecording ?? startPlatformRecording;
    this.queryStatusFn = deps.queryStatus ?? queryNativeRecordingStatus;
    this.salvagePollIntervalMs = Math.max(
      10,
      deps.salvagePollIntervalMs ?? DEFAULT_SALVAGE_POLL_INTERVAL_MS
    );
    this.salvagePollMaxAttempts = Math.max(
      1,
      deps.salvagePollMaxAttempts ?? DEFAULT_SALVAGE_POLL_MAX_ATTEMPTS
    );
  }

  public get currentPhase(): RecordingPhase {
    return this.phase;
  }

  public get isRecording(): boolean {
    return this.phase === "recording";
  }

  public get isBusy(): boolean {
    return this.phase === "starting" || this.phase === "stopping";
  }

  public get pendingSalvageCount(): number {
    return this.salvageTimersById.size;
  }

  public async toggle(params: {
    roomId: string;
    targetStream: MediaStream | null;
    getCallEpoch: () => number;
    options?: StartRecordingOptions;
  }): Promise<ToggleRecordingResult> {
    const phaseNow = this.getPhase();
    if (phaseNow === "starting" || phaseNow === "stopping") {
      return { kind: "ignored" };
    }

    if (phaseNow === "recording") {
      const rec = this.activeRec;
      this.activeRec = null;
      this.setPhase("stopping");
      if (!rec) {
        this.setPhase("idle");
        return { kind: "ignored" };
      }
      const myRecEpoch = this.recordingEpoch;
      try {
        const rawRes = await rec.stop();
        const res = normalizeOutput(rawRes, rec.id);
        if (res.outcome === "pending_salvage" && res.recordingId) {
          this.trackPendingSalvage(res.recordingId, res.error);
        }
        return {
          kind: "stopped",
          outcome: res.outcome,
          ...(res.recordingId ? { recordingId: res.recordingId } : {}),
          location: res.location,
          totalBytes: res.totalBytes,
          ...(res.partial ? { partial: true } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      } finally {
        if (this.getRecordingEpoch() === myRecEpoch) {
          this.setPhase("idle");
        }
      }
    }

    if (!params.targetStream) {
      throw new Error("No active video or screen stream to record.");
    }

    const myCallEpoch = params.getCallEpoch();
    const myRecEpoch = ++this.recordingEpoch;
    this.setPhase("starting");

    try {
      const rec = await this.startFn(params.roomId || "room", params.targetStream, {
        ...params.options,
        onAutoStop: (reason, rawRes) => {
          const res = normalizeOutput(rawRes);
          if (res.outcome === "pending_salvage" && res.recordingId) {
            this.trackPendingSalvage(res.recordingId, res.error ?? reason);
          }
          if (this.getRecordingEpoch() === myRecEpoch) {
            this.activeRec = null;
            this.setPhase("idle");
            if (params.getCallEpoch() === myCallEpoch) {
              this.callbacks.onAutoStop?.(reason, res);
            } else if (res.outcome !== "pending_salvage") {
              // User already left the call while auto-stop finalized -> still report final result!
              this.callbacks.onSalvageResolved?.(res);
            }
          }
          params.options?.onAutoStop?.(reason, res);
        },
        onError: (err) => {
          if (
            this.getRecordingEpoch() === myRecEpoch &&
            params.getCallEpoch() === myCallEpoch
          ) {
            this.callbacks.onError?.(err);
          }
          params.options?.onError?.(err);
        },
      });

      if (
        params.getCallEpoch() !== myCallEpoch ||
        this.getRecordingEpoch() !== myRecEpoch ||
        this.getPhase() !== "starting"
      ) {
        void rec.stop().catch(() => {});
        return { kind: "ignored" };
      }

      this.activeRec = rec;
      this.setPhase("recording");
      return { kind: "started" };
    } catch (err) {
      if (this.getRecordingEpoch() === myRecEpoch) {
        this.setPhase("idle");
      }
      throw err;
    }
  }

  /**
   * P2-04 (v0.2.30): Polls `recording_status` in the background for a `pending_salvage` recording
   * until Rust reaches a terminal state (`committed` | `partial_salvaged` | `aborted_empty` | `failed`),
   * surviving meeting leave/re-join so the user always sees the resolved outcome.
   */
  public trackPendingSalvage(recordingId: string, fallbackError?: string): void {
    if (this.disposed || !recordingId || this.salvageTimersById.has(recordingId)) {
      return;
    }

    let attempt = 0;
    const pollOnce = async () => {
      if (this.disposed) {
        this.clearSalvageTimer(recordingId);
        return;
      }
      attempt += 1;
      const snap = await this.queryStatusFn(recordingId).catch(() => null);
      if (this.disposed) {
        this.clearSalvageTimer(recordingId);
        return;
      }

      if (snap) {
        if (snap.state === "committed" && snap.final_path) {
          this.clearSalvageTimer(recordingId);
          this.callbacks.onSalvageResolved?.({
            outcome: "saved",
            recordingId,
            location: snap.final_path,
            totalBytes: snap.total_bytes,
          });
          return;
        }
        if (snap.state === "partial_salvaged" && snap.final_path && snap.total_bytes > 0) {
          this.clearSalvageTimer(recordingId);
          this.callbacks.onSalvageResolved?.({
            outcome: "partial",
            recordingId,
            location: snap.final_path,
            totalBytes: snap.total_bytes,
            partial: true,
            error: snap.error ?? fallbackError,
          });
          return;
        }
        if (snap.state === "aborted_empty" || snap.state === "failed") {
          this.clearSalvageTimer(recordingId);
          this.callbacks.onSalvageResolved?.({
            outcome: "failed",
            recordingId,
            location: "",
            totalBytes: 0,
            partial: true,
            error: snap.error ?? fallbackError ?? "Recording salvage failed",
          });
          return;
        }
      }

      if (attempt >= this.salvagePollMaxAttempts) {
        this.clearSalvageTimer(recordingId);
        this.callbacks.onSalvageResolved?.({
          outcome: "failed",
          recordingId,
          location: "",
          totalBytes: 0,
          partial: true,
          error:
            fallbackError ??
            "Recording salvage did not finish in time; it will be recovered on next startup.",
        });
        return;
      }

      const nextTimer = setTimeout(() => {
        void pollOnce();
      }, this.salvagePollIntervalMs);
      this.salvageTimersById.set(recordingId, nextTimer);
    };

    const initialTimer = setTimeout(() => {
      void pollOnce();
    }, this.salvagePollIntervalMs);
    this.salvageTimersById.set(recordingId, initialTimer);
  }

  public forceStopDetached(timeoutMs = 10_000): void {
    this.recordingEpoch += 1;
    const rec = this.activeRec;
    this.activeRec = null;
    this.setPhase("idle");

    if (rec) {
      const stopPromise = rec
        .stop()
        .then((rawRes) => {
          if (this.disposed) return;
          const res = normalizeOutput(rawRes, rec.id);
          if (res.outcome === "pending_salvage" && res.recordingId) {
            this.trackPendingSalvage(res.recordingId, res.error);
          } else {
            this.callbacks.onSalvageResolved?.(res);
          }
        })
        .catch(() => {});
      void Promise.race([
        stopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.forceStopDetached(1000);
    for (const timer of this.salvageTimersById.values()) {
      clearTimeout(timer);
    }
    this.salvageTimersById.clear();
  }

  private clearSalvageTimer(recordingId: string): void {
    const t = this.salvageTimersById.get(recordingId);
    if (t !== undefined) {
      clearTimeout(t);
      this.salvageTimersById.delete(recordingId);
    }
  }

  private getPhase(): RecordingPhase {
    return this.phase;
  }

  private getRecordingEpoch(): number {
    return this.recordingEpoch;
  }

  private setPhase(next: RecordingPhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
