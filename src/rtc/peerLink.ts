import { inspectCandidateRoute } from "./iceConfig";
import type {
  IceSignalPayload,
  IncomingSignal,
  NegotiationRole,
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

  private generation = 0;
  private targetGeneration = 0;
  private rebuildSeq = 0;
  private recoveryAttempts = 0;
  private awaitingIceRefreshRecovery: { reason: string } | null = null;
  private sdpChain: Promise<void> = Promise.resolve();
  private makingOffer = false;
  private pendingNegotiation = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private futureIceByGen = new Map<number, RTCIceCandidateInit[]>();

  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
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

    this.buildPeerConnection(0, this.role === "impolite");
  }

  public get currentGeneration(): number {
    return this.generation;
  }

  public get isDataChannelOpen(): boolean {
    return this.controlChannel?.readyState === "open";
  }

  public get isAwaitingIceRefresh(): boolean {
    return this.awaitingIceRefreshRecovery !== null;
  }

  public get isRecovering(): boolean {
    return (
      this.recoveryTimer !== null ||
      this.awaitingIceRefreshRecovery !== null ||
      !this.isDataChannelOpen
    );
  }

  public getTransferChannel(): RTCDataChannel | null {
    return this.transferChannel?.readyState === "open"
      ? this.transferChannel
      : null;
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
    for (const track of stream.getTracks()) {
      const kind: "audio" | "video" = track.kind === "audio" ? "audio" : "video";
      entries.push({ kind, sender: this.pc.addTrack(track, stream) });
    }
    this.sendersByTag.set(tag, entries);
  }

  public detachStream(tag: string): void {
    const entries = this.sendersByTag.get(tag);
    if (!entries || !this.pc) {
      this.sendersByTag.delete(tag);
      return;
    }
    for (const entry of entries) {
      try {
        this.pc.removeTrack(entry.sender);
      } catch {
        // ignore
      }
    }
    this.sendersByTag.delete(tag);
  }

  public hasSenderForTag(tag: string, kind: "audio" | "video"): boolean {
    const entries = this.sendersByTag.get(tag);
    if (!entries) return false;
    return entries.some((e) => e.kind === kind);
  }

  public async replaceTrackForTag(
    tag: string,
    kind: "audio" | "video",
    newTrack: MediaStreamTrack | null
  ): Promise<boolean> {
    const entries = this.sendersByTag.get(tag);
    if (!entries) return false;
    const target = entries.find((e) => e.kind === kind);
    if (!target) return false;
    await target.sender.replaceTrack(newTrack);
    return true;
  }

  private isCurrentOwner(pc: RTCPeerConnection, gen: number): boolean {
    return !this.disposed && this.pc === pc && this.generation === gen;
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
   * P2-01 & P2-03 (v0.4.9): Explicitly returns a `SignalHandleResult` so callers never ACK
   * signals that failed pre-rebuild TURN refresh (`retry_required`) or were deferred (`deferred`).
   * Captures `(pc, gen)` at SDP entry and re-verifies ownership after EVERY await.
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

    if (sigGen > this.generation) {
      if (signal.type === "ice") {
        const ice = (payload as unknown as IceSignalPayload).candidate;
        if (ice) {
          const list = this.futureIceByGen.get(sigGen) ?? [];
          list.push(ice);
          this.futureIceByGen.set(sigGen, list);
        }
        return "handled";
      }
      if (signal.type === "offer" || signal.type === "renegotiate") {
        // Generation upgrade runs outside `sdpChain` so a newer generation immediately supersedes
        // an older pending refresh without deadlocking.
        const outcome = await this.rebuildForGenerationDetailed(
          sigGen,
          false,
          "remote-generation"
        );
        if (outcome === "retry_required") {
          return "retry_required";
        }
        if (outcome === "obsolete" || this.disposed || this.generation !== sigGen) {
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
      if (!pc) return "retry_required";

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
              // P2-03 (v0.4.9): ALWAYS send captured `gen` (never mutable `this.generation`)!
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
          this.scheduleRecovery(`sdp-error:${String(err)}`);
          return "handled";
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
            this.pendingIce.push(icePayload.candidate);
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
      return;
    }
    const nextGen = Math.max(this.generation, this.targetGeneration) + 1;
    void this.startGenerationRebuildDetailed(nextGen, true, reason);
  }

  /**
   * P2-02 & P2-03 (v0.4.9): Shared generation rebuild coordinator used by BOTH local recovery
   * (`triggerRecovery`) and remote generation upgrades (`handleSignal`).
   * - Separates "waiting for TURN credential refresh" from actual `recoveryAttempts`.
   * - On local recovery TURN refresh failure, preserves `awaitingIceRefreshRecovery` so recovery
   *   automatically resumes when TURN credentials recover.
   */
  private startGenerationRebuildDetailed(
    targetGen: number,
    initiateOffer: boolean,
    reason: string
  ): "rebuilt" | "obsolete" | "retry_required" | Promise<"rebuilt" | "obsolete" | "retry_required"> {
    if (this.disposed || targetGen <= this.generation || targetGen < this.targetGeneration) {
      return "obsolete";
    }
    this.clearTimers();
    this.targetGeneration = targetGen;
    const mySeq = ++this.rebuildSeq;

    const markDeferredOnRefreshFailure = (): "retry_required" | "obsolete" => {
      if (this.disposed || this.generation >= targetGen) {
        return "obsolete";
      }
      if (this.rebuildSeq === mySeq && this.targetGeneration === targetGen) {
        this.targetGeneration = this.generation;
      }
      if (initiateOffer && !this.disposed && this.generation < targetGen) {
        this.awaitingIceRefreshRecovery = { reason };
        this.callbacks.onRecoveryDeferredForIce?.(this.remotePeerId, reason);
      }
      return "retry_required";
    };

    const commitRebuild = (): "rebuilt" | "obsolete" => {
      if (
        this.disposed ||
        this.rebuildSeq !== mySeq ||
        targetGen < this.targetGeneration ||
        targetGen <= this.generation
      ) {
        return "obsolete";
      }
      this.awaitingIceRefreshRecovery = null;
      if (initiateOffer) {
        this.recoveryAttempts += 1;
      }
      this.callbacks.onRecoveryStarted(this.remotePeerId, targetGen, reason);
      this.buildPeerConnection(targetGen, initiateOffer);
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
  ): Promise<"rebuilt" | "obsolete" | "retry_required"> {
    const res = this.startGenerationRebuildDetailed(targetGen, initiateOffer, reason);
    return typeof res === "string" ? res : await res;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.awaitingIceRefreshRecovery = null;
    this.clearTimers();
    this.teardownCurrentPc();
    this.futureIceByGen.clear();
  }

  private buildPeerConnection(gen: number, initiateOffer: boolean): void {
    this.teardownCurrentPc();
    this.sdpChain = Promise.resolve();

    this.generation = gen;
    if (gen > this.targetGeneration) this.targetGeneration = gen;
    this.makingOffer = false;
    this.pendingNegotiation = false;
    this.ignoreOffer = false;
    this.isSettingRemoteAnswerPending = false;
    this.pendingIce = this.futureIceByGen.get(gen) ?? [];
    this.futureIceByGen.delete(gen);

    const pc = this.pcFactory({
      iceServers: this.iceServers,
      iceTransportPolicy: this.iceTransportPolicy,
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    // Lane 0: ordered control & chat DataChannel
    const dc = pc.createDataChannel("control", {
      negotiated: true,
      id: 0,
      ordered: true,
    });
    this.controlChannel = dc;

    dc.onopen = () => {
      if (this.disposed || this.generation !== gen) return;
      this.recoveryAttempts = 0;
      this.clearTimers();
      this.callbacks.onDataChannelState(this.remotePeerId, true);
      void this.emitTelemetry(pc, gen);
    };

    dc.onclose = () => {
      if (this.disposed || this.generation !== gen) return;
      this.callbacks.onDataChannelState(this.remotePeerId, false);
    };

    dc.onmessage = (ev) => {
      if (this.disposed || this.generation !== gen) return;
      if (typeof ev.data === "string") {
        this.callbacks.onDataChannelMessage(this.remotePeerId, ev.data);
      }
    };

    // Lane 1: dedicated ordered binary file-transfer DataChannel
    const transferDc = pc.createDataChannel("transfer", {
      negotiated: true,
      id: 1,
      ordered: true,
    });
    transferDc.binaryType = "arraybuffer";
    transferDc.bufferedAmountLowThreshold = 128 * 1024;
    this.transferChannel = transferDc;

    transferDc.onopen = () => {
      if (this.disposed || this.generation !== gen) return;
      this.callbacks.onTransferChannelState?.(this.remotePeerId, true);
    };

    transferDc.onclose = () => {
      if (this.disposed || this.generation !== gen) return;
      this.callbacks.onTransferChannelState?.(this.remotePeerId, false);
    };

    transferDc.onmessage = (ev) => {
      if (this.disposed || this.generation !== gen) return;
      if (typeof ev.data === "string" || ev.data instanceof ArrayBuffer) {
        this.callbacks.onTransferMessage?.(this.remotePeerId, ev.data);
      }
    };

    pc.onicecandidate = (ev) => {
      if (this.disposed || this.generation !== gen || !ev.candidate) return;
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
      if (this.disposed || this.generation !== gen) return;
      const stream = ev.streams[0] ?? new MediaStream([ev.track]);
      this.callbacks.onRemoteStream(this.remotePeerId, stream);
      const notifyEnded = () => {
        if (!this.disposed && this.generation === gen) {
          this.callbacks.onRemoteTrackEnded(this.remotePeerId, ev.track);
        }
      };
      ev.track.onended = notifyEnded;
      stream.onremovetrack = (rmEv) => {
        if (!this.disposed && this.generation === gen) {
          this.callbacks.onRemoteTrackEnded(this.remotePeerId, rmEv.track);
        }
      };
    };

    pc.onnegotiationneeded = () => {
      if (this.disposed || this.generation !== gen) return;
      void this.negotiateOffer(pc, gen);
    };

    pc.oniceconnectionstatechange = () => {
      if (this.disposed || this.generation !== gen) return;
      void this.emitTelemetry(pc, gen);

      if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
        this.recoveryAttempts = 0;
        this.clearTimers();
      } else if (pc.iceConnectionState === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null;
            if (
              !this.disposed &&
              this.generation === gen &&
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
      if (this.disposed || this.generation !== gen) return;
      void this.emitTelemetry(pc, gen);
      if (pc.connectionState === "connected") {
        this.recoveryAttempts = 0;
        this.clearTimers();
      } else if (pc.connectionState === "disconnected") {
        if (!this.disconnectTimer) {
          this.disconnectTimer = setTimeout(() => {
            this.disconnectTimer = null;
            if (
              !this.disposed &&
              this.generation === gen &&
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

    // Attach all local streams BEFORE triggering initial offer
    const localStreams = this.callbacks.getLocalStreams();
    for (const [tag, stream] of localStreams.entries()) {
      this.attachStream(tag, stream);
    }

    // Impolite peer initiates first offer cleanly even when listening-only (0 tracks)
    if (initiateOffer && localStreams.size === 0) {
      void this.negotiateOffer(pc, gen);
    }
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

  private async flushPendingIce(pc: RTCPeerConnection, gen: number): Promise<void> {
    if (this.pendingIce.length === 0 || !this.isCurrentOwner(pc, gen)) return;
    const queued = this.pendingIce.splice(0, this.pendingIce.length);
    for (const candidate of queued) {
      if (!this.isCurrentOwner(pc, gen)) return;
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // ignore individual candidate failures
      }
    }
  }

  private scheduleRecovery(reason: string): void {
    if (this.disposed || this.recoveryTimer !== null) return;
    if (this.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) return;

    const baseMs = Math.min(10_000, 1500 * 2 ** this.recoveryAttempts);
    const jitterMs = this.role === "polite" ? 600 : 0;

    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.triggerRecovery(reason);
    }, baseMs + jitterMs);
  }

  private async emitTelemetry(pc: RTCPeerConnection, gen: number): Promise<void> {
    const { routeClass, rttMs } = await inspectCandidateRoute(pc);
    if (this.disposed || this.generation !== gen) return;
    this.callbacks.onTelemetryChange({
      peerId: this.remotePeerId,
      generation: gen,
      connectionState: pc.connectionState,
      iceConnectionState: pc.iceConnectionState,
      dcConnected: this.isDataChannelOpen,
      routeClass,
      currentRoundTripTimeMs: rttMs,
    });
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
  }

  private teardownCurrentPc(): void {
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
