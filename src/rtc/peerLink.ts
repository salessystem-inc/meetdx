import { inspectCandidateRoute } from "./iceConfig";
import type {
  IceSignalPayload,
  IncomingSignal,
  NegotiationRole,
  PeerIceBufferStats,
  PeerTelemetry,
  SdpSignalPayload,
  SignalHandleResult,
  SignalPayload,
  SignalType,
} from "./types";

const PROTOCOL_VERSION = 2;
const PROTOCOL_CAPABILITIES = [
  "session_recovery",
  "perfect_negotiation",
  "dc_control_v1",
  "dc_transfer_v1",
  "signal_wake_v1",
  "stream_meta_v1",
  "turn_ordered_fallback",
];

const DISCONNECT_GRACE_MS = 5000;
const MAX_RECOVERY_ATTEMPTS = 5;

// P2-04 (v0.4.12): Strict per-PeerLink ICE candidate memory & generation bounds
const MAX_SINGLE_ICE_BYTES = 2048;
const MAX_PENDING_ICE_CURRENT_GEN = 64;
const MAX_FUTURE_ICE_GENERATIONS = 8;
const MAX_FUTURE_ICE_PER_GEN = 32;
const MAX_TOTAL_ICE_CANDIDATES = 128;
const MAX_TOTAL_ICE_BYTES = 64 * 1024;
const MAX_FUTURE_ICE_AGE_MS = 90_000;

interface BufferedIceEntry {
  candidate: RTCIceCandidateInit;
  bytes: number;
  addedAtMs: number;
  key: string;
}

function makeIceKey(cand: RTCIceCandidateInit): string {
  return `${cand.candidate ?? ""}|${cand.sdpMid ?? ""}|${cand.sdpMLineIndex ?? ""}`;
}

function estimateIceBytes(cand: RTCIceCandidateInit): number {
  try {
    return JSON.stringify(cand).length;
  } catch {
    return (cand.candidate?.length ?? 0) + 64;
  }
}

export interface PeerConnectionOwnerSnapshot {
  readonly pc: RTCPeerConnection | null;
  readonly generation: number;
}

export interface PeerLinkCallbacks {
  sendSignal: (
    toPeerId: string,
    type: SignalType,
    payload: SignalPayload
  ) => Promise<void>;
  onRemoteStream: (peerId: string, stream: MediaStream) => void;
  onRemoteTrackEnded: (peerId: string, track: MediaStreamTrack) => void;
  onDataChannelState: (peerId: string, connected: boolean) => void;
  onDataChannelMessage: (peerId: string, raw: string) => void;
  onTransferChannelState?: (peerId: string, open: boolean) => void;
  onTransferMessage?: (peerId: string, data: string | ArrayBuffer) => void;
  onRecoveryStarted: (peerId: string, newGeneration: number, reason: string) => void;
  onRecoveryDeferredForIce?: (peerId: string, reason: string) => void;
  onRecoveryExhausted?: (peerId: string, reason: string) => void;
  prepareIceForRecovery?: (peerId: string, reason: string) => boolean | Promise<boolean>;
  onTelemetryChange: (telemetry: PeerTelemetry) => void;
  getLocalStreams: () => Map<string, MediaStream>;
}

export class PeerLink {
  public readonly remotePeerId: string;
  public readonly role: NegotiationRole;

  private iceServers: RTCIceServer[];
  private iceTransportPolicy: RTCIceTransportPolicy;
  private readonly callbacks: PeerLinkCallbacks;
  private readonly pcFactory: (config: RTCConfiguration) => RTCPeerConnection;

  private pc: RTCPeerConnection | null = null;
  private controlChannel: RTCDataChannel | null = null;
  private transferChannel: RTCDataChannel | null = null;
  private sendersByTag = new Map<string, Array<{ kind: "audio" | "video"; sender: RTCRtpSender }>>();
  private pendingVideoTrackByTag = new Map<string, MediaStreamTrack | null>();
  private videoReplaceSeqByTag = new Map<string, number>();

  private generation = 0;
  private targetGeneration = 0;
  private rebuildSeq = 0;
  private recoveryAttempts = 0;
  private unrecoverable = false;
  private awaitingIceRefreshRecovery: { reason: string } | null = null;
  private sdpChain: Promise<void> = Promise.resolve();
  private makingOffer = false;
  private pendingNegotiation = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;
  private pendingIce: BufferedIceEntry[] = [];
  private futureIceByGen = new Map<number, BufferedIceEntry[]>();

  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private routeProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private routeProbeAttempts = 0;
  private telemetrySeq = 0;
  private disposed = false;

  constructor(options: {
    remotePeerId: string;
    role: NegotiationRole;
    iceServers: RTCIceServer[];
    iceTransportPolicy?: RTCIceTransportPolicy;
    callbacks: PeerLinkCallbacks;
    pcFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  }) {
    this.remotePeerId = options.remotePeerId;
    this.role = options.role;
    this.iceServers = options.iceServers;
    this.iceTransportPolicy = options.iceTransportPolicy ?? "all";
    this.callbacks = options.callbacks;
    this.pcFactory =
      options.pcFactory ?? ((cfg) => new RTCPeerConnection(cfg));

    const ok = this.buildPeerConnection(0, this.role === "impolite");
    if (!ok) {
      // P2-03 (v0.4.12): Initial build failed -> keep pc=null, generation=0, schedule bounded retry
      this.scheduleRecovery("pc-init-failed");
    }
  }

  public get currentGeneration(): number {
    return this.generation;
  }

  public get hasActivePeerConnection(): boolean {
    return !this.disposed && this.pc !== null;
  }

  public get isDataChannelOpen(): boolean {
    return this.controlChannel?.readyState === "open";
  }

  public get isAwaitingIceRefresh(): boolean {
    return this.awaitingIceRefreshRecovery !== null;
  }

  public get isUnrecoverable(): boolean {
    return this.unrecoverable;
  }

  public get isRecovering(): boolean {
    return (
      this.recoveryTimer !== null ||
      this.awaitingIceRefreshRecovery !== null ||
      !this.isDataChannelOpen
    );
  }

  /**
   * P2-04 (v0.4.12): Exposes bounded ICE candidate buffer usage for telemetry & verification.
   */
  public getIceBufferStats(): PeerIceBufferStats {
    this.pruneIceBuffers();
    let totalCount = this.pendingIce.length;
    let totalBytes = this.pendingIce.reduce((sum, e) => sum + e.bytes, 0);
    for (const list of this.futureIceByGen.values()) {
      totalCount += list.length;
      for (const e of list) {
        totalBytes += e.bytes;
      }
    }
    return {
      pendingCount: this.pendingIce.length,
      futureGenCount: this.futureIceByGen.size,
      totalCandidateCount: totalCount,
      totalBytes,
    };
  }

  public getTransferChannel(): RTCDataChannel | null {
    return this.transferChannel?.readyState === "open"
      ? this.transferChannel
      : null;
  }

  /**
   * P2-06 (v0.7.6): Samples real WebRTC `inbound-rtp` audio level [0..1] via `pc.getStats()`,
   * excluding any screen-share system audio track IDs so screen audio never triggers speaker spotlight.
   */
  public async sampleInboundAudioLevel(excludedTrackIds?: Set<string>): Promise<number> {
    if (this.disposed || !this.pc || typeof this.pc.getStats !== "function") {
      return 0;
    }
    try {
      const stats = await this.pc.getStats();
      let maxLevel = 0;
      stats.forEach((report) => {
        if (report.type !== "inbound-rtp") return;
        const r = report as unknown as {
          kind?: string;
          mediaType?: string;
          trackIdentifier?: string;
          audioLevel?: number;
        };
        const kind = r.kind ?? r.mediaType;
        if (kind !== "audio") return;
        if (r.trackIdentifier && excludedTrackIds?.has(r.trackIdentifier)) {
          return;
        }
        if (typeof r.audioLevel === "number" && Number.isFinite(r.audioLevel)) {
          maxLevel = Math.max(maxLevel, Math.min(1, Math.max(0, r.audioLevel)));
        }
      });
      return maxLevel;
    } catch {
      return 0;
    }
  }

  public sendControlRaw(raw: string): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== "open") {
      return false;
    }
    try {
      this.controlChannel.send(raw);
      return true;
    } catch {
      return false;
    }
  }

  public attachStream(tag: string, stream: MediaStream): void {
    if (this.disposed || !this.pc) return;
    this.detachStream(tag);

    const entries: Array<{ kind: "audio" | "video"; sender: RTCRtpSender }> = [];
    try {
      for (const track of stream.getTracks()) {
        const kind: "audio" | "video" = track.kind === "audio" ? "audio" : "video";
        entries.push({ kind, sender: this.pc.addTrack(track, stream) });
      }
      this.sendersByTag.set(tag, entries);
    } catch (err) {
      // Transactional rollback of any partially attached tracks on failure
      for (const entry of entries) {
        if (typeof entry.sender.replaceTrack === "function") {
          try {
            void entry.sender.replaceTrack(null).catch(() => {});
          } catch {
            // ignore
          }
        }
        try {
          this.pc.removeTrack(entry.sender);
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  public detachStream(tag: string): void {
    const entries = this.sendersByTag.get(tag);
    if (!entries || !this.pc) {
      this.sendersByTag.delete(tag);
      return;
    }
    for (const entry of entries) {
      // P1-02 (v0.5.7): Immediately silence sender via replaceTrack(null) BEFORE removeTrack()
      // so raw video frames stop immediately even before SDP renegotiation or if reattach throws!
      if (typeof entry.sender.replaceTrack === "function") {
        try {
          void entry.sender.replaceTrack(null).catch(() => {});
        } catch {
          // ignore
        }
      }
      try {
        this.pc.removeTrack(entry.sender);
      } catch {
        // ignore
      }
    }
    this.sendersByTag.delete(tag);
    this.pendingVideoTrackByTag.delete(tag);
    this.videoReplaceSeqByTag.set(tag, (this.videoReplaceSeqByTag.get(tag) ?? 0) + 1);
  }

  public hasSenderForTag(tag: string, kind: "audio" | "video"): boolean {
    const entries = this.sendersByTag.get(tag);
    if (!entries) return false;
    return entries.some((e) => e.kind === kind);
  }

  private raceWithTimeout<T>(promise: Promise<T>, timeoutMs?: number, label = "replaceTrack"): Promise<T> {
    if (!timeoutMs || timeoutMs <= 0) return promise;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = new Error(`${label} timed out after ${timeoutMs}ms`);
        err.name = "TimeoutError";
        reject(err);
      }, timeoutMs);
      promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  private disableTrackSynchronously(track: MediaStreamTrack | null): void {
    if (!track) return;
    try {
      if ("enabled" in track) {
        track.enabled = false;
      }
    } catch {
      // ignore
    }
  }

  private closeSpecificPcQuietly(pc: RTCPeerConnection | null): void {
    if (!pc) return;
    try {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onnegotiationneeded = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.close();
    } catch {
      // ignore
    }
  }

  /**
   * P1-01 & P2-02 (v0.5.14): Ownership-guarded fail-closed privacy shutdown.
   * - If `expectedOwner` is provided and no longer matches `(this.pc, this.generation)`,
   *   closes ONLY the stale `expectedOwner.pc` quietly and NEVER touches the newer active PC!
   * - If still the current owner, immediately silences all senders AND closes `this.pc`
   *   EVEN IF `recoveryAttempts >= MAX_RECOVERY_ATTEMPTS`.
   */
  public captureOwnershipSnapshot(): PeerConnectionOwnerSnapshot {
    return { pc: this.pc, generation: this.generation };
  }

  /**
   * P2-02 (v0.5.16): Ownership-guarded recovery trigger.
   * If `expectedOwner` no longer matches `(this.pc, this.generation)`, closes ONLY the
   * stale `expectedOwner.pc` quietly without disturbing the newly recovered PeerConnection.
   */
  public triggerRecoveryIfOwner(
    reason: string,
    expectedOwner: PeerConnectionOwnerSnapshot
  ): void {
    if (this.disposed) return;
    if (!this.isCurrentOwner(expectedOwner.pc, expectedOwner.generation)) {
      this.closeSpecificPcQuietly(expectedOwner.pc);
      return;
    }
    this.triggerRecovery(reason);
  }

  public forceCloseForPrivacy(
    reason: string,
    expectedOwner?: PeerConnectionOwnerSnapshot
  ): void {
    if (this.disposed) return;
    if (expectedOwner && !this.isCurrentOwner(expectedOwner.pc, expectedOwner.generation)) {
      this.closeSpecificPcQuietly(expectedOwner.pc);
      return;
    }
    for (const tag of Array.from(this.sendersByTag.keys())) {
      this.detachStream(tag);
    }
    this.pendingVideoTrackByTag.clear();
    this.teardownCurrentPc();
    if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
      this.markRecoveryExhausted(reason);
      return;
    }
    this.scheduleRecovery(reason);
  }

  public async replaceTrackForTag(
    tag: string,
    kind: "audio" | "video",
    newTrack: MediaStreamTrack | null,
    options?: {
      timeoutMs?: number;
      revertTimeoutMs?: number;
      isAllowedVideoTrack?: (track: MediaStreamTrack | null) => boolean;
    }
  ): Promise<boolean> {
    const ownerPc = this.pc;
    const ownerGen = this.generation;
    if (!ownerPc) return false;

    const entries = this.sendersByTag.get(tag);
    if (!entries) return false;
    const target = entries.find((e) => e.kind === kind);
    if (!target) return false;

    if (kind !== "video") {
      await this.raceWithTimeout(
        Promise.resolve(target.sender.replaceTrack(newTrack)),
        options?.timeoutMs,
        `replaceTrack(${tag}:audio)`
      );
      return true;
    }

    const isAllowed = options?.isAllowedVideoTrack;
    if (newTrack !== null && isAllowed && !isAllowed(newTrack)) {
      this.disableTrackSynchronously(newTrack);
      this.disableTrackSynchronously(target.sender.track);
      await this.raceWithTimeout(
        Promise.resolve(target.sender.replaceTrack(null)),
        options?.timeoutMs,
        `replaceTrack(${tag}:video-blocked)`
      );
      return true;
    }

    const mySeq = (this.videoReplaceSeqByTag.get(tag) ?? 0) + 1;
    this.videoReplaceSeqByTag.set(tag, mySeq);
    this.pendingVideoTrackByTag.set(tag, newTrack);

    const rawPromise = Promise.resolve(target.sender.replaceTrack(newTrack));
    const revertTimeoutMs = options?.revertTimeoutMs ?? options?.timeoutMs ?? 1500;

    const enforcePostResolveSafety = () => {
      const stillOwner = this.isCurrentOwner(ownerPc, ownerGen);
      if (stillOwner && this.videoReplaceSeqByTag.get(tag) === mySeq) {
        this.pendingVideoTrackByTag.delete(tag);
      }
      if (this.disposed) return;

      const superseded = !stillOwner || this.videoReplaceSeqByTag.get(tag) !== mySeq;
      const isTrackForbidden = (tr: MediaStreamTrack | null): boolean =>
        tr !== null && Boolean(isAllowed && !isAllowed(tr));

      const newTrackForbidden = isTrackForbidden(newTrack);
      const attachedTrack = target.sender.track;
      const attachedTrackForbidden = isTrackForbidden(attachedTrack);

      if (!superseded && !newTrackForbidden && !attachedTrackForbidden) {
        return;
      }

      // P2-02 (v0.5.16): ONLY disable tracks that are actually FORBIDDEN!
      // NEVER disable an allowed/certified processed track shared with a newer PC, other peers, or recording!
      if (newTrackForbidden) {
        this.disableTrackSynchronously(newTrack);
      }
      if (attachedTrackForbidden) {
        this.disableTrackSynchronously(attachedTrack);
      }

      if (!stillOwner) {
        // Stale PeerConnection -> close ONLY the stale PC; shared processed tracks stay enabled!
        this.closeSpecificPcQuietly(ownerPc);
        return;
      }

      const mustRevert =
        (newTrack !== null && attachedTrack === newTrack && (newTrackForbidden || superseded)) ||
        attachedTrackForbidden;
      if (!mustRevert) return;

      try {
        void this.raceWithTimeout(
          Promise.resolve(target.sender.replaceTrack(null)),
          revertTimeoutMs,
          `staleRevert(${tag})`
        ).catch(() => {
          this.forceCloseForPrivacy("stale-video-revert-failed", {
            pc: ownerPc,
            generation: ownerGen,
          });
        });
      } catch {
        this.forceCloseForPrivacy("stale-video-revert-failed", {
          pc: ownerPc,
          generation: ownerGen,
        });
      }
    };

    rawPromise.then(
      () => enforcePostResolveSafety(),
      () => {
        if (this.isCurrentOwner(ownerPc, ownerGen) && this.videoReplaceSeqByTag.get(tag) === mySeq) {
          this.pendingVideoTrackByTag.delete(tag);
        }
      }
    );

    await this.raceWithTimeout(rawPromise, options?.timeoutMs, `replaceTrack(${tag}:video)`);
    return true;
  }

  /**
   * P1-01 & P2-02 (v0.5.14): Out-of-band priority privacy halt for video senders.
   * - Captures `(ownerPc, ownerGen)` so a late failure/timeout NEVER closes a newer recovered PC.
   * - SYNCHRONOUSLY disables (`track.enabled = false`) BOTH active `sender.track` AND in-flight
   *   `pendingVideoTrackByTag` BEFORE issuing async `replaceTrack(null)`.
   * - Escalates to ownership-guarded `forceCloseForPrivacy()` on unsupported/rejected/timed-out halt.
   */
  public haltVideoSendersForTag(
    tag: string,
    isAllowedTrack?: (track: MediaStreamTrack | null) => boolean,
    timeoutMs = 1500
  ): Promise<boolean> {
    if (this.disposed) return Promise.resolve(true);

    const ownerPc = this.pc;
    const ownerGen = this.generation;
    const owner = { pc: ownerPc, generation: ownerGen };

    this.videoReplaceSeqByTag.set(tag, (this.videoReplaceSeqByTag.get(tag) ?? 0) + 1);
    const pendingTrack = this.pendingVideoTrackByTag.get(tag) ?? null;

    const isTrackSafe = (tr: MediaStreamTrack | null): boolean => {
      if (!tr) return true;
      return isAllowedTrack ? isAllowedTrack(tr) : false;
    };

    const pendingUnsafe = pendingTrack !== null && !isTrackSafe(pendingTrack);
    if (pendingUnsafe) {
      this.disableTrackSynchronously(pendingTrack);
    }

    const entries = this.sendersByTag.get(tag);
    if (!entries || entries.length === 0) {
      this.pendingVideoTrackByTag.delete(tag);
      return Promise.resolve(true);
    }

    const tasks: Array<Promise<boolean>> = [];

    for (const entry of entries) {
      if (entry.kind !== "video") continue;
      const currentTrack = entry.sender.track;
      const currentUnsafe = currentTrack !== null && !isTrackSafe(currentTrack);
      if (!currentUnsafe && !pendingUnsafe) {
        continue;
      }

      // P1-01 (v0.5.14): Immediately disable unauthorized outbound track synchronously!
      if (currentUnsafe) {
        this.disableTrackSynchronously(currentTrack);
      }

      if (typeof entry.sender.replaceTrack !== "function") {
        this.forceCloseForPrivacy("privacy-video-halt-unsupported", owner);
        return Promise.resolve(false);
      }
      try {
        const haltPromise = this.raceWithTimeout(
          Promise.resolve(entry.sender.replaceTrack(null)),
          timeoutMs,
          `privacyHalt(${tag})`
        )
          .then(() => {
            if (!this.isCurrentOwner(ownerPc, ownerGen)) {
              return true;
            }
            if (entry.sender.track !== null && !isTrackSafe(entry.sender.track)) {
              this.disableTrackSynchronously(entry.sender.track);
              this.forceCloseForPrivacy("privacy-video-halt-still-attached", owner);
              return false;
            }
            return true;
          })
          .catch(() => {
            if (!this.disposed) {
              this.forceCloseForPrivacy("privacy-video-halt-failed", owner);
            }
            return false;
          });
        tasks.push(haltPromise);
      } catch {
        this.forceCloseForPrivacy("privacy-video-halt-failed", owner);
        return Promise.resolve(false);
      }
    }

    this.pendingVideoTrackByTag.delete(tag);
    if (tasks.length === 0) {
      return Promise.resolve(true);
    }
    return Promise.all(tasks).then((results) => results.every(Boolean));
  }

  private isCurrentOwner(pc: RTCPeerConnection | null, gen: number): boolean {
    return !this.disposed && pc !== null && this.pc === pc && this.generation === gen;
  }

  /**
   * P2-03 (v0.4.9): Serializes SDP/ICE operations within the same PeerLink so concurrent
   * buffered flushes and regular poll ticks never interleave SDP state transitions.
   */
  private enqueueSdpWork<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.sdpChain.then(fn, fn);
    this.sdpChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * P2-01, P2-03 & P2-04 (v0.4.12):
   * - Returns explicit `SignalHandleResult` ("handled" | "obsolete" | "deferred" | "retry_required" | "unrecoverable").
   * - Never returns "handled" on SDP failure (returns "deferred" if recovery is scheduled, "unrecoverable" if exhausted).
   * - Safely rebuilds when `pc === null` (e.g., after an earlier `pcFactory` failure).
   * - Bounds all buffered ICE candidates in memory.
   */
  public async handleSignal(signal: IncomingSignal): Promise<SignalHandleResult> {
    if (this.disposed) return "obsolete";

    const payload = signal.payload as Record<string, unknown>;
    const sigGen =
      typeof payload.generation === "number" && Number.isFinite(payload.generation)
        ? Math.max(0, Math.floor(payload.generation))
        : 0;

    if (sigGen < this.generation) {
      return "obsolete";
    }

    if (sigGen > this.generation || (sigGen === this.generation && !this.pc)) {
      if (signal.type === "ice") {
        const ice = (payload as unknown as IceSignalPayload).candidate;
        if (ice) {
          const evicted =
            sigGen > this.generation
              ? this.storeFutureIce(sigGen, ice)
              : this.storePendingIce(ice);
          if (evicted) {
            const scheduled = this.scheduleRecovery(
              sigGen > this.generation ? "future-ice-overflow" : "pending-ice-overflow"
            );
            return scheduled ? "deferred" : "unrecoverable";
          }
        }
        return "handled";
      }
      if (signal.type === "offer" || signal.type === "renegotiate") {
        const outcome = await this.rebuildForGenerationDetailed(
          sigGen,
          false,
          sigGen > this.generation ? "remote-generation" : "pc-init-retry"
        );
        if (outcome === "retry_required") {
          return "retry_required";
        }
        if (outcome === "unrecoverable") {
          return "unrecoverable";
        }
        if (outcome === "obsolete" || this.disposed || this.generation !== sigGen || !this.pc) {
          return "obsolete";
        }
      } else {
        return "obsolete";
      }
    }

    return this.enqueueSdpWork(async (): Promise<SignalHandleResult> => {
      if (this.disposed || sigGen < this.generation) {
        return "obsolete";
      }
      if (sigGen > this.generation) {
        return "retry_required";
      }

      const pc = this.pc;
      const gen = this.generation;
      if (!pc) {
        return this.unrecoverable ? "unrecoverable" : "retry_required";
      }

      if (signal.type === "offer" || signal.type === "renegotiate" || signal.type === "answer") {
        const sdpPayload = payload as unknown as SdpSignalPayload;
        const descType: RTCSdpType = signal.type === "answer" ? "answer" : "offer";
        const description: RTCSessionDescriptionInit = {
          type: descType,
          sdp: sdpPayload.sdp,
        };

        const isOffer = descType === "offer";
        const readyForOffer =
          !this.makingOffer &&
          (pc.signalingState === "stable" || this.isSettingRemoteAnswerPending);
        const offerCollision = isOffer && !readyForOffer;

        this.ignoreOffer = this.role === "impolite" && offerCollision;
        if (this.ignoreOffer) {
          return "obsolete";
        }

        try {
          if (offerCollision && this.role === "polite" && pc.signalingState !== "stable") {
            try {
              await pc.setLocalDescription({ type: "rollback" });
            } catch {
              // Browser handles implicit rollback
            }
            if (!this.isCurrentOwner(pc, gen)) {
              return "obsolete";
            }
          }

          this.isSettingRemoteAnswerPending = !isOffer;
          await pc.setRemoteDescription(description);
          if (!this.isCurrentOwner(pc, gen)) {
            return "obsolete";
          }
          this.isSettingRemoteAnswerPending = false;

          await this.flushPendingIce(pc, gen);
          if (!this.isCurrentOwner(pc, gen)) {
            return "obsolete";
          }

          if (isOffer) {
            const answer = await pc.createAnswer();
            if (!this.isCurrentOwner(pc, gen)) {
              return "obsolete";
            }
            await pc.setLocalDescription(answer);
            if (!this.isCurrentOwner(pc, gen)) {
              return "obsolete";
            }
            const localSdp = pc.localDescription?.sdp ?? answer.sdp;
            if (localSdp) {
              await this.callbacks.sendSignal(this.remotePeerId, "answer", {
                sdp: localSdp,
                type: "answer",
                generation: gen,
                protocol_version: PROTOCOL_VERSION,
                capabilities: PROTOCOL_CAPABILITIES,
              });
              if (!this.isCurrentOwner(pc, gen)) {
                return "obsolete";
              }
            }
          }

          if (
            this.pendingNegotiation &&
            this.isCurrentOwner(pc, gen) &&
            pc.signalingState === "stable" &&
            !this.makingOffer
          ) {
            this.pendingNegotiation = false;
            void this.negotiateOffer(pc, gen);
          }
          return "handled";
        } catch (err) {
          if (!this.isCurrentOwner(pc, gen)) {
            return "obsolete";
          }
          this.isSettingRemoteAnswerPending = false;
          // P2-01 (v0.4.12): NEVER return "handled" when SDP fails!
          const scheduled = this.scheduleRecovery(`sdp-error:${String(err)}`);
          return scheduled ? "deferred" : "unrecoverable";
        }
      }

      if (signal.type === "ice") {
        const icePayload = payload as unknown as IceSignalPayload;
        if (!icePayload.candidate) return "handled";
        try {
          if (pc.remoteDescription) {
            await pc.addIceCandidate(icePayload.candidate);
            if (!this.isCurrentOwner(pc, gen)) {
              return "obsolete";
            }
          } else {
            const evicted = this.storePendingIce(icePayload.candidate);
            if (evicted && !this.isDataChannelOpen) {
              const scheduled = this.scheduleRecovery("pending-ice-overflow");
              return scheduled ? "deferred" : "unrecoverable";
            }
          }
        } catch {
          // ignore transient candidate timing errors
        }
        return "handled";
      }

      return "handled";
    });
  }

  /**
   * P2-04 (v0.4.3): Updates ICE servers & transport policy in-place so the next ICE rebuild
   * uses freshly minted ephemeral TURN credentials.
   */
  public updateIceConfig(
    iceServers: RTCIceServer[],
    iceTransportPolicy: RTCIceTransportPolicy
  ): void {
    this.iceServers = iceServers;
    this.iceTransportPolicy = iceTransportPolicy;
  }

  /**
   * P2-02 (v0.4.9): Resumes a local ICE recovery that was deferred waiting for TURN credential refresh.
   */
  public resumePendingRecovery(): boolean {
    if (this.disposed || !this.awaitingIceRefreshRecovery) {
      return false;
    }
    const { reason } = this.awaitingIceRefreshRecovery;
    this.awaitingIceRefreshRecovery = null;
    this.triggerRecovery(reason);
    return true;
  }

  public triggerRecovery(reason: string): void {
    if (this.disposed) return;
    if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
      this.markRecoveryExhausted(reason);
      return;
    }
    const nextGen = this.pc
      ? Math.max(this.generation, this.targetGeneration) + 1
      : Math.max(this.generation, this.targetGeneration);
    void this.startGenerationRebuildDetailed(nextGen, true, reason);
  }

  private markRecoveryExhausted(reason: string): void {
    if (this.disposed) return;
    if (!this.unrecoverable) {
      this.unrecoverable = true;
      this.callbacks.onRecoveryExhausted?.(this.remotePeerId, reason);
    }
  }

  /**
   * P2-02 & P2-03 (v0.4.12): Shared generation rebuild coordinator used by BOTH local recovery
   * (`triggerRecovery`) and remote generation upgrades (`handleSignal`).
   * - Allows `targetGen === this.generation` when `!this.pc` (recovering from failed build).
   * - Never commits `this.generation` if `buildPeerConnection` fails; rolls back `targetGeneration`
   *   and schedules bounded retry so the same generation can be retried cleanly.
   */
  private startGenerationRebuildDetailed(
    targetGen: number,
    initiateOffer: boolean,
    reason: string
  ):
    | "rebuilt"
    | "obsolete"
    | "retry_required"
    | "unrecoverable"
    | Promise<"rebuilt" | "obsolete" | "retry_required" | "unrecoverable"> {
    const canRetryCurrentWithoutPc = !this.pc && targetGen === this.generation;
    if (
      this.disposed ||
      (!canRetryCurrentWithoutPc && targetGen <= this.generation) ||
      targetGen < this.targetGeneration
    ) {
      return "obsolete";
    }
    if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
      this.markRecoveryExhausted(reason);
      return "unrecoverable";
    }
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    this.targetGeneration = targetGen;
    const mySeq = ++this.rebuildSeq;

    const markDeferredOnRefreshFailure = (): "retry_required" | "obsolete" => {
      if (this.disposed || (this.pc && this.generation >= targetGen)) {
        return "obsolete";
      }
      if (this.rebuildSeq === mySeq && this.targetGeneration === targetGen) {
        this.targetGeneration = this.generation;
      }
      if (initiateOffer && !this.disposed) {
        this.awaitingIceRefreshRecovery = { reason };
        this.callbacks.onRecoveryDeferredForIce?.(this.remotePeerId, reason);
      }
      return "retry_required";
    };

    const commitRebuild = (): "rebuilt" | "obsolete" | "retry_required" | "unrecoverable" => {
      const stillValidTarget = !this.pc
        ? targetGen >= this.generation
        : targetGen > this.generation;
      if (
        this.disposed ||
        this.rebuildSeq !== mySeq ||
        targetGen < this.targetGeneration ||
        !stillValidTarget
      ) {
        return "obsolete";
      }
      this.awaitingIceRefreshRecovery = null;

      // P2-03 (v0.4.12): Attempt transactional staging BEFORE mutating generation or tearing down old PC!
      const built = this.buildPeerConnection(targetGen, initiateOffer, () => {
        this.clearTimers();
        if (initiateOffer) {
          this.recoveryAttempts += 1;
        }
        this.callbacks.onRecoveryStarted(this.remotePeerId, targetGen, reason);
      });

      if (!built) {
        if (this.rebuildSeq === mySeq && this.targetGeneration === targetGen) {
          this.targetGeneration = this.generation;
        }
        this.recoveryAttempts += 1;
        if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
          this.clearTimers();
          this.markRecoveryExhausted(`pc-build-failed:${reason}`);
          return "unrecoverable";
        }
        const retryScheduled = this.scheduleRecovery(`pc-build-failed:${reason}`);
        return retryScheduled ? "retry_required" : "unrecoverable";
      }

      return "rebuilt";
    };

    if (this.callbacks.prepareIceForRecovery) {
      const prep = this.callbacks.prepareIceForRecovery(this.remotePeerId, reason);
      if (prep === false) {
        return markDeferredOnRefreshFailure();
      }
      if (prep !== true) {
        return prep
          .then((ok) => {
            if (!ok) {
              return markDeferredOnRefreshFailure();
            }
            return commitRebuild();
          })
          .catch(() => markDeferredOnRefreshFailure());
      }
    }

    return commitRebuild();
  }

  private async rebuildForGenerationDetailed(
    targetGen: number,
    initiateOffer: boolean,
    reason: string
  ): Promise<"rebuilt" | "obsolete" | "retry_required" | "unrecoverable"> {
    const res = this.startGenerationRebuildDetailed(targetGen, initiateOffer, reason);
    return typeof res === "string" ? res : await res;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.awaitingIceRefreshRecovery = null;
    this.clearTimers();
    this.teardownCurrentPc();
    this.pendingVideoTrackByTag.clear();
    this.videoReplaceSeqByTag.clear();
    this.pendingIce = [];
    this.futureIceByGen.clear();
  }

  /**
   * P2-03 (v0.4.12): Transactional PeerConnection builder.
   * Stages pcFactory + control/transfer DataChannels + addTrack FIRST; if any step throws,
   * cleans up all partially created resources and returns `false` without mutating `generation`
   * or tearing down any existing working connection.
   */
  private buildPeerConnection(
    gen: number,
    initiateOffer: boolean,
    onCommitted?: () => void
  ): boolean {
    let nextPc: RTCPeerConnection | null = null;
    let nextControlDc: RTCDataChannel | null = null;
    let nextTransferDc: RTCDataChannel | null = null;
    const nextSendersByTag = new Map<
      string,
      Array<{ kind: "audio" | "video"; sender: RTCRtpSender }>
    >();
    const localStreams = this.callbacks.getLocalStreams();

    try {
      nextPc = this.pcFactory({
        iceServers: this.iceServers,
        iceTransportPolicy: this.iceTransportPolicy,
        iceCandidatePoolSize: 2,
      });

      // Lane 0: ordered control & chat DataChannel
      nextControlDc = nextPc.createDataChannel("control", {
        negotiated: true,
        id: 0,
        ordered: true,
      });

      // Lane 1: dedicated ordered binary file-transfer DataChannel
      nextTransferDc = nextPc.createDataChannel("transfer", {
        negotiated: true,
        id: 1,
        ordered: true,
      });
      nextTransferDc.binaryType = "arraybuffer";
      nextTransferDc.bufferedAmountLowThreshold = 128 * 1024;

      // Stage all local tracks before committing
      for (const [tag, stream] of localStreams.entries()) {
        const entries: Array<{ kind: "audio" | "video"; sender: RTCRtpSender }> = [];
        for (const track of stream.getTracks()) {
          const kind: "audio" | "video" = track.kind === "audio" ? "audio" : "video";
          entries.push({ kind, sender: nextPc.addTrack(track, stream) });
        }
        nextSendersByTag.set(tag, entries);
      }
    } catch {
      for (const ch of [nextTransferDc, nextControlDc]) {
        if (!ch) continue;
        try {
          ch.close();
        } catch {
          // ignore
        }
      }
      if (nextPc) {
        try {
          nextPc.close();
        } catch {
          // ignore
        }
      }
      return false;
    }

    // Staging succeeded -> atomically commit new generation & tear down previous PC
    this.teardownCurrentPc();
    this.sdpChain = Promise.resolve();

    this.generation = gen;
    if (gen > this.targetGeneration) this.targetGeneration = gen;
    this.unrecoverable = false;
    this.makingOffer = false;
    this.pendingNegotiation = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;

    // P2-04 (v0.4.12): Drain matching future ICE for `gen` and purge all obsolete keys <= gen
    const carried = this.futureIceByGen.get(gen) ?? [];
    for (const keyGen of Array.from(this.futureIceByGen.keys())) {
      if (keyGen <= gen) {
        this.futureIceByGen.delete(keyGen);
      }
    }
    this.pendingIce = carried.slice(0, MAX_PENDING_ICE_CURRENT_GEN);
    this.pruneIceBuffers();

    const pc = nextPc;
    const dc = nextControlDc;
    const transferDc = nextTransferDc;
    this.pc = pc;
    this.controlChannel = dc;
    this.transferChannel = transferDc;
    this.sendersByTag = nextSendersByTag;

    dc.onopen = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      this.recoveryAttempts = 0;
      this.unrecoverable = false;
      this.clearTimers();
      this.callbacks.onDataChannelState(this.remotePeerId, true);
      void this.emitTelemetry(pc, gen);
    };

    dc.onclose = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      this.callbacks.onDataChannelState(this.remotePeerId, false);
    };

    dc.onmessage = (ev) => {
      if (!this.isCurrentOwner(pc, gen)) return;
      if (typeof ev.data === "string") {
        this.callbacks.onDataChannelMessage(this.remotePeerId, ev.data);
      }
    };

    transferDc.onopen = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      this.callbacks.onTransferChannelState?.(this.remotePeerId, true);
    };

    transferDc.onclose = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      this.callbacks.onTransferChannelState?.(this.remotePeerId, false);
    };

    transferDc.onmessage = (ev) => {
      if (!this.isCurrentOwner(pc, gen)) return;
      if (typeof ev.data === "string" || ev.data instanceof ArrayBuffer) {
        this.callbacks.onTransferMessage?.(this.remotePeerId, ev.data);
      }
    };

    pc.onicecandidate = (ev) => {
      if (!this.isCurrentOwner(pc, gen) || !ev.candidate) return;
      const candidateInit =
        typeof ev.candidate.toJSON === "function"
          ? ev.candidate.toJSON()
          : {
              candidate: ev.candidate.candidate,
              sdpMid: ev.candidate.sdpMid,
              sdpMLineIndex: ev.candidate.sdpMLineIndex,
            };
      void this.callbacks
        .sendSignal(this.remotePeerId, "ice", {
          candidate: candidateInit,
          generation: gen,
        })
        .catch(() => {});
    };

    pc.ontrack = (ev) => {
      if (!this.isCurrentOwner(pc, gen)) return;
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.callbacks.onRemoteStream(this.remotePeerId, stream);
      const notifyEnded = () => {
        if (this.isCurrentOwner(pc, gen)) {
          this.callbacks.onRemoteTrackEnded(this.remotePeerId, ev.track);
        }
      };
      ev.track.onended = notifyEnded;
      stream.onremovetrack = (rmEv) => {
        if (this.isCurrentOwner(pc, gen)) {
          this.callbacks.onRemoteTrackEnded(this.remotePeerId, rmEv.track);
        }
      };
    };

    pc.onnegotiationneeded = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      void this.negotiateOffer(pc, gen);
    };

    pc.oniceconnectionstatechange = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      void this.emitTelemetry(pc, gen);

      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        if (this.disconnectTimer) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        if (this.isDataChannelOpen && this.recoveryTimer === null) {
          this.recoveryAttempts = 0;
          this.unrecoverable = false;
        }
      } else if (pc.iceConnectionState === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null;
            if (
              this.isCurrentOwner(pc, gen) &&
              (pc.iceConnectionState === "disconnected" ||
                pc.iceConnectionState === "failed")
            ) {
              this.scheduleRecovery("ice-disconnected-timeout");
            }
          }, DISCONNECT_GRACE_MS);
        }
      } else if (pc.iceConnectionState === "failed") {
        this.scheduleRecovery("ice-failed");
      }
    };

    pc.onconnectionstatechange = () => {
      if (!this.isCurrentOwner(pc, gen)) return;
      void this.emitTelemetry(pc, gen);
      if (pc.connectionState === "connected") {
        if (this.disconnectTimer) {
          clearTimeout(this.disconnectTimer);
          this.disconnectTimer = null;
        }
        if (this.isDataChannelOpen && this.recoveryTimer === null) {
          this.recoveryAttempts = 0;
          this.unrecoverable = false;
        }
      } else if (pc.connectionState === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null;
            if (
              this.isCurrentOwner(pc, gen) &&
              (pc.connectionState === "disconnected" ||
                pc.connectionState === "failed" ||
                pc.iceConnectionState === "disconnected" ||
                pc.iceConnectionState === "failed")
            ) {
              this.scheduleRecovery("pc-disconnected-timeout");
            }
          }, DISCONNECT_GRACE_MS);
        }
      } else if (pc.connectionState === "failed") {
        this.scheduleRecovery("pc-failed");
      }
    };

    onCommitted?.();

    // Impolite peer initiates first offer cleanly even when listening-only (0 tracks)
    if (initiateOffer && localStreams.size === 0) {
      void this.negotiateOffer(pc, gen);
    }
    return true;
  }

  private async negotiateOffer(pc: RTCPeerConnection, gen: number): Promise<void> {
    if (!this.isCurrentOwner(pc, gen)) return;
    if (this.makingOffer || pc.signalingState !== "stable") {
      this.pendingNegotiation = true;
      return;
    }
    try {
      this.makingOffer = true;
      const offer = await pc.createOffer();
      if (!this.isCurrentOwner(pc, gen)) return;
      await pc.setLocalDescription(offer);
      const localSdp = pc.localDescription?.sdp ?? offer.sdp;
      if (!this.isCurrentOwner(pc, gen) || !localSdp) {
        return;
      }
      await this.callbacks.sendSignal(this.remotePeerId, "offer", {
        sdp: localSdp,
        type: "offer",
        generation: gen,
        protocol_version: PROTOCOL_VERSION,
        capabilities: PROTOCOL_CAPABILITIES,
      });
    } catch (err) {
      if (this.isCurrentOwner(pc, gen)) {
        this.scheduleRecovery(`offer-send-failed:${String(err)}`);
      }
    } finally {
      if (this.isCurrentOwner(pc, gen)) {
        this.makingOffer = false;
        if (this.pendingNegotiation && pc.signalingState === "stable") {
          this.pendingNegotiation = false;
          void this.negotiateOffer(pc, gen);
        }
      }
    }
  }

  /**
   * P2-04 (v0.4.12): Prunes expired and obsolete-generation ICE candidates.
   */
  private pruneIceBuffers(nowMs = Date.now()): void {
    const cutoff = nowMs - MAX_FUTURE_ICE_AGE_MS;
    if (this.pendingIce.length > 0) {
      this.pendingIce = this.pendingIce.filter((e) => e.addedAtMs >= cutoff);
    }
    for (const [g, list] of Array.from(this.futureIceByGen.entries())) {
      if (g <= this.generation) {
        this.futureIceByGen.delete(g);
        continue;
      }
      const alive = list.filter((e) => e.addedAtMs >= cutoff);
      if (alive.length === 0) {
        this.futureIceByGen.delete(g);
      } else if (alive.length !== list.length) {
        this.futureIceByGen.set(g, alive);
      }
    }
  }

  private totalIceCounts(): { count: number; bytes: number } {
    let count = this.pendingIce.length;
    let bytes = 0;
    for (const e of this.pendingIce) bytes += e.bytes;
    for (const list of this.futureIceByGen.values()) {
      count += list.length;
      for (const e of list) bytes += e.bytes;
    }
    return { count, bytes };
  }

  private evictOneFutureIce(protectGen?: number): boolean {
    const gens = Array.from(this.futureIceByGen.keys()).sort((a, b) => a - b);
    for (const g of gens) {
      if (protectGen !== undefined && g === protectGen) continue;
      const list = this.futureIceByGen.get(g);
      if (list && list.length > 0) {
        list.shift();
        if (list.length === 0) {
          this.futureIceByGen.delete(g);
        }
        return true;
      }
    }
    if (protectGen !== undefined) {
      const list = this.futureIceByGen.get(protectGen);
      if (list && list.length > 0) {
        list.shift();
        if (list.length === 0) {
          this.futureIceByGen.delete(protectGen);
        }
        return true;
      }
    }
    return false;
  }

  private enforceTotalIceBudget(incomingBytes: number, protectGen?: number): boolean {
    let evicted = false;
    let totals = this.totalIceCounts();
    while (
      totals.count >= MAX_TOTAL_ICE_CANDIDATES ||
      totals.bytes + incomingBytes > MAX_TOTAL_ICE_BYTES
    ) {
      if (this.evictOneFutureIce(protectGen)) {
        evicted = true;
        totals = this.totalIceCounts();
        continue;
      }
      if (this.pendingIce.length > 0) {
        this.pendingIce.shift();
        evicted = true;
        totals = this.totalIceCounts();
        continue;
      }
      break;
    }
    return evicted;
  }

  private storePendingIce(candidate: RTCIceCandidateInit): boolean {
    const nowMs = Date.now();
    this.pruneIceBuffers(nowMs);
    const bytes = estimateIceBytes(candidate);
    if (bytes > MAX_SINGLE_ICE_BYTES) {
      return false;
    }
    const key = makeIceKey(candidate);
    if (this.pendingIce.some((e) => e.key === key)) {
      return false;
    }
    let evicted = false;
    if (this.pendingIce.length >= MAX_PENDING_ICE_CURRENT_GEN) {
      this.pendingIce.shift();
      evicted = true;
    }
    if (this.enforceTotalIceBudget(bytes)) {
      evicted = true;
    }
    this.pendingIce.push({ candidate, bytes, addedAtMs: nowMs, key });
    return evicted;
  }

  private storeFutureIce(sigGen: number, candidate: RTCIceCandidateInit): boolean {
    if (sigGen <= this.generation) return false;
    const nowMs = Date.now();
    this.pruneIceBuffers(nowMs);
    const bytes = estimateIceBytes(candidate);
    if (bytes > MAX_SINGLE_ICE_BYTES) {
      return false;
    }
    const key = makeIceKey(candidate);

    let evicted = false;
    let list = this.futureIceByGen.get(sigGen);
    if (!list) {
      while (this.futureIceByGen.size >= MAX_FUTURE_ICE_GENERATIONS) {
        const sortedGens = Array.from(this.futureIceByGen.keys()).sort((a, b) => a - b);
        const lowestGen = sortedGens[0];
        if (lowestGen === undefined) break;
        this.futureIceByGen.delete(lowestGen);
        evicted = true;
      }
      list = [];
      this.futureIceByGen.set(sigGen, list);
    }

    if (list.some((e) => e.key === key)) {
      return false;
    }
    if (list.length >= MAX_FUTURE_ICE_PER_GEN) {
      list.shift();
      evicted = true;
    }
    if (this.enforceTotalIceBudget(bytes, sigGen)) {
      evicted = true;
    }
    list = this.futureIceByGen.get(sigGen) ?? [];
    list.push({ candidate, bytes, addedAtMs: nowMs, key });
    this.futureIceByGen.set(sigGen, list);
    return evicted;
  }

  private async flushPendingIce(pc: RTCPeerConnection, gen: number): Promise<void> {
    this.pruneIceBuffers();
    if (this.pendingIce.length === 0 || !this.isCurrentOwner(pc, gen)) return;
    const queued = this.pendingIce.splice(0, this.pendingIce.length);
    for (const entry of queued) {
      if (!this.isCurrentOwner(pc, gen)) return;
      try {
        await pc.addIceCandidate(entry.candidate);
      } catch {
        // ignore individual candidate failures
      }
    }
  }

  private scheduleRecovery(reason: string): boolean {
    if (this.disposed) return false;
    if (this.recoveryTimer !== null || this.awaitingIceRefreshRecovery !== null) {
      return true;
    }
    if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
      this.markRecoveryExhausted(reason);
      return false;
    }

    const baseMs = Math.min(10_000, 1500 * 2 ** this.recoveryAttempts);
    const jitterMs = this.role === "polite" ? 600 : 0;

    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.triggerRecovery(reason);
    }, baseMs + jitterMs);
    return true;
  }

  private async emitTelemetry(
    pc: RTCPeerConnection,
    gen: number,
    isRouteRetry = false
  ): Promise<void> {
    const mySeq = ++this.telemetrySeq;
    if (!isRouteRetry && this.routeProbeTimer) {
      clearTimeout(this.routeProbeTimer);
      this.routeProbeTimer = null;
    }
    if (!isRouteRetry) {
      this.routeProbeAttempts = 0;
    }
    const { routeClass, rttMs } = await inspectCandidateRoute(pc);
    if (!this.isCurrentOwner(pc, gen) || this.telemetrySeq !== mySeq) return;
    this.callbacks.onTelemetryChange({
      peerId: this.remotePeerId,
      generation: gen,
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      dcConnected: this.isDataChannelOpen,
      routeClass,
      currentRoundTripTimeMs: rttMs,
    });

    // v0.9.7: Right after ICE restart / coturn recovery, Chromium's getStats() candidate-pair
    // selection can lag 100-1000ms behind `dc.onopen` / `connectionState="connected"`.
    // Schedule a bounded follow-up probe until routeClass resolves (max 6 attempts, auto-cleared on teardown).
    const isActive =
      pc.connectionState === "connected" ||
      pc.iceConnectionState === "connected" ||
      pc.iceConnectionState === "completed" ||
      this.isDataChannelOpen;
    if (routeClass !== "unknown") {
      this.routeProbeAttempts = 0;
      if (this.routeProbeTimer) {
        clearTimeout(this.routeProbeTimer);
        this.routeProbeTimer = null;
      }
    } else if (isActive && this.routeProbeAttempts < 6 && !this.routeProbeTimer) {
      const delays = [250, 500, 1_000, 2_000, 2_000, 2_000];
      const delayMs = delays[this.routeProbeAttempts] ?? 2_000;
      this.routeProbeAttempts += 1;
      this.routeProbeTimer = setTimeout(() => {
        this.routeProbeTimer = null;
        if (!this.isCurrentOwner(pc, gen)) return;
        void this.emitTelemetry(pc, gen, true);
      }, delayMs);
    }
  }

  private clearTimers(): void {
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
    }
    if (this.recoveryTimer) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.routeProbeTimer) {
      clearTimeout(this.routeProbeTimer);
      this.routeProbeTimer = null;
    }
    this.routeProbeAttempts = 0;
  }

  private teardownCurrentPc(): void {
    this.telemetrySeq += 1;
    if (this.routeProbeTimer) {
      clearTimeout(this.routeProbeTimer);
      this.routeProbeTimer = null;
    }
    this.routeProbeAttempts = 0;
    this.sendersByTag.clear();
    for (const ch of [this.controlChannel, this.transferChannel]) {
      if (!ch) continue;
      ch.onopen = null;
      ch.onclose = null;
      ch.onmessage = null;
      try {
        ch.close();
      } catch {
        // ignore
      }
    }
    this.controlChannel = null;
    this.transferChannel = null;

    if (this.pc) {
      this.pc.onicecandidate = null;
      this.pc.ontrack = null;
      this.pc.onnegotiationneeded = null;
      this.pc.oniceconnectionstatechange = null;
      this.pc.onconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
  }
}
