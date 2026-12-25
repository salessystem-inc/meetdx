import {
  extractStreamDeviceIds,
  openCameraMicStream,
  type CameraMicSelection,
  type OpenMediaOptions,
} from "./deviceManager";

export type MediaLifecyclePhase = "lobby" | "joining" | "in_call" | "leaving";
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
  onBeforeDeviceSwitch?: (reason: DeviceSwitchReason) => Promise<DeviceSwitchGuardDecision | void> | DeviceSwitchGuardDecision | void;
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
  private readonly openStreamFn: (
    sel: Partial<CameraMicSelection>,
    options?: OpenMediaOptions
  ) => Promise<MediaStream | null>;

  private phase: MediaLifecyclePhase = "lobby";
  private callEpoch = 0;
  private lobbySeq = 0;

  private activeStream: MediaStream | null = null;
  private activeStreamActualCameraId = "";
  private activeStreamActualMicId = "";
  private activeStreamRequestedCameraId: string | null = null;
  private activeStreamRequestedMicId: string | null = null;
  private activeStreamCameraFallback = false;
  private activeStreamMicFallback = false;

  private pendingStreams = new Set<MediaStream>();
  private deferredCleanupByKey = new Map<string, DeferredStreamLease>();
  private resolvedDeferredHoldKeys = new Set<string>();
  private resolvedDeferredHoldKeyOrder: string[] = [];
  private retiredTracks = new WeakSet<MediaStreamTrack>();
  private deferredHoldSeq = 0;
  /** P2-01 (v0.2.27): Per-acquisition-op partial stream registry so old ops NEVER stop new ops' tracks */
  private partialAcquireByOp = new Map<number, Set<MediaStream>>();
  private acquireOpSeq = 0;
  private lobbyAbort: AbortController | null = null;
  private epochMediaAbort: AbortController | null = null;
  private trackEndedCleanups: Array<() => void> = [];

  private activeClient: MediaTrackClientAdapter | null = null;
  private audioMuted = false;
  private videoMuted = false;
  private selectedCameraId = "";
  private selectedMicId = "";

  private epochSwitchChain: Promise<void> = Promise.resolve();
  private epochSwitchSeq = 0;

  constructor(
    callbacks: CallMediaControllerCallbacks = {},
    deps: CallMediaControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.maxDeferredRetentionMs = Math.max(50, deps.maxDeferredStreamRetentionMs ?? 30_000);
    this.openStreamFn = deps.openStream ?? openCameraMicStream;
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

  public get isAudioMuted(): boolean {
    return this.audioMuted;
  }

  public get isVideoMuted(): boolean {
    return this.videoMuted;
  }

  public get pendingStreamCount(): number {
    return this.pendingStreams.size;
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

  private forEachDeferredStream(fn: (stream: MediaStream) => void): void {
    for (const lease of this.deferredCleanupByKey.values()) {
      if (lease.stream !== this.activeStream) {
        fn(lease.stream);
      }
    }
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
    if (lease.stream !== this.activeStream) {
      (lease.client ?? this.activeClient)?.releaseRawCameraStream?.(lease.stream);
      stopAllTracks(lease.stream);
    }
  }

  private deferStreamForRecordingHold(
    oldStream: MediaStream,
    holdKey: string,
    callEpoch: number,
    client: MediaTrackClientAdapter | null
  ): void {
    // Immediately detach any WebRTC raw transmit clone and mark tracks as retired
    // so they can NEVER be re-enabled on a future unmute!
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

    // P2-01 (v0.5.19): Order-independent check — if salvage ALREADY arrived before
    // this stream was registered, dispose immediately without leaking!
    if (this.resolvedDeferredHoldKeys.has(holdKey)) {
      this.resolvedDeferredHoldKeys.delete(holdKey);
      stopAllTracks(oldStream);
      return;
    }

    // Replace any existing lease for the same holdKey cleanly
    const existing = this.deferredCleanupByKey.get(holdKey);
    if (existing) {
      this.deferredCleanupByKey.delete(holdKey);
      this.disposeDeferredLease(existing);
    }

    const safetyTimer = setTimeout(() => {
      this.releaseDeferredStreams(holdKey);
    }, this.maxDeferredRetentionMs);

    this.deferredCleanupByKey.set(holdKey, {
      holdKey,
      stream: oldStream,
      callEpoch,
      client,
      safetyTimer,
    });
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
   * P2-04: Records ACTUAL acquired device IDs from track.getSettings().deviceId and
   * notifies UI if a fallback device was used.
   */
  private setActiveStream(
    stream: MediaStream | null,
    reqCameraId: string | null,
    reqMicId: string | null
  ): void {
    this.activeStream = stream;
    if (!stream) {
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

    if (cameraFallback) {
      this.selectedCameraId = resolvedCameraId;
    }
    if (microphoneFallback) {
      this.selectedMicId = resolvedMicId;
    }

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

  private trackPartialStream(opId: number, stream: MediaStream): void {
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
    const opSet = this.partialAcquireByOp.get(opId);
    if (!opSet) return;
    this.partialAcquireByOp.delete(opId);
    const mergedTracks = new Set(exceptStream ? exceptStream.getTracks() : []);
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
    for (const opId of Array.from(this.partialAcquireByOp.keys())) {
      this.clearTrackedPartialsForOp(opId, null);
    }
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

    const myOpId = ++this.acquireOpSeq;
    const myLobbySeq = ++this.lobbySeq;
    const reqCamId = sel.cameraId ?? "";
    const reqMicId = sel.microphoneId ?? "";
    this.selectedCameraId = reqCamId;
    this.selectedMicId = reqMicId;
    this.audioMuted = sel.audioMuted;
    this.videoMuted = sel.videoMuted;

    const newStream = await this.openStreamFn(
      {
        cameraId: reqCamId || undefined,
        microphoneId: reqMicId || undefined,
        audioEnabled: !this.audioMuted,
        videoEnabled: !this.videoMuted,
      },
      {
        signal: myAbort.signal,
        onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
      }
    );

    if (this.lobbyAbort === myAbort) {
      this.lobbyAbort = null;
    }

    if (this.getPhase() !== "lobby" || this.getLobbySeq() !== myLobbySeq) {
      this.clearTrackedPartialsForOp(myOpId, null);
      stopAllTracks(newStream);
      return null;
    }
    this.clearTrackedPartialsForOp(myOpId, newStream);
    this.applyAuthoritativeMuteFlags(newStream);
    const oldStream = this.activeStream;
    this.setActiveStream(newStream, reqCamId, reqMicId);
    if (oldStream && oldStream !== newStream) {
      stopAllTracks(oldStream);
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
      stopAllTracks(stalePreview);

      const myOpId = ++this.acquireOpSeq;
      const fresh = await this.openStreamFn(
        {
          cameraId: reqCamId || undefined,
          microphoneId: reqMicId || undefined,
          audioEnabled: !this.audioMuted,
          videoEnabled: !this.videoMuted,
        },
        {
          signal: joinAbort.signal,
          onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
        }
      );

      if (this.epochMediaAbort === joinAbort) {
        this.epochMediaAbort = null;
      }

      if (this.getEpoch() !== joinEpoch || this.getPhase() !== "joining") {
        this.clearTrackedPartialsForOp(myOpId, null);
        stopAllTracks(fresh);
        return { epoch: joinEpoch, stream: null, acquiredInJoin: false };
      }
      this.clearTrackedPartialsForOp(myOpId, fresh);

      stream = fresh;
      acquiredInJoin = Boolean(fresh);
      this.applyAuthoritativeMuteFlags(stream);
      this.setActiveStream(stream, reqCamId, reqMicId);
    } else {
      this.applyAuthoritativeMuteFlags(stream);
    }

    return { epoch: joinEpoch, stream, acquiredInJoin };
  }

  public completeJoin(epoch: number, client: MediaTrackClientAdapter): boolean {
    if (this.getEpoch() !== epoch || this.getPhase() !== "joining") {
      return false;
    }
    this.activeClient = client;
    this.applyAuthoritativeMuteFlags(this.activeStream);
    this.setPhase("in_call");
    return true;
  }

  public failJoin(
    epoch: number,
    acquiredInJoin: boolean,
    acquiredStream: MediaStream | null
  ): void {
    if (acquiredInJoin && acquiredStream) {
      this.pendingStreams.delete(acquiredStream);
      stopAllTracks(acquiredStream);
      if (this.activeStream === acquiredStream) {
        this.setActiveStream(null, null, null);
      }
    }
    if (this.getEpoch() === epoch && this.getPhase() === "joining") {
      this.activeClient = null;
      this.setPhase("lobby");
    }
  }

  public get deferredStreamCount(): number {
    return this.deferredCleanupByKey.size;
  }

  /**
   * P2-01 (v0.5.19): Ownership-keyed, order-independent release of deferred recording streams.
   * - With `holdKey`: releases ONLY the lease matching `holdKey`; if not registered yet
   *   (early salvage arrival), remembers `holdKey` so immediate disposal occurs upon registration.
   * - Without `holdKey`: releases ALL deferred leases (used on leaveCall / dispose / legacy calls).
   */
  public releaseDeferredStreams(holdKey?: string): void {
    if (holdKey) {
      const lease = this.deferredCleanupByKey.get(holdKey);
      if (lease) {
        this.deferredCleanupByKey.delete(holdKey);
        this.disposeDeferredLease(lease);
      } else {
        this.rememberResolvedHoldKey(holdKey);
      }
      return;
    }

    for (const lease of Array.from(this.deferredCleanupByKey.values())) {
      this.deferredCleanupByKey.delete(lease.holdKey);
      this.disposeDeferredLease(lease);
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
      void this.switchDevices(this.selectedCameraId, this.selectedMicId, "auto_unmute_reacquire");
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
    const prevCamId = this.selectedCameraId;
    const prevMicId = this.selectedMicId;
    this.selectedCameraId = nextCameraId;
    this.selectedMicId = nextMicId;

    if (this.getPhase() !== "in_call" || !this.activeClient) {
      return Promise.resolve();
    }

    const myEpoch = this.callEpoch;
    const mySeq = ++this.epochSwitchSeq;
    const myClient = this.activeClient;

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

        let deferOldStreamStop = false;
        let deferHoldKey: string | undefined;
        try {
          const decision = await this.callbacks.onBeforeDeviceSwitch?.(reason);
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

        const myOpId = ++this.acquireOpSeq;
        const newStream = await this.openStreamFn(
          {
            cameraId: nextCameraId || undefined,
            microphoneId: nextMicId || undefined,
            audioEnabled: !this.audioMuted,
            videoEnabled: !this.videoMuted,
          },
          {
            signal: switchAbort.signal,
            onPartialStream: (partial) => this.trackPartialStream(myOpId, partial),
          }
        );

        if (this.epochMediaAbort === switchAbort) {
          this.epochMediaAbort = null;
        }

        if (
          this.getEpoch() !== myEpoch ||
          this.getPhase() !== "in_call" ||
          this.getClient() !== myClient ||
          this.getSwitchSeq() !== mySeq
        ) {
          this.clearTrackedPartialsForOp(myOpId, null);
          stopAllTracks(newStream);
          return;
        }
        this.clearTrackedPartialsForOp(myOpId, newStream);

        if (!newStream) {
          this.selectedCameraId = prevCamId;
          this.selectedMicId = prevMicId;
          this.callbacks.onDeviceRollback?.(prevCamId, prevMicId);
          return;
        }

        this.applyAuthoritativeMuteFlags(newStream);
        this.pendingStreams.add(newStream);

        try {
          const outboundStream = this.callbacks.transformOutboundStream
            ? await this.callbacks.transformOutboundStream(newStream)
            : newStream;
          await myClient.replaceLocalStreamTracks("camera", outboundStream);

          if (
            this.getEpoch() !== myEpoch ||
            this.getPhase() !== "in_call" ||
            this.getClient() !== myClient
          ) {
            myClient.releaseRawCameraStream?.(newStream);
            stopAllTracks(newStream);
            return;
          }

          this.applyAuthoritativeMuteFlags(newStream);

          const oldStream = this.activeStream;
          this.setActiveStream(newStream, nextCameraId, nextMicId);
          if (oldStream && oldStream !== newStream) {
            if (deferOldStreamStop) {
              const key = deferHoldKey ?? `anon_hold_${++this.deferredHoldSeq}`;
              this.deferStreamForRecordingHold(oldStream, key, myEpoch, myClient);
            } else {
              myClient.releaseRawCameraStream?.(oldStream);
              stopAllTracks(oldStream);
            }
          }
        } catch (err) {
          myClient.releaseRawCameraStream?.(newStream);
          stopAllTracks(newStream);
          if (this.getEpoch() === myEpoch) {
            this.selectedCameraId = prevCamId;
            this.selectedMicId = prevMicId;
            this.callbacks.onDeviceRollback?.(prevCamId, prevMicId);
            this.callbacks.onError?.(
              err instanceof Error ? err : new Error(String(err))
            );
          }
        } finally {
          this.pendingStreams.delete(newStream);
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
