import {
  DEFAULT_MAX_WEB_RECORDING_BYTES,
  isTauriRuntime,
  queryNativeRecordingStatus,
  startPlatformRecording,
  type ActiveLocalRecording,
  type NativeRecordingStatus,
  type RecordingOutcomeKind,
  type RecordingStopOutput,
  type StartRecordingOptions,
} from "./platformMedia";

export type RecordingPhase = "idle" | "starting" | "recording" | "stopping";
export type RecordingSourceKind = "camera" | "screen" | "composite";

export type DeviceSwitchRecordingGuardStatus =
  | "no_recording"
  | "stopped_saved"
  | "start_cancelled"
  | "detached_pending"
  | "failed_timeout";

export interface DeviceSwitchRecordingGuardResult {
  status: DeviceSwitchRecordingGuardStatus;
  allowDeviceRecovery: boolean;
  allowImmediateTrackDisposal: boolean;
  /** Unique ownership token tying deferred stream disposal to this exact recording epoch */
  holdKey?: string;
  output: RecordingStopOutput | null;
  error?: string;
}

export interface RetainedWebRecording {
  id: string;
  filename: string;
  downloadUrl: string;
  totalBytes: number;
  partial: boolean;
  error?: string;
}

export interface PendingSalvageInfo {
  recordingId: string;
  statusUnknown: boolean;
  fallbackError?: string;
}

export interface RecordingControllerCallbacks {
  onPhaseChange?: (phase: RecordingPhase) => void;
  onSourceKindChange?: (sourceKind: RecordingSourceKind | null) => void;
  onAutoStop?: (reason: string, result: RecordingStopOutput) => void;
  onSalvageResolved?: (result: RecordingStopOutput) => void;
  onRecordingHoldReleased?: (holdKey: string) => void;
  onPendingSalvageChange?: (recordingIds: string[]) => void;
  onPendingSalvageDetailsChange?: (items: PendingSalvageInfo[]) => void;
  onRetainedRecordingsChange?: (recordings: RetainedWebRecording[]) => void;
  onError?: (err: Error) => void;
}

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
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
  persistStorage?: StorageLike | null;
  maxRetainedWebRecordings?: number;
  /** Combined hard ceiling across Active + Finalizing + Retained Web recordings */
  maxRetainedWebRecordingBytes?: number;
  /** Override for runtime detection in unit tests */
  isNativeRuntime?: () => boolean;
  /** P2-02 (v0.5.20): Mutual-exclusion guard preventing new camera recording start while devices are switching */
  canStartCameraRecording?: () => boolean | { allowed: boolean; reason?: string };
}

export type ToggleRecordingResult =
  | { kind: "started" }
  | {
      kind: "stopped";
      outcome: RecordingOutcomeKind;
      recordingId?: string;
      location: string;
      totalBytes: number;
      downloadUrl?: string;
      partial?: boolean;
      error?: string;
      detachedNotified?: boolean;
    }
  | { kind: "ignored" };

interface PendingSalvageRecord {
  recordingId: string;
  fallbackError?: string;
  createdAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlightQuery: Promise<RecordingStopOutput | null> | null;
  timedOut: boolean;
  statusUnknown: boolean;
  resolved: boolean;
}

interface PersistedPendingEntry {
  recordingId: string;
  fallbackError?: string;
  createdAtMs: number;
}

export const PENDING_SALVAGES_STORAGE_KEY = "meetdx.pendingRecordingSalvages.v1";
const DEFAULT_SALVAGE_POLL_INTERVAL_MS = 1000;
const DEFAULT_SALVAGE_POLL_MAX_ATTEMPTS = 30;
const DEFAULT_MAX_RETAINED_WEB_RECORDINGS = 3;
const MAX_PERSISTED_PENDING_SALVAGES = 20;
const PERSISTED_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24h
const MAX_NOTIFIED_TERMINAL_IDS = 128;

function isTerminalOutcome(outcome: RecordingOutcomeKind): boolean {
  return outcome !== "pending_salvage";
}

function normalizeOutput(
  res: RecordingStopOutput,
  fallbackId?: string
): RecordingStopOutput {
  let outcome: RecordingOutcomeKind =
    res.outcome ??
    (res.totalBytes <= 0 && !res.location
      ? "failed"
      : res.partial
        ? "partial"
        : "saved");

  if (
    (outcome === "saved" ||
      outcome === "download_started" ||
      outcome === "partial" ||
      outcome === "partial_download_started" ||
      outcome === "failed_recoverable") &&
    res.totalBytes <= 0
  ) {
    outcome = "failed";
  }

  return {
    outcome,
    recordingId: res.recordingId ?? fallbackId,
    location: outcome === "failed" ? "" : res.location,
    totalBytes: outcome === "failed" ? 0 : res.totalBytes,
    ...(res.downloadUrl && outcome !== "failed" ? { downloadUrl: res.downloadUrl } : {}),
    ...(res.partial || outcome === "failed" || outcome === "failed_recoverable"
      ? { partial: true }
      : {}),
    ...(res.error
      ? { error: res.error }
      : outcome === "failed"
        ? { error: "No recording data was captured (0 bytes)" }
        : {}),
  };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof localStorage !== "undefined" && localStorage !== null) {
      return localStorage;
    }
  } catch {
    // ignore restricted storage environments
  }
  return null;
}

/**
 * P2-01..P2-04 (v0.2.36): Recording State Machine with:
 *  - P2-03: Unified Web recording capacity budget across Active + Finalizing (including detached stops)
 *    + Retained recordings so overlapping leave/re-join can NEVER exceed `maxTotalWebRecordingBytes`.
 *  - P2-04: Idempotent recording result registration & terminal notification per recordingId so
 *    receiving the same `recordingId` + `downloadUrl` twice NEVER revokes the active Blob URL.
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
  private readonly storage: StorageLike | null;
  private readonly maxRetainedWebRecordings: number;
  private readonly maxTotalWebRecordingBytes: number;
  private readonly isNativeRuntimeFn: () => boolean;
  private readonly canStartCameraRecordingFn?: () => boolean | { allowed: boolean; reason?: string };

  private phase: RecordingPhase = "idle";
  private activeSourceKind: RecordingSourceKind | null = null;
  private activeStartPromise: Promise<void> | null = null;
  private activeStopPromise: Promise<RecordingStopOutput | null> | null = null;
  /** P2-01 (v0.5.23): Unified per-epoch stop registry shared across normal stop, cancelled-start delayed stop & detached stop */
  private stopPromisesByEpoch = new Map<number, Promise<RecordingStopOutput | null>>();
  private cancelledStartEpoch: number | null = null;
  private detachedStopEpoch: number | null = null;
  private lastCancelledStartOutput: RecordingStopOutput | null = null;
  private resolvedHoldKeys = new Set<string>();
  private resolvedHoldKeyOrder: string[] = [];
  /** P2-01 (v0.5.20): Actual stream & track references owned by each unresolved recording holdKey */
  private heldResourcesByKey = new Map<string, { streams: Set<MediaStream>; tracks: Set<MediaStreamTrack>; trackIds: Set<string> }>();
  private activeRec: ActiveLocalRecording | null = null;
  private activeReservationKey: string | null = null;
  private recordingEpoch = 0;
  private budgetOpSeq = 0;

  /** P2-03 (v0.2.36): Reserved bytes for ALL Active & Finalizing (including detached) Web recordings */
  private reservedWebBudgets = new Map<string, number>();
  private pendingSalvages = new Map<string, PendingSalvageRecord>();
  private retainedWebRecordings: RetainedWebRecording[] = [];
  /** P2-04 (v0.2.36): Bounded set of recordingIds that already emitted a terminal notification */
  private notifiedTerminalOrder: string[] = [];
  private notifiedTerminalIds = new Set<string>();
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
    this.storage =
      deps.persistStorage !== undefined ? deps.persistStorage : getDefaultStorage();
    this.maxRetainedWebRecordings = Math.max(
      1,
      deps.maxRetainedWebRecordings ?? DEFAULT_MAX_RETAINED_WEB_RECORDINGS
    );
    this.maxTotalWebRecordingBytes = Math.max(
      1024,
      deps.maxRetainedWebRecordingBytes ?? DEFAULT_MAX_WEB_RECORDING_BYTES
    );
    this.isNativeRuntimeFn = deps.isNativeRuntime ?? isTauriRuntime;
    this.canStartCameraRecordingFn = deps.canStartCameraRecording;

    this.restorePersistedPendingSalvages();
  }

  public get currentPhase(): RecordingPhase {
    return this.phase;
  }

  public get currentSourceKind(): RecordingSourceKind | null {
    return this.activeSourceKind;
  }

  public get isCameraRecordingLocked(): boolean {
    return this.activeSourceKind === "camera" && this.phase !== "idle";
  }

  public get isRecording(): boolean {
    return this.phase === "recording";
  }

  public get canPauseActiveRecording(): boolean {
    return this.phase === "recording" && Boolean(this.activeRec?.canPause);
  }

  public pauseRecording(): boolean {
    if (this.phase !== "recording" || !this.activeRec?.pause) return false;
    return this.activeRec.pause();
  }

  public resumeRecording(): boolean {
    if (this.phase !== "recording" || !this.activeRec?.resume) return false;
    return this.activeRec.resume();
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

  public get pendingSalvageDetails(): PendingSalvageInfo[] {
    return Array.from(this.pendingSalvages.values()).map((r) => ({
      recordingId: r.recordingId,
      statusUnknown: r.statusUnknown,
      ...(r.fallbackError ? { fallbackError: r.fallbackError } : {}),
    }));
  }

  public get retainedRecordings(): RetainedWebRecording[] {
    return [...this.retainedWebRecordings];
  }

  public get totalRetainedWebBytes(): number {
    return this.retainedWebRecordings.reduce((acc, r) => acc + r.totalBytes, 0);
  }

  public get reservedWebBytes(): number {
    let sum = 0;
    for (const v of this.reservedWebBudgets.values()) {
      sum += v;
    }
    return sum;
  }

  /**
   * P2-03: Remaining Web recording budget subtracting BOTH Retained AND Active/Finalizing reservations.
   */
  public get remainingWebRecordingBudgetBytes(): number {
    return Math.max(
      0,
      this.maxTotalWebRecordingBytes -
        this.totalRetainedWebBytes -
        this.reservedWebBytes
    );
  }

  public async toggle(params: {
    roomId: string;
    targetStream: MediaStream | null;
    sourceKind?: RecordingSourceKind;
    associatedRawStream?: MediaStream | null;
    getCallEpoch: () => number;
    options?: StartRecordingOptions;
  }): Promise<ToggleRecordingResult> {
    const phaseNow = this.getPhase();
    if (phaseNow === "starting" || phaseNow === "stopping") {
      return { kind: "ignored" };
    }

    if (phaseNow === "recording") {
      const rec = this.activeRec;
      const reservationKey = this.activeReservationKey;
      this.activeRec = null;
      this.activeReservationKey = null;
      this.setPhase("stopping");
      if (!rec) {
        if (reservationKey) this.reservedWebBudgets.delete(reservationKey);
        this.setPhase("idle");
        return { kind: "ignored" };
      }
      const myCallEpoch = params.getCallEpoch();
      const myRecEpoch = this.recordingEpoch;
      let resolveStopWaiter!: (val: RecordingStopOutput | null) => void;
      const trackedStopPromise = new Promise<RecordingStopOutput | null>((resolve) => {
        resolveStopWaiter = resolve;
      });
      this.stopPromisesByEpoch.set(myRecEpoch, trackedStopPromise);
      this.activeStopPromise = trackedStopPromise;

      try {
        const rawRes = await rec.stop();
        const res = normalizeOutput(rawRes, rec.id);
        this.retainWebDownloadIfPresent(res);
        if (reservationKey) {
          this.reservedWebBudgets.delete(reservationKey);
        }
        if (res.outcome === "pending_salvage" && res.recordingId) {
          this.trackPendingSalvage(res.recordingId, res.error);
        }

        const detachedDuringStop =
          params.getCallEpoch() !== myCallEpoch ||
          this.getRecordingEpoch() !== myRecEpoch ||
          this.detachedStopEpoch === myRecEpoch;
        if (detachedDuringStop && !this.disposed) {
          this.emitSalvageResolvedOnce(res);
        } else if (isTerminalOutcome(res.outcome) && res.recordingId) {
          this.markTerminalNotified(res.recordingId);
        }
        const leftDuringStop = detachedDuringStop;

        resolveStopWaiter(res);
        return {
          kind: "stopped",
          outcome: res.outcome,
          ...(res.recordingId ? { recordingId: res.recordingId } : {}),
          location: res.location,
          totalBytes: res.totalBytes,
          ...(res.downloadUrl ? { downloadUrl: res.downloadUrl } : {}),
          ...(res.partial ? { partial: true } : {}),
          ...(res.error ? { error: res.error } : {}),
          ...(leftDuringStop ? { detachedNotified: true } : {}),
        };
      } catch (stopErr) {
        if (reservationKey) {
          this.reservedWebBudgets.delete(reservationKey);
        }
        const errMsg = stopErr instanceof Error ? stopErr.message : String(stopErr);
        const failOut: RecordingStopOutput = {
          outcome: "failed",
          recordingId: rec.id,
          location: "",
          totalBytes: 0,
          partial: true,
          error: errMsg,
        };
        resolveStopWaiter(failOut);
        const leftDuringStop =
          params.getCallEpoch() !== myCallEpoch ||
          this.getRecordingEpoch() !== myRecEpoch ||
          this.detachedStopEpoch === myRecEpoch;
        if (leftDuringStop && !this.disposed) {
          this.emitSalvageResolvedOnce(failOut);
          return {
            kind: "stopped",
            outcome: "failed",
            recordingId: rec.id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: errMsg,
            detachedNotified: true,
          };
        }
        throw stopErr;
      } finally {
        if (this.stopPromisesByEpoch.get(myRecEpoch) === trackedStopPromise) {
          this.stopPromisesByEpoch.delete(myRecEpoch);
        }
        if (this.activeStopPromise === trackedStopPromise) {
          this.activeStopPromise = null;
        }
        if (this.getRecordingEpoch() === myRecEpoch) {
          this.setPhase("idle");
        }
        this.markHoldReleased(this.holdKeyForEpoch(myRecEpoch));
      }
    }

    const requestedSourceKind: RecordingSourceKind = params.sourceKind ?? "camera";
    if (requestedSourceKind === "camera" && this.canStartCameraRecordingFn) {
      const verdict = this.canStartCameraRecordingFn();
      const allowed = typeof verdict === "boolean" ? verdict : verdict.allowed;
      if (!allowed) {
        const msg =
          typeof verdict === "object" && verdict.reason
            ? verdict.reason
            : "Cannot start camera recording while camera or microphone devices are switching. Please try again in a moment.";
        throw new Error(msg);
      }
    }

    if (!params.targetStream) {
      throw new Error("No active video or screen stream to record.");
    }

    // P2-03 (v0.2.36): Enforce unified Web budget across Active + Finalizing + Retained BEFORE starting!
    const effectiveOptions: StartRecordingOptions = { ...params.options };
    let reservationKey: string | null = null;
    if (!this.isNativeRuntimeFn()) {
      const inFlightWebCount = this.reservedWebBudgets.size;
      if (
        this.retainedWebRecordings.length + inFlightWebCount >=
        this.maxRetainedWebRecordings
      ) {
        throw new Error(
          `Retained Web recording count limit (${this.maxRetainedWebRecordings}) reached. Please wait for finalizing recordings or clear existing Web recordings before starting a new recording.`
        );
      }
      const remainingBudget = this.remainingWebRecordingBudgetBytes;
      if (remainingBudget <= 0) {
        throw new Error(
          "Web recording memory budget is full due to retained or finalizing recordings. Please wait for saving to finish or clear existing Web recordings before starting a new recording."
        );
      }
      const requestedMax =
        effectiveOptions.maxWebRecordingBytes ?? this.maxTotalWebRecordingBytes;
      const allocatedBudget = Math.min(requestedMax, remainingBudget);
      effectiveOptions.maxWebRecordingBytes = allocatedBudget;

      reservationKey = `web_budget_${++this.budgetOpSeq}`;
      this.reservedWebBudgets.set(reservationKey, allocatedBudget);
    }

    const myCallEpoch = params.getCallEpoch();
    const myRecEpoch = ++this.recordingEpoch;
    this.cancelledStartEpoch = null;
    this.detachedStopEpoch = null;
    this.lastCancelledStartOutput = null;
    this.registerHoldStreamResources(this.holdKeyForEpoch(myRecEpoch), [
      params.targetStream,
      params.associatedRawStream,
    ]);
    this.setSourceKind(requestedSourceKind);
    this.setPhase("starting");

    let resolveStartDone!: () => void;
    const trackedStartPromise = new Promise<void>((resolve) => {
      resolveStartDone = resolve;
    });
    this.activeStartPromise = trackedStartPromise;

    try {
      const rec = await this.startFn(params.roomId || "room", params.targetStream, {
        ...effectiveOptions,
        onAutoStop: (reason, rawRes) => {
          const res = normalizeOutput(rawRes);
          // Atomically transition reserved -> retained BEFORE releasing reservationKey!
          this.retainWebDownloadIfPresent(res);
          if (reservationKey) {
            this.reservedWebBudgets.delete(reservationKey);
          }
          if (res.outcome === "pending_salvage" && res.recordingId) {
            this.trackPendingSalvage(res.recordingId, res.error ?? reason);
          }
          if (this.getRecordingEpoch() === myRecEpoch) {
            this.activeRec = null;
            this.activeReservationKey = null;
            this.setPhase("idle");
            this.markHoldReleased(this.holdKeyForEpoch(myRecEpoch));
            if (params.getCallEpoch() === myCallEpoch) {
              if (this.shouldDeliverNotification(res)) {
                this.callbacks.onAutoStop?.(reason, res);
              }
            } else if (!this.disposed) {
              this.emitSalvageResolvedOnce(res);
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

      const cancelledByDeviceSwitch = this.cancelledStartEpoch === myRecEpoch;
      if (
        cancelledByDeviceSwitch ||
        params.getCallEpoch() !== myCallEpoch ||
        this.getRecordingEpoch() !== myRecEpoch ||
        this.getPhase() !== "starting"
      ) {
        const lateKey = reservationKey;
        const holdKeyForLate = this.holdKeyForEpoch(myRecEpoch);
        if (cancelledByDeviceSwitch && this.getRecordingEpoch() === myRecEpoch) {
          this.setPhase("stopping");
        }

        // P2-01 (v0.5.23): Register cancelled-start delayed stop in the SAME unified
        // stopPromisesByEpoch / activeStopPromise registry BEFORE awaiting rec.stop(),
        // so any subsequent device recovery sees the real pending stop and NEVER releases the hold early!
        let resolveLateStopWaiter!: (val: RecordingStopOutput | null) => void;
        const trackedLateStop = new Promise<RecordingStopOutput | null>((resolve) => {
          resolveLateStopWaiter = resolve;
        });
        this.stopPromisesByEpoch.set(myRecEpoch, trackedLateStop);
        if (this.getRecordingEpoch() === myRecEpoch) {
          this.activeStopPromise = trackedLateStop;
        }

        const finalizeCancelledStart = async (): Promise<RecordingStopOutput | null> => {
          let finalOut: RecordingStopOutput | null = null;
          try {
            const rawRes = await rec.stop();
            if (this.disposed) {
              if (lateKey) this.reservedWebBudgets.delete(lateKey);
              finalOut = null;
              return null;
            }
            const res = normalizeOutput(rawRes, rec.id);
            this.retainWebDownloadIfPresent(res);
            if (lateKey) this.reservedWebBudgets.delete(lateKey);
            if (res.outcome === "pending_salvage" && res.recordingId) {
              this.trackPendingSalvage(res.recordingId, res.error);
            }
            if (this.getRecordingEpoch() === myRecEpoch) {
              this.lastCancelledStartOutput = res;
            }
            this.emitSalvageResolvedOnce(res);
            finalOut = res;
            return res;
          } catch (stopErr) {
            if (lateKey) this.reservedWebBudgets.delete(lateKey);
            if (this.disposed) {
              finalOut = null;
              return null;
            }
            const failOut: RecordingStopOutput = {
              outcome: "failed",
              recordingId: rec.id,
              location: "",
              totalBytes: 0,
              partial: true,
              error: stopErr instanceof Error ? stopErr.message : String(stopErr),
            };
            if (this.getRecordingEpoch() === myRecEpoch) {
              this.lastCancelledStartOutput = failOut;
            }
            this.emitSalvageResolvedOnce(failOut);
            finalOut = failOut;
            return failOut;
          } finally {
            resolveLateStopWaiter(finalOut);
            if (this.stopPromisesByEpoch.get(myRecEpoch) === trackedLateStop) {
              this.stopPromisesByEpoch.delete(myRecEpoch);
            }
            if (this.activeStopPromise === trackedLateStop) {
              this.activeStopPromise = null;
            }
            // Only transition phase -> idle if NO newer recording epoch has superseded myRecEpoch!
            if (
              cancelledByDeviceSwitch &&
              this.getRecordingEpoch() === myRecEpoch &&
              this.getPhase() === "stopping"
            ) {
              this.setPhase("idle");
            }
            this.markHoldReleased(holdKeyForLate);
          }
        };

        if (cancelledByDeviceSwitch) {
          const stopOut = await finalizeCancelledStart();
          if (stopOut) {
            return {
              kind: "stopped",
              outcome: stopOut.outcome,
              ...(stopOut.recordingId ? { recordingId: stopOut.recordingId } : {}),
              location: stopOut.location,
              totalBytes: stopOut.totalBytes,
              ...(stopOut.downloadUrl ? { downloadUrl: stopOut.downloadUrl } : {}),
              ...(stopOut.partial ? { partial: true } : {}),
              ...(stopOut.error ? { error: stopOut.error } : {}),
              detachedNotified: true,
            };
          }
          return { kind: "ignored" };
        }

        void finalizeCancelledStart();
        return { kind: "ignored" };
      }

      this.activeRec = rec;
      this.activeReservationKey = reservationKey;
      this.setPhase("recording");
      return { kind: "started" };
    } catch (err) {
      if (reservationKey) {
        this.reservedWebBudgets.delete(reservationKey);
      }
      const cancelledByDeviceSwitch = this.cancelledStartEpoch === myRecEpoch;
      const leftDuringStart =
        cancelledByDeviceSwitch ||
        params.getCallEpoch() !== myCallEpoch ||
        this.getRecordingEpoch() !== myRecEpoch;
      if (this.getRecordingEpoch() === myRecEpoch) {
        this.setPhase("idle");
      }
      this.markHoldReleased(this.holdKeyForEpoch(myRecEpoch));
      if (leftDuringStart && !this.disposed) {
        const failOut: RecordingStopOutput = {
          outcome: "failed",
          location: "",
          totalBytes: 0,
          partial: true,
          error: err instanceof Error ? err.message : String(err),
        };
        if (cancelledByDeviceSwitch) {
          this.lastCancelledStartOutput = failOut;
        }
        this.callbacks.onSalvageResolved?.(failOut);
        return { kind: "ignored" };
      }
      throw err;
    } finally {
      if (this.activeStartPromise === trackedStartPromise) {
        this.activeStartPromise = null;
      }
      resolveStartDone();
    }
  }

  private resolveSnapshotToOutcome(
    recordingId: string,
    snap: NativeRecordingStatus,
    fallbackError?: string
  ): RecordingStopOutput | null {
    if (snap.state === "committed") {
      if (snap.final_path && snap.total_bytes > 0) {
        return {
          outcome: "saved",
          recordingId,
          location: snap.final_path,
          totalBytes: snap.total_bytes,
        };
      }
      return {
        outcome: "failed",
        recordingId,
        location: "",
        totalBytes: 0,
        partial: true,
        error: "No recording data was captured (0 bytes)",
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
    if (
      (snap.state === "failed_recoverable" || snap.state === "failed") &&
      snap.final_path &&
      snap.total_bytes > 0
    ) {
      return {
        outcome: "failed_recoverable",
        recordingId,
        location: snap.final_path,
        totalBytes: snap.total_bytes,
        partial: true,
        error: snap.error ?? fallbackError ?? "Failed to finalize recording file",
      };
    }
    if (
      snap.state === "aborted_empty" ||
      snap.state === "failed" ||
      snap.state === "failed_recoverable"
    ) {
      return {
        outcome: "failed",
        recordingId,
        location: "",
        totalBytes: 0,
        partial: true,
        error: snap.error ?? fallbackError ?? "Recording salvage failed",
      };
    }
    return null;
  }

  private queryPendingRecordSerialized(
    record: PendingSalvageRecord
  ): Promise<RecordingStopOutput | null> {
    if (record.resolved || this.disposed) {
      return Promise.resolve(null);
    }
    if (record.inFlightQuery) {
      return record.inFlightQuery;
    }

    const id = record.recordingId;
    const p: Promise<RecordingStopOutput | null> = (async () => {
      const snap = await this.queryStatusFn(id).catch(() => null);
      if (this.disposed || record.resolved || this.pendingSalvages.get(id) !== record) {
        return null;
      }

      if (snap) {
        const terminal = this.resolveSnapshotToOutcome(id, snap, record.fallbackError);
        if (terminal) {
          record.resolved = true;
          this.removePendingSalvage(id);
          this.emitSalvageResolvedOnce(terminal);
          return terminal;
        }
        if (snap.state === "unknown") {
          record.statusUnknown = true;
          this.emitPendingSalvageList();
        } else {
          record.statusUnknown = false;
        }
      }
      return null;
    })().finally(() => {
      if (record.inFlightQuery === p) {
        record.inFlightQuery = null;
      }
    });

    record.inFlightQuery = p;
    return p;
  }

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
      createdAtMs: Date.now(),
      timer: null,
      inFlightQuery: null,
      timedOut: false,
      statusUnknown: false,
      resolved: false,
    };
    record.timedOut = false;
    this.pendingSalvages.set(recordingId, record);
    this.persistPendingSalvages();
    this.emitPendingSalvageList();

    let attempt = 0;
    const pollOnce = async () => {
      if (this.disposed || record.resolved || this.pendingSalvages.get(recordingId) !== record) {
        this.stopSalvageTimerOnly(recordingId);
        return;
      }
      record.timer = null;
      attempt += 1;

      const terminal = await this.queryPendingRecordSerialized(record);
      if (
        terminal !== null ||
        this.disposed ||
        record.resolved ||
        this.pendingSalvages.get(recordingId) !== record
      ) {
        return;
      }

      if (attempt >= this.salvagePollMaxAttempts) {
        record.timedOut = true;
        record.timer = null;
        this.persistPendingSalvages();
        this.emitPendingSalvageList();
        this.callbacks.onSalvageResolved?.({
          outcome: "pending_salvage",
          recordingId,
          location: "",
          totalBytes: 0,
          partial: true,
          error:
            record.fallbackError ??
            "Recording salvage is still in progress; click Check Save Status or restart app once disk completes.",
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

  public async recheckPendingSalvages(): Promise<RecordingStopOutput[]> {
    if (this.disposed) return [];
    const results: RecordingStopOutput[] = [];
    for (const [id, record] of Array.from(this.pendingSalvages.entries())) {
      if (this.disposed || record.resolved || this.pendingSalvages.get(id) !== record) {
        continue;
      }
      const terminal = await this.queryPendingRecordSerialized(record);
      if (this.disposed) break;
      if (terminal) {
        results.push(terminal);
        continue;
      }
      if (record.resolved || this.pendingSalvages.get(id) !== record) {
        continue;
      }
      const stillPending: RecordingStopOutput = {
        outcome: "pending_salvage",
        recordingId: id,
        location: "",
        totalBytes: 0,
        partial: true,
        error: record.statusUnknown
          ? "Recording status is unknown; please check the recordings folder and dismiss once verified."
          : record.fallbackError ?? "Recording salvage is still in progress",
      };
      this.callbacks.onSalvageResolved?.(stillPending);
      results.push(stillPending);
    }
    return results;
  }

  public dismissPendingSalvage(recordingId: string): void {
    const rec = this.pendingSalvages.get(recordingId);
    if (!rec) return;
    rec.resolved = true;
    this.removePendingSalvage(recordingId);
  }

  public releaseRetainedRecording(id: string): void {
    const idx = this.retainedWebRecordings.findIndex((r) => r.id === id);
    if (idx < 0) return;
    const [removed] = this.retainedWebRecordings.splice(idx, 1);
    this.revokeUrlSafe(removed.downloadUrl);
    this.callbacks.onRetainedRecordingsChange?.([...this.retainedWebRecordings]);
  }

  public releaseAllRetainedRecordings(): void {
    if (this.retainedWebRecordings.length === 0) return;
    for (const item of this.retainedWebRecordings) {
      this.revokeUrlSafe(item.downloadUrl);
    }
    this.retainedWebRecordings = [];
    this.callbacks.onRetainedRecordingsChange?.([]);
  }

  /**
   * P2-03 (v0.2.36): Detaches active recording so UI returns to lobby immediately, while KEEPING
   * its `reservationKey` in `reservedWebBudgets` until `rec.stop()` finishes so a new meeting
   * cannot over-allocate Web memory while the previous recording is still finalizing!
   */
  /**
   * P2-03 & P2-04 (v0.5.16): Unified recording safeguard for automatic USB camera/mic recovery.
   * Covers ALL non-idle phases ("starting", "recording", "stopping") with explicit structured status:
   *  - Clean stop / cancel -> `allowDeviceRecovery: true, allowImmediateTrackDisposal: true`
   *  - Timeout / detached finalization -> `allowDeviceRecovery: true, allowImmediateTrackDisposal: false`
   *    so meeting recovery proceeds WITHOUT prematurely killing tracks still used by detached salvage!
   */
  public async abortOrStopForDeviceSwitch(params: {
    roomId: string;
    reason: string;
    getCallEpoch: () => number;
    timeoutMs?: number;
  }): Promise<DeviceSwitchRecordingGuardResult> {
    const phaseNow = this.getPhase();
    if (phaseNow === "idle") {
      return {
        status: "no_recording",
        allowDeviceRecovery: true,
        allowImmediateTrackDisposal: true,
        output: null,
      };
    }
    const waitLimitMs = Math.max(25, params.timeoutMs ?? 6_000);

    const raceBounded = <T>(p: Promise<T>, fallbackVal: T): Promise<T> =>
      new Promise<T>((resolve) => {
        let done = false;
        const timer = setTimeout(() => {
          if (done) return;
          done = true;
          resolve(fallbackVal);
        }, waitLimitMs);
        p.then(
          (val) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(val);
          },
          () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(fallbackVal);
          }
        );
      });

    if (phaseNow === "starting") {
      const targetEpoch = this.recordingEpoch;
      const holdKey = this.holdKeyForEpoch(targetEpoch);
      this.cancelledStartEpoch = targetEpoch;
      this.lastCancelledStartOutput = null;
      const pendingStart = this.activeStartPromise;
      if (pendingStart) {
        const finished = await raceBounded(
          pendingStart.then(() => true),
          false
        );
        if (!finished) {
          const msg = `Recording start did not finish within ${waitLimitMs}ms during device recovery (${params.reason}); detached cleanup remains active.`;
          this.callbacks.onError?.(new Error(msg));
          return {
            status: "detached_pending",
            allowDeviceRecovery: true,
            allowImmediateTrackDisposal: false,
            holdKey,
            output: {
              outcome: "failed",
              location: "",
              totalBytes: 0,
              partial: true,
              error: msg,
            },
            error: msg,
          };
        }
      }
      if (this.getPhase() === "recording" || this.getPhase() === "stopping") {
        return await this.abortOrStopForDeviceSwitch(params);
      }
      const inFlightStop = this.stopPromisesByEpoch.get(targetEpoch);
      if (inFlightStop) {
        const timedOutSentinel = Symbol("cancelled-start-stop-timeout");
        const stopRes = await raceBounded<RecordingStopOutput | null | typeof timedOutSentinel>(
          inFlightStop,
          timedOutSentinel
        );
        if (stopRes === timedOutSentinel) {
          this.detachedStopEpoch = targetEpoch;
          const msg = `Cancelled recording stop did not finish within ${waitLimitMs}ms during device recovery (${params.reason}); retaining tracks until save completes.`;
          this.callbacks.onError?.(new Error(msg));
          return {
            status: "detached_pending",
            allowDeviceRecovery: true,
            allowImmediateTrackDisposal: false,
            holdKey,
            output: {
              outcome: "failed",
              location: "",
              totalBytes: 0,
              partial: true,
              error: msg,
            },
            error: msg,
          };
        }
      }
      this.markHoldReleased(holdKey);
      const out = this.getLastCancelledStartOutput();
      return {
        status: "start_cancelled",
        allowDeviceRecovery: true,
        allowImmediateTrackDisposal: true,
        holdKey,
        output: out,
        ...(out?.error ? { error: out.error } : {}),
      };
    }

    if (phaseNow === "stopping") {
      const targetEpoch = this.recordingEpoch;
      const holdKey = this.holdKeyForEpoch(targetEpoch);
      const pendingStop = this.stopPromisesByEpoch.get(targetEpoch) ?? this.activeStopPromise;
      if (!pendingStop) {
        // P2-01 (v0.5.23): NEVER treat missing activeStopPromise as "stopped_saved" while
        // the hold is NOT yet resolved! Fail-closed to detached_pending so recording tracks stay safe.
        if (this.isHoldResolved(holdKey)) {
          return {
            status: "stopped_saved",
            allowDeviceRecovery: true,
            allowImmediateTrackDisposal: true,
            holdKey,
            output: null,
          };
        }
        const msg = `Recording stop is still finalizing without a resolved completion handle during device recovery (${params.reason}); retaining recording tracks fail-closed.`;
        this.callbacks.onError?.(new Error(msg));
        return {
          status: "detached_pending",
          allowDeviceRecovery: true,
          allowImmediateTrackDisposal: false,
          holdKey,
          output: {
            outcome: "failed",
            location: "",
            totalBytes: 0,
            partial: true,
            error: msg,
          },
          error: msg,
        };
      }
      const timedOutSentinel = Symbol("stop-timeout");
      const result = await raceBounded<RecordingStopOutput | null | typeof timedOutSentinel>(
        pendingStop,
        timedOutSentinel
      );
      if (result === timedOutSentinel) {
        this.detachedStopEpoch = targetEpoch;
        const msg = `Recording finalization timed out after ${waitLimitMs}ms during device recovery (${params.reason}); keeping recording tracks until detached save completes.`;
        this.callbacks.onError?.(new Error(msg));
        return {
          status: "detached_pending",
          allowDeviceRecovery: true,
          allowImmediateTrackDisposal: false,
          holdKey,
          output: {
            outcome: "failed",
            location: "",
            totalBytes: 0,
            partial: true,
            error: msg,
          },
          error: msg,
        };
      }
      this.markHoldReleased(holdKey);
      return {
        status: "stopped_saved",
        allowDeviceRecovery: true,
        allowImmediateTrackDisposal: true,
        holdKey,
        output: result,
        ...(result?.error ? { error: result.error } : {}),
      };
    }

    // phaseNow === "recording" — race stop against waitLimitMs so hung stop detaches cleanly
    const targetEpoch = this.recordingEpoch;
    const holdKey = this.holdKeyForEpoch(targetEpoch);
    const stopAttemptPromise = this.toggle({
      roomId: params.roomId,
      targetStream: null,
      getCallEpoch: params.getCallEpoch,
    })
      .then((stopped): { kind: "ok"; output: RecordingStopOutput | null } => {
        if (stopped.kind !== "stopped") {
          return { kind: "ok", output: null };
        }
        return {
          kind: "ok",
          output: {
            outcome: stopped.outcome,
            ...(stopped.recordingId ? { recordingId: stopped.recordingId } : {}),
            location: stopped.location,
            totalBytes: stopped.totalBytes,
            ...(stopped.downloadUrl ? { downloadUrl: stopped.downloadUrl } : {}),
            ...(stopped.partial ? { partial: true } : {}),
            ...(stopped.error ? { error: stopped.error } : {}),
          },
        };
      })
      .catch((err): { kind: "err"; err: unknown } => ({ kind: "err", err }));

    const timedOutSentinel = Symbol("recording-stop-timeout");
    const raced = await raceBounded<
      { kind: "ok"; output: RecordingStopOutput | null } | { kind: "err"; err: unknown } | typeof timedOutSentinel
    >(stopAttemptPromise, timedOutSentinel);

    if (raced === timedOutSentinel) {
      this.detachedStopEpoch = targetEpoch;
      const msg = `Recording stop timed out after ${waitLimitMs}ms during device recovery (${params.reason}); deferring old track disposal until detached save finishes.`;
      this.callbacks.onError?.(new Error(msg));
      void stopAttemptPromise.then((lateRes) => {
        if (this.disposed) return;
        if (lateRes.kind === "ok" && lateRes.output) {
          this.emitSalvageResolvedOnce(lateRes.output);
        } else if (lateRes.kind === "err") {
          const lateErr = lateRes.err instanceof Error ? lateRes.err.message : String(lateRes.err);
          this.emitSalvageResolvedOnce({
            outcome: "failed",
            location: "",
            totalBytes: 0,
            partial: true,
            error: lateErr,
          });
        }
        this.markHoldReleased(holdKey);
      });
      return {
        status: "detached_pending",
        allowDeviceRecovery: true,
        allowImmediateTrackDisposal: false,
        holdKey,
        output: {
          outcome: "failed",
          location: "",
          totalBytes: 0,
          partial: true,
          error: msg,
        },
        error: msg,
      };
    }

    if (raced.kind === "err") {
      // P2-01 (v0.5.19): Stop threw an exception and toggle() already transitioned phase -> "idle"!
      // There is NO pending salvage waiting on old tracks, so release the hold & allow immediate disposal!
      const msg = raced.err instanceof Error ? raced.err.message : String(raced.err);
      this.callbacks.onError?.(raced.err instanceof Error ? raced.err : new Error(msg));
      const isNowIdle = this.getPhase() === "idle";
      if (isNowIdle) {
        this.markHoldReleased(holdKey);
      }
      return {
        status: "failed_timeout",
        allowDeviceRecovery: true,
        allowImmediateTrackDisposal: isNowIdle,
        holdKey,
        output: {
          outcome: "failed",
          location: "",
          totalBytes: 0,
          partial: true,
          error: msg,
        },
        error: msg,
      };
    }

    this.markHoldReleased(holdKey);
    return {
      status: "stopped_saved",
      allowDeviceRecovery: true,
      allowImmediateTrackDisposal: true,
      holdKey,
      output: raced.output,
      ...(raced.output?.error ? { error: raced.output.error } : {}),
    };
  }

  /**
   * P1-02 (v0.7.10): Authoritative policy/lease-revocation recording halt across ALL phases:
   *  - `idle`: returns `"no_recording"`
   *  - `starting`: marks `cancelledStartEpoch`, awaits start settlement, immediately stops & saves any late handle
   *  - `recording`: stops cleanly and saves captured data
   *  - `stopping`: awaits existing finalization
   */
  public async forceCancelOrStopForPolicy(params: {
    roomId: string;
    reason: string;
    getCallEpoch: () => number;
    timeoutMs?: number;
  }): Promise<DeviceSwitchRecordingGuardResult> {
    return this.abortOrStopForDeviceSwitch(params);
  }

  /** P2-05 (v0.7.14): Returns the detached holdKey while async stop is finalizing (or null if idle). */
  public forceStopDetached(timeoutMs = 10_000): string | null {
    const wasBusyOrActive = this.getPhase() !== "idle" || this.activeRec !== null || this.activeStartPromise !== null;
    const prevEpoch = this.recordingEpoch;
    const prevHoldKey = this.holdKeyForEpoch(prevEpoch);
    this.recordingEpoch += 1;
    const rec = this.activeRec;
    const detachedReservationKey = this.activeReservationKey;
    this.activeRec = null;
    this.activeReservationKey = null;
    this.setPhase("idle");

    if (rec) {
      const stopPromise: Promise<RecordingStopOutput | null> = rec
        .stop()
        .then((rawRes) => {
          if (this.disposed) {
            if (detachedReservationKey) {
              this.reservedWebBudgets.delete(detachedReservationKey);
            }
            return null;
          }
          const res = normalizeOutput(rawRes, rec.id);
          this.retainWebDownloadIfPresent(res);
          if (detachedReservationKey) {
            this.reservedWebBudgets.delete(detachedReservationKey);
          }
          if (res.outcome === "pending_salvage" && res.recordingId) {
            this.trackPendingSalvage(res.recordingId, res.error);
          }
          this.emitSalvageResolvedOnce(res);
          return res;
        })
        .catch((stopErr) => {
          if (detachedReservationKey) {
            this.reservedWebBudgets.delete(detachedReservationKey);
          }
          if (this.disposed) return null;
          const failOut: RecordingStopOutput = {
            outcome: "failed",
            recordingId: rec.id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: stopErr instanceof Error ? stopErr.message : String(stopErr),
          };
          this.emitSalvageResolvedOnce(failOut);
          return failOut;
        })
        .finally(() => {
          if (this.stopPromisesByEpoch.get(prevEpoch) === stopPromise) {
            this.stopPromisesByEpoch.delete(prevEpoch);
          }
          this.markHoldReleased(prevHoldKey);
        });
      this.stopPromisesByEpoch.set(prevEpoch, stopPromise);
      void Promise.race([
        stopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
      return prevHoldKey;
    } else {
      if (detachedReservationKey) {
        this.reservedWebBudgets.delete(detachedReservationKey);
      }
      if (wasBusyOrActive && this.activeStartPromise !== null) {
        return prevHoldKey;
      }
      this.markHoldReleased(prevHoldKey);
      return null;
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.forceStopDetached(1000);
    this.reservedWebBudgets.clear();
    for (const rec of this.pendingSalvages.values()) {
      rec.resolved = true;
      if (rec.timer !== null) {
        clearTimeout(rec.timer);
        rec.timer = null;
      }
    }
    this.pendingSalvages.clear();
    this.heldResourcesByKey.clear();
    this.stopPromisesByEpoch.clear();
    this.releaseAllRetainedRecordings();
  }

  private markTerminalNotified(recordingId: string): void {
    if (this.notifiedTerminalIds.has(recordingId)) return;
    while (this.notifiedTerminalOrder.length >= MAX_NOTIFIED_TERMINAL_IDS) {
      const oldest = this.notifiedTerminalOrder.shift();
      if (oldest) this.notifiedTerminalIds.delete(oldest);
    }
    this.notifiedTerminalOrder.push(recordingId);
    this.notifiedTerminalIds.add(recordingId);
  }

  private shouldDeliverNotification(res: RecordingStopOutput): boolean {
    if (!res.recordingId || !isTerminalOutcome(res.outcome)) {
      return true;
    }
    if (this.notifiedTerminalIds.has(res.recordingId)) {
      return false;
    }
    this.markTerminalNotified(res.recordingId);
    return true;
  }

  private emitSalvageResolvedOnce(res: RecordingStopOutput): void {
    if (this.disposed) return;
    if (!this.shouldDeliverNotification(res)) {
      return;
    }
    this.callbacks.onSalvageResolved?.(res);
  }

  /**
   * P2-04 (v0.2.36): Idempotent Web recording retention.
   * If the exact same `recordingId` AND `downloadUrl` arrive again (e.g., natural stop + detached stop),
   * treats it as a clean NO-OP and NEVER revokes the active Blob URL!
   */
  private retainWebDownloadIfPresent(res: RecordingStopOutput): void {
    if (
      this.disposed ||
      !res.downloadUrl ||
      !res.location ||
      res.totalBytes <= 0 ||
      (res.outcome !== "download_started" &&
        res.outcome !== "partial_download_started")
    ) {
      return;
    }
    const id = res.recordingId ?? `web_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existingIdx = this.retainedWebRecordings.findIndex((r) => r.id === id);
    if (existingIdx >= 0) {
      const existing = this.retainedWebRecordings[existingIdx];
      if (existing.downloadUrl === res.downloadUrl) {
        // Exact duplicate result (same ID + same Blob URL) -> NO-OP! Keep URL live!
        return;
      }
      this.revokeUrlSafe(existing.downloadUrl);
      this.retainedWebRecordings.splice(existingIdx, 1);
    }

    this.retainedWebRecordings.push({
      id,
      filename: res.location,
      downloadUrl: res.downloadUrl,
      totalBytes: res.totalBytes,
      partial: res.outcome === "partial_download_started" || Boolean(res.partial),
      ...(res.error ? { error: res.error } : {}),
    });

    this.callbacks.onRetainedRecordingsChange?.([...this.retainedWebRecordings]);
  }

  private revokeUrlSafe(url: string): void {
    try {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    } catch {
      // ignore
    }
  }

  private restorePersistedPendingSalvages(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(PENDING_SALVAGES_STORAGE_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof (entry as PersistedPendingEntry).recordingId === "string"
        ) {
          const item = entry as PersistedPendingEntry;
          const created =
            typeof item.createdAtMs === "number" && Number.isFinite(item.createdAtMs)
              ? item.createdAtMs
              : now;
          if (now - created <= PERSISTED_PENDING_TTL_MS && item.recordingId.trim() !== "") {
            this.pendingSalvages.set(item.recordingId, {
              recordingId: item.recordingId,
              fallbackError:
                typeof item.fallbackError === "string" ? item.fallbackError : undefined,
              createdAtMs: created,
              timer: null,
              inFlightQuery: null,
              timedOut: true,
              statusUnknown: false,
              resolved: false,
            });
          }
        }
      }
    } catch {
      // ignore malformed storage
    }
  }

  private persistPendingSalvages(): void {
    if (!this.storage) return;
    try {
      const entries: PersistedPendingEntry[] = Array.from(this.pendingSalvages.values())
        .slice(-MAX_PERSISTED_PENDING_SALVAGES)
        .map((r) => ({
          recordingId: r.recordingId,
          ...(r.fallbackError ? { fallbackError: r.fallbackError } : {}),
          createdAtMs: r.createdAtMs,
        }));
      this.storage.setItem(PENDING_SALVAGES_STORAGE_KEY, JSON.stringify(entries));
    } catch {
      // ignore quota/private-mode storage errors
    }
  }

  private stopSalvageTimerOnly(recordingId: string): void {
    const rec = this.pendingSalvages.get(recordingId);
    if (rec && rec.timer !== null) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
  }

  private removePendingSalvage(recordingId: string): void {
    const rec = this.pendingSalvages.get(recordingId);
    if (!rec) return;
    if (rec.timer !== null) {
      clearTimeout(rec.timer);
      rec.timer = null;
    }
    this.pendingSalvages.delete(recordingId);
    this.persistPendingSalvages();
    this.emitPendingSalvageList();
  }

  private emitPendingSalvageList(): void {
    this.callbacks.onPendingSalvageChange?.(Array.from(this.pendingSalvages.keys()));
    this.callbacks.onPendingSalvageDetailsChange?.(this.pendingSalvageDetails);
  }

  private getPhase(): RecordingPhase {
    return this.phase;
  }

  private getLastCancelledStartOutput(): RecordingStopOutput | null {
    return this.lastCancelledStartOutput;
  }

  private holdKeyForEpoch(epoch: number): string {
    return `rec_epoch_${epoch}`;
  }

  public isHoldResolved(holdKey: string): boolean {
    return this.resolvedHoldKeys.has(holdKey);
  }

  private registerHoldStreamResources(holdKey: string, streams: Array<MediaStream | null | undefined>): void {
    let rec = this.heldResourcesByKey.get(holdKey);
    if (!rec) {
      rec = { streams: new Set(), tracks: new Set(), trackIds: new Set() };
      this.heldResourcesByKey.set(holdKey, rec);
    }
    for (const st of streams) {
      if (!st) continue;
      rec.streams.add(st);
      if (typeof st.getTracks === "function") {
        for (const tr of st.getTracks()) {
          rec.tracks.add(tr);
          if (tr.id) rec.trackIds.add(tr.id);
        }
      }
    }
  }

  /**
   * P2-01 (v0.5.20): Returns true iff the unresolved recording identified by `holdKey`
   * actually references `stream` or any of its tracks. Intermediate streams acquired during
   * subsequent device recoveries return `false` so they can be disposed immediately without
   * disturbing the original recording stream!
   */
  public doesHoldReferenceStream(holdKey: string, stream: MediaStream | null): boolean {
    if (!stream || this.resolvedHoldKeys.has(holdKey)) return false;
    const rec = this.heldResourcesByKey.get(holdKey);
    if (!rec) return false;
    if (rec.streams.has(stream)) return true;
    if (typeof stream.getTracks === "function") {
      for (const tr of stream.getTracks()) {
        if (rec.tracks.has(tr)) return true;
        if (tr.id && rec.trackIds.has(tr.id)) return true;
      }
    }
    return false;
  }

  /**
   * P2-01 & P2-02 (v0.5.20): Searches all unresolved recording holds (including a recording that
   * may have started mid-device-switch) to determine whether `stream` is still needed by any recording.
   */
  public findActiveHoldForStream(stream: MediaStream | null): string | null {
    if (!stream) return null;
    for (const holdKey of this.heldResourcesByKey.keys()) {
      if (this.doesHoldReferenceStream(holdKey, stream)) {
        return holdKey;
      }
    }
    return null;
  }

  private markHoldReleased(holdKey: string): void {
    this.heldResourcesByKey.delete(holdKey);
    if (this.resolvedHoldKeys.has(holdKey)) return;
    while (this.resolvedHoldKeyOrder.length >= MAX_NOTIFIED_TERMINAL_IDS) {
      const oldest = this.resolvedHoldKeyOrder.shift();
      if (oldest) this.resolvedHoldKeys.delete(oldest);
    }
    this.resolvedHoldKeyOrder.push(holdKey);
    this.resolvedHoldKeys.add(holdKey);
    if (!this.disposed) {
      this.callbacks.onRecordingHoldReleased?.(holdKey);
    }
  }

  private getRecordingEpoch(): number {
    return this.recordingEpoch;
  }

  private setSourceKind(next: RecordingSourceKind | null): void {
    if (this.activeSourceKind !== next) {
      this.activeSourceKind = next;
      this.callbacks.onSourceKindChange?.(next);
    }
  }

  private setPhase(next: RecordingPhase): void {
    if (next === "idle") {
      this.setSourceKind(null);
    }
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
