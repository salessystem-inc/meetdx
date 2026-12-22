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
   * Fires when a detached stop (manual stop followed by leave, direct leave while recording,
   * late start aborted on leave) or a `pending_salvage` recording produces an outcome update.
   */
  onSalvageResolved?: (result: RecordingStopOutput) => void;
  onPendingSalvageChange?: (recordingIds: string[]) => void;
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
      /** True if the call epoch changed while stopping and `onSalvageResolved` already notified the UI */
      detachedNotified?: boolean;
    }
  | { kind: "ignored" };

interface PendingSalvageRecord {
  recordingId: string;
  fallbackError?: string;
  timer: ReturnType<typeof setTimeout> | null;
  timedOut: boolean;
}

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
 * P2-02 & P2-03 (v0.2.33): Strict recording state machine (`idle -> starting -> recording -> stopping`)
 * with:
 *  - Accurate `"salvaging"` handling (never mistaking active salvage for `aborted_empty` or `failed`)
 *  - Non-destructive poll timeout (keeps `pending_salvage` + exposes `recheckPendingSalvages()`)
 *  - Guaranteed outcome delivery even if user leaves mid-manual-stop or mid-start!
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
  private pendingSalvages = new Map<string, PendingSalvageRecord>();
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
    return this.pendingSalvages.size;
  }

  public get pendingSalvageIds(): string[] {
    return Array.from(this.pendingSalvages.keys());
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
      const myCallEpoch = params.getCallEpoch();
      const myRecEpoch = this.recordingEpoch;
      try {
        const rawRes = await rec.stop();
        const res = normalizeOutput(rawRes, rec.id);
        if (res.outcome === "pending_salvage" && res.recordingId) {
          this.trackPendingSalvage(res.recordingId, res.error);
        }

        // P2-03 (v0.2.33): If user left the call while manual stop was still flushing to disk,
        // emit the final outcome via `onSalvageResolved` so the notification is NEVER lost!
        const leftDuringStop =
          params.getCallEpoch() !== myCallEpoch ||
          this.getRecordingEpoch() !== myRecEpoch;
        if (leftDuringStop && !this.disposed) {
          this.callbacks.onSalvageResolved?.(res);
        }

        return {
          kind: "stopped",
          outcome: res.outcome,
          ...(res.recordingId ? { recordingId: res.recordingId } : {}),
          location: res.location,
          totalBytes: res.totalBytes,
          ...(res.partial ? { partial: true } : {}),
          ...(res.error ? { error: res.error } : {}),
          ...(leftDuringStop ? { detachedNotified: true } : {}),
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
            } else if (!this.disposed) {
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
        // P2-03: Late recording handle resolved after user left -> stop cleanly AND report/track result!
        void rec
          .stop()
          .then((rawRes) => {
            if (this.disposed) return;
            const res = normalizeOutput(rawRes, rec.id);
            if (res.outcome === "pending_salvage" && res.recordingId) {
              this.trackPendingSalvage(res.recordingId, res.error);
              this.callbacks.onSalvageResolved?.(res);
            } else if (res.totalBytes > 0) {
              this.callbacks.onSalvageResolved?.(res);
            }
          })
          .catch(() => {});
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

  private resolveSnapshotToOutcome(
    recordingId: string,
    snap: NativeRecordingStatus,
    fallbackError?: string
  ): RecordingStopOutput | null {
    if (snap.state === "committed" && snap.final_path) {
      return {
        outcome: "saved",
        recordingId,
        location: snap.final_path,
        totalBytes: snap.total_bytes,
      };
    }
    if (snap.state === "partial_salvaged" && snap.final_path && snap.total_bytes > 0) {
      return {
        outcome: "partial",
        recordingId,
        location: snap.final_path,
        totalBytes: snap.total_bytes,
        partial: true,
        error: snap.error ?? fallbackError,
      };
    }
    if (snap.state === "aborted_empty" || snap.state === "failed") {
      return {
        outcome: "failed",
        recordingId,
        location: "",
        totalBytes: 0,
        partial: true,
        error: snap.error ?? fallbackError ?? "Recording salvage failed",
      };
    }
    // "active" | "finalizing" | "salvaging" | "unknown" -> still in progress / unresolved
    return null;
  }

  /**
   * P2-02 (v0.2.33): Polls `recording_status` while Rust is `"active" | "finalizing" | "salvaging"`.
   * If `salvagePollMaxAttempts` is reached without a terminal result, NEVER misclassifies as `"failed"`!
   * Instead keeps the entry in `pendingSalvages` (`timedOut: true`) and emits `outcome: "pending_salvage"`
   * so the user can trigger `recheckPendingSalvages()` or wait for next startup recovery.
   */
  public trackPendingSalvage(recordingId: string, fallbackError?: string): void {
    if (this.disposed || !recordingId) {
      return;
    }
    const existing = this.pendingSalvages.get(recordingId);
    if (existing && existing.timer !== null) {
      return;
    }

    const record: PendingSalvageRecord = existing ?? {
      recordingId,
      fallbackError,
      timer: null,
      timedOut: false,
    };
    record.timedOut = false;
    this.pendingSalvages.set(recordingId, record);
    this.emitPendingSalvageList();

    let attempt = 0;
    const pollOnce = async () => {
      if (this.disposed) {
        this.removePendingSalvage(recordingId);
        return;
      }
      record.timer = null;
      attempt += 1;
      const snap = await this.queryStatusFn(recordingId).catch(() => null);
      if (this.disposed) {
        this.removePendingSalvage(recordingId);
        return;
      }

      if (snap) {
        const terminal = this.resolveSnapshotToOutcome(
          recordingId,
          snap,
          record.fallbackError
        );
        if (terminal) {
          this.removePendingSalvage(recordingId);
          this.callbacks.onSalvageResolved?.(terminal);
          return;
        }
      }

      if (attempt >= this.salvagePollMaxAttempts) {
        // P2-02: Do NOT declare `"failed"` on poll limit! Keep pending for manual recheck / restart recovery.
        record.timedOut = true;
        record.timer = null;
        this.emitPendingSalvageList();
        this.callbacks.onSalvageResolved?.({
          outcome: "pending_salvage",
          recordingId,
          location: "",
          totalBytes: 0,
          partial: true,
          error:
            record.fallbackError ??
            "Recording salvage is still in progress; re-check status or restart app once disk completes.",
        });
        return;
      }

      record.timer = setTimeout(() => {
        void pollOnce();
      }, this.salvagePollIntervalMs);
    };

    record.timer = setTimeout(() => {
      void pollOnce();
    }, this.salvagePollIntervalMs);
  }

  /**
   * P2-02 (v0.2.33): Manually re-queries `recording_status` for all pending/timed-out salvage IDs.
   */
  public async recheckPendingSalvages(): Promise<RecordingStopOutput[]> {
    if (this.disposed) return [];
    const results: RecordingStopOutput[] = [];
    for (const [id, record] of Array.from(this.pendingSalvages.entries())) {
      const snap = await this.queryStatusFn(id).catch(() => null);
      if (this.disposed) break;
      if (snap) {
        const terminal = this.resolveSnapshotToOutcome(id, snap, record.fallbackError);
        if (terminal) {
          this.removePendingSalvage(id);
          this.callbacks.onSalvageResolved?.(terminal);
          results.push(terminal);
          continue;
        }
      }
      results.push({
        outcome: "pending_salvage",
        recordingId: id,
        location: "",
        totalBytes: 0,
        partial: true,
        error: record.fallbackError ?? "Recording salvage is still in progress",
      });
    }
    return results;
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
          }
          this.callbacks.onSalvageResolved?.(res);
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
    for (const rec of this.pendingSalvages.values()) {
      if (rec.timer !== null) {
        clearTimeout(rec.timer);
      }
    }
    this.pendingSalvages.clear();
  }

  private removePendingSalvage(recordingId: string): void {
    const rec = this.pendingSalvages.get(recordingId);
    if (!rec) return;
    if (rec.timer !== null) {
      clearTimeout(rec.timer);
    }
    this.pendingSalvages.delete(recordingId);
    this.emitPendingSalvageList();
  }

  private emitPendingSalvageList(): void {
    this.callbacks.onPendingSalvageChange?.(Array.from(this.pendingSalvages.keys()));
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
