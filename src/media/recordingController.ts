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

export interface RetainedWebRecording {
  id: string;
  filename: string;
  downloadUrl: string;
  totalBytes: number;
  partial: boolean;
  error?: string;
}

export interface RecordingControllerCallbacks {
  onPhaseChange?: (phase: RecordingPhase) => void;
  onAutoStop?: (reason: string, result: RecordingStopOutput) => void;
  /**
   * Fires on every detached termination (leaving during start/recording/manual-stop,
   * start/stop errors after leave) and whenever a pending salvage resolves or rechecks.
   */
  onSalvageResolved?: (result: RecordingStopOutput) => void;
  onPendingSalvageChange?: (recordingIds: string[]) => void;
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
  /** Storage backend for persisting pending salvage IDs across reloads/restarts */
  persistStorage?: StorageLike | null;
  maxRetainedWebRecordings?: number;
  maxRetainedWebRecordingBytes?: number;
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
  timedOut: boolean;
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
const DEFAULT_MAX_RETAINED_WEB_RECORDING_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_PERSISTED_PENDING_SALVAGES = 20;
const PERSISTED_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24h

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

  // P2-04 (v0.2.34): Never treat a 0-byte recording as saved/downloaded/partial
  if (
    (outcome === "saved" ||
      outcome === "download_started" ||
      outcome === "partial" ||
      outcome === "partial_download_started") &&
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
    ...(res.partial || outcome === "failed" ? { partial: true } : {}),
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
 * P2-01..P2-05 (v0.2.34): Recording State Machine with:
 *  - Persistent `pendingSalvages` across app reloads/restarts + UI recheck support (P2-01)
 *  - Guaranteed outcome notifications across ALL post-leave error/cancel/stop paths (P2-02)
 *  - Accurate `"salvaging"` polling & non-destructive timeout handling
 *  - Strict 0-byte rejection (P2-04)
 *  - Bounded Web recording `downloadUrl` retention for safe re-download & explicit release (P2-05)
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
  private readonly maxRetainedWebRecordingBytes: number;

  private phase: RecordingPhase = "idle";
  private activeRec: ActiveLocalRecording | null = null;
  private recordingEpoch = 0;
  private pendingSalvages = new Map<string, PendingSalvageRecord>();
  private retainedWebRecordings: RetainedWebRecording[] = [];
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
    this.maxRetainedWebRecordingBytes = Math.max(
      1024,
      deps.maxRetainedWebRecordingBytes ?? DEFAULT_MAX_RETAINED_WEB_RECORDING_BYTES
    );

    this.restorePersistedPendingSalvages();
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

  public get retainedRecordings(): RetainedWebRecording[] {
    return [...this.retainedWebRecordings];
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
        this.retainWebDownloadIfPresent(res);
        if (res.outcome === "pending_salvage" && res.recordingId) {
          this.trackPendingSalvage(res.recordingId, res.error);
        }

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
          ...(res.downloadUrl ? { downloadUrl: res.downloadUrl } : {}),
          ...(res.partial ? { partial: true } : {}),
          ...(res.error ? { error: res.error } : {}),
          ...(leftDuringStop ? { detachedNotified: true } : {}),
        };
      } catch (stopErr) {
        // P2-02 (v0.2.34): If user left during manual stop and stop() throws, NEVER lose the error notification!
        const leftDuringStop =
          params.getCallEpoch() !== myCallEpoch ||
          this.getRecordingEpoch() !== myRecEpoch;
        if (leftDuringStop && !this.disposed) {
          this.callbacks.onSalvageResolved?.({
            outcome: "failed",
            recordingId: rec.id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: stopErr instanceof Error ? stopErr.message : String(stopErr),
          });
          return {
            kind: "stopped",
            outcome: "failed",
            recordingId: rec.id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: stopErr instanceof Error ? stopErr.message : String(stopErr),
            detachedNotified: true,
          };
        }
        throw stopErr;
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
          this.retainWebDownloadIfPresent(res);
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
        // P2-02 (v0.2.34): Late recording handle resolved after leave -> stop AND notify ALL outcomes (including failure/exception)!
        void rec
          .stop()
          .then((rawRes) => {
            if (this.disposed) return;
            const res = normalizeOutput(rawRes, rec.id);
            this.retainWebDownloadIfPresent(res);
            if (res.outcome === "pending_salvage" && res.recordingId) {
              this.trackPendingSalvage(res.recordingId, res.error);
            }
            this.callbacks.onSalvageResolved?.(res);
          })
          .catch((stopErr) => {
            if (this.disposed) return;
            this.callbacks.onSalvageResolved?.({
              outcome: "failed",
              recordingId: rec.id,
              location: "",
              totalBytes: 0,
              partial: true,
              error: stopErr instanceof Error ? stopErr.message : String(stopErr),
            });
          });
        return { kind: "ignored" };
      }

      this.activeRec = rec;
      this.setPhase("recording");
      return { kind: "started" };
    } catch (err) {
      const leftDuringStart =
        params.getCallEpoch() !== myCallEpoch ||
        this.getRecordingEpoch() !== myRecEpoch;
      if (this.getRecordingEpoch() === myRecEpoch) {
        this.setPhase("idle");
      }
      // P2-02 (v0.2.34): If user already left when startRecording() rejected, still notify via onSalvageResolved!
      if (leftDuringStart && !this.disposed) {
        this.callbacks.onSalvageResolved?.({
          outcome: "failed",
          location: "",
          totalBytes: 0,
          partial: true,
          error: err instanceof Error ? err.message : String(err),
        });
        return { kind: "ignored" };
      }
      throw err;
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
    return null;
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
      timedOut: false,
    };
    record.timedOut = false;
    this.pendingSalvages.set(recordingId, record);
    this.persistPendingSalvages();
    this.emitPendingSalvageList();

    let attempt = 0;
    const pollOnce = async () => {
      if (this.disposed) {
        this.stopSalvageTimerOnly(recordingId);
        return;
      }
      record.timer = null;
      attempt += 1;
      const snap = await this.queryStatusFn(recordingId).catch(() => null);
      if (this.disposed) {
        this.stopSalvageTimerOnly(recordingId);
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
        // If Rust no longer knows this ID (e.g. after app restart where startup recovery already ran),
        // clear the stale entry without falsely claiming failure if it was older than restart.
        if (snap.state === "unknown") {
          this.removePendingSalvage(id);
          continue;
        }
      }
      const stillPending: RecordingStopOutput = {
        outcome: "pending_salvage",
        recordingId: id,
        location: "",
        totalBytes: 0,
        partial: true,
        error: record.fallbackError ?? "Recording salvage is still in progress",
      };
      this.callbacks.onSalvageResolved?.(stillPending);
      results.push(stillPending);
    }
    return results;
  }

  /**
   * P2-05 (v0.2.34): Releases a retained Web recording Blob URL explicitly when the user dismisses it.
   */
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
          this.retainWebDownloadIfPresent(res);
          if (res.outcome === "pending_salvage" && res.recordingId) {
            this.trackPendingSalvage(res.recordingId, res.error);
          }
          this.callbacks.onSalvageResolved?.(res);
        })
        .catch((stopErr) => {
          // P2-02 (v0.2.34): NEVER swallow stop errors after leaving a call!
          if (this.disposed) return;
          this.callbacks.onSalvageResolved?.({
            outcome: "failed",
            recordingId: rec.id,
            location: "",
            totalBytes: 0,
            partial: true,
            error: stopErr instanceof Error ? stopErr.message : String(stopErr),
          });
        });
      void Promise.race([
        stopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.forceStopDetached(1000);
    // Keep persisted pending salvage IDs in storage so next app launch can recheck them; only clear timers!
    for (const rec of this.pendingSalvages.values()) {
      if (rec.timer !== null) {
        clearTimeout(rec.timer);
        rec.timer = null;
      }
    }
    this.pendingSalvages.clear();
    this.releaseAllRetainedRecordings();
  }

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
    // Avoid duplicates
    const existingIdx = this.retainedWebRecordings.findIndex((r) => r.id === id);
    if (existingIdx >= 0) {
      this.revokeUrlSafe(this.retainedWebRecordings[existingIdx].downloadUrl);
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

    // Enforce count and total byte budgets by evicting oldest retained recordings first
    let totalBytes = this.retainedWebRecordings.reduce((acc, r) => acc + r.totalBytes, 0);
    while (
      this.retainedWebRecordings.length > 1 &&
      (this.retainedWebRecordings.length > this.maxRetainedWebRecordings ||
        totalBytes > this.maxRetainedWebRecordingBytes)
    ) {
      const evicted = this.retainedWebRecordings.shift();
      if (evicted) {
        totalBytes -= evicted.totalBytes;
        this.revokeUrlSafe(evicted.downloadUrl);
      }
    }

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
              timedOut: true,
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
    }
    this.pendingSalvages.delete(recordingId);
    this.persistPendingSalvages();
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
