import { loadCoreRuntime, type CoreRuntime, type RoomSessionCore } from "./coreAdapter";
import {
  computeTurnRefreshDelayMs,
  computeTurnRefreshLeadSec,
  computeTurnRetryBackoffMs,
  filterIceServersForPolicy,
} from "./iceConfig";
import { MeetingControlController } from "./meetingControlController";
import { PeerLink } from "./peerLink";
import {
  SignalingClient,
  SignalingHttpError,
  SignalingTimeoutError,
} from "./signalingClient";
import type {
  DataChannelMessage,
  IceTransportPolicyMode,
  IncomingSignal,
  JoinRoomResponse,
  LocalMediaFlags,
  MeetingControlSnapshot,
  MovedToWaitingRoomHandoff,
  NetworkPolicyPublic,
  PeerRole,
  PeerSnapshot,
  PeerState,
  PeerTelemetry,
  PollCadence,
  RoomControlResponse,
  SessionTerminationReason,
  StreamKind,
  WaitingRoomRequest,
} from "./types";

const SIGNALING_GRACE_MS = 6000;
const MAX_BUFFERED_SIGNALS_PER_PEER = 64;
const MAX_BUFFERED_SIGNAL_AGE_SEC = 90;

function isCriticalSdpSignal(sig: IncomingSignal): boolean {
  return (
    sig.type === "offer" ||
    sig.type === "renegotiate" ||
    sig.type === "answer" ||
    sig.type === "bye"
  );
}

function extractSignalGeneration(sig: IncomingSignal): number {
  const raw = (sig.payload as Record<string, unknown> | undefined)?.generation;
  return typeof raw === "number" && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

interface RecoveryAckBarrier {
  minSignalId: number;
  maxDeferredSignalId: number;
  requiredGeneration: number;
  unrecoverable: boolean;
}

export interface MeetClientEvents {
  onPeersChanged?: (peers: PeerState[]) => void;
  onCadenceChanged?: (cadence: PollCadence) => void;
  onRemoteStream?: (peerId: string, stream: MediaStream) => void;
  onRemoteTrackEnded?: (peerId: string, track: MediaStreamTrack) => void;
  onStreamMeta?: (msg: Extract<DataChannelMessage, { type: "stream_meta" }>) => void;
  onChatMessage?: (msg: Extract<DataChannelMessage, { type: "chat" }>) => void;
  onReaction?: (msg: Extract<DataChannelMessage, { type: "reaction" }>) => void;
  onCollabPayload?: (fromPeerId: string, payload: string) => void;
  onPeerDataChannelConnected?: (peerId: string) => void;
  onPeerDisconnected?: (peerId: string) => void;
  onTransferMessage?: (peerId: string, data: string | ArrayBuffer) => void;
  onTransferPeerDisconnected?: (peerId: string, reason: string) => void;
  onPeerTelemetry?: (telemetry: PeerTelemetry) => void;
  onPeerRecovery?: (peerId: string, generation: number, reason: string) => void;
  onPeerUnrecoverable?: (peerId: string, reason: string) => void;
  onRoomLockedChanged?: (locked: boolean) => void;
  onMeetingControlChanged?: (snapshot: MeetingControlSnapshot) => void;
  onForceMuteAudio?: () => void;
  onUnmuteRequestedByHost?: () => void;
  onCameraRestricted?: () => void;
  onCameraEnableRequestedByHost?: () => void;
  onScreenShareRestricted?: () => void;
  onWaitingRequestArrived?: (req: WaitingRoomRequest) => void;
  onHostRecoveryTokenReceived?: (token: string) => void;
  onAuthLeaseChanged?: (suspended: boolean) => void;
  onMovedToWaitingRoom?: (handoff: MovedToWaitingRoomHandoff) => void;
  onSessionTerminated?: (reason: SessionTerminationReason, message: string) => void;
  onError?: (err: Error) => void;
}

export interface MeetClientOptions {
  apiBaseUrl: string;
  events?: MeetClientEvents;
  coreRuntime?: CoreRuntime;
  signalingClient?: SignalingClient;
  pcFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  signalRetryBaseMs?: number;
  signalRequestTimeoutMs?: number;
  trackReplaceTimeoutMs?: number;
  privacyHaltTimeoutMs?: number;
  /** P1-01 (v0.6.4): Max ms without authenticated server response before failing closed & closing P2P links */
  authLeaseTimeoutMs?: number;
  turnRetryRandom?: () => number;
}

/**
 * P1-01: Classifies ONLY explicit own-session termination API error codes.
 * Generic HTTP 404 or `TARGET_NOT_FOUND` (another peer leaving) NEVER terminates own session!
 */
function classifyTerminalSignalingError(
  err: unknown
): {
  reason: SessionTerminationReason;
  message: string;
  waitingHandoff?: MovedToWaitingRoomHandoff;
} | null {
  if (!(err instanceof SignalingHttpError)) {
    return null;
  }
  switch (err.errorCode) {
    case "PEER_NOT_FOUND":
      return { reason: "kicked", message: err.message };
    case "MEETING_ENDED":
      return { reason: "meeting_ended", message: err.message };
    case "CLIENT_UPGRADE_REQUIRED":
      return { reason: "client_upgrade_required", message: err.message };
    case "MOVED_TO_WAITING_ROOM": {
      const p = err.payload;
      const handoff =
        p &&
        typeof p.room_id === "string" &&
        typeof p.request_id === "string" &&
        typeof p.waiting_token === "string"
          ? {
              room_id: p.room_id,
              title: typeof p.title === "string" ? p.title : "",
              request_id: p.request_id,
              waiting_token: p.waiting_token,
            }
          : undefined;
      return {
        reason: "moved_to_waiting_room",
        message: err.message,
        waitingHandoff: handoff,
      };
    }
    case "ROOM_NOT_FOUND":
      return { reason: "room_closed", message: err.message };
    case "UNAUTHORIZED":
      return { reason: "unauthorized", message: err.message };
    case "NETWORK_POLICY_CORRUPT":
    case "NETWORK_POLICY_IO_ERROR":
    case "POLICY_CHANGED":
      return { reason: "policy_changed", message: err.message };
    default:
      return null;
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MeetClient {
  private readonly signaling: SignalingClient;
  private readonly events: MeetClientEvents;
  private readonly pcFactory?: (config: RTCConfiguration) => RTCPeerConnection;
  private readonly signalRetryBaseMs: number;
  private readonly signalRequestTimeoutMs: number;
  private readonly trackReplaceTimeoutMs: number;
  private readonly privacyHaltTimeoutMs: number;
  private readonly configuredAuthLeaseTimeoutMs?: number;
  private readonly turnRetryRandom: () => number;

  private coreRuntime: CoreRuntime | null;
  private sessionCore: RoomSessionCore | null = null;
  private peerLinks = new Map<string, PeerLink>();
  private peerAbortControllers = new Map<string, AbortController>();
  private localStreams = new Map<string, MediaStream>();
  private trackReplaceGenByTag = new Map<string, number>();
  private peerTrackReplaceChain = new Map<string, Promise<void>>();
  private cameraEffectsRequired = false;
  private cameraPolicyAllowed = true;
  private rawCameraVideoTrackIds = new Set<string>();
  private readonly meetingControl: MeetingControlController;
  private authLeaseTimeoutMs = 25_000;
  private lastAuthorizedAtMs = 0;
  private authLeaseSuspended = false;
  private authLeaseWatchdogTimer: ReturnType<typeof setInterval> | null = null;
  private remoteStreamsByPeer = new Map<
    string,
    Map<string, { stream: MediaStream; generation: number }>
  >();
  private remoteStreamMetaByPeer = new Map<
    string,
    Map<string, { kind: StreamKind; generation: number; active: boolean; updatedAtMs: number }>
  >();
  private allowedProcessedVideoTrackIds = new Set<string>();
  private rawTransmitClonesByCaptureId = new Map<string, MediaStreamTrack>();
  private activeRawTransmitClones = new Set<MediaStreamTrack>();
  private captureCleanupByRawClone = new Map<MediaStreamTrack, () => void>();
  private sdpSendSeqByKey = new Map<string, number>();
  private outboundSignalSeq = 0;

  private roomId = "";
  private localPeerId = "";
  private localRole: PeerRole = "participant";
  private token = "";
  private iceServers: RTCIceServer[] = [];
  private iceTransportPolicy: IceTransportPolicyMode = "all";
  private networkPolicy: NetworkPolicyPublic | null = null;
  private sessionEpoch = 0;
  private policyRevision = "";
  private turnExpiresAtSec: number | null = null;
  private turnTtlSec = 600;
  private turnRefreshFailures = 0;
  private nextTurnRefreshAllowedAtMs = 0;
  private serverClockOffsetMs = 0;
  private turnRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshIceInFlight: Promise<boolean> | null = null;
  private refreshIceSeq = 0;
  private activeRemotePeerIds = new Set<string>();
  private peersAwaitingLink = new Set<string>();
  private pendingPeerCreations = new Set<string>();
  private bufferedSignalsByPeer = new Map<string, IncomingSignal[]>();
  private flushingPeers = new Set<string>();
  private flushingSignalIds = new Set<number>();
  private recoveryAckBarrierByPeer = new Map<string, RecoveryAckBarrier>();
  private highestHandledSignalId = 0;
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
  private sessionAbort: AbortController | null = null;
  private running = false;

  constructor(options: MeetClientOptions) {
    this.signaling =
      options.signalingClient ??
      new SignalingClient({ apiBaseUrl: options.apiBaseUrl });
    this.events = options.events ?? {};
    this.coreRuntime = options.coreRuntime ?? null;
    this.pcFactory = options.pcFactory;
    this.signalRetryBaseMs = Math.max(5, options.signalRetryBaseMs ?? 300);
    this.signalRequestTimeoutMs = Math.max(250, options.signalRequestTimeoutMs ?? 8000);
    this.trackReplaceTimeoutMs = Math.max(10, options.trackReplaceTimeoutMs ?? 4_000);
    this.privacyHaltTimeoutMs = Math.max(10, options.privacyHaltTimeoutMs ?? 1_500);
    this.configuredAuthLeaseTimeoutMs =
      typeof options.authLeaseTimeoutMs === "number"
        ? Math.max(40, options.authLeaseTimeoutMs)
        : undefined;
    this.turnRetryRandom = options.turnRetryRandom ?? Math.random;
    this.meetingControl = new MeetingControlController({
      onSnapshotChanged: (snap) => {
        this.localRole = snap.self_role;
        this.syncRoomLock(snap.policy.room_locked);
        this.setCameraPolicyAllowed(snap.self_permissions.can_camera);
        this.enforceReceiverMediaPolicies();
        this.events.onMeetingControlChanged?.(snap);
      },
      onHostRecoveryTokenReceived: (token) => this.events.onHostRecoveryTokenReceived?.(token),
      onForceMuteAudio: () => this.events.onForceMuteAudio?.(),
      onUnmuteRequestedByHost: () => this.events.onUnmuteRequestedByHost?.(),
      onCameraRestricted: () => {
        this.setCameraPolicyAllowed(false);
        this.events.onCameraRestricted?.();
      },
      onCameraEnableRequestedByHost: () => this.events.onCameraEnableRequestedByHost?.(),
      onScreenShareRestricted: () => this.events.onScreenShareRestricted?.(),
      onWaitingRequestArrived: (req) => this.events.onWaitingRequestArrived?.(req),
    });
  }

  public get currentMeetingControl(): MeetingControlSnapshot {
    return this.meetingControl.currentSnapshot;
  }

  public get currentRole(): PeerRole {
    return this.localRole;
  }

  public get canSendChat(): boolean {
    return !this.authLeaseSuspended && this.meetingControl.canSendChat;
  }

  public get canRecord(): boolean {
    return !this.authLeaseSuspended && this.meetingControl.canRecord;
  }

  public get canAnnotate(): boolean {
    return !this.authLeaseSuspended && this.meetingControl.canAnnotate;
  }

  public isPeerAllowedToAnnotate(peerId: string, activePresenterPeerId?: string | null): boolean {
    if (this.authLeaseSuspended) return false;
    return this.meetingControl.isPeerAllowedToAnnotate(peerId, activePresenterPeerId);
  }

  public wasPeerEverBoardManager(peerId: string): boolean {
    return this.meetingControl.wasPeerEverBoardManager(peerId);
  }

  public isPeerAllowedToClearBoard(peerId: string, activePresenterPeerId?: string | null): boolean {
    if (this.authLeaseSuspended) return false;
    return this.meetingControl.isPeerAllowedToClearBoard(peerId, activePresenterPeerId);
  }

  public sendCollabPayload(payload: string, targetPeerId?: string): boolean {
    if (!this.running || this.authLeaseSuspended || !this.coreRuntime) return false;
    const msg: DataChannelMessage = {
      type: "collab_op",
      peer_id: this.localPeerId,
      payload,
    };
    if (targetPeerId) {
      return this.sendDcMessageTo(targetPeerId, msg);
    }
    return this.broadcastDcMessage(msg);
  }

  public async sampleRemoteAudioLevels(
    excludedTrackIdsByPeer?: Record<string, Set<string>>
  ): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    if (!this.running || this.authLeaseSuspended) return out;
    const entries = Array.from(this.peerLinks.entries());
    await Promise.all(
      entries.map(async ([peerId, link]) => {
        out[peerId] = await link.sampleInboundAudioLevel(excludedTrackIdsByPeer?.[peerId]);
      })
    );
    return out;
  }

  public async setRecordingStatus(isRecording: boolean): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("set_recording_status", undefined, {
      is_recording: isRecording,
    });
  }

  public async registerCollabKey(publicKeyHex: string): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("register_collab_key", undefined, {
      public_key: publicKeyHex,
    });
  }

  public async registerScreenShare(targetId: string): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("register_screen_share", undefined, {
      target_id: targetId,
    });
  }

  public async endScreenShare(targetId: string): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("end_screen_share", undefined, {
      target_id: targetId,
    });
  }

  public async authorizeCollabOp(params: {
    targetId: string;
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    boardEpoch: number;
    detail: string;
  }): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("authorize_collab_op", undefined, {
      target_id: params.targetId,
      action: params.action,
      board_epoch: params.boardEpoch,
      detail: params.detail,
    });
  }

  public async fetchCollabReceipts(params: {
    afterSeq?: number;
    limit?: number;
    receiptIds?: string[];
    targetId?: string;
  }): Promise<RoomControlResponse | null> {
    return this.executeMeetingControl("get_collab_receipts", undefined, {
      ...(params.afterSeq !== undefined ? { after_seq: params.afterSeq } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
      ...(params.receiptIds && params.receiptIds.length > 0 ? { receipt_ids: params.receiptIds } : {}),
      ...(params.targetId ? { target_id: params.targetId } : {}),
    });
  }

  public get isAuthLeaseSuspended(): boolean {
    return this.authLeaseSuspended;
  }

  public getMeetingControlPeerSnapshots(): PeerSnapshot[] {
    return this.meetingControl.getAllPeerSnapshots();
  }

  public get peerId(): string {
    return this.localPeerId;
  }

  public get currentIceTransportPolicy(): IceTransportPolicyMode {
    return this.iceTransportPolicy;
  }

  public get currentNetworkPolicy(): NetworkPolicyPublic | null {
    return this.networkPolicy;
  }

  public get currentPolicyRevision(): string {
    return this.policyRevision;
  }

  public get currentTurnExpiresAtSec(): number | null {
    return this.turnExpiresAtSec;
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

  public get isCoreWasm(): boolean {
    return this.coreRuntime?.isWasm ?? false;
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
    cameraEffectsRequired?: boolean;
    rawCameraStream?: MediaStream | null;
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

    return this.joinWithSession(joined, {
      initialStreams: params.initialStreams,
      initialMediaFlags: params.initialMediaFlags,
      cameraEffectsRequired: params.cameraEffectsRequired,
      rawCameraStream: params.rawCameraStream,
    });
  }

  public async joinWithSession(
    joined: JoinRoomResponse,
    params: {
      initialStreams?: Record<string, MediaStream | null | undefined>;
      initialMediaFlags?: Partial<LocalMediaFlags>;
      cameraEffectsRequired?: boolean;
      rawCameraStream?: MediaStream | null;
    } = {}
  ): Promise<JoinRoomResponse> {
    if (this.running) {
      await this.leave();
    }
    const core = this.coreRuntime ?? (await loadCoreRuntime());
    this.coreRuntime = core;

    this.roomId = joined.room_id;
    this.localPeerId = joined.peer_id;
    this.localRole = joined.role;
    this.token = joined.token;
    this.iceTransportPolicy = joined.ice_transport_policy === "relay" ? "relay" : "all";
    this.networkPolicy = joined.network_policy ?? null;
    this.sessionEpoch += 1;
    this.policyRevision = joined.policy_revision ?? joined.network_policy?.policy_revision ?? "";
    this.turnExpiresAtSec = typeof joined.turn_expires_at === "number" ? joined.turn_expires_at : null;
    const inferredTtl =
      typeof joined.network_policy?.turn_ttl_sec === "number"
        ? joined.network_policy.turn_ttl_sec
        : this.turnExpiresAtSec !== null && typeof joined.server_time === "number"
          ? Math.max(10, this.turnExpiresAtSec - joined.server_time)
          : 600;
    this.turnTtlSec = inferredTtl;
    this.turnRefreshFailures = 0;
    this.nextTurnRefreshAllowedAtMs = 0;
    this.highestHandledSignalId = 0;
    this.activeRemotePeerIds.clear();
    this.peersAwaitingLink.clear();
    this.pendingPeerCreations.clear();
    this.bufferedSignalsByPeer.clear();
    this.flushingPeers.clear();
    this.flushingSignalIds.clear();
    this.recoveryAckBarrierByPeer.clear();
    this.serverClockOffsetMs =
      typeof joined.server_time === "number" ? joined.server_time * 1000 - Date.now() : 0;
    this.iceServers = filterIceServersForPolicy(joined.ice_servers, this.iceTransportPolicy);
    if (this.iceTransportPolicy === "relay" && this.iceServers.length === 0) {
      throw new Error(
        "Closed Intranet forced TURN relay is enabled, but no valid TURN server was provided by the server."
      );
    }
    this.pollIntervalMs = Math.max(200, joined.poll_interval_ms || 400);
    this.heartbeatIntervalMs = Math.max(2000, joined.heartbeat_interval_ms || 5000);
    this.locked = joined.locked;
    this.afterId = 0;
    this.pendingAckId = 0;
    this.lastAckedId = 0;
    this.outboundSignalSeq = 0;
    this.signalingGraceUntil = Date.now() + SIGNALING_GRACE_MS;

    if (params.initialMediaFlags) {
      this.localMediaFlags = { ...this.localMediaFlags, ...params.initialMediaFlags };
    }

    this.localStreams.clear();
    this.trackReplaceGenByTag.clear();
    this.peerTrackReplaceChain.clear();
    this.rawCameraVideoTrackIds.clear();
    this.allowedProcessedVideoTrackIds.clear();
    this.cameraEffectsRequired = Boolean(params.cameraEffectsRequired);
    this.cameraPolicyAllowed = true;
    this.remoteStreamsByPeer.clear();
    this.remoteStreamMetaByPeer.clear();
    const serverLeaseMs =
      typeof joined.auth_lease_ttl_sec === "number" && joined.auth_lease_ttl_sec > 0
        ? joined.auth_lease_ttl_sec * 1000
        : typeof joined.meeting_control?.auth_lease_ttl_sec === "number" &&
            joined.meeting_control.auth_lease_ttl_sec > 0
          ? joined.meeting_control.auth_lease_ttl_sec * 1000
          : 25_000;
    this.authLeaseTimeoutMs = this.configuredAuthLeaseTimeoutMs ?? serverLeaseMs;
    this.lastAuthorizedAtMs = Date.now();
    this.authLeaseSuspended = false;
    this.startAuthLeaseWatchdog();
    this.meetingControl.reset(joined.role);
    if (joined.meeting_control) {
      this.meetingControl.applyServerSnapshot(joined.meeting_control, joined.peers);
      this.cameraPolicyAllowed = joined.meeting_control.self_permissions.can_camera;
    } else {
      this.meetingControl.applyServerSnapshot(undefined, joined.peers);
    }
    if (params.rawCameraStream) {
      this.registerRawCameraStream(params.rawCameraStream);
    }
    if (
      this.cameraEffectsRequired &&
      params.initialStreams?.camera &&
      params.initialStreams.camera !== params.rawCameraStream
    ) {
      this.registerProcessedCameraStream(params.initialStreams.camera);
    }
    if (params.initialStreams) {
      for (const [tag, stream] of Object.entries(params.initialStreams)) {
        if (stream) {
          const safe = this.prepareOutboundStreamForTag(tag, stream);
          if (safe) {
            this.localStreams.set(tag, safe);
          }
        }
      }
    }

    this.sessionCore = core.createRoomSession(this.roomId, this.localPeerId);
    this.sessionAbort = new AbortController();
    this.running = true;

    this.reconcileRoomPeers(joined.peers);
    this.scheduleTurnRefresh();
    this.scheduleNextTick(0);

    return joined;
  }

  public registerRawCameraStream(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getVideoTracks()) {
      if (tr.id) {
        this.rawCameraVideoTrackIds.add(tr.id);
        this.allowedProcessedVideoTrackIds.delete(tr.id);
      }
    }
  }

  public registerProcessedCameraStream(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getVideoTracks()) {
      if (tr.id && !this.rawCameraVideoTrackIds.has(tr.id)) {
        this.allowedProcessedVideoTrackIds.add(tr.id);
      }
    }
  }

  /**
   * P1-01 (v0.5.14): Synchronously kills all dedicated raw camera transmit clones
   * (`enabled = false` + `stop()`) while leaving the original hardware capture track
   * untouched for VideoEffectsEngine. Even if `replaceTrack(null)` hangs or a stale
   * `replaceTrack(rawClone)` finishes late, zero new raw frames can ever be encoded!
   */
  public get activeRawTransmitCloneCount(): number {
    return this.activeRawTransmitClones.size;
  }

  public get cachedRawTransmitCloneCount(): number {
    return this.rawTransmitClonesByCaptureId.size;
  }

  private disposeSingleRawTransmitClone(clone: MediaStreamTrack): void {
    const cleanup = this.captureCleanupByRawClone.get(clone);
    if (cleanup) {
      this.captureCleanupByRawClone.delete(clone);
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    try {
      clone.enabled = false;
    } catch {
      // ignore
    }
    try {
      if (typeof clone.stop === "function") {
        clone.stop();
      }
    } catch {
      // ignore
    }
    this.activeRawTransmitClones.delete(clone);
    for (const [capId, mapped] of Array.from(this.rawTransmitClonesByCaptureId.entries())) {
      if (mapped === clone) {
        this.rawTransmitClonesByCaptureId.delete(capId);
      }
    }
  }

  private pruneRawTransmitClonesExcept(keepClones: ReadonlySet<MediaStreamTrack>): void {
    for (const clone of Array.from(this.activeRawTransmitClones)) {
      if (!keepClones.has(clone)) {
        this.disposeSingleRawTransmitClone(clone);
      }
    }
    for (const [capId, mapped] of Array.from(this.rawTransmitClonesByCaptureId.entries())) {
      if (!keepClones.has(mapped) || mapped.readyState !== "live") {
        this.rawTransmitClonesByCaptureId.delete(capId);
      }
    }
  }

  /**
   * P2-01 (v0.5.16): Releases any transmit clones associated with a discarded/cancelled/rolled-back
   * camera capture stream without affecting the currently active camera stream.
   */
  public releaseRawCameraStream(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getVideoTracks()) {
      if (this.activeRawTransmitClones.has(tr)) {
        this.disposeSingleRawTransmitClone(tr);
      }
      if (tr.id) {
        const mapped = this.rawTransmitClonesByCaptureId.get(tr.id);
        if (mapped) {
          this.disposeSingleRawTransmitClone(mapped);
        }
      }
    }
  }

  private killAllRawTransmitClonesSynchronously(): void {
    for (const clone of Array.from(this.activeRawTransmitClones)) {
      this.disposeSingleRawTransmitClone(clone);
    }
    this.activeRawTransmitClones.clear();
    this.rawTransmitClonesByCaptureId.clear();
    this.captureCleanupByRawClone.clear();
  }

  public syncRawCameraTransmitMute(muted: boolean): void {
    if (this.cameraEffectsRequired) {
      this.killAllRawTransmitClonesSynchronously();
      return;
    }
    for (const clone of Array.from(this.activeRawTransmitClones)) {
      if (clone.readyState === "live") {
        try {
          clone.enabled = !muted;
        } catch {
          // ignore
        }
      } else {
        this.disposeSingleRawTransmitClone(clone);
      }
    }
  }

  /**
   * P1-01 & P2-01 (v0.5.16): Wraps raw camera streams with a dedicated transmit-only clone track
   * AND immediately prunes all superseded transmit clones so switching cameras never accumulates
   * live clones or cache entries.
   */
  private prepareOutboundStreamForTag(
    tag: StreamKind | string,
    stream: MediaStream
  ): MediaStream | null {
    const sanitized = this.sanitizeOutboundStreamForTag(tag, stream);
    if (!sanitized) return null;
    if (tag !== "camera") {
      return sanitized;
    }
    if (this.cameraEffectsRequired) {
      this.killAllRawTransmitClonesSynchronously();
      return sanitized;
    }

    const videoTracks = sanitized.getVideoTracks();
    if (videoTracks.length === 0) {
      this.killAllRawTransmitClonesSynchronously();
      return sanitized;
    }
    if (typeof MediaStream === "undefined") {
      return sanitized;
    }

    let clonedAny = false;
    const keptClones = new Set<MediaStreamTrack>();
    const outVideoTracks: MediaStreamTrack[] = [];

    for (const tr of videoTracks) {
      if (
        !this.isStrictlyCertifiedProcessedVideoTrack(tr) &&
        typeof tr.clone === "function" &&
        !this.activeRawTransmitClones.has(tr)
      ) {
        let clone = tr.id ? this.rawTransmitClonesByCaptureId.get(tr.id) : undefined;
        if (clone && clone.readyState !== "live") {
          this.disposeSingleRawTransmitClone(clone);
          clone = undefined;
        }
        if (!clone) {
          clone = tr.clone();
          clone.enabled = tr.enabled && !this.localMediaFlags.videoMuted;
          if (tr.id) {
            this.rawTransmitClonesByCaptureId.set(tr.id, clone);
          }
          if (clone.id) {
            this.rawCameraVideoTrackIds.add(clone.id);
            this.allowedProcessedVideoTrackIds.delete(clone.id);
          }
          this.activeRawTransmitClones.add(clone);

          // Automatically dispose the transmit clone if its capture source ends!
          if (typeof tr.addEventListener === "function") {
            const boundClone = clone;
            const onSourceEnded = () => {
              this.disposeSingleRawTransmitClone(boundClone);
            };
            tr.addEventListener("ended", onSourceEnded, { once: true });
            this.captureCleanupByRawClone.set(boundClone, () => {
              if (typeof tr.removeEventListener === "function") {
                tr.removeEventListener("ended", onSourceEnded);
              }
            });
          }
        } else {
          clone.enabled = tr.enabled && !this.localMediaFlags.videoMuted;
        }
        keptClones.add(clone);
        outVideoTracks.push(clone);
        clonedAny = true;
      } else {
        if (this.activeRawTransmitClones.has(tr)) {
          keptClones.add(tr);
        }
        outVideoTracks.push(tr);
      }
    }

    // P2-01 (v0.5.16): Stop & purge all older raw transmit clones no longer in the outbound stream!
    this.pruneRawTransmitClonesExcept(keptClones);

    if (!clonedAny) {
      return sanitized;
    }
    return new MediaStream([...sanitized.getAudioTracks(), ...outVideoTracks]);
  }

  public setCameraEffectsRequired(required: boolean): void {
    this.cameraEffectsRequired = required;
    if (required) {
      this.killAllRawTransmitClonesSynchronously();
      this.trackReplaceGenByTag.set("camera", (this.trackReplaceGenByTag.get("camera") ?? 0) + 1);
      const existingCam = this.localStreams.get("camera");
      if (existingCam) {
        const sanitized = this.sanitizeOutboundStreamForTag("camera", existingCam);
        if (sanitized) this.localStreams.set("camera", sanitized);
        else this.localStreams.delete("camera");
      }
      void this.haltRawCameraVideoImmediately();
    }
  }

  public haltRawCameraVideoImmediately(): Promise<void> {
    this.killAllRawTransmitClonesSynchronously();
    this.trackReplaceGenByTag.set("camera", (this.trackReplaceGenByTag.get("camera") ?? 0) + 1);
    const existingCam = this.localStreams.get("camera");
    if (existingCam) {
      const sanitized = this.sanitizeOutboundStreamForTag("camera", existingCam, true);
      if (sanitized) this.localStreams.set("camera", sanitized);
      else this.localStreams.delete("camera");
    }

    const links = Array.from(this.peerLinks.values());
    if (links.length === 0) {
      return Promise.resolve();
    }
    const allowCheck = (tr: MediaStreamTrack | null) =>
      this.isStrictlyCertifiedProcessedVideoTrack(tr);
    return Promise.allSettled(
      links.map((link) =>
        link.haltVideoSendersForTag("camera", allowCheck, this.privacyHaltTimeoutMs)
      )
    ).then(() => undefined);
  }

  public get isCameraEffectsRequired(): boolean {
    return this.cameraEffectsRequired;
  }

  private isRawCameraVideoTrack(track: MediaStreamTrack | null): boolean {
    return Boolean(track && track.id && this.rawCameraVideoTrackIds.has(track.id));
  }

  private isStrictlyCertifiedProcessedVideoTrack(track: MediaStreamTrack | null): boolean {
    if (!track) return true;
    if (this.isRawCameraVideoTrack(track)) return false;
    return Boolean(track.id && this.allowedProcessedVideoTrackIds.has(track.id));
  }

  public setCameraPolicyAllowed(allowed: boolean): void {
    const prev = this.cameraPolicyAllowed;
    this.cameraPolicyAllowed = allowed;
    if (!allowed) {
      this.killAllRawTransmitClonesSynchronously();
      this.trackReplaceGenByTag.set("camera", (this.trackReplaceGenByTag.get("camera") ?? 0) + 1);
      const existingCam = this.localStreams.get("camera");
      if (existingCam) {
        const sanitized = this.sanitizeOutboundStreamForTag("camera", existingCam);
        if (sanitized) this.localStreams.set("camera", sanitized);
        else this.localStreams.delete("camera");
      }
      if (prev) {
        const links = Array.from(this.peerLinks.values());
        for (const link of links) {
          void link.haltVideoSendersForTag("camera", () => false, this.privacyHaltTimeoutMs);
        }
      }
    }
  }

  private isCameraVideoTrackAllowed(track: MediaStreamTrack | null): boolean {
    if (!this.cameraPolicyAllowed) return track === null;
    if (!this.cameraEffectsRequired) return true;
    return this.isStrictlyCertifiedProcessedVideoTrack(track);
  }

  private sanitizeOutboundStreamForTag(
    tag: StreamKind | string,
    stream: MediaStream,
    forceStrictCameraAllowlist = false
  ): MediaStream | null {
    if (tag !== "camera") return stream;
    const blockAllCameraVideo = !this.cameraPolicyAllowed;
    const enforceStrict = forceStrictCameraAllowlist || this.cameraEffectsRequired;
    if (!blockAllCameraVideo && !enforceStrict) return stream;
    const videoTracks = stream.getVideoTracks();
    const hasUnauthorizedVideo = blockAllCameraVideo
      ? videoTracks.length > 0
      : videoTracks.some((tr) => !this.isStrictlyCertifiedProcessedVideoTrack(tr));
    if (!hasUnauthorizedVideo) return stream;
    const safeAudio = stream.getAudioTracks();
    if (typeof MediaStream !== "undefined") return new MediaStream(safeAudio);
    return {
      id: `${stream.id}_privacy_audio_only`,
      getTracks: () => [...safeAudio],
      getAudioTracks: () => [...safeAudio],
      getVideoTracks: () => [],
    } as unknown as MediaStream;
  }

  private getSanitizedLocalStreamsMap(): Map<string, MediaStream> {
    if (!this.cameraEffectsRequired && this.cameraPolicyAllowed) return this.localStreams;
    const out = new Map<string, MediaStream>();
    for (const [tag, stream] of this.localStreams.entries()) {
      const safe = this.sanitizeOutboundStreamForTag(tag, stream);
      if (safe) out.set(tag, safe);
    }
    return out;
  }

  public attachLocalStream(tag: StreamKind | string, stream: MediaStream): void {
    const safe = this.prepareOutboundStreamForTag(tag, stream);
    if (!safe) return;
    this.localStreams.set(tag, safe);
    this.wakeFastSignaling();
    for (const link of this.peerLinks.values()) {
      link.attachStream(tag, safe);
    }
    if (tag === "camera" || tag === "screen") {
      this.broadcastDcMessage({
        type: "stream_meta",
        peer_id: this.localPeerId,
        stream_id: safe.id,
        kind: tag,
        active: true,
      });
    }
    if (tag === "screen") {
      this.updateLocalMediaState({ screenSharing: true });
    }
  }

  public detachLocalStream(tag: StreamKind | string): void {
    if (tag === "camera") {
      this.killAllRawTransmitClonesSynchronously();
    }
    const existing = this.localStreams.get(tag);
    this.localStreams.delete(tag);
    this.wakeFastSignaling();
    for (const link of this.peerLinks.values()) {
      try {
        link.detachStream(tag);
      } catch {
        // continue detaching remaining peers
      }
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

  /**
   * P2-04 (v0.2.16): Replaces or clears BOTH audio and video senders across all peers.
   * - If newStream lacks a kind that was previously sent, explicitly clears that sender via replaceTrack(null).
   * - If a peer lacks a sender for a newly added kind OR replaceTrack fails, re-attaches cleanly with renegotiation.
   */
  public replaceLocalStreamTracks(
    tag: StreamKind | string,
    newStream: MediaStream
  ): Promise<void> {
    const myEpoch = this.sessionEpoch;
    const myGen = (this.trackReplaceGenByTag.get(tag) ?? 0) + 1;
    this.trackReplaceGenByTag.set(tag, myGen);

    const initialSafe = this.prepareOutboundStreamForTag(tag, newStream);
    if (initialSafe) this.localStreams.set(tag, initialSafe);

    const isStillLatest = (): boolean =>
      this.running &&
      this.sessionEpoch === myEpoch &&
      this.trackReplaceGenByTag.get(tag) === myGen;

    const allowVideoCheck =
      tag === "camera"
        ? (tr: MediaStreamTrack | null) => this.isCameraVideoTrackAllowed(tr)
        : undefined;

    const peerTasks: Array<Promise<void>> = [];

    for (const [peerId, link] of Array.from(this.peerLinks.entries())) {
      const queueKey = `${peerId}:${tag}`;
      const prevPeerChain = this.peerTrackReplaceChain.get(queueKey) ?? Promise.resolve();

      const peerTask = prevPeerChain
        .catch(() => {})
        .then(async () => {
          if (!isStillLatest()) return;
          if (this.peerLinks.get(peerId) !== link) return;

          const safeStream = this.prepareOutboundStreamForTag(tag, newStream);
          if (!safeStream) return;
          this.localStreams.set(tag, safeStream);

          const audioTrack = safeStream.getAudioTracks()[0] ?? null;
          const candidateVideoTrack = safeStream.getVideoTracks()[0] ?? null;
          const finalVideoTrack =
            tag === "camera" && !this.isCameraVideoTrackAllowed(candidateVideoTrack)
              ? null
              : candidateVideoTrack;

          // P2-02 (v0.5.16): Snapshot PC ownership BEFORE awaiting replaceTrack so a timeout
          // or error on an old generation NEVER closes or recovers a newly rebuilt PeerConnection!
          const ownerSnapshot = link.captureOwnershipSnapshot();
          let needsReattach = false;
          try {
            if (finalVideoTrack) {
              const ok = await link.replaceTrackForTag(tag, "video", finalVideoTrack, {
                timeoutMs: this.trackReplaceTimeoutMs,
                revertTimeoutMs: this.privacyHaltTimeoutMs,
                isAllowedVideoTrack: allowVideoCheck,
              });
              if (!isStillLatest()) return;
              if (!ok) needsReattach = true;
            } else if (link.hasSenderForTag(tag, "video")) {
              await link.replaceTrackForTag(tag, "video", null, {
                timeoutMs: this.trackReplaceTimeoutMs,
                revertTimeoutMs: this.privacyHaltTimeoutMs,
                isAllowedVideoTrack: allowVideoCheck,
              });
              if (!isStillLatest()) return;
            }

            if (audioTrack) {
              const ok = await link.replaceTrackForTag(tag, "audio", audioTrack, {
                timeoutMs: this.trackReplaceTimeoutMs,
              });
              if (!isStillLatest()) return;
              if (!ok) needsReattach = true;
            } else if (link.hasSenderForTag(tag, "audio")) {
              await link.replaceTrackForTag(tag, "audio", null, {
                timeoutMs: this.trackReplaceTimeoutMs,
              });
              if (!isStillLatest()) return;
            }
          } catch (err) {
            if (err instanceof Error && err.name === "TimeoutError") {
              if (tag === "camera" && this.cameraEffectsRequired) {
                link.forceCloseForPrivacy("track-replace-timeout", ownerSnapshot);
              } else {
                link.triggerRecoveryIfOwner("track-replace-timeout", ownerSnapshot);
              }
              return;
            }
            needsReattach = true;
          }

          if (!isStillLatest()) return;

          if (needsReattach) {
            const reattachStream = this.sanitizeOutboundStreamForTag(tag, safeStream);
            try {
              this.wakeFastSignaling();
              if (reattachStream) link.attachStream(tag, reattachStream);
            } catch {
              if (tag === "camera" && this.cameraEffectsRequired) {
                link.forceCloseForPrivacy("track-reattach-failed", ownerSnapshot);
              } else {
                try {
                  await link.replaceTrackForTag(tag, "video", null, {
                    timeoutMs: this.privacyHaltTimeoutMs,
                  });
                } catch {
                  // ignore
                }
                link.triggerRecoveryIfOwner("track-replace-failed", ownerSnapshot);
              }
            }
          }
        });

      const settledChain = peerTask.then(() => undefined, () => undefined);
      this.peerTrackReplaceChain.set(queueKey, settledChain);
      peerTasks.push(settledChain);
    }

    return Promise.all(peerTasks).then(() => undefined);
  }

  private recordServerAuthorization(
    authLeaseTtlSec?: number,
    requestStartedAtMs?: number
  ): void {
    if (
      !this.configuredAuthLeaseTimeoutMs &&
      typeof authLeaseTtlSec === "number" &&
      authLeaseTtlSec > 0
    ) {
      this.authLeaseTimeoutMs = authLeaseTtlSec * 1000;
    }
    const now = Date.now();
    // Anchor lease freshness to when the request started (capped at now) so heavily delayed responses
    // cannot extend an already-expired authorization window!
    const effectiveAuthAt =
      typeof requestStartedAtMs === "number" && requestStartedAtMs > 0
        ? Math.min(now, requestStartedAtMs)
        : now;
    if (now - effectiveAuthAt >= this.authLeaseTimeoutMs) {
      return;
    }
    this.lastAuthorizedAtMs = Math.max(this.lastAuthorizedAtMs, effectiveAuthAt);
    if (this.authLeaseSuspended) {
      this.authLeaseSuspended = false;
      this.events.onAuthLeaseChanged?.(false);
    }
  }

  private startAuthLeaseWatchdog(): void {
    if (this.authLeaseWatchdogTimer) {
      clearInterval(this.authLeaseWatchdogTimer);
      this.authLeaseWatchdogTimer = null;
    }
    const intervalMs = Math.max(20, Math.min(1000, Math.floor(this.authLeaseTimeoutMs / 4)));
    this.authLeaseWatchdogTimer = setInterval(() => {
      this.checkAuthLeaseExpiration();
    }, intervalMs);
  }

  private checkAuthLeaseExpiration(): void {
    if (!this.running || this.authLeaseSuspended || this.lastAuthorizedAtMs <= 0) {
      return;
    }
    if (Date.now() - this.lastAuthorizedAtMs >= this.authLeaseTimeoutMs) {
      this.suspendP2PForAuthLeaseExpiry();
    }
  }

  private suspendP2PForAuthLeaseExpiry(): void {
    if (this.authLeaseSuspended) return;
    this.authLeaseSuspended = true;
    this.peersAwaitingLink.clear();
    this.pendingPeerCreations.clear();
    this.bufferedSignalsByPeer.clear();
    this.flushingPeers.clear();
    this.flushingSignalIds.clear();
    this.recoveryAckBarrierByPeer.clear();

    for (const peerId of Array.from(this.peerLinks.keys())) {
      this.dropPeerConnection(
        peerId,
        "Control server unreachable; P2P communication paused until authorization is re-verified"
      );
    }
    this.remoteStreamsByPeer.clear();
    this.events.onAuthLeaseChanged?.(true);
  }

  private handleTerminalSignalingError(err: unknown): boolean {
    const terminal = classifyTerminalSignalingError(err);
    if (!terminal) return false;
    this.terminateSession(terminal.reason, terminal.message, terminal.waitingHandoff);
    return true;
  }

  private applyAuthoritativeRoomState(params: {
    locked?: boolean;
    meetingControl?: MeetingControlSnapshot;
    peers?: PeerSnapshot[];
    networkPolicyRevision?: string;
    authLeaseTtlSec?: number;
    expectedSessionEpoch?: number;
    requestStartedAtMs?: number;
  }): { accepted: boolean; addedPeers: string[] } {
    if (!this.running) {
      return { accepted: false, addedPeers: [] };
    }
    if (
      params.expectedSessionEpoch !== undefined &&
      params.expectedSessionEpoch !== this.sessionEpoch
    ) {
      return { accepted: false, addedPeers: [] };
    }
    if (params.peers && !params.peers.some((p) => p.peer_id === this.localPeerId)) {
      return { accepted: false, addedPeers: [] };
    }
    // P2-03 (v0.7.0): Verify Network Policy revision BEFORE renewing authorization lease!
    if (!this.checkPolicyRevisionOrTerminate(params.networkPolicyRevision)) {
      return { accepted: false, addedPeers: [] };
    }
    if (this.authLeaseSuspended && this.policyRevision && !params.networkPolicyRevision) {
      return { accepted: false, addedPeers: [] };
    }

    // P2-01 (v0.6.8): Validate policy revision STRICTLY BEFORE renewing authorization lease!
    const mustValidatePolicy =
      params.meetingControl !== undefined || this.meetingControl.currentRevision > 0;
    if (mustValidatePolicy) {
      const accepted = this.meetingControl.applyServerSnapshot(
        params.meetingControl,
        params.peers
      );
      if (!accepted) {
        return { accepted: false, addedPeers: [] };
      }
    } else if (params.peers) {
      this.meetingControl.applyServerSnapshot(undefined, params.peers);
    }

    // Only AFTER latest valid snapshot is accepted do we renew the authorization lease!
    this.recordServerAuthorization(
      params.authLeaseTtlSec ?? params.meetingControl?.auth_lease_ttl_sec,
      params.requestStartedAtMs
    );

    if (typeof params.locked === "boolean") {
      this.syncRoomLock(params.locked);
    }

    let addedPeers: string[] = [];
    if (params.peers) {
      addedPeers = this.reconcileRoomPeers(params.peers);
      if (!this.authLeaseSuspended) {
        for (const snap of params.peers) {
          if (
            snap.peer_id !== this.localPeerId &&
            !this.peerLinks.has(snap.peer_id) &&
            !this.pendingPeerCreations.has(snap.peer_id)
          ) {
            this.peersAwaitingLink.add(snap.peer_id);
          }
        }
        this.ensureAwaitingPeerLinks();
      }
    }

    this.enforceReceiverMediaPolicies();
    return { accepted: true, addedPeers };
  }

  private applyMeetingControlResponse(
    res: RoomControlResponse,
    expectedSessionEpoch?: number,
    requestStartedAtMs?: number
  ): void {
    const { accepted } = this.applyAuthoritativeRoomState({
      locked: res.locked,
      meetingControl: res.meeting_control,
      peers: res.peers,
      networkPolicyRevision: res.policy_revision,
      authLeaseTtlSec: res.auth_lease_ttl_sec,
      expectedSessionEpoch,
      requestStartedAtMs,
    });
    if (!accepted) return;
    const rev = res.meeting_policy_revision ?? res.meeting_control?.policy.meeting_policy_revision ?? 0;
    if (rev > 0) {
      this.broadcastDcMessage({
        type: "control_sync",
        peer_id: this.localPeerId,
        meeting_policy_revision: rev,
      });
    }
  }

  public async executeMeetingControl(
    command: string,
    targetPeerId?: string,
    extra?: Record<string, unknown>
  ): Promise<RoomControlResponse | null> {
    if (!this.running) return null;
    const myEpoch = this.sessionEpoch;
    const startedAt = Date.now();
    try {
      const res = await this.signaling.roomControl({
        roomId: this.roomId,
        peerId: this.localPeerId,
        token: this.token,
        command,
        targetPeerId,
        extra,
      });
      if (!this.running || this.sessionEpoch !== myEpoch) return res;
      if (command === "kick" || command === "move_to_waiting_room") {
        if (targetPeerId) {
          this.dropPeerConnection(
            targetPeerId,
            command === "move_to_waiting_room" ? "Moved to waiting room" : "Peer removed by host"
          );
        }
        this.wakeFastSignaling();
      }
      this.applyMeetingControlResponse(res, myEpoch, startedAt);
      return res;
    } catch (err) {
      if (this.handleTerminalSignalingError(err)) {
        return null;
      }
      throw err;
    }
  }

  public async refreshMeetingPolicy(): Promise<void> {
    if (!this.running) return;
    const myEpoch = this.sessionEpoch;
    const startedAt = Date.now();
    try {
      const res = await this.signaling.getMeetingPolicy({
        roomId: this.roomId,
        peerId: this.localPeerId,
        token: this.token,
        timeoutMs: this.signalRequestTimeoutMs,
      });
      if (!this.running || this.sessionEpoch !== myEpoch) return;
      this.applyAuthoritativeRoomState({
        locked: res.meeting_control?.policy.room_locked,
        meetingControl: res.meeting_control,
        peers: res.peers,
        networkPolicyRevision: res.policy_revision,
        authLeaseTtlSec: res.auth_lease_ttl_sec,
        expectedSessionEpoch: myEpoch,
        requestStartedAtMs: startedAt,
      });
    } catch (err) {
      this.handleTerminalSignalingError(err);
    }
  }

  public async endMeeting(): Promise<void> {
    if (!this.running) return;
    const roomId = this.roomId;
    const peerId = this.localPeerId;
    const token = this.token;
    try {
      await this.signaling.roomControl({
        roomId,
        peerId,
        token,
        command: "end_meeting",
      });
      this.shutdownLocalState();
    } catch (err) {
      if (this.handleTerminalSignalingError(err)) {
        return;
      }
      throw err;
    }
  }

  public async setRoomLocked(locked: boolean): Promise<void> {
    await this.executeMeetingControl(locked ? "lock" : "unlock");
  }

  public async kickPeer(targetPeerId: string): Promise<void> {
    await this.executeMeetingControl("kick", targetPeerId);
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
    if (this.authLeaseSuspended) {
      throw new Error("AUTH_LEASE_SUSPENDED: Control server unreachable; chat is paused until re-authorized.");
    }
    if (!this.meetingControl.canSendChat) {
      throw new Error("CHAT_RESTRICTED: Chat sending is currently restricted by the host.");
    }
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

  public async leave(transferToPeerId?: string): Promise<void> {
    if (!this.running) return;
    const roomId = this.roomId;
    const peerId = this.localPeerId;
    const token = this.token;

    this.shutdownLocalState();

    try {
      await this.signaling.leaveRoom(roomId, peerId, token, false, transferToPeerId);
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

  private terminateSession(
    reason: SessionTerminationReason,
    message: string,
    waitingHandoff?: MovedToWaitingRoomHandoff
  ): void {
    if (!this.running) return;
    this.shutdownLocalState();
    if (reason === "moved_to_waiting_room" && waitingHandoff && this.events.onMovedToWaitingRoom) {
      this.events.onMovedToWaitingRoom(waitingHandoff);
      return;
    }
    this.events.onSessionTerminated?.(reason, message);
  }

  /**
   * Disposes ONLY one remote peer's connection & in-flight signaling (used on peer leave or TARGET_NOT_FOUND).
   */
  private dropPeerConnection(peerId: string, reason: string): void {
    for (const key of Array.from(this.peerTrackReplaceChain.keys())) {
      if (key.startsWith(`${peerId}:`)) this.peerTrackReplaceChain.delete(key);
    }
    const peerAbort = this.peerAbortControllers.get(peerId);
    if (peerAbort) {
      peerAbort.abort();
      this.peerAbortControllers.delete(peerId);
    }
    this.remoteStreamsByPeer.delete(peerId);
    this.remoteStreamMetaByPeer.delete(peerId);
    const link = this.peerLinks.get(peerId);
    if (link) {
      this.events.onTransferPeerDisconnected?.(peerId, reason);
      this.events.onPeerDisconnected?.(peerId);
      link.dispose();
      this.peerLinks.delete(peerId);
    }
  }

  private shutdownLocalState(): void {
    this.running = false;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.turnRefreshTimer) {
      clearTimeout(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }
    if (this.authLeaseWatchdogTimer) {
      clearInterval(this.authLeaseWatchdogTimer);
      this.authLeaseWatchdogTimer = null;
    }
    this.authLeaseSuspended = false;
    this.lastAuthorizedAtMs = 0;
    this.remoteStreamsByPeer.clear();
    this.remoteStreamMetaByPeer.clear();
    this.sessionEpoch += 1;
    this.refreshIceSeq += 1;
    this.refreshIceInFlight = null;
    this.turnRefreshFailures = 0;
    this.nextTurnRefreshAllowedAtMs = 0;
    this.activeRemotePeerIds.clear();
    this.peersAwaitingLink.clear();
    this.pendingPeerCreations.clear();
    this.bufferedSignalsByPeer.clear();
    this.flushingPeers.clear();
    this.flushingSignalIds.clear();
    this.recoveryAckBarrierByPeer.clear();
    this.highestHandledSignalId = 0;
    this.inFlightAbort?.abort();
    this.inFlightAbort = null;
    this.sessionAbort?.abort();
    this.sessionAbort = null;

    for (const ctrl of this.peerAbortControllers.values()) {
      ctrl.abort();
    }
    this.peerAbortControllers.clear();

    for (const [peerId, link] of this.peerLinks.entries()) {
      this.events.onTransferPeerDisconnected?.(peerId, "Session closed");
      link.dispose();
    }
    this.peerLinks.clear();
    this.killAllRawTransmitClonesSynchronously();
    this.localStreams.clear();
    this.trackReplaceGenByTag.clear();
    this.peerTrackReplaceChain.clear();
    this.cameraEffectsRequired = false;
    this.cameraPolicyAllowed = true;
    this.rawCameraVideoTrackIds.clear();
    this.allowedProcessedVideoTrackIds.clear();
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

    if (
      this.peersAwaitingLink.size > 0 ||
      this.pendingPeerCreations.size > 0 ||
      this.bufferedSignalsByPeer.size > 0 ||
      this.flushingPeers.size > 0
    ) {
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

    const myEpoch = this.sessionEpoch;
    const tickStartedAt = Date.now();
    const abort = new AbortController();
    this.inFlightAbort = abort;
    let nextDelayOverrideMs: number | undefined = undefined;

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
          timeoutMs: this.signalRequestTimeoutMs,
        });
        if (!this.running) return;

        if (!res.peers.some((p) => p.peer_id === this.localPeerId)) {
          this.terminateSession("kicked", "You were removed from the room.");
          return;
        }
        if (!this.checkPolicyRevisionOrTerminate(res.policy_revision)) {
          return;
        }

        this.lastAckedId = Math.max(this.lastAckedId, ackToSend);
        this.afterId = Math.max(this.afterId, res.last_id);
        this.applyAuthoritativeRoomState({
          locked: res.locked,
          meetingControl: res.meeting_control,
          peers: res.peers,
          networkPolicyRevision: res.policy_revision,
          authLeaseTtlSec: res.auth_lease_ttl_sec,
          expectedSessionEpoch: myEpoch,
          requestStartedAtMs: tickStartedAt,
        });

        if (res.signals.length > 0) {
          this.signalingGraceUntil = Math.max(
            this.signalingGraceUntil,
            Date.now() + 3000
          );
        }

        for (let i = 0; i < res.signals.length; i += 1) {
          const sig = res.signals[i];
          const link = this.peerLinks.get(sig.from_peer_id);
          const hasQueuedForPeer =
            (this.bufferedSignalsByPeer.get(sig.from_peer_id)?.length ?? 0) > 0 ||
            this.flushingPeers.has(sig.from_peer_id);

          if (link && !hasQueuedForPeer) {
            try {
              const outcome = await link.handleSignal(sig);
              if (outcome === "handled" || outcome === "obsolete") {
                this.highestHandledSignalId = Math.max(this.highestHandledSignalId, sig.id);
              } else if (outcome === "deferred") {
                this.recordRecoveryAckBarrier(
                  sig.from_peer_id,
                  sig.id,
                  link.currentGeneration + 1,
                  false
                );
              } else if (outcome === "unrecoverable") {
                this.recordRecoveryAckBarrier(
                  sig.from_peer_id,
                  sig.id,
                  Number.POSITIVE_INFINITY,
                  true
                );
              } else {
                this.bufferSignalForPeer(sig);
              }
            } catch (sigErr) {
              // P2-01 (v0.4.9): Exception during signal handling -> preserve failing signal AND
              // all remaining signals in this batch without advancing ACK past them!
              this.bufferSignalForPeer(sig);
              for (let j = i + 1; j < res.signals.length; j += 1) {
                const rem = res.signals[j];
                if (
                  this.peerLinks.has(rem.from_peer_id) ||
                  this.activeRemotePeerIds.has(rem.from_peer_id) ||
                  this.peersAwaitingLink.has(rem.from_peer_id) ||
                  this.pendingPeerCreations.has(rem.from_peer_id)
                ) {
                  this.bufferSignalForPeer(rem);
                }
              }
              this.events.onError?.(sigErr instanceof Error ? sigErr : new Error(String(sigErr)));
              break;
            }
          } else if (
            link ||
            this.activeRemotePeerIds.has(sig.from_peer_id) ||
            this.peersAwaitingLink.has(sig.from_peer_id) ||
            this.pendingPeerCreations.has(sig.from_peer_id)
          ) {
            this.bufferSignalForPeer(sig);
          } else {
            // Signal from an already-departed peer: safe to consider handled
            this.highestHandledSignalId = Math.max(this.highestHandledSignalId, sig.id);
          }
        }

        this.advancePendingAckSafely();
      } else {
        const res = await this.signaling.heartbeat({
          roomId: this.roomId,
          peerId: this.localPeerId,
          token: this.token,
          afterId: this.afterId,
          signal: abort.signal,
          timeoutMs: this.signalRequestTimeoutMs,
        });
        if (!this.running) return;

        if (!res.peers.some((p) => p.peer_id === this.localPeerId)) {
          this.terminateSession("kicked", "You were removed from the room.");
          return;
        }
        if (!this.checkPolicyRevisionOrTerminate(res.policy_revision)) {
          return;
        }

        const { addedPeers: added } = this.applyAuthoritativeRoomState({
          locked: res.locked,
          meetingControl: res.meeting_control,
          peers: res.peers,
          networkPolicyRevision: res.policy_revision,
          authLeaseTtlSec: res.auth_lease_ttl_sec,
          expectedSessionEpoch: myEpoch,
          requestStartedAtMs: tickStartedAt,
        });
        if (added.length > 0 || (res.pending_signals ?? 0) > 0) {
          this.signalingGraceUntil = Math.max(
            this.signalingGraceUntil,
            Date.now() + SIGNALING_GRACE_MS
          );
          nextDelayOverrideMs = 0;
          return;
        }
      }
    } catch (err) {
      if (!this.running) return;
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }

      if (this.handleTerminalSignalingError(err)) {
        return;
      }
      this.checkAuthLeaseExpiration();
      this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      if (this.inFlightAbort === abort) {
        this.inFlightAbort = null;
      }
      if (this.running) {
        this.scheduleNextTick(nextDelayOverrideMs);
      }
    }
  }

  private reconcileRoomPeers(snapshots: PeerSnapshot[]): string[] {
    if (!this.sessionCore || !this.coreRuntime) return [];
    const diff = this.sessionCore.reconcilePeers(snapshots);

    const nextActiveRemotes = new Set<string>();
    for (const snap of snapshots) {
      if (snap.peer_id !== this.localPeerId) {
        nextActiveRemotes.add(snap.peer_id);
      }
    }
    this.activeRemotePeerIds = nextActiveRemotes;

    for (const removedId of diff.removed_peer_ids) {
      this.peersAwaitingLink.delete(removedId);
      this.pendingPeerCreations.delete(removedId);
      this.bufferedSignalsByPeer.delete(removedId);
      this.flushingPeers.delete(removedId);
      this.recoveryAckBarrierByPeer.delete(removedId);
      this.dropPeerConnection(removedId, "Peer left the room");
    }

    for (const peerId of this.activeRemotePeerIds) {
      if (!this.peerLinks.has(peerId)) {
        this.peersAwaitingLink.add(peerId);
      }
    }

    this.ensureAwaitingPeerLinks();
    this.retryBufferedSignalsForReadyLinks();
    this.advancePendingAckSafely();

    this.events.onPeersChanged?.(this.getPeersSnapshot());
    return diff.added_peer_ids;
  }

  private recordRecoveryAckBarrier(
    peerId: string,
    signalId: number,
    requiredGeneration: number,
    unrecoverable: boolean
  ): void {
    const existing = this.recoveryAckBarrierByPeer.get(peerId);
    if (!existing) {
      this.recoveryAckBarrierByPeer.set(peerId, {
        minSignalId: signalId,
        maxDeferredSignalId: signalId,
        requiredGeneration,
        unrecoverable,
      });
      return;
    }
    this.recoveryAckBarrierByPeer.set(peerId, {
      minSignalId: Math.min(existing.minSignalId, signalId),
      maxDeferredSignalId: Math.max(existing.maxDeferredSignalId, signalId),
      requiredGeneration: Math.max(existing.requiredGeneration, requiredGeneration),
      unrecoverable: existing.unrecoverable || unrecoverable,
    });
  }

  /**
   * P2-01 & P2-02 (v0.4.12): Generation-aware, priority-preserving per-peer signal buffer.
   * - Evicts the lowest-generation, oldest non-critical `ice` candidate first.
   * - Only if all 64 slots hold critical SDP does it evict the lowest-generation oldest SDP,
   *   arming a `recoveryAckBarrierByPeer` that stays locked until a NEW recovered generation
   *   (`>= currentGen + 1`) actually establishes!
   */
  private bufferSignalForPeer(sig: IncomingSignal): void {
    const peerId = sig.from_peer_id;
    const list = this.bufferedSignalsByPeer.get(peerId) ?? [];
    if (list.some((existing) => existing.id === sig.id)) {
      return;
    }

    if (list.length >= MAX_BUFFERED_SIGNALS_PER_PEER) {
      let evictIceIdx = -1;
      let lowestIceGen = Number.POSITIVE_INFINITY;
      for (let i = 0; i < list.length; i += 1) {
        if (!isCriticalSdpSignal(list[i])) {
          const g = extractSignalGeneration(list[i]);
          if (evictIceIdx === -1 || g < lowestIceGen) {
            evictIceIdx = i;
            lowestIceGen = g;
          }
        }
      }

      if (evictIceIdx !== -1) {
        list.splice(evictIceIdx, 1);
      } else if (isCriticalSdpSignal(sig)) {
        let evictSdpIdx = 0;
        let lowestSdpGen = extractSignalGeneration(list[0]);
        for (let i = 1; i < list.length; i += 1) {
          const g = extractSignalGeneration(list[i]);
          if (g < lowestSdpGen) {
            evictSdpIdx = i;
            lowestSdpGen = g;
          }
        }
        const [dropped] = list.splice(evictSdpIdx, 1);
        if (dropped) {
          const currentGen = this.peerLinks.get(peerId)?.currentGeneration ?? 0;
          const requiredGen = Math.max(1, currentGen + 1, extractSignalGeneration(dropped) + 1);
          this.recordRecoveryAckBarrier(peerId, dropped.id, requiredGen, false);
        }
      } else {
        const currentGen = this.peerLinks.get(peerId)?.currentGeneration ?? 0;
        const requiredGen = Math.max(1, currentGen + 1, extractSignalGeneration(sig) + 1);
        this.recordRecoveryAckBarrier(peerId, sig.id, requiredGen, false);
        return;
      }
    }

    list.push(sig);
    list.sort((a, b) => a.id - b.id);
    this.bufferedSignalsByPeer.set(peerId, list);
  }

  /**
   * P2-01 & P2-02 (v0.4.12): Strictly advances `pendingAckId` ONLY up to confirmed
   * `highestHandledSignalId` bounded below every buffered, flushing, and recovery-barrier signal ID.
   */
  private advancePendingAckSafely(): void {
    let minUnprocessedId: number | null = null;
    for (const list of this.bufferedSignalsByPeer.values()) {
      for (const sig of list) {
        if (minUnprocessedId === null || sig.id < minUnprocessedId) {
          minUnprocessedId = sig.id;
        }
      }
    }
    for (const sigId of this.flushingSignalIds) {
      if (minUnprocessedId === null || sigId < minUnprocessedId) {
        minUnprocessedId = sigId;
      }
    }
    for (const barrier of this.recoveryAckBarrierByPeer.values()) {
      if (minUnprocessedId === null || barrier.minSignalId < minUnprocessedId) {
        minUnprocessedId = barrier.minSignalId;
      }
    }
    const safeTarget =
      minUnprocessedId !== null
        ? Math.max(0, Math.min(this.highestHandledSignalId, minUnprocessedId - 1))
        : this.highestHandledSignalId;
    if (safeTarget > this.pendingAckId) {
      this.pendingAckId = safeTarget;
    }
  }

  private retryBufferedSignalsForReadyLinks(): void {
    if (!this.running || this.bufferedSignalsByPeer.size === 0) {
      return;
    }
    if (
      this.needsTurnRefresh() &&
      this.nextTurnRefreshAllowedAtMs > 0 &&
      Date.now() < this.nextTurnRefreshAllowedAtMs
    ) {
      return;
    }
    for (const peerId of Array.from(this.bufferedSignalsByPeer.keys())) {
      const link = this.peerLinks.get(peerId);
      if (
        this.activeRemotePeerIds.has(peerId) &&
        link &&
        !link.isUnrecoverable &&
        !this.flushingPeers.has(peerId)
      ) {
        this.flushBufferedSignalsForPeer(peerId);
      }
    }
  }

  private flushBufferedSignalsForPeer(peerId: string): void {
    if (this.flushingPeers.has(peerId)) {
      return;
    }
    const queued = this.bufferedSignalsByPeer.get(peerId);
    if (!queued || queued.length === 0) {
      return;
    }
    const link = this.peerLinks.get(peerId);
    if (!link) {
      return;
    }

    const serverNow = this.estimatedServerNowSec();
    const hasExpiredCritical = queued.some(
      (s) =>
        isCriticalSdpSignal(s) &&
        s.created_at > 0 &&
        serverNow - s.created_at > MAX_BUFFERED_SIGNAL_AGE_SEC
    );
    if (hasExpiredCritical) {
      const minExpiredId = queued.reduce((min, s) => Math.min(min, s.id), queued[0].id);
      const maxExpiredId = queued.reduce((max, s) => Math.max(max, s.id), queued[0].id);
      this.bufferedSignalsByPeer.delete(peerId);
      this.recordRecoveryAckBarrier(peerId, minExpiredId, Math.max(1, link.currentGeneration + 1), false);
      const b = this.recoveryAckBarrierByPeer.get(peerId);
      if (b) b.maxDeferredSignalId = Math.max(b.maxDeferredSignalId, maxExpiredId);
      link.triggerRecovery("buffered-signal-expired");
      this.advancePendingAckSafely();
      return;
    }

    this.bufferedSignalsByPeer.delete(peerId);
    this.flushingPeers.add(peerId);
    for (const sig of queued) {
      this.flushingSignalIds.add(sig.id);
    }

    const myEpoch = this.sessionEpoch;
    void (async () => {
      try {
        for (let i = 0; i < queued.length; i += 1) {
          const sig = queued[i];
          if (!this.running || this.sessionEpoch !== myEpoch || this.peerLinks.get(peerId) !== link) {
            return;
          }
          try {
            const outcome = await link.handleSignal(sig);
            if (outcome === "handled" || outcome === "obsolete") {
              this.flushingSignalIds.delete(sig.id);
              this.highestHandledSignalId = Math.max(this.highestHandledSignalId, sig.id);
            } else if (outcome === "deferred") {
              this.flushingSignalIds.delete(sig.id);
              this.recordRecoveryAckBarrier(peerId, sig.id, link.currentGeneration + 1, false);
              for (let j = i + 1; j < queued.length; j += 1) {
                this.bufferSignalForPeer(queued[j]);
              }
              return;
            } else if (outcome === "unrecoverable") {
              this.flushingSignalIds.delete(sig.id);
              this.recordRecoveryAckBarrier(peerId, sig.id, Number.POSITIVE_INFINITY, true);
              return;
            } else {
              for (let j = i; j < queued.length; j += 1) {
                this.bufferSignalForPeer(queued[j]);
              }
              return;
            }
          } catch (sigErr) {
            for (let j = i; j < queued.length; j += 1) {
              this.bufferSignalForPeer(queued[j]);
            }
            this.events.onError?.(sigErr instanceof Error ? sigErr : new Error(String(sigErr)));
            return;
          }
        }
        // P2-02 (v0.4.12): Trigger recovery WITHOUT clearing the ACK barrier;
        // barrier clears ONLY when onDataChannelState(true) establishes requiredGeneration!
        const barrier = this.recoveryAckBarrierByPeer.get(peerId);
        if (barrier && !barrier.unrecoverable && link.currentGeneration < barrier.requiredGeneration) {
          barrier.requiredGeneration = Math.max(
            barrier.requiredGeneration,
            link.currentGeneration + 1
          );
          link.triggerRecovery("signal-buffer-overflow");
        }
      } finally {
        this.flushingPeers.delete(peerId);
        for (const sig of queued) {
          this.flushingSignalIds.delete(sig.id);
        }
        if (this.running && this.sessionEpoch === myEpoch) {
          this.advancePendingAckSafely();
        }
      }
    })();
  }

  private ensureAwaitingPeerLinks(): void {
    if (!this.running || !this.coreRuntime || this.peersAwaitingLink.size === 0) {
      return;
    }

    const candidates: string[] = [];
    for (const peerId of Array.from(this.peersAwaitingLink)) {
      if (!this.activeRemotePeerIds.has(peerId)) {
        this.peersAwaitingLink.delete(peerId);
        this.pendingPeerCreations.delete(peerId);
        this.bufferedSignalsByPeer.delete(peerId);
        this.recoveryAckBarrierByPeer.delete(peerId);
        continue;
      }
      if (this.peerLinks.has(peerId)) {
        this.peersAwaitingLink.delete(peerId);
        continue;
      }
      if (!this.pendingPeerCreations.has(peerId)) {
        candidates.push(peerId);
      }
    }

    if (candidates.length === 0) {
      return;
    }

    if (!this.needsTurnRefresh()) {
      for (const peerId of candidates) {
        this.peersAwaitingLink.delete(peerId);
        this.createAndRegisterPeerLink(peerId);
        this.flushBufferedSignalsForPeer(peerId);
      }
      return;
    }

    if (this.nextTurnRefreshAllowedAtMs > 0 && Date.now() < this.nextTurnRefreshAllowedAtMs) {
      return;
    }

    const myEpoch = this.sessionEpoch;
    for (const peerId of candidates) {
      this.pendingPeerCreations.add(peerId);
    }

    void this.refreshIceCredentials(true)
      .then((ok) => {
        for (const peerId of candidates) {
          this.pendingPeerCreations.delete(peerId);
        }
        if (!ok || !this.running || this.sessionEpoch !== myEpoch) {
          return;
        }
        for (const peerId of candidates) {
          if (
            !this.activeRemotePeerIds.has(peerId) ||
            this.peerLinks.has(peerId)
          ) {
            this.peersAwaitingLink.delete(peerId);
            continue;
          }
          this.peersAwaitingLink.delete(peerId);
          this.createAndRegisterPeerLink(peerId);
          this.flushBufferedSignalsForPeer(peerId);
        }
      })
      .catch(() => {
        for (const peerId of candidates) {
          this.pendingPeerCreations.delete(peerId);
        }
      });
  }

  private createAndRegisterPeerLink(addedId: string): void {
    if (!this.running || this.authLeaseSuspended || !this.coreRuntime || this.peerLinks.has(addedId)) return;
    const role = this.coreRuntime.negotiationRole(this.localPeerId, addedId);
    const peerAbort = new AbortController();
    this.peerAbortControllers.set(addedId, peerAbort);

    const link = new PeerLink({
      remotePeerId: addedId,
      role,
      iceServers: this.iceServers,
      iceTransportPolicy: this.iceTransportPolicy,
      pcFactory: this.pcFactory,
      callbacks: {
        prepareIceForRecovery: () => {
          if (!this.running) return false;
          if (!this.needsTurnRefresh()) return true;
          return this.refreshIceCredentials(true);
        },
          sendSignal: async (toPeerId, type, payload) => {
            await this.sendSignalWithRetry(toPeerId, type, payload);
          },
          onRemoteStream: (peerId, stream) => {
            if (this.authLeaseSuspended) return;
            this.registerRemoteStream(peerId, stream);
            this.enforceReceiverMediaForPeer(peerId);
            this.events.onRemoteStream?.(peerId, stream);
          },
          onRemoteTrackEnded: (peerId, track) =>
            this.events.onRemoteTrackEnded?.(peerId, track),
          onRecoveryDeferredForIce: () => {
            this.wakeFastSignaling();
          },
          onRecoveryExhausted: (peerId, reason) => {
            this.events.onPeerUnrecoverable?.(peerId, reason);
            this.events.onError?.(
              new Error(
                `Peer ${peerId.slice(0, 6)} connection could not recover automatically (${reason}). Please rejoin the meeting.`
              )
            );
          },
          onDataChannelState: (peerId, connected) => {
            this.sessionCore?.setDcConnected(peerId, connected);
            this.events.onPeersChanged?.(this.getPeersSnapshot());
            if (connected) {
              const activeLink = this.peerLinks.get(peerId);
              const barrier = this.recoveryAckBarrierByPeer.get(peerId);
              if (
                barrier &&
                !barrier.unrecoverable &&
                activeLink &&
                activeLink.currentGeneration >= barrier.requiredGeneration
              ) {
                this.highestHandledSignalId = Math.max(
                  this.highestHandledSignalId,
                  barrier.maxDeferredSignalId
                );
                this.recoveryAckBarrierByPeer.delete(peerId);
                this.advancePendingAckSafely();
              }
              this.syncLocalMetadataToPeer(peerId);
              this.events.onPeerDataChannelConnected?.(peerId);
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
            // P2-02 (v0.6.8): Purge stale generation stream metadata when a peer connection recovers
            this.remoteStreamsByPeer.delete(peerId);
            this.remoteStreamMetaByPeer.delete(peerId);
            // Abort any stale generation HTTP retries for this peer immediately
            const prevAbort = this.peerAbortControllers.get(peerId);
            prevAbort?.abort();
            this.peerAbortControllers.set(peerId, new AbortController());

            this.sessionCore?.setDcConnected(peerId, false);
            this.events.onTransferPeerDisconnected?.(peerId, `Reconnecting (${reason})`);
            this.events.onPeerRecovery?.(peerId, gen, reason);
            this.wakeFastSignaling();
          },
          onTelemetryChange: (telemetry) =>
            this.events.onPeerTelemetry?.(telemetry),
          getLocalStreams: () => this.getSanitizedLocalStreamsMap(),
        },
      });
    this.peerLinks.set(addedId, link);
  }

  private estimatedServerNowSec(): number {
    return Math.floor((Date.now() + this.serverClockOffsetMs) / 1000);
  }

  private needsTurnRefresh(leadSec?: number): boolean {
    if (this.turnExpiresAtSec === null) return false;
    const effectiveLead = leadSec ?? computeTurnRefreshLeadSec(this.turnTtlSec);
    return this.estimatedServerNowSec() >= this.turnExpiresAtSec - effectiveLead;
  }

  private checkPolicyRevisionOrTerminate(remoteRevision?: string): boolean {
    if (
      remoteRevision &&
      this.policyRevision &&
      remoteRevision !== this.policyRevision
    ) {
      this.terminateSession(
        "policy_changed",
        "Server network routing policy changed. Please rejoin the meeting under the updated policy."
      );
      return false;
    }
    return true;
  }

  private scheduleTurnRefresh(): void {
    if (this.turnRefreshTimer) {
      clearTimeout(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }
    if (!this.running || this.turnExpiresAtSec === null) {
      return;
    }
    const remainingSec = Math.max(0, this.turnExpiresAtSec - this.estimatedServerNowSec());
    const delayMs = computeTurnRefreshDelayMs(remainingSec, this.turnTtlSec);
    const myEpoch = this.sessionEpoch;
    this.turnRefreshTimer = setTimeout(() => {
      this.turnRefreshTimer = null;
      if (!this.running || this.sessionEpoch !== myEpoch) return;
      void this.refreshIceCredentials(true);
    }, delayMs);
  }

  private scheduleTurnRefreshRetry(): void {
    if (this.turnRefreshTimer) {
      clearTimeout(this.turnRefreshTimer);
      this.turnRefreshTimer = null;
    }
    if (!this.running || this.turnExpiresAtSec === null) {
      return;
    }
    const remainingSec = Math.max(0, this.turnExpiresAtSec - this.estimatedServerNowSec());
    const delayMs = computeTurnRetryBackoffMs(
      this.turnRefreshFailures,
      remainingSec,
      this.turnRetryRandom
    );
    this.nextTurnRefreshAllowedAtMs = Date.now() + delayMs;
    const myEpoch = this.sessionEpoch;
    this.turnRefreshTimer = setTimeout(() => {
      this.turnRefreshTimer = null;
      this.nextTurnRefreshAllowedAtMs = 0;
      if (!this.running || this.sessionEpoch !== myEpoch) return;
      void this.refreshIceCredentials(true, { bypassBackoff: true });
    }, delayMs);
  }

  /**
   * P2-04 (v0.4.3): Refreshes ephemeral TURN credentials for the active peer and pushes them
   * into all PeerLinks. Never downgrades `relay` to `all` on failure.
   */
  public async refreshIceCredentials(
    force = false,
    options?: { bypassBackoff?: boolean }
  ): Promise<boolean> {
    if (!this.running || !this.roomId || !this.localPeerId || !this.token) {
      return false;
    }
    if (!force && !this.needsTurnRefresh()) {
      return true;
    }
    if (this.refreshIceInFlight) {
      return this.refreshIceInFlight;
    }
    // P2-04 (v0.4.9): Unified backoff gate enforced at entry for ALL callers
    // (periodic timer, new PeerLink creation, local recovery, remote recovery, and direct calls).
    if (
      !options?.bypassBackoff &&
      this.nextTurnRefreshAllowedAtMs > 0 &&
      Date.now() < this.nextTurnRefreshAllowedAtMs
    ) {
      return false;
    }

    const runId = ++this.refreshIceSeq;
    const work = (async (): Promise<boolean> => {
      try {
        const res = await this.signaling.refreshIce({
          roomId: this.roomId,
          peerId: this.localPeerId,
          token: this.token,
          signal: this.sessionAbort?.signal,
          timeoutMs: this.signalRequestTimeoutMs,
        });
        if (!this.running) return false;
        if (!this.checkPolicyRevisionOrTerminate(res.policy_revision)) {
          return false;
        }
        const nextPolicy: IceTransportPolicyMode =
          res.ice_transport_policy === "relay" ? "relay" : "all";
        if (this.iceTransportPolicy === "relay" && nextPolicy !== "relay") {
          this.terminateSession(
            "policy_changed",
            "Server network routing policy changed. Please rejoin the meeting under the updated policy."
          );
          return false;
        }
        const filtered = filterIceServersForPolicy(res.ice_servers, nextPolicy);
        if (nextPolicy === "relay" && filtered.length === 0) {
          this.turnRefreshFailures += 1;
          this.scheduleTurnRefreshRetry();
          this.events.onError?.(
            new Error(
              "Closed Intranet TURN credential refresh returned no valid TURN servers; refusing direct fallback."
            )
          );
          return false;
        }

        this.iceServers = filtered;
        this.iceTransportPolicy = nextPolicy;
        this.turnExpiresAtSec =
          typeof res.turn_expires_at === "number" ? res.turn_expires_at : null;
        if (typeof res.server_time === "number") {
          this.serverClockOffsetMs = res.server_time * 1000 - Date.now();
        }
        if (res.network_policy) {
          this.networkPolicy = res.network_policy;
          if (typeof res.network_policy.turn_ttl_sec === "number") {
            this.turnTtlSec = res.network_policy.turn_ttl_sec;
          }
        } else if (this.turnExpiresAtSec !== null && typeof res.server_time === "number") {
          this.turnTtlSec = Math.max(10, this.turnExpiresAtSec - res.server_time);
        }
        this.turnRefreshFailures = 0;
        this.nextTurnRefreshAllowedAtMs = 0;

        for (const [peerId, link] of this.peerLinks.entries()) {
          link.updateIceConfig(this.iceServers, this.iceTransportPolicy);
          // P2-02 (v0.4.9): Resume existing PeerLinks that were waiting for TURN refresh!
          if (this.activeRemotePeerIds.has(peerId) && link.isAwaitingIceRefresh) {
            link.resumePendingRecovery();
          }
        }
        this.scheduleTurnRefresh();
        if (this.peersAwaitingLink.size > 0) {
          this.ensureAwaitingPeerLinks();
        }
        // P2-01 (v0.4.9): Flush buffered/deferred signals (e.g. remote offers) for existing PeerLinks!
        this.retryBufferedSignalsForReadyLinks();
        return true;
      } catch (err) {
        if (!this.running) return false;
        const terminal = classifyTerminalSignalingError(err);
        if (terminal) {
          this.terminateSession(terminal.reason, terminal.message, terminal.waitingHandoff);
          return false;
        }
        this.turnRefreshFailures += 1;
        this.scheduleTurnRefreshRetry();
        this.events.onError?.(err instanceof Error ? err : new Error(String(err)));
        return false;
      } finally {
        if (this.refreshIceSeq === runId) {
          this.refreshIceInFlight = null;
        }
      }
    })();

    this.refreshIceInFlight = work;
    return work;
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

  private registerRemoteStream(peerId: string, stream: MediaStream): void {
    const gen = this.peerLinks.get(peerId)?.currentGeneration ?? 0;
    let map = this.remoteStreamsByPeer.get(peerId);
    if (!map) {
      map = new Map<string, { stream: MediaStream; generation: number }>();
      this.remoteStreamsByPeer.set(peerId, map);
    }
    // Prune any older-generation streams for this peer
    for (const [sid, rec] of Array.from(map.entries())) {
      if (rec.generation !== gen) {
        map.delete(sid);
      }
    }
    map.set(stream.id, { stream, generation: gen });
  }

  /**
   * P2-02 (v0.6.8): Generation-scoped, peer-isolated receiver media enforcement.
   * - Never relies on stream count (`length > 1`) or receive order (`idx === 0`).
   * - Allows a screen-share-only participant (1 stream) when camera is restricted & screen is allowed.
   * - Enforces at-most-1 active screen slot and at-most-1 active camera slot per peer to prevent
   *   multi-stream `stream_meta` spoofing when one modality is restricted.
   */
  private enforceReceiverMediaForPeer(peerId: string): void {
    const map = this.remoteStreamsByPeer.get(peerId);
    if (!map || map.size === 0) return;

    const currentGen = this.peerLinks.get(peerId)?.currentGeneration ?? 0;
    const peerMeta = this.remoteStreamMetaByPeer.get(peerId);

    const audioAllowed =
      !this.authLeaseSuspended && this.meetingControl.isRemotePeerAllowedAudio(peerId);
    const cameraAllowed =
      !this.authLeaseSuspended && this.meetingControl.isRemotePeerAllowedCamera(peerId);
    const screenAllowed =
      !this.authLeaseSuspended && this.meetingControl.isRemotePeerAllowedScreenShare(peerId);

    const currentEntries = Array.from(map.values()).filter((e) => e.generation === currentGen);

    // Designate at most ONE verified screen stream (latest active screen meta for this peer & generation)
    let allowedScreenStreamId: string | null = null;
    if (screenAllowed) {
      let latestScreenTs = -1;
      for (const entry of currentEntries) {
        const meta = peerMeta?.get(entry.stream.id);
        if (meta && meta.generation === currentGen && meta.kind === "screen" && meta.active) {
          if (meta.updatedAtMs >= latestScreenTs) {
            latestScreenTs = meta.updatedAtMs;
            allowedScreenStreamId = entry.stream.id;
          }
        }
      }
    }

    // Designate at most ONE verified camera stream (explicit "camera" meta first; fallback to 1 untagged stream)
    let allowedCameraStreamId: string | null = null;
    if (cameraAllowed) {
      for (const entry of currentEntries) {
        const meta = peerMeta?.get(entry.stream.id);
        if (meta && meta.generation === currentGen && meta.kind === "camera" && meta.active) {
          allowedCameraStreamId = entry.stream.id;
          break;
        }
      }
      if (allowedCameraStreamId === null) {
        for (const entry of currentEntries) {
          const meta = peerMeta?.get(entry.stream.id);
          if (!meta || meta.generation !== currentGen) {
            allowedCameraStreamId = entry.stream.id;
            break;
          }
        }
      }
    }

    for (const entry of currentEntries) {
      const st = entry.stream;
      const meta = peerMeta?.get(st.id);
      const validMeta = meta && meta.generation === currentGen ? meta : undefined;
      const isScreenStream = validMeta?.kind === "screen";

      let allowAudio: boolean;
      if (isScreenStream) {
        allowAudio =
          screenAllowed &&
          audioAllowed &&
          (allowedScreenStreamId === null || st.id === allowedScreenStreamId);
      } else if (!screenAllowed && allowedCameraStreamId !== null && st.id !== allowedCameraStreamId) {
        allowAudio = false;
      } else {
        allowAudio = audioAllowed;
      }

      for (const at of st.getAudioTracks()) {
        at.enabled = allowAudio;
      }

      let allowVideo = false;
      if (!cameraAllowed && !screenAllowed) {
        allowVideo = false;
      } else if (!cameraAllowed && screenAllowed) {
        allowVideo = allowedScreenStreamId !== null && st.id === allowedScreenStreamId;
      } else if (cameraAllowed && !screenAllowed) {
        allowVideo = !isScreenStream && allowedCameraStreamId !== null && st.id === allowedCameraStreamId;
      } else {
        allowVideo = validMeta ? validMeta.active : true;
      }

      for (const vt of st.getVideoTracks()) {
        vt.enabled = allowVideo;
      }
    }
  }

  private enforceReceiverMediaPolicies(): void {
    for (const peerId of this.remoteStreamsByPeer.keys()) {
      this.enforceReceiverMediaForPeer(peerId);
    }
  }

  private handleIncomingDcRaw(fromPeerId: string, raw: string): void {
    if (!this.sessionCore || this.authLeaseSuspended) return;
    try {
      const msg = this.sessionCore.applyDcMessageFrom(fromPeerId, raw);
      if (msg.type === "chat") {
        if (!this.meetingControl.isRemotePeerAllowedToSendChat(fromPeerId)) {
          return;
        }
        this.events.onChatMessage?.(msg);
      } else if (msg.type === "reaction") {
        this.events.onReaction?.(msg);
      } else if (msg.type === "stream_meta") {
        const gen = this.peerLinks.get(fromPeerId)?.currentGeneration ?? 0;
        let peerMeta = this.remoteStreamMetaByPeer.get(fromPeerId);
        if (!peerMeta) {
          peerMeta = new Map();
          this.remoteStreamMetaByPeer.set(fromPeerId, peerMeta);
        }
        peerMeta.set(msg.stream_id, {
          kind: msg.kind,
          generation: gen,
          active: msg.active,
          updatedAtMs: Date.now(),
        });
        this.enforceReceiverMediaForPeer(fromPeerId);
        this.events.onStreamMeta?.(msg);
        this.events.onPeersChanged?.(this.getPeersSnapshot());
      } else if (msg.type === "signal_wake") {
        this.wakeFastSignaling();
      } else if (msg.type === "control_sync") {
        if (msg.meeting_policy_revision > this.meetingControl.currentRevision) {
          void this.refreshMeetingPolicy();
        }
      } else if (msg.type === "collab_op") {
        this.events.onCollabPayload?.(fromPeerId, msg.payload);
      } else if (msg.type === "sync_request") {
        this.syncLocalMetadataToPeer(fromPeerId);
      } else {
        this.events.onPeersChanged?.(this.getPeersSnapshot());
      }
    } catch {
      // Silently drop malformed or sender-spoofed DataChannel messages
    }
  }

  private broadcastDcMessage(msg: DataChannelMessage): boolean {
    if (!this.coreRuntime) return false;
    let raw: string;
    try {
      raw = this.coreRuntime.serializeDcMessage(msg);
    } catch {
      return false;
    }
    let deliveredAny = false;
    for (const link of this.peerLinks.values()) {
      if (link.sendControlRaw(raw)) {
        deliveredAny = true;
      }
    }
    return deliveredAny;
  }

  private sendDcMessageTo(peerId: string, msg: DataChannelMessage): boolean {
    if (!this.coreRuntime) return false;
    const link = this.peerLinks.get(peerId);
    if (!link) return false;
    try {
      const raw = this.coreRuntime.serializeDcMessage(msg);
      return link.sendControlRaw(raw);
    } catch {
      return false;
    }
  }

  private isRetryableSignalingError(err: unknown): boolean {
    if (err instanceof SignalingTimeoutError) {
      return true;
    }
    if (err instanceof SignalingHttpError) {
      if (
        err.errorCode === "RATE_LIMITED" ||
        err.errorCode === "SIGNAL_QUEUE_FULL" ||
        err.status === 429 ||
        err.status >= 500
      ) {
        return true;
      }
      return false;
    }
    return !(err instanceof DOMException && err.name === "AbortError");
  }

  /**
   * P1-01 + P2-04: Resilient, idempotent signaling delivery.
   * - Uses a stable `clientSignalId` across retries so server deduplicates dropped responses.
   * - Bounds each HTTP request by `signalRequestTimeoutMs` and aborts immediately on leave or generation change.
   * - On `TARGET_NOT_FOUND` (404), tears down ONLY the target peer link without ending own session.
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

    const isSdp = type === "offer" || type === "answer" || type === "renegotiate";
    const dedupeKey = `${toPeerId}:${gen}:${type}`;
    let mySeq = 0;
    if (isSdp) {
      mySeq = (this.sdpSendSeqByKey.get(dedupeKey) ?? 0) + 1;
      this.sdpSendSeqByKey.set(dedupeKey, mySeq);
    }

    this.outboundSignalSeq += 1;
    const clientSignalId = `s${gen}_${this.outboundSignalSeq}_${Math.random()
      .toString(36)
      .slice(2, 8)}`;

    const peerAbortSignal = this.peerAbortControllers.get(toPeerId)?.signal;
    const maxRetries = isSdp ? 4 : 3;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (!this.running || this.sessionAbort?.signal.aborted || peerAbortSignal?.aborted) {
        return;
      }
      const link = this.peerLinks.get(toPeerId);
      if (!link || link.currentGeneration !== gen) return;
      if (isSdp && this.sdpSendSeqByKey.get(dedupeKey) !== mySeq) return;

      // Chain sessionAbort + peerAbort into one signal for this HTTP attempt
      const attemptAbort = new AbortController();
      const abortAttempt = () => attemptAbort.abort();
      this.sessionAbort?.signal.addEventListener("abort", abortAttempt, { once: true });
      peerAbortSignal?.addEventListener("abort", abortAttempt, { once: true });

      try {
        await this.signaling.sendSignal({
          roomId: this.roomId,
          fromPeerId: this.localPeerId,
          token: this.token,
          toPeerId,
          type,
          payload: payload as Record<string, unknown>,
          clientSignalId,
          signal: attemptAbort.signal,
          timeoutMs: this.signalRequestTimeoutMs,
        });

        this.sendDcMessageTo(toPeerId, {
          type: "signal_wake",
          peer_id: this.localPeerId,
          generation: gen,
        });
        return;
      } catch (err) {
        // P1-01: Target peer already left -> drop ONLY that peer, keep own session running!
        if (err instanceof SignalingHttpError && err.errorCode === "TARGET_NOT_FOUND") {
          this.dropPeerConnection(toPeerId, "Target peer already left");
          this.wakeFastSignaling();
          return;
        }

        const terminal = classifyTerminalSignalingError(err);
        if (terminal) {
          this.terminateSession(terminal.reason, terminal.message, terminal.waitingHandoff);
          return;
        }

        if (attemptAbort.signal.aborted && !(err instanceof SignalingTimeoutError)) {
          return;
        }

        lastError = err;
        if (!this.isRetryableSignalingError(err) || attempt >= maxRetries) {
          break;
        }

        const backoff = this.signalRetryBaseMs * 2 ** attempt;
        const jitter = Math.floor(
          Math.random() * Math.max(10, Math.floor(this.signalRetryBaseMs / 2))
        );
        const keptGoing = await sleepAbortable(backoff + jitter, peerAbortSignal ?? this.sessionAbort?.signal);
        if (!keptGoing) return;
      } finally {
        this.sessionAbort?.signal.removeEventListener("abort", abortAttempt);
        peerAbortSignal?.removeEventListener("abort", abortAttempt);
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
