import type { NoiseSuppressionMode } from "./audio/audioTypes";
import {
  DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS,
  extractStreamDeviceIds,
  MediaAcquireTimeoutError,
  openCameraMicStream,
  type CameraMicSelection,
  type OpenMediaOptions,
} from "./deviceManager";

export type MediaLifecyclePhase = "lobby" | "joining" | "in_call" | "leaving";

export type ActiveStreamOwner =
  | { kind: "lobby" }
  | { kind: "join"; epoch: number }
  | { kind: "call"; epoch: number };
export type DeviceSwitchReason = "manual" | "auto_track_ended" | "auto_device_change" | "auto_unmute_reacquire";

export interface DeviceSwitchGuardDecision {
  proceed?: boolean;
  deferOldStreamStop?: boolean;
  /** Ownership token tying the deferred old stream to a specific recording epoch/ID */
  deferHoldKey?: string;
  error?: string;
}

export interface ResolvedDeviceInfo {
  cameraId: string;
  microphoneId: string;
  requestedCameraId: string;
  requestedMicrophoneId: string;
  cameraFallback: boolean;
  microphoneFallback: boolean;
}

export interface MediaTrackClientAdapter {
  replaceLocalStreamTracks: (tag: string, newStream: MediaStream) => Promise<void>;
  releaseRawCameraStream?: (stream: MediaStream | null) => void;
  updateLocalMediaState: (partial: {
    audioMuted?: boolean;
    videoMuted?: boolean;
    screenSharing?: boolean;
  }) => void;
}

export interface CallMediaControllerCallbacks {
  onStreamChange?: (stream: MediaStream | null) => void;
  onMuteChange?: (state: { audioMuted: boolean; videoMuted: boolean }) => void;
  onPhaseChange?: (phase: MediaLifecyclePhase) => void;
  onDeviceResolved?: (info: ResolvedDeviceInfo) => void;
  onDeviceRollback?: (prevCameraId: string, prevMicId: string) => void;
  onDeviceSwitchStateChange?: (switching: boolean) => void;
  onBeforeDeviceSwitch?: (
    reason: DeviceSwitchReason,
    oldStream: MediaStream | null
  ) => Promise<DeviceSwitchGuardDecision | void> | DeviceSwitchGuardDecision | void;
  onBeforeDeviceSwitchCommit?: (info: {
    reason: DeviceSwitchReason;
    oldStream: MediaStream;
    newStream: MediaStream;
  }) => Promise<DeviceSwitchGuardDecision | void> | DeviceSwitchGuardDecision | void;
  onDeferredLeaseExpired?: (holdKey: string) => void;
  transformOutboundStream?: (rawStream: MediaStream) => Promise<MediaStream>;
  onError?: (err: Error) => void;
}

export interface CallMediaControllerDeps {
  openStream?: (
    sel: Partial<CameraMicSelection>,
    options?: OpenMediaOptions
  ) => Promise<MediaStream | null>;
  /** Hard ceiling (ms) for keeping a deferred recording stream alive if salvage never arrives */
  maxDeferredStreamRetentionMs?: number;
  /** P2-02 (v0.5.23): Hard timeout (ms) for device acquisition (getUserMedia) so switch/recording never deadlock */
  deviceAcquireTimeoutMs?: number;
  /** P2-03 (v0.6.0): Hard timeout (ms) for post-acquire background transform + WebRTC track replacement */
  deviceSwitchCommitTimeoutMs?: number;
  /** A-01 (v0.8.1): Supplies requested noise suppression mode for initial getUserMedia constraints */
  getNoiseSuppressionMode?: () => NoiseSuppressionMode;
}

interface DeferredStreamLease {
  holdKey: string;
  stream: MediaStream;
  callEpoch: number;
  client: MediaTrackClientAdapter | null;
  safetyTimer: ReturnType<typeof setTimeout> | null;
}

function stopAllTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
}

/**
 * Unified Media Lifecycle Controller (v0.2.22):
 *  - P1-01: Tracks BOTH `activeStream` AND in-flight `pendingStreams` (during async replaceTrack).
 *  - P2-04: Inspects `MediaStreamTrack.getSettings().deviceId` to record the ACTUAL acquired camera
 *    and microphone IDs, detects fallback devices, notifies UI to synchronize selection, and compares
 *    actual acquired IDs before reusing lobby preview streams on Join.
 *  - Checks `readyState === "live"` and recovers ended/unplugged USB devices automatically.
 */
export class CallMediaController {
  private readonly callbacks: CallMediaControllerCallbacks;
  private readonly maxDeferredRetentionMs: number;
  private readonly deviceAcquireTimeoutMs: number;
  private readonly deviceSwitchCommitTimeoutMs: number;
  private readonly openStreamFn: (
    sel: Partial<CameraMicSelection>,
    options?: OpenMediaOptions
  ) => Promise<MediaStream | null>;
  private readonly getNoiseSuppressionModeFn?: () => NoiseSuppressionMode;

  private phase: MediaLifecyclePhase = "lobby";
  private callEpoch = 0;
  private lobbySeq = 0;

  private activeStream: MediaStream | null = null;
  private activeStreamOwner: ActiveStreamOwner | null = null;
  private activeStreamActualCameraId = "";
  private activeStreamActualMicId = "";
  private activeStreamRequestedCameraId: string | null = null;
  private activeStreamRequestedMicId: string | null = null;
  private activeStreamCameraFallback = false;
  private activeStreamMicFallback = false;

  private pendingStreams = new Set<MediaStream>();
  private deferredCleanupByKey = new Map<string, Set<DeferredStreamLease>>();
  private resolvedDeferredHoldKeys = new Set<string>();
  private resolvedDeferredHoldKeyOrder: string[] = [];
  private retiredTracks = new WeakSet<MediaStreamTrack>();
  private deferredHoldSeq = 0;
  /** P2-01 (v0.2.27): Per-acquisition-op partial stream registry so old ops NEVER stop new ops' tracks */
  private partialAcquireByOp = new Map<number, Set<MediaStream>>();
  private activeAcquireOps = new Set<number>();
  private acquireOpSeq = 0;
  private lobbyAbort: AbortController | null = null;
  private epochMediaAbort: AbortController | null = null;
  private trackEndedCleanups: Array<() => void> = [];

  private activeClient: MediaTrackClientAdapter | null = null;
  private audioMuted = false;
  private videoMuted = false;
  private selectedCameraId = "";
  private selectedMicId = "";
  private committedCameraId = "";
  private committedMicId = "";
  private moderationSelfUnmuteAllowed = true;
  private moderationCameraAllowed = true;
  private cameraVideoRepublishNeeded = false;

  private epochSwitchChain: Promise<void> = Promise.resolve();
  private epochSwitchSeq = 0;
  private activeDeviceSwitchCount = 0;

  constructor(
    callbacks: CallMediaControllerCallbacks = {},
    deps: CallMediaControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.maxDeferredRetentionMs = Math.max(50, deps.maxDeferredStreamRetentionMs ?? 30_000);
    this.deviceAcquireTimeoutMs = Math.max(20, deps.deviceAcquireTimeoutMs ?? DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS);
    this.deviceSwitchCommitTimeoutMs = Math.max(20, deps.deviceSwitchCommitTimeoutMs ?? 12_000);
    this.openStreamFn = deps.openStream ?? openCameraMicStream;
    this.getNoiseSuppressionModeFn = deps.getNoiseSuppressionMode;
  }

  public get currentPhase(): MediaLifecyclePhase {
    return this.phase;
  }

  public get currentEpoch(): number {
    return this.callEpoch;
  }

  public get stream(): MediaStream | null {
    return this.activeStream;
  }

  public get currentStreamOwner(): ActiveStreamOwner | null {
    return this.activeStreamOwner;
  }

  public get isAudioMuted(): boolean {
    return this.audioMuted;
  }

  public get isVideoMuted(): boolean {
    return this.videoMuted;
  }

  public get pendingStreamCount(): number {
    return this.pendingStreams.size;
  }

  public get trackedPartialStreamCount(): number {
    let count = 0;
    for (const s of this.partialAcquireByOp.values()) count += s.size;
    return count;
  }

  public applyModerationPolicy(policy: {
    selfUnmuteAllowed: boolean;
    cameraAllowed: boolean;
    forceMuteAudioNow?: boolean;
  }): void {
    this.moderationSelfUnmuteAllowed = policy.selfUnmuteAllowed;
    this.moderationCameraAllowed = policy.cameraAllowed;
    if (!policy.cameraAllowed) {
      // MeetClient halts camera video senders via replaceTrack(null) and stops raw transmit clones;
      // mark republish needed so explicit user Camera ON restores WebRTC video frames once allowed!
      this.cameraVideoRepublishNeeded = true;
    }
    if (policy.forceMuteAudioNow && !this.audioMuted) {
      this.setAudioMuted(true);
    }
    if (!policy.cameraAllowed && !this.videoMuted) {
      this.setVideoMuted(true);
    }
  }

  /** P2-02 (v0.5.20): True while any in-call device acquisition or track switch is executing */
  public get isSwitchingDevices(): boolean {
    return this.activeDeviceSwitchCount > 0;
  }

  public get actualCameraId(): string {
    return this.activeStreamActualCameraId;
  }

  public get actualMicrophoneId(): string {
    return this.activeStreamActualMicId;
  }

  public applyAuthoritativeMuteFlags(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getAudioTracks()) {
      tr.enabled = this.retiredTracks.has(tr) ? false : !this.audioMuted;
    }
    for (const tr of stream.getVideoTracks()) {
      tr.enabled = this.retiredTracks.has(tr) ? false : !this.videoMuted;
    }
  }

  private hasLiveTrackOfKind(
    stream: MediaStream | null,
    kind: "audio" | "video"
  ): boolean {
    if (!stream) return false;
    const tracks =
      kind === "audio" ? stream.getAudioTracks() : stream.getVideoTracks();
    return tracks.some((tr) => tr.readyState === "live");
  }

  private doesStreamMatchDevice(
    reqId: string,
    actualId: string,
    requestedId: string | null,
    wasFallback: boolean
  ): boolean {
    if (reqId === "") {
      return !wasFallback && requestedId === "";
    }
    if (actualId !== "") {
      return actualId === reqId;
    }
    return !wasFallback && requestedId === reqId;
  }

  private forEachManagedStream(fn: (stream: MediaStream) => void): void {
    if (this.activeStream) {
      fn(this.activeStream);
    }
    for (const pending of this.pendingStreams) {
      if (pending !== this.activeStream) {
        fn(pending);
      }
    }
    for (const opSet of this.partialAcquireByOp.values()) {
      for (const partial of opSet) {
        if (partial !== this.activeStream && !this.pendingStreams.has(partial)) {
          fn(partial);
        }
      }
    }
  }

  private setSwitchingDevicesDelta(delta: number): void {
    const wasSwitching = this.activeDeviceSwitchCount > 0;
    this.activeDeviceSwitchCount = Math.max(0, this.activeDeviceSwitchCount + delta);
    const nowSwitching = this.activeDeviceSwitchCount > 0;
    if (wasSwitching !== nowSwitching) {
      this.callbacks.onDeviceSwitchStateChange?.(nowSwitching);
    }
  }

  private resetSwitchingDevicesState(): void {
    if (this.activeDeviceSwitchCount !== 0) {
      this.activeDeviceSwitchCount = 0;
      this.callbacks.onDeviceSwitchStateChange?.(false);
    }
  }

  private forEachDeferredStream(fn: (stream: MediaStream) => void): void {
    for (const leaseSet of this.deferredCleanupByKey.values()) {
      for (const lease of leaseSet) {
        if (lease.stream !== this.activeStream) {
          fn(lease.stream);
        }
      }
    }
  }

  private isStreamHeldByAnyOtherLease(stream: MediaStream, excludeLease: DeferredStreamLease): boolean {
    for (const leaseSet of this.deferredCleanupByKey.values()) {
      for (const lease of leaseSet) {
        if (lease !== excludeLease && lease.stream === stream) {
          return true;
        }
      }
    }
    return false;
  }

  private rememberResolvedHoldKey(holdKey: string): void {
    if (this.resolvedDeferredHoldKeys.has(holdKey)) return;
    while (this.resolvedDeferredHoldKeyOrder.length >= 128) {
      const oldest = this.resolvedDeferredHoldKeyOrder.shift();
      if (oldest) this.resolvedDeferredHoldKeys.delete(oldest);
    }
    this.resolvedDeferredHoldKeyOrder.push(holdKey);
    this.resolvedDeferredHoldKeys.add(holdKey);
  }

  private disposeDeferredLease(lease: DeferredStreamLease): void {
    if (lease.safetyTimer !== null) {
      clearTimeout(lease.safetyTimer);
      lease.safetyTimer = null;
    }
    if (
      lease.stream !== this.activeStream &&
      !this.isStreamHeldByAnyOtherLease(lease.stream, lease)
    ) {
      (lease.client ?? this.activeClient)?.releaseRawCameraStream?.(lease.stream);
      stopAllTracks(lease.stream);
    }
  }

  /**
   * P2-01 (v0.5.20): Multi-lease per `holdKey` stream retention.
   * - Never overwrites or prematurely disposes an existing lease under the same `holdKey`!
   * - Order-independent: if `holdKey` was already marked resolved before registration,
   *   disposes `oldStream` immediately (unless still referenced by another active lease).
   * - Deduplicates identical stream registrations under the same `holdKey`.
   */
  private deferStreamForRecordingHold(
    oldStream: MediaStream,
    holdKey: string,
    callEpoch: number,
    client: MediaTrackClientAdapter | null
  ): void {
    client?.releaseRawCameraStream?.(oldStream);
    for (const tr of oldStream.getTracks()) {
      this.retiredTracks.add(tr);
      if (tr.kind === "audio" && this.audioMuted) {
        tr.enabled = false;
      }
      if (tr.kind === "video" && this.videoMuted) {
        tr.enabled = false;
      }
    }

    if (this.resolvedDeferredHoldKeys.has(holdKey)) {
      const dummyLease: DeferredStreamLease = {
        holdKey,
        stream: oldStream,
        callEpoch,
        client,
        safetyTimer: null,
      };
      if (oldStream !== this.activeStream && !this.isStreamHeldByAnyOtherLease(oldStream, dummyLease)) {
        stopAllTracks(oldStream);
      }
      return;
    }

    let leaseSet = this.deferredCleanupByKey.get(holdKey);
    if (!leaseSet) {
      leaseSet = new Set<DeferredStreamLease>();
      this.deferredCleanupByKey.set(holdKey, leaseSet);
    }
    for (const existing of leaseSet) {
      if (existing.stream === oldStream) {
        return;
      }
    }

    const lease: DeferredStreamLease = {
      holdKey,
      stream: oldStream,
      callEpoch,
      client,
      safetyTimer: null,
    };
    lease.safetyTimer = setTimeout(() => {
      const currentSet = this.deferredCleanupByKey.get(holdKey);
      if (!currentSet || !currentSet.has(lease)) return;
      currentSet.delete(lease);
      if (currentSet.size === 0) {
        this.deferredCleanupByKey.delete(holdKey);
      }
      this.disposeDeferredLease(lease);
      this.callbacks.onDeferredLeaseExpired?.(holdKey);
    }, this.maxDeferredRetentionMs);

    leaseSet.add(lease);
  }

  private clearTrackEndedListeners(): void {
    for (const cleanup of this.trackEndedCleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    this.trackEndedCleanups = [];
  }

  private bindTrackEndedListeners(stream: MediaStream | null): void {
    this.clearTrackEndedListeners();
    if (!stream) return;

    for (const tr of stream.getTracks()) {
      if (typeof tr.addEventListener !== "function") continue;
      const onEnded = () => {
        if (this.getPhase() !== "in_call" || this.activeStream !== stream) {
          return;
        }
        const needAudio = tr.kind === "audio" && !this.audioMuted;
        const needVideo = tr.kind === "video" && !this.videoMuted;
        if (needAudio || needVideo) {
          void this.switchDevices(this.selectedCameraId, this.selectedMicId, "auto_track_ended");
        }
      };
      tr.addEventListener("ended", onEnded, { once: true });
      this.trackEndedCleanups.push(() => {
        if (typeof tr.removeEventListener === "function") {
          tr.removeEventListener("ended", onEnded);
        }
      });
    }
  }

  /**
   * M817-01 (v0.8.18): Collects all live tracks currently protected by activeStream,
   * in-flight pendingStreams, or deferred recording leases so stopping an obsolete or
   * alternate MediaStream container NEVER terminates a track still in active use.
   */
  private getProtectedLiveTracks(): Set<MediaStreamTrack> {
    const protectedTracks = new Set<MediaStreamTrack>();
    const collect = (st: MediaStream | null | undefined) => {
      if (!st) return;
      for (const tr of st.getTracks()) {
        if (tr.readyState === "live") {
          protectedTracks.add(tr);
        }
      }
    };
    collect(this.activeStream);
    for (const pending of this.pendingStreams) {
      collect(pending);
    }
    for (const leaseSet of this.deferredCleanupByKey.values()) {
      for (const lease of leaseSet) {
        collect(lease.stream);
      }
    }
    return protectedTracks;
  }

  private stopUnprotectedTracks(stream: MediaStream | null | undefined): void {
    if (!stream) return;
    const protectedTracks = this.getProtectedLiveTracks();
    for (const tr of stream.getTracks()) {
      if (protectedTracks.has(tr)) continue;
      try {
        tr.stop();
      } catch {
        // ignore
      }
    }
  }

  /**
   * P2-04: Records ACTUAL acquired device IDs from track.getSettings().deviceId and
   * notifies UI if a fallback device was used.
   */
  private setActiveStream(
    stream: MediaStream | null,
    reqCameraId: string | null,
    reqMicId: string | null,
    owner?: ActiveStreamOwner | null
  ): void {
    this.activeStream = stream;
    if (!stream) {
      this.activeStreamOwner = null;
      this.activeStreamActualCameraId = "";
      this.activeStreamActualMicId = "";
      this.activeStreamRequestedCameraId = null;
      this.activeStreamRequestedMicId = null;
      this.activeStreamCameraFallback = false;
      this.activeStreamMicFallback = false;
      this.bindTrackEndedListeners(null);
      this.callbacks.onStreamChange?.(null);
      return;
    }

    const reqCam = reqCameraId ?? "";
    const reqMic = reqMicId ?? "";
    const actual = extractStreamDeviceIds(stream);
    const hasVideo = this.hasLiveTrackOfKind(stream, "video");
    const hasAudio = this.hasLiveTrackOfKind(stream, "audio");

    const cameraFallback = Boolean(
      reqCam !== "" && (!hasVideo || (actual.cameraId !== "" && actual.cameraId !== reqCam))
    );
    const microphoneFallback = Boolean(
      reqMic !== "" && (!hasAudio || (actual.microphoneId !== "" && actual.microphoneId !== reqMic))
    );

    this.activeStreamActualCameraId = hasVideo ? actual.cameraId : "";
    this.activeStreamActualMicId = hasAudio ? actual.microphoneId : "";
    this.activeStreamRequestedCameraId = reqCam;
    this.activeStreamRequestedMicId = reqMic;
    this.activeStreamCameraFallback = cameraFallback;
    this.activeStreamMicFallback = microphoneFallback;

    const resolvedCameraId = cameraFallback
      ? (hasVideo ? actual.cameraId : "")
      : (reqCam || actual.cameraId);
    const resolvedMicId = microphoneFallback
      ? (hasAudio ? actual.microphoneId : "")
      : (reqMic || actual.microphoneId);

    this.committedCameraId = resolvedCameraId;
    this.committedMicId = resolvedMicId;
    if (cameraFallback) {
      this.selectedCameraId = resolvedCameraId;
    }
    if (microphoneFallback) {
      this.selectedMicId = resolvedMicId;
    }

    this.activeStreamOwner =
      owner ??
      (this.phase === "in_call"
        ? { kind: "call", epoch: this.callEpoch }
        : this.phase === "joining"
          ? { kind: "join", epoch: this.callEpoch }
          : { kind: "lobby" });
    this.bindTrackEndedListeners(stream);
    this.callbacks.onStreamChange?.(stream);
    this.callbacks.onDeviceResolved?.({
      cameraId: resolvedCameraId,
      microphoneId: resolvedMicId,
      requestedCameraId: reqCam,
      requestedMicrophoneId: reqMic,
      cameraFallback,
      microphoneFallback,
    });
  }

  private beginAcquireOp(): number {
    const id = ++this.acquireOpSeq;
    this.activeAcquireOps.add(id);
    return id;
  }

  private trackPartialStream(opId: number, stream: MediaStream): void {
    if (!this.activeAcquireOps.has(opId)) {
      stopAllTracks(stream);
      return;
    }
    this.applyAuthoritativeMuteFlags(stream);
    let set = this.partialAcquireByOp.get(opId);
    if (!set) {
      set = new Set<MediaStream>();
      this.partialAcquireByOp.set(opId, set);
    }
    set.add(stream);
  }

  private clearTrackedPartialsForOp(
    opId: number,
    exceptStream?: MediaStream | null
  ): void {
    this.activeAcquireOps.delete(opId);
    const opSet = this.partialAcquireByOp.get(opId);
    if (!opSet) return;
    this.partialAcquireByOp.delete(opId);
    const mergedTracks = new Set<MediaStreamTrack>([
      ...(exceptStream ? exceptStream.getTracks() : []),
      ...this.getProtectedLiveTracks(),
    ]);
    for (const st of opSet) {
      if (st !== exceptStream && st !== this.activeStream) {
        for (const tr of st.getTracks()) {
          if (!mergedTracks.has(tr)) {
            try {
              tr.stop();
            } catch {
              // ignore
            }
          }
        }
      }
    }
  }

  private clearAllTrackedPartials(): void {
    this.activeAcquireOps.clear();
    for (const opId of Array.from(this.partialAcquireByOp.keys())) {
      this.clearTrackedPartialsForOp(opId, null);
    }
  }

  private raceWithAbortAndTimeout<T>(
    workPromise: Promise<T>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    timeoutLabel: string
  ): Promise<{ aborted: true } | { aborted: false; value: T }> {
    if (signal?.aborted) {
      return Promise.resolve({ aborted: true });
    }
    return new Promise<{ aborted: true } | { aborted: false; value: T }>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ aborted: true });
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error(`${timeoutLabel} timed out after ${timeoutMs}ms.`);
        err.name = "TimeoutError";
        reject(err);
      }, Math.max(20, timeoutMs));

      workPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ aborted: false, value });
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  private invokeOpenStreamBounded(
    sel: Partial<CameraMicSelection>,
    options: OpenMediaOptions
  ): Promise<MediaStream | null> {
    const outerSignal = options.signal;
    if (outerSignal?.aborted) {
      return Promise.resolve(null);
    }
    const timeoutMs = options.timeoutMs ?? this.deviceAcquireTimeoutMs;
    const opAbort = new AbortController();

    return new Promise<MediaStream | null>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (outerSignal) {
          outerSignal.removeEventListener("abort", onOuterAbort);
        }
      };

      const onOuterAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        opAbort.abort();
        resolve(null);
      };

      if (outerSignal) {
        outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        opAbort.abort();
        reject(new MediaAcquireTimeoutError(timeoutMs));
      }, timeoutMs);

      let rawPromise: Promise<MediaStream | null>;
      try {
        const effectiveSel: Partial<CameraMicSelection> =
          sel.noiseSuppressionMode === undefined && this.getNoiseSuppressionModeFn
            ? { ...sel, noiseSuppressionMode: this.getNoiseSuppressionModeFn() }
            : sel;
        rawPromise = this.openStreamFn(effectiveSel, {
          ...options,
          signal: opAbort.signal,
          timeoutMs,
        });
      } catch (syncErr) {
        if (!settled) {
          settled = true;
          cleanup();
          opAbort.abort();
          reject(syncErr);
        }
        return;
      }

      rawPromise.then(
        (stream) => {
          if (settled || opAbort.signal.aborted || outerSignal?.aborted) {
            this.stopUnprotectedTracks(stream);
            if (!settled) {
              settled = true;
              cleanup();
              resolve(null);
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(stream);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  public async requestLobbyPreview(sel: {
    cameraId?: string;
    microphoneId?: string;
    audioMuted: boolean;
    videoMuted: boolean;
  }): Promise<MediaStream | null> {
    if (this.getPhase() !== "lobby") {
      return null;
    }
    this.lobbyAbort?.abort();
    const myAbort = new AbortController();
    this.lobbyAbort = myAbort;

    const myOpId = this.beginAcquireOp();
    const myLobbySeq = ++this.lobbySeq;
    const reqCamId = sel.cameraId ?? "";
    const reqMicId = sel.microphoneId ?? "";
    this.selectedCameraId = reqCamId;
    this.selectedMicId = reqMicId;
    this.audioMuted = sel.audioMuted;
    this.videoMuted = sel.videoMuted;

    let newStream: MediaStream | null = null;
    try {
      newStream = await this.invokeOpenStreamBounded(
        {
          cameraId: reqCamId || undefined,
          microphoneId: reqMicId || undefined,
          audioEnabled: !this.audioMuted,
          videoEnabled: !this.videoMuted,
        },
        {
          signal: myAbort.signal,
          timeoutMs: this.deviceAcquireTimeoutMs,
          onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
        }
      );
    } catch (err) {
      this.clearTrackedPartialsForOp(myOpId, null);
      if (this.lobbyAbort === myAbort) this.lobbyAbort = null;
      if (this.getLobbySeq() === myLobbySeq && this.getPhase() === "lobby") {
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
      return null;
    }

    if (this.lobbyAbort === myAbort) {
      this.lobbyAbort = null;
    }

    if (this.getPhase() !== "lobby" || this.getLobbySeq() !== myLobbySeq) {
      this.clearTrackedPartialsForOp(myOpId, null);
      this.stopUnprotectedTracks(newStream);
      return null;
    }
    this.clearTrackedPartialsForOp(myOpId, newStream);
    this.applyAuthoritativeMuteFlags(newStream);
    const oldStream = this.activeStream;
    this.setActiveStream(newStream, reqCamId, reqMicId, newStream ? { kind: "lobby" } : null);
    if (oldStream && oldStream !== newStream) {
      this.stopUnprotectedTracks(oldStream);
    }
    return newStream;
  }

  public cancelLobbyPreview(): void {
    this.lobbySeq += 1;
    this.lobbyAbort?.abort();
    this.lobbyAbort = null;
  }

  public async beginJoin(opts: {
    cameraId?: string;
    microphoneId?: string;
    audioMuted: boolean;
    videoMuted: boolean;
  }): Promise<{ epoch: number; stream: MediaStream | null; acquiredInJoin: boolean }> {
    this.lobbySeq += 1;
    this.setPhase("joining");

    const joinEpoch = ++this.callEpoch;
    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;
    this.moderationSelfUnmuteAllowed = true;
    this.moderationCameraAllowed = true;
    this.cameraVideoRepublishNeeded = false;
    this.resetSwitchingDevicesState();

    const reqCamId = opts.cameraId ?? "";
    const reqMicId = opts.microphoneId ?? "";
    this.selectedCameraId = reqCamId;
    this.selectedMicId = reqMicId;
    this.audioMuted = opts.audioMuted;
    this.videoMuted = opts.videoMuted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    let stream = this.activeStream;
    const hasLiveTrack = Boolean(
      stream && stream.getTracks().some((tr) => tr.readyState === "live")
    );
    const camMatches = this.doesStreamMatchDevice(
      reqCamId,
      this.activeStreamActualCameraId,
      this.activeStreamRequestedCameraId,
      this.activeStreamCameraFallback
    );
    const micMatches = this.doesStreamMatchDevice(
      reqMicId,
      this.activeStreamActualMicId,
      this.activeStreamRequestedMicId,
      this.activeStreamMicFallback
    );
    let acquiredInJoin = false;

    this.lobbyAbort?.abort();
    this.lobbyAbort = null;
    this.epochMediaAbort?.abort();
    const joinAbort = new AbortController();
    this.epochMediaAbort = joinAbort;

    if (!stream || !hasLiveTrack || !camMatches || !micMatches) {
      const stalePreview = stream;
      this.setActiveStream(null, null, null);
      this.stopUnprotectedTracks(stalePreview);

      const myOpId = this.beginAcquireOp();
      let fresh: MediaStream | null = null;
      try {
        fresh = await this.invokeOpenStreamBounded(
          {
            cameraId: reqCamId || undefined,
            microphoneId: reqMicId || undefined,
            audioEnabled: !this.audioMuted,
            videoEnabled: !this.videoMuted,
          },
          {
            signal: joinAbort.signal,
            timeoutMs: this.deviceAcquireTimeoutMs,
            onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
          }
        );
      } catch (err) {
        this.clearTrackedPartialsForOp(myOpId, null);
        if (this.epochMediaAbort === joinAbort) this.epochMediaAbort = null;
        if (this.getEpoch() === joinEpoch && this.getPhase() === "joining") {
          this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
        fresh = null;
      }

      if (this.epochMediaAbort === joinAbort) {
        this.epochMediaAbort = null;
      }

      if (this.getEpoch() !== joinEpoch || this.getPhase() !== "joining") {
        this.clearTrackedPartialsForOp(myOpId, null);
        this.stopUnprotectedTracks(fresh);
        return { epoch: joinEpoch, stream: null, acquiredInJoin: false };
      }
      this.clearTrackedPartialsForOp(myOpId, fresh);

      stream = fresh;
      acquiredInJoin = Boolean(fresh);
      this.applyAuthoritativeMuteFlags(stream);
      this.setActiveStream(
        stream,
        reqCamId,
        reqMicId,
        stream ? { kind: "join", epoch: joinEpoch } : null
      );
    } else {
      // M817-01 (v0.8.18): Synchronously transfer capture ownership to this join epoch on reuse!
      this.activeStreamOwner = { kind: "join", epoch: joinEpoch };
      this.applyAuthoritativeMuteFlags(stream);
    }

    return { epoch: joinEpoch, stream, acquiredInJoin };
  }

  public completeJoin(epoch: number, client: MediaTrackClientAdapter): boolean {
    if (this.getEpoch() !== epoch || this.getPhase() !== "joining") {
      return false;
    }
    this.activeClient = client;
    if (this.activeStream) {
      this.activeStreamOwner = { kind: "call", epoch };
    }
    this.applyAuthoritativeMuteFlags(this.activeStream);
    this.setPhase("in_call");
    return true;
  }

  /**
   * F815-01 / FT815-03 (v0.8.16): Synchronously invalidates an in-flight `joining` epoch
   * (e.g. Waiting Room Cancel pressed after admission started awaiting Core/media) WITHOUT
   * stopping a live lobby preview stream. Delayed server cancel responses cannot affect
   * any later epoch started after this synchronous invalidation (FT815-07).
   */
  public cancelPendingJoin(): number | null {
    if (this.getPhase() !== "joining") return null;
    const cancelledEpoch = this.callEpoch;
    this.callEpoch += 1;
    this.activeClient = null;
    this.epochMediaAbort?.abort();
    this.epochMediaAbort = null;
    // M817-01 (v0.8.18): Transfer any live capture synchronously back to lobby ownership so
    // stale cancelled-epoch failJoin() cleanup can NEVER stop a preview or re-join reused capture!
    if (this.activeStream) {
      const hasLive = this.activeStream.getTracks().some((tr) => tr.readyState === "live");
      if (hasLive) {
        this.activeStreamOwner = { kind: "lobby" };
      } else {
        this.setActiveStream(null, null, null);
      }
    }
    this.setPhase("lobby");
    return cancelledEpoch;
  }

  /**
   * M817-01 (v0.8.18): Ownership-safe join failure cleanup.
   *  - NEVER stops or clears `activeStream` if ownership has already transferred to lobby
   *    or a newer join/call epoch (even if `acquiredInJoin` was true in the stale closure).
   *  - Stops unprotected tracks of any stale `acquiredStream` that is no longer active
   *    (e.g. replaced by a newer lobby preview or device switch) while protecting any
   *    track shared across alternate MediaStream wrappers.
   *  - For a currently-owned joining epoch, releases fresh failed captures or hands a
   *    reused lobby preview cleanly back to `{ kind: "lobby" }`.
   */
  public failJoin(
    epoch: number,
    acquiredInJoin: boolean,
    acquiredStream: MediaStream | null
  ): void {
    const isCurrentJoinEpoch =
      this.getEpoch() === epoch && this.getPhase() === "joining";
    const ownsActiveStream = Boolean(
      acquiredStream &&
        this.activeStream === acquiredStream &&
        this.activeStreamOwner?.kind === "join" &&
        this.activeStreamOwner.epoch === epoch
    );

    if (acquiredStream) {
      this.pendingStreams.delete(acquiredStream);
      if (ownsActiveStream) {
        if (acquiredInJoin) {
          this.setActiveStream(null, null, null);
          this.stopUnprotectedTracks(acquiredStream);
        } else if (isCurrentJoinEpoch) {
          this.activeStreamOwner = { kind: "lobby" };
        }
      } else if (acquiredInJoin && this.activeStream !== acquiredStream) {
        this.stopUnprotectedTracks(acquiredStream);
      }
    }

    if (isCurrentJoinEpoch) {
      this.activeClient = null;
      if (
        this.activeStream &&
        this.activeStreamOwner?.kind === "join" &&
        this.activeStreamOwner.epoch === epoch
      ) {
        this.activeStreamOwner = { kind: "lobby" };
      }
      this.setPhase("lobby");
    }
  }

  public get deferredStreamCount(): number {
    let total = 0;
    for (const set of this.deferredCleanupByKey.values()) {
      total += set.size;
    }
    return total;
  }

  /**
   * P2-01 (v0.5.20): Ownership-keyed, multi-lease, order-independent release of deferred streams.
   */
  public releaseDeferredStreams(holdKey?: string): void {
    if (holdKey) {
      this.rememberResolvedHoldKey(holdKey);
      const leaseSet = this.deferredCleanupByKey.get(holdKey);
      if (leaseSet) {
        this.deferredCleanupByKey.delete(holdKey);
        for (const lease of Array.from(leaseSet)) {
          this.disposeDeferredLease(lease);
        }
      }
      return;
    }

    for (const [key, leaseSet] of Array.from(this.deferredCleanupByKey.entries())) {
      this.deferredCleanupByKey.delete(key);
      for (const lease of Array.from(leaseSet)) {
        this.disposeDeferredLease(lease);
      }
    }
    this.resolvedDeferredHoldKeys.clear();
    this.resolvedDeferredHoldKeyOrder = [];
  }

  public leaveCall(): number {
    this.setPhase("leaving");
    this.lobbySeq += 1;
    const nextEpoch = ++this.callEpoch;
    this.activeClient = null;

    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;
    this.moderationSelfUnmuteAllowed = true;
    this.moderationCameraAllowed = true;
    this.cameraVideoRepublishNeeded = false;
    this.resetSwitchingDevicesState();

    this.lobbyAbort?.abort();
    this.lobbyAbort = null;
    this.epochMediaAbort?.abort();
    this.epochMediaAbort = null;

    this.clearAllTrackedPartials();

    this.releaseDeferredStreams();
    for (const pending of Array.from(this.pendingStreams)) {
      stopAllTracks(pending);
    }
    this.pendingStreams.clear();

    const oldStream = this.activeStream;
    this.setActiveStream(null, null, null);
    stopAllTracks(oldStream);

    this.setPhase("lobby");
    return nextEpoch;
  }

  public setAudioMuted(muted: boolean): void {
    if (!muted && this.getPhase() === "in_call" && !this.moderationSelfUnmuteAllowed) {
      return;
    }
    this.audioMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    this.forEachManagedStream((st) => {
      for (const tr of st.getAudioTracks()) {
        tr.enabled = this.retiredTracks.has(tr) ? false : !muted;
      }
    });
    // P2-02 (v0.5.19): Immediately silence deferred/retiring audio tracks on mute,
    // and NEVER re-enable retired tracks when the user unmutes!
    if (muted) {
      this.forEachDeferredStream((st) => {
        for (const tr of st.getAudioTracks()) {
          tr.enabled = false;
        }
      });
    }
    this.activeClient?.updateLocalMediaState({ audioMuted: muted });

    if (
      this.getPhase() === "in_call" &&
      !muted &&
      !this.hasLiveTrackOfKind(this.activeStream, "audio") &&
      this.pendingStreams.size === 0
    ) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId, "auto_unmute_reacquire");
    }
  }

  public setVideoMuted(muted: boolean): void {
    if (!muted && this.getPhase() === "in_call" && !this.moderationCameraAllowed) {
      return;
    }
    this.videoMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    this.forEachManagedStream((st) => {
      for (const tr of st.getVideoTracks()) {
        tr.enabled = this.retiredTracks.has(tr) ? false : !muted;
      }
    });
    // P2-02 (v0.5.19): Immediately silence deferred/retiring video tracks on mute,
    // and NEVER re-enable retired tracks when the user turns camera back ON!
    if (muted) {
      this.forEachDeferredStream((st) => {
        for (const tr of st.getVideoTracks()) {
          tr.enabled = false;
        }
      });
    }
    this.activeClient?.updateLocalMediaState({ videoMuted: muted });

    if (
      this.getPhase() === "in_call" &&
      !muted &&
      !this.hasLiveTrackOfKind(this.activeStream, "video") &&
      this.pendingStreams.size === 0
    ) {
      this.cameraVideoRepublishNeeded = false;
      void this.switchDevices(this.selectedCameraId, this.selectedMicId, "auto_unmute_reacquire");
      return;
    }

    if (
      this.getPhase() === "in_call" &&
      !muted &&
      this.cameraVideoRepublishNeeded &&
      this.activeStream &&
      this.activeClient &&
      this.hasLiveTrackOfKind(this.activeStream, "video")
    ) {
      this.cameraVideoRepublishNeeded = false;
      void this.republishCameraStreamAfterRestriction(
        this.callEpoch,
        this.activeClient,
        this.activeStream
      );
    }
  }

  private async republishCameraStreamAfterRestriction(
    myEpoch: number,
    myClient: MediaTrackClientAdapter,
    rawStream: MediaStream
  ): Promise<void> {
    try {
      const outboundStream = this.callbacks.transformOutboundStream
        ? await this.callbacks.transformOutboundStream(rawStream)
        : rawStream;
      if (
        this.getEpoch() !== myEpoch ||
        this.getPhase() !== "in_call" ||
        this.getClient() !== myClient ||
        this.activeStream !== rawStream ||
        this.videoMuted ||
        !this.moderationCameraAllowed
      ) {
        return;
      }
      await myClient.replaceLocalStreamTracks("camera", outboundStream);
    } catch (err) {
      if (this.getEpoch() === myEpoch && this.getPhase() === "in_call") {
        this.cameraVideoRepublishNeeded = true;
        this.callbacks.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }
  }

  public handleDevicesChanged(): void {
    if (this.getPhase() !== "in_call" || !this.activeClient) {
      return;
    }
    const missingAudio =
      !this.audioMuted && !this.hasLiveTrackOfKind(this.activeStream, "audio");
    const missingVideo =
      !this.videoMuted && !this.hasLiveTrackOfKind(this.activeStream, "video");
    if ((missingAudio || missingVideo) && this.pendingStreams.size === 0) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId, "auto_device_change");
    }
  }

  public switchDevices(
    nextCameraId: string,
    nextMicId: string,
    reason: DeviceSwitchReason = "manual"
  ): Promise<void> {
    const fallbackCamId = this.committedCameraId || this.activeStreamActualCameraId || "";
    const fallbackMicId = this.committedMicId || this.activeStreamActualMicId || "";
    this.selectedCameraId = nextCameraId;
    this.selectedMicId = nextMicId;

    if (this.getPhase() !== "in_call" || !this.activeClient) {
      return Promise.resolve();
    }

    const myEpoch = this.callEpoch;
    const mySeq = ++this.epochSwitchSeq;
    const myClient = this.activeClient;

    // P2-02 (v0.5.23): Immediately abort any in-flight hung openStream from an older switch
    // BEFORE chaining onto `epochSwitchChain`, breaking getUserMedia queue deadlocks!
    this.epochMediaAbort?.abort();

    const nextTask = this.epochSwitchChain
      .catch(() => {})
      .then(async () => {
        if (
          this.getEpoch() !== myEpoch ||
          this.getPhase() !== "in_call" ||
          this.getClient() !== myClient ||
          this.getSwitchSeq() !== mySeq
        ) {
          return;
        }

        this.setSwitchingDevicesDelta(1);
        try {
          let deferOldStreamStop = false;
          let deferHoldKey: string | undefined;
          try {
            const decision = await this.callbacks.onBeforeDeviceSwitch?.(reason, this.activeStream);
            if (decision && decision.proceed === false) {
              if (decision.error) {
                this.callbacks.onError?.(new Error(decision.error));
              }
              return;
            }
            if (decision?.deferOldStreamStop) {
              deferOldStreamStop = true;
              deferHoldKey = decision.deferHoldKey;
            }
          } catch (guardErr) {
            deferOldStreamStop = true;
            this.callbacks.onError?.(
              guardErr instanceof Error ? guardErr : new Error(String(guardErr))
            );
          }
          if (
            this.getEpoch() !== myEpoch ||
            this.getPhase() !== "in_call" ||
            this.getClient() !== myClient ||
            this.getSwitchSeq() !== mySeq
          ) {
            return;
          }

          this.epochMediaAbort?.abort();
          const switchAbort = new AbortController();
          this.epochMediaAbort = switchAbort;

          const myOpId = this.beginAcquireOp();
          let newStream: MediaStream | null = null;
          try {
            newStream = await this.invokeOpenStreamBounded(
              {
                cameraId: nextCameraId || undefined,
                microphoneId: nextMicId || undefined,
                audioEnabled: !this.audioMuted,
                videoEnabled: !this.videoMuted,
              },
              {
                signal: switchAbort.signal,
                timeoutMs: this.deviceAcquireTimeoutMs,
                onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
              }
            );
          } catch (acquireErr) {
            if (this.epochMediaAbort === switchAbort) {
              this.epochMediaAbort = null;
            }
            this.clearTrackedPartialsForOp(myOpId, null);
            if (
              this.getEpoch() === myEpoch &&
              this.getPhase() === "in_call" &&
              this.getSwitchSeq() === mySeq
            ) {
              const rbCam = this.committedCameraId || fallbackCamId;
              const rbMic = this.committedMicId || fallbackMicId;
              this.selectedCameraId = rbCam;
              this.selectedMicId = rbMic;
              this.callbacks.onDeviceRollback?.(rbCam, rbMic);
              this.callbacks.onError?.(
                acquireErr instanceof Error ? acquireErr : new Error(String(acquireErr))
              );
            }
            return;
          }

          if (
            this.getEpoch() !== myEpoch ||
            this.getPhase() !== "in_call" ||
            this.getClient() !== myClient ||
            this.getSwitchSeq() !== mySeq
          ) {
            if (this.epochMediaAbort === switchAbort) this.epochMediaAbort = null;
            this.clearTrackedPartialsForOp(myOpId, null);
            stopAllTracks(newStream);
            return;
          }
          this.clearTrackedPartialsForOp(myOpId, newStream);

          if (!newStream) {
            if (this.epochMediaAbort === switchAbort) this.epochMediaAbort = null;
            const rbCam = this.committedCameraId || fallbackCamId;
            const rbMic = this.committedMicId || fallbackMicId;
            this.selectedCameraId = rbCam;
            this.selectedMicId = rbMic;
            this.callbacks.onDeviceRollback?.(rbCam, rbMic);
            return;
          }

          this.applyAuthoritativeMuteFlags(newStream);
          this.pendingStreams.add(newStream);

          try {
            let outboundStream: MediaStream = newStream;
            if (this.callbacks.transformOutboundStream) {
              const trRes = await this.raceWithAbortAndTimeout(
                this.callbacks.transformOutboundStream(newStream),
                switchAbort.signal,
                this.deviceSwitchCommitTimeoutMs,
                "Video effects processing during device switch"
              );
              if (trRes.aborted) {
                myClient.releaseRawCameraStream?.(newStream);
                stopAllTracks(newStream);
                return;
              }
              outboundStream = trRes.value;
            }

            if (
              this.getEpoch() !== myEpoch ||
              this.getPhase() !== "in_call" ||
              this.getClient() !== myClient ||
              this.getSwitchSeq() !== mySeq ||
              switchAbort.signal.aborted
            ) {
              myClient.releaseRawCameraStream?.(newStream);
              stopAllTracks(newStream);
              return;
            }

            const repRes = await this.raceWithAbortAndTimeout(
              myClient.replaceLocalStreamTracks("camera", outboundStream),
              switchAbort.signal,
              this.deviceSwitchCommitTimeoutMs,
              "WebRTC track replacement during device switch"
            );
            if (repRes.aborted) {
              myClient.releaseRawCameraStream?.(newStream);
              stopAllTracks(newStream);
              return;
            }

            if (
              this.getEpoch() !== myEpoch ||
              this.getPhase() !== "in_call" ||
              this.getClient() !== myClient ||
              this.getSwitchSeq() !== mySeq
            ) {
              myClient.releaseRawCameraStream?.(newStream);
              stopAllTracks(newStream);
              return;
            }

            this.applyAuthoritativeMuteFlags(newStream);

            const oldStream = this.activeStream;
            if (oldStream && oldStream !== newStream && this.callbacks.onBeforeDeviceSwitchCommit) {
              try {
                const commitDecision = await this.callbacks.onBeforeDeviceSwitchCommit({
                  reason,
                  oldStream,
                  newStream,
                });
                if (commitDecision) {
                  if (commitDecision.deferOldStreamStop) {
                    deferOldStreamStop = true;
                    deferHoldKey = commitDecision.deferHoldKey ?? deferHoldKey;
                  } else if (commitDecision.deferOldStreamStop === false) {
                    deferOldStreamStop = false;
                    deferHoldKey = undefined;
                  }
                }
              } catch (commitErr) {
                deferOldStreamStop = true;
                this.callbacks.onError?.(
                  commitErr instanceof Error ? commitErr : new Error(String(commitErr))
                );
              }
            }

            if (
              this.getEpoch() !== myEpoch ||
              this.getPhase() !== "in_call" ||
              this.getClient() !== myClient ||
              this.getSwitchSeq() !== mySeq
            ) {
              myClient.releaseRawCameraStream?.(newStream);
              stopAllTracks(newStream);
              return;
            }

            this.setActiveStream(newStream, nextCameraId, nextMicId, { kind: "call", epoch: myEpoch });
            if (oldStream && oldStream !== newStream) {
              if (deferOldStreamStop) {
                const key = deferHoldKey ?? `anon_hold_${++this.deferredHoldSeq}`;
                this.deferStreamForRecordingHold(oldStream, key, myEpoch, myClient);
              } else {
                myClient.releaseRawCameraStream?.(oldStream);
                this.stopUnprotectedTracks(oldStream);
              }
            }
          } catch (err) {
            myClient.releaseRawCameraStream?.(newStream);
            stopAllTracks(newStream);
            if (this.getEpoch() === myEpoch && this.getSwitchSeq() === mySeq) {
              const rbCam = this.committedCameraId || fallbackCamId;
              const rbMic = this.committedMicId || fallbackMicId;
              this.selectedCameraId = rbCam;
              this.selectedMicId = rbMic;
              this.callbacks.onDeviceRollback?.(rbCam, rbMic);
              this.callbacks.onError?.(
                err instanceof Error ? err : new Error(String(err))
              );
            }
          } finally {
            if (this.epochMediaAbort === switchAbort) {
              this.epochMediaAbort = null;
            }
            this.pendingStreams.delete(newStream);
          }
        } finally {
          if (this.getEpoch() === myEpoch) {
            this.setSwitchingDevicesDelta(-1);
          }
        }
      });

    if (this.getEpoch() === myEpoch) {
      this.epochSwitchChain = nextTask;
    }
    return nextTask;
  }

  public dispose(): void {
    this.lobbySeq += 1;
    this.callEpoch += 1;
    this.activeClient = null;
    this.epochSwitchChain = Promise.resolve();
    this.resetSwitchingDevicesState();
    this.clearTrackEndedListeners();
    this.lobbyAbort?.abort();
    this.lobbyAbort = null;
    this.epochMediaAbort?.abort();
    this.epochMediaAbort = null;
    this.clearAllTrackedPartials();
    this.releaseDeferredStreams();
    for (const pending of Array.from(this.pendingStreams)) {
      stopAllTracks(pending);
    }
    this.pendingStreams.clear();
    stopAllTracks(this.activeStream);
    this.activeStream = null;
    this.activeStreamOwner = null;
    this.activeStreamActualCameraId = "";
    this.activeStreamActualMicId = "";
    this.activeStreamRequestedCameraId = null;
    this.activeStreamRequestedMicId = null;
    this.activeStreamCameraFallback = false;
    this.activeStreamMicFallback = false;
  }

  private getPhase(): MediaLifecyclePhase {
    return this.phase;
  }

  private getEpoch(): number {
    return this.callEpoch;
  }

  private getClient(): MediaTrackClientAdapter | null {
    return this.activeClient;
  }

  private getLobbySeq(): number {
    return this.lobbySeq;
  }

  private getSwitchSeq(): number {
    return this.epochSwitchSeq;
  }

  private setPhase(next: MediaLifecyclePhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
