import { loadCoreRuntime, type CoreRuntime, type RoomSessionCore } from "./coreAdapter";
import { normalizeIceServers } from "./iceConfig";
import { PeerLink } from "./peerLink";
import { SignalingClient, SignalingHttpError } from "./signalingClient";
import type {
  DataChannelMessage,
  JoinRoomResponse,
  LocalMediaFlags,
  PeerRole,
  PeerSnapshot,
  PeerState,
  PeerTelemetry,
  PollCadence,
  SessionTerminationReason,
  StreamKind,
} from "./types";

const SIGNALING_GRACE_MS = 6000;

export interface MeetClientEvents {
  onPeersChanged?: (peers: PeerState[]) => void;
  onCadenceChanged?: (cadence: PollCadence) => void;
  onRemoteStream?: (peerId: string, stream: MediaStream) => void;
  onRemoteTrackEnded?: (peerId: string, track: MediaStreamTrack) => void;
  onStreamMeta?: (msg: Extract<DataChannelMessage, { type: "stream_meta" }>) => void;
  onChatMessage?: (msg: Extract<DataChannelMessage, { type: "chat" }>) => void;
  onReaction?: (msg: Extract<DataChannelMessage, { type: "reaction" }>) => void;
  onTransferMessage?: (peerId: string, data: string | ArrayBuffer) => void;
  onTransferPeerDisconnected?: (peerId: string, reason: string) => void;
  onPeerTelemetry?: (telemetry: PeerTelemetry) => void;
  onPeerRecovery?: (peerId: string, generation: number, reason: string) => void;
  onRoomLockedChanged?: (locked: boolean) => void;
  onSessionTerminated?: (reason: SessionTerminationReason, message: string) => void;
  onError?: (err: Error) => void;
}

export interface MeetClientOptions {
  apiBaseUrl: string;
  events?: MeetClientEvents;
  coreRuntime?: CoreRuntime;
  signalingClient?: SignalingClient;
  pcFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  /** Base backoff delay (ms) for 429/5xx/network signaling retries (default: 300ms) */
  signalRetryBaseMs?: number;
}

function classifyTerminalSignalingError(
  err: unknown
): { reason: SessionTerminationReason; message: string } | null {
  if (!(err instanceof SignalingHttpError)) {
    return null;
  }
  if (err.errorCode === "PEER_NOT_FOUND") {
    return { reason: "kicked", message: err.message };
  }
  if (err.errorCode === "ROOM_NOT_FOUND" || err.status === 404) {
    return { reason: "room_closed", message: err.message };
  }
  if (err.errorCode === "UNAUTHORIZED" || err.status === 401) {
    return { reason: "unauthorized", message: err.message };
  }
  return null;
}

export class MeetClient {
  private readonly signaling: SignalingClient;
  private readonly events: MeetClientEvents;
  private readonly pcFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly signalRetryBaseMs: number;
  private sdpSendSeqByKey = new Map<string, number>();

  private coreRuntime: CoreRuntime | null;
  private sessionCore: RoomSessionCore | null = null;
  private peerLinks = new Map<string, PeerLink>();
  private localStreams = new Map<string, MediaStream>();

  private roomId = "";
  private localPeerId = "";
  private localRole: PeerRole = "participant";
  private token = "";
  private iceServers: RTCIceServer[] = [];
  private pollIntervalMs = 400;
  private heartbeatIntervalMs = 5000;
  private locked = false;

  private afterId = 0;
  private pendingAckId = 0;
  private lastAckedId = 0;
  private signalingGraceUntil = 0;
  private currentCadence: PollCadence = "fast_signaling";
  private localMediaFlags: LocalMediaFlags = {
    audioMuted: false,
    videoMuted: false,
    screenSharing: false,
  };

  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightAbort: AbortController | null = null;
  private running = false;

  constructor(options: MeetClientOptions) {
    this.signaling =
      options.signalingClient ??
      new SignalingClient({ apiBaseUrl: options.apiBaseUrl });
    this.events = options.events ?? {};
    this.coreRuntime = options.coreRuntime ?? null;
    this.pcFactory = options.pcFactory;
    this.signalRetryBaseMs = Math.max(5, options.signalRetryBaseMs ?? 300);
  }

  public get isCoreWasm(): boolean {
    return this.coreRuntime?.isWasm ?? false;
  }

  public get peerId(): string {
    return this.localPeerId;
  }

  public get role(): PeerRole {
    return this.localRole;
  }

  public get isRoomLocked(): boolean {
    return this.locked;
  }

  public get cadence(): PollCadence {
    return this.currentCadence;
  }

  public get isRunning(): boolean {
    return this.running;
  }

  public getTransferChannelForPeer(peerId: string): RTCDataChannel | null {
    return this.peerLinks.get(peerId)?.getTransferChannel() ?? null;
  }

  public getTransferChannels(): Map<string, RTCDataChannel> {
    const result = new Map<string, RTCDataChannel>();
    for (const [peerId, link] of this.peerLinks.entries()) {
      const ch = link.getTransferChannel();
      if (ch) result.set(peerId, ch);
    }
    return result;
  }

  public async join(params: {
    roomId: string;
    displayName: string;
    passcode?: string;
    hostSecret?: string;
    initialStreams?: Record<string, MediaStream | null | undefined>;
    initialMediaFlags?: Partial<LocalMediaFlags>;
  }): Promise<JoinRoomResponse> {
    if (this.running) {
      await this.leave();
    }

    const core = this.coreRuntime ?? (await loadCoreRuntime());
    this.coreRuntime = core;
    const validRoomId = core.validateRoomId(params.roomId);

    const joined = await this.signaling.joinRoom({
      roomId: validRoomId,
      displayName: params.displayName,
      passcode: params.passcode,
      hostSecret: params.hostSecret,
    });

    this.roomId = joined.room_id;
    this.localPeerId = joined.peer_id;
    this.localRole = joined.role;
    this.token = joined.token;
    this.iceServers = normalizeIceServers(joined.ice_servers);
    this.pollIntervalMs = Math.max(200, joined.poll_interval_ms || 400);
    this.heartbeatIntervalMs = Math.max(2000, joined.heartbeat_interval_ms || 5000);
    this.locked = joined.locked;
    this.afterId = 0;
    this.pendingAckId = 0;
    this.lastAckedId = 0;
    this.signalingGraceUntil = Date.now() + SIGNALING_GRACE_MS;

    if (params.initialMediaFlags) {
      this.localMediaFlags = { ...this.localMediaFlags, ...params.initialMediaFlags };
    }

    this.localStreams.clear();
    if (params.initialStreams) {
      for (const [tag, stream] of Object.entries(params.initialStreams)) {
        if (stream) {
          this.localStreams.set(tag, stream);
        }
      }
    }

    this.sessionCore = core.createRoomSession(this.roomId, this.localPeerId);
    this.running = true;

    this.reconcileRoomPeers(joined.peers);
    this.scheduleNextTick(0);

    return joined;
  }

  public attachLocalStream(tag: StreamKind | string, stream: MediaStream): void {
    this.localStreams.set(tag, stream);
    this.wakeFastSignaling();
    for (const link of this.peerLinks.values()) {
      link.attachStream(tag, stream);
    }
    if (tag === "camera" || tag === "screen") {
      this.broadcastDcMessage({
        type: "stream_meta",
        peer_id: this.localPeerId,
        stream_id: stream.id,
        kind: tag,
        active: true,
      });
    }
    if (tag === "screen") {
      this.updateLocalMediaState({ screenSharing: true });
    }
  }

  public detachLocalStream(tag: StreamKind | string): void {
    const existing = this.localStreams.get(tag);
    this.localStreams.delete(tag);
    this.wakeFastSignaling();
    for (const link of this.peerLinks.values()) {
      link.detachStream(tag);
    }
    if (existing && (tag === "camera" || tag === "screen")) {
      this.broadcastDcMessage({
        type: "stream_meta",
        peer_id: this.localPeerId,
        stream_id: existing.id,
        kind: tag,
        active: false,
      });
    }
    if (tag === "screen") {
      this.updateLocalMediaState({ screenSharing: false });
    }
  }

  public async replaceLocalStreamTracks(
    tag: StreamKind | string,
    newStream: MediaStream
  ): Promise<void> {
    this.localStreams.set(tag, newStream);
    const audioTrack = newStream.getAudioTracks()[0] ?? null;
    const videoTrack = newStream.getVideoTracks()[0] ?? null;

    for (const link of this.peerLinks.values()) {
      const replacedAudio = audioTrack
        ? await link.replaceTrackForTag(tag, "audio", audioTrack)
        : false;
      const replacedVideo = videoTrack
        ? await link.replaceTrackForTag(tag, "video", videoTrack)
        : false;
      if ((audioTrack && !replacedAudio) || (videoTrack && !replacedVideo)) {
        this.wakeFastSignaling();
        link.attachStream(tag, newStream);
      }
    }
  }

  public async setRoomLocked(locked: boolean): Promise<void> {
    if (!this.running) return;
    const res = await this.signaling.roomControl({
      roomId: this.roomId,
      peerId: this.localPeerId,
      token: this.token,
      command: locked ? "lock" : "unlock",
    });
    if (typeof res.locked === "boolean") {
      this.syncRoomLock(res.locked);
    }
  }

  public async kickPeer(targetPeerId: string): Promise<void> {
    if (!this.running) return;
    await this.signaling.roomControl({
      roomId: this.roomId,
      peerId: this.localPeerId,
      token: this.token,
      command: "kick",
      targetPeerId,
    });
    const link = this.peerLinks.get(targetPeerId);
    if (link) {
      this.events.onTransferPeerDisconnected?.(targetPeerId, "Peer removed by host");
      link.dispose();
      this.peerLinks.delete(targetPeerId);
    }
    this.wakeFastSignaling();
  }

  public updateLocalMediaState(partial: Partial<LocalMediaFlags>): void {
    this.localMediaFlags = { ...this.localMediaFlags, ...partial };
    if (!this.running) return;
    this.broadcastDcMessage({
      type: "media_state",
      peer_id: this.localPeerId,
      audio_muted: this.localMediaFlags.audioMuted,
      video_muted: this.localMediaFlags.videoMuted,
      screen_sharing: this.localMediaFlags.screenSharing,
    });
  }

  public sendChat(text: string): Extract<DataChannelMessage, { type: "chat" }> {
    const msg: Extract<DataChannelMessage, { type: "chat" }> = {
      type: "chat",
      id: `${this.localPeerId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      sender_id: this.localPeerId,
      text,
      sent_at_ms: Date.now(),
    };
    this.broadcastDcMessage(msg);
    this.events.onChatMessage?.(msg);
    return msg;
  }

  public setHandRaised(raised: boolean): void {
    this.broadcastDcMessage({
      type: "hand_raise",
      peer_id: this.localPeerId,
      raised,
    });
  }

  public sendReaction(emoji: string): void {
    const msg: Extract<DataChannelMessage, { type: "reaction" }> = {
      type: "reaction",
      peer_id: this.localPeerId,
      emoji,
      sent_at_ms: Date.now(),
    };
    this.broadcastDcMessage(msg);
    this.events.onReaction?.(msg);
  }

  public getPeersSnapshot(): PeerState[] {
    return this.sessionCore?.peersSnapshot() ?? [];
  }

  public async leave(): Promise<void> {
    if (!this.running) return;
    const roomId = this.roomId;
    const peerId = this.localPeerId;
    const token = this.token;

    this.shutdownLocalState();

    try {
      await this.signaling.leaveRoom(roomId, peerId, token, false);
    } catch {
      // server timeout cleanup handles unreachable server
    }
  }

  public leaveOnUnload(): void {
    if (!this.running) return;
    const roomId = this.roomId;
    const peerId = this.localPeerId;
    const token = this.token;

    this.shutdownLocalState();
    void this.signaling.leaveRoom(roomId, peerId, token, true).catch(() => {});
  }

  private terminateSession(reason: SessionTerminationReason, message: string): void {
    if (!this.running) return;
    this.shutdownLocalState();
    this.events.onSessionTerminated?.(reason, message);
  }

  private shutdownLocalState(): void {
    this.running = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;

    for (const [peerId, link] of this.peerLinks.entries()) {
      this.events.onTransferPeerDisconnected?.(peerId, "Session closed");
      link.dispose();
    }
    this.peerLinks.clear();
    this.localStreams.clear();
    this.sdpSendSeqByKey.clear();
    this.sessionCore?.dispose();
    this.sessionCore = null;
  }

  private computeEffectiveCadence(): PollCadence {
    if (!this.sessionCore) return "idle_heartbeat";

    if (Date.now() < this.signalingGraceUntil) {
      return "fast_signaling";
    }

    if (this.pendingAckId > this.lastAckedId) {
      return "fast_signaling";
    }

    const coreCadence = this.sessionCore.recommendedCadence();
    if (coreCadence === "fast_signaling") {
      return "fast_signaling";
    }

    for (const link of this.peerLinks.values()) {
      if (link.isRecovering) {
        return "fast_signaling";
      }
    }

    return "idle_heartbeat";
  }

  private updateCadenceNotice(next: PollCadence): void {
    if (next !== this.currentCadence) {
      this.currentCadence = next;
      this.events.onCadenceChanged?.(next);
    }
  }

  private wakeFastSignaling(graceMs = SIGNALING_GRACE_MS): void {
    if (!this.running) return;
    this.signalingGraceUntil = Math.max(this.signalingGraceUntil, Date.now() + graceMs);
    this.updateCadenceNotice("fast_signaling");
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
      this.scheduleNextTick(0);
    }
  }

  private scheduleNextTick(delayMs?: number): void {
    if (!this.running) return;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
    }
    const cadence = this.computeEffectiveCadence();
    this.updateCadenceNotice(cadence);

    const wait =
      delayMs ??
      (cadence === "fast_signaling"
        ? this.pollIntervalMs
        : this.heartbeatIntervalMs);

    this.loopTimer = setTimeout(() => {
      this.loopTimer = null;
      void this.runTick();
    }, wait);
  }

  private async runTick(): Promise<void> {
    if (!this.running) return;
    const cadence = this.computeEffectiveCadence();
    this.updateCadenceNotice(cadence);

    const abort = new AbortController();
    this.inFlightAbort = abort;

    try {
      if (cadence === "fast_signaling") {
        const ackToSend = this.pendingAckId;
        const res = await this.signaling.pollSignals({
          roomId: this.roomId,
          peerId: this.localPeerId,
          token: this.token,
          afterId: this.afterId,
          ackId: ackToSend,
          signal: abort.signal,
        });
        if (!this.running) return;

        // If server peer list no longer includes us, treat as kicked immediately
        if (!res.peers.some((p) => p.peer_id === this.localPeerId)) {
          this.terminateSession("kicked", "You were removed from the room.");
          return;
        }

        this.lastAckedId = Math.max(this.lastAckedId, ackToSend);
        this.afterId = Math.max(this.afterId, res.last_id);
        this.syncRoomLock(res.locked);
        this.reconcileRoomPeers(res.peers);

        if (res.signals.length > 0) {
          this.signalingGraceUntil = Math.max(
            this.signalingGraceUntil,
            Date.now() + 3000
          );
        }

        for (const sig of res.signals) {
          const link = this.peerLinks.get(sig.from_peer_id);
          if (link) {
            await link.handleSignal(sig);
          }
        }

        if (res.last_id > this.pendingAckId) {
          this.pendingAckId = res.last_id;
        }
      } else {
        const res = await this.signaling.heartbeat({
          roomId: this.roomId,
          peerId: this.localPeerId,
          token: this.token,
          afterId: this.afterId,
          signal: abort.signal,
        });
        if (!this.running) return;

        if (!res.peers.some((p) => p.peer_id === this.localPeerId)) {
          this.terminateSession("kicked", "You were removed from the room.");
          return;
        }

        this.syncRoomLock(res.locked);
        const added = this.reconcileRoomPeers(res.peers);
        if (added.length > 0 || (res.pending_signals ?? 0) > 0) {
          this.signalingGraceUntil = Math.max(
            this.signalingGraceUntil,
            Date.now() + SIGNALING_GRACE_MS
          );
          this.scheduleNextTick(0);
          return;
        }
      }
    } catch (err) {
      if (!this.running) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }

      // P1-04: Distinguish fatal session termination (kicked / auth revoked / room gone)
      // from transient network / 5xx / 429 errors.
      const terminal = classifyTerminalSignalingError(err);
      if (terminal) {
        this.terminateSession(terminal.reason, terminal.message);
        return;
      }

      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (this.inFlightAbort === abort) {
        this.inFlightAbort = null;
      }
      if (this.running) {
        this.scheduleNextTick();
      }
    }
  }

  private reconcileRoomPeers(snapshots: PeerSnapshot[]): string[] {
    if (!this.sessionCore || !this.coreRuntime) return [];
    const diff = this.sessionCore.reconcilePeers(snapshots);

    for (const removedId of diff.removed_peer_ids) {
      const link = this.peerLinks.get(removedId);
      if (link) {
        this.events.onTransferPeerDisconnected?.(removedId, "Peer left the room");
        link.dispose();
        this.peerLinks.delete(removedId);
      }
    }

    for (const addedId of diff.added_peer_ids) {
      if (addedId === this.localPeerId || this.peerLinks.has(addedId)) continue;
      const role = this.coreRuntime.negotiationRole(this.localPeerId, addedId);
      const link = new PeerLink({
        remotePeerId: addedId,
        role,
        iceServers: this.iceServers,
        pcFactory: this.pcFactory,
        callbacks: {
          sendSignal: async (toPeerId, type, payload) => {
            await this.sendSignalWithRetry(toPeerId, type, payload);
          },
          onRemoteStream: (peerId, stream) =>
            this.events.onRemoteStream?.(peerId, stream),
          onRemoteTrackEnded: (peerId, track) =>
            this.events.onRemoteTrackEnded?.(peerId, track),
          onDataChannelState: (peerId, connected) => {
            this.sessionCore?.setDcConnected(peerId, connected);
            this.events.onPeersChanged?.(this.getPeersSnapshot());
            if (connected) {
              this.syncLocalMetadataToPeer(peerId);
            } else {
              this.wakeFastSignaling();
            }
          },
          onDataChannelMessage: (peerId, raw) =>
            this.handleIncomingDcRaw(peerId, raw),
          onTransferChannelState: (peerId, open) => {
            if (!open) {
              this.events.onTransferPeerDisconnected?.(peerId, "Transfer channel closed");
            }
          },
          onTransferMessage: (peerId, data) =>
            this.events.onTransferMessage?.(peerId, data),
          onRecoveryStarted: (peerId, gen, reason) => {
            this.sessionCore?.setDcConnected(peerId, false);
            this.events.onTransferPeerDisconnected?.(peerId, `Reconnecting (${reason})`);
            this.events.onPeerRecovery?.(peerId, gen, reason);
            this.wakeFastSignaling();
          },
          onTelemetryChange: (telemetry) =>
            this.events.onPeerTelemetry?.(telemetry),
          getLocalStreams: () => this.localStreams,
        },
      });
      this.peerLinks.set(addedId, link);
    }

    this.events.onPeersChanged?.(this.getPeersSnapshot());
    return diff.added_peer_ids;
  }

  private syncLocalMetadataToPeer(peerId: string): void {
    this.sendDcMessageTo(peerId, {
      type: "media_state",
      peer_id: this.localPeerId,
      audio_muted: this.localMediaFlags.audioMuted,
      video_muted: this.localMediaFlags.videoMuted,
      screen_sharing: this.localMediaFlags.screenSharing,
    });
    for (const [tag, stream] of this.localStreams.entries()) {
      if (tag === "camera" || tag === "screen") {
        this.sendDcMessageTo(peerId, {
          type: "stream_meta",
          peer_id: this.localPeerId,
          stream_id: stream.id,
          kind: tag,
          active: true,
        });
      }
    }
  }

  /**
   * P2-01: Validates that the claimed sender inside the DataChannel JSON matches `fromPeerId`
   * before mutating state or dispatching any UI event.
   */
  private handleIncomingDcRaw(fromPeerId: string, raw: string): void {
    if (!this.sessionCore) return;
    try {
      const msg = this.sessionCore.applyDcMessageFrom(fromPeerId, raw);
      if (msg.type === "chat") {
        this.events.onChatMessage?.(msg);
      } else if (msg.type === "reaction") {
        this.events.onReaction?.(msg);
      } else if (msg.type === "stream_meta") {
        this.events.onStreamMeta?.(msg);
        this.events.onPeersChanged?.(this.getPeersSnapshot());
      } else if (msg.type === "signal_wake") {
        this.wakeFastSignaling();
      } else if (msg.type === "sync_request") {
        this.syncLocalMetadataToPeer(fromPeerId);
      } else {
        this.events.onPeersChanged?.(this.getPeersSnapshot());
      }
    } catch {
      // Silently drop malformed or sender-spoofed DataChannel messages
    }
  }

  private broadcastDcMessage(msg: DataChannelMessage): void {
    if (!this.coreRuntime) return;
    const raw = this.coreRuntime.serializeDcMessage(msg);
    for (const link of this.peerLinks.values()) {
      link.sendControlRaw(raw);
    }
  }

  private sendDcMessageTo(peerId: string, msg: DataChannelMessage): void {
    if (!this.coreRuntime) return;
    const link = this.peerLinks.get(peerId);
    if (!link) return;
    const raw = this.coreRuntime.serializeDcMessage(msg);
    link.sendControlRaw(raw);
  }

  private isRetryableSignalingError(err: unknown): boolean {
    if (err instanceof SignalingHttpError) {
      if (err.status === 429 || err.status >= 500) {
        return true;
      }
      return false;
    }
    // Network / transient fetch failure (TypeError, etc.)
    return !(err instanceof DOMException && err.name === "AbortError");
  }

  /**
   * P2-06: Resilient signaling delivery with exponential backoff on 429/5xx/network errors,
   * SDP deduplication per (peer, generation, type), and immediate abort on stale generation.
   */
  private async sendSignalWithRetry(
    toPeerId: string,
    type: "offer" | "answer" | "ice" | "renegotiate" | "bye",
    payload: Record<string, unknown> | object
  ): Promise<void> {
    if (!this.running) return;
    this.wakeFastSignaling();

    const genRaw = Number((payload as Record<string, unknown>).generation ?? 0);
    const gen = Number.isFinite(genRaw) ? Math.max(0, Math.floor(genRaw)) : 0;

    // Track latest SDP send sequence per (peer, generation, type) to avoid duplicate stale retries
    const isSdp = type === "offer" || type === "answer" || type === "renegotiate";
    const dedupeKey = `${toPeerId}:${gen}:${type}`;
    let mySeq = 0;
    if (isSdp) {
      mySeq = (this.sdpSendSeqByKey.get(dedupeKey) ?? 0) + 1;
      this.sdpSendSeqByKey.set(dedupeKey, mySeq);
    }

    const maxRetries = isSdp ? 4 : 3;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (!this.running) return;
      const link = this.peerLinks.get(toPeerId);
      if (!link || link.currentGeneration !== gen) return;
      if (isSdp && this.sdpSendSeqByKey.get(dedupeKey) !== mySeq) return;

      try {
        await this.signaling.sendSignal({
          roomId: this.roomId,
          fromPeerId: this.localPeerId,
          token: this.token,
          toPeerId,
          type,
          payload: payload as Record<string, unknown>,
        });

        this.sendDcMessageTo(toPeerId, {
          type: "signal_wake",
          peer_id: this.localPeerId,
          generation: gen,
        });
        return;
      } catch (err) {
        const terminal = classifyTerminalSignalingError(err);
        if (terminal) {
          this.terminateSession(terminal.reason, terminal.message);
          return;
        }

        lastError = err;
        if (!this.isRetryableSignalingError(err) || attempt >= maxRetries) {
          break;
        }

        const backoff = this.signalRetryBaseMs * 2 ** attempt;
        const jitter = Math.floor(Math.random() * Math.max(10, Math.floor(this.signalRetryBaseMs / 2)));
        await new Promise<void>((resolve) => setTimeout(resolve, backoff + jitter));
      }
    }

    if (lastError) {
      throw lastError;
    }
  }

  private syncRoomLock(locked: boolean): void {
    if (this.locked !== locked) {
      this.locked = locked;
      this.events.onRoomLockedChanged?.(locked);
    }
  }
}
