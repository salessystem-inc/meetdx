import { SignalingHttpError } from "./signalingClient";
import type {
  AudioModerationState,
  MeetingControlPolicy,
  MeetingControlSnapshot,
  PeerEffectivePermissions,
  PeerRole,
  PeerSnapshot,
  WaitingRoomRequest,
} from "./types";

export interface MeetingControlEvents {
  onSnapshotChanged?: (snapshot: MeetingControlSnapshot) => void;
  onForceMuteAudio?: () => void;
  onUnmuteRequestedByHost?: () => void;
  onCameraRestricted?: () => void;
  onCameraEnableRequestedByHost?: () => void;
  onScreenShareRestricted?: () => void;
  onWaitingRequestArrived?: (req: WaitingRoomRequest) => void;
  onHostRecoveryTokenReceived?: (token: string) => void;
}

export type WaitingRoomTerminalKind =
  | "denied"
  | "expired"
  | "ended"
  | "locked"
  | "full"
  | "upgrade_required"
  | "unauthorized";

/**
 * P2-05 (v0.6.4): Classifies waiting-room polling/redemption errors so unrecoverable
 * 401/403/404/409/410/426 states stop polling immediately and display actionable guidance.
 */
export function classifyWaitingRoomError(err: unknown): WaitingRoomTerminalKind | null {
  if (err instanceof SignalingHttpError) {
    switch (err.errorCode) {
      case "MEETING_ENDED":
        return "ended";
      case "ADMISSION_REJECTED":
        return "denied";
      case "ADMISSION_EXPIRED":
      case "ROOM_NOT_FOUND":
        return "expired";
      case "ROOM_LOCKED":
        return "locked";
      case "ROOM_FULL":
        return "full";
      case "CLIENT_UPGRADE_REQUIRED":
        return "upgrade_required";
      case "UNAUTHORIZED":
        return "unauthorized";
      default:
        return null;
    }
  }
  return null;
}

export function createDefaultMeetingPolicy(): MeetingControlPolicy {
  return {
    waiting_room_enabled: false,
    room_locked: false,
    screen_share_permission: "all",
    chat_permission: "all",
    camera_permission: "all",
    recording_permission: "all",
    annotation_permission: "all",
    self_unmute_allowed: true,
    mute_on_entry: false,
    require_meeting_control_protocol: false,
    meeting_status: "active",
    meeting_policy_revision: 0,
  };
}

export function createDefaultSelfPermissions(): PeerEffectivePermissions {
  return {
    can_chat: true,
    can_screen_share: true,
    can_camera: true,
    can_self_unmute: true,
    can_record: true,
    can_annotate: true,
    is_recording: false,
    audio_moderation_state: "normal",
    audio_mute_epoch: 0,
    unmute_request_epoch: 0,
    camera_request_epoch: 0,
    camera_enable_requested: false,
    unmute_request_pending: false,
    screen_share_request_pending: false,
    camera_allowed: null,
    screen_share_allowed: null,
    chat_allowed: null,
  };
}

export function createDefaultMeetingControlSnapshot(role: PeerRole = "participant"): MeetingControlSnapshot {
  return {
    policy: createDefaultMeetingPolicy(),
    self_role: role,
    self_permissions: createDefaultSelfPermissions(),
    waiting_count: 0,
    waiting_requests: [],
    active_recorders: [],
  };
}

/**
 * Unified client-side Meeting Control state & policy enforcer (v0.6.4).
 *
 * Hardened Invariants:
 *  - P2-01: Validates `meeting_policy_revision` STRICTLY BEFORE mutating `peerSnapshotsById` or
 *    any policy state; missing/0 revision can NEVER downgrade a positive revision.
 *  - P2-02: Separates one-shot mute command (`audio_mute_epoch`) from persistent self-unmute
 *    restriction (`can_self_unmute`) so participants who unmute themselves when allowed are
 *    NEVER re-muted on subsequent heartbeats/polls.
 *  - P2-03: Enforces receiver-side permissions for remote chat, audio, camera, and screen share.
 *  - P2-06: Surfaces rotated `host_recovery_token` exclusively to the promoted host.
 */
export class MeetingControlController {
  private readonly events: MeetingControlEvents;
  private snapshot: MeetingControlSnapshot = createDefaultMeetingControlSnapshot();
  private peerSnapshotsById = new Map<string, PeerSnapshot>();
  private historicalManagerPeerIds = new Set<string>();
  private highestRevision = 0;
  private seenWaitingRequestIds = new Set<string>();
  private lastAudioModState: AudioModerationState = "normal";
  private lastAppliedAudioMuteEpoch = 0;
  private lastSeenUnmuteRequestEpoch = 0;
  private lastSeenCameraRequestEpoch = 0;
  private lastCameraEnableRequested = false;
  private lastDeliveredRecoveryToken = "";

  constructor(events: MeetingControlEvents = {}) {
    this.events = events;
  }

  public get currentSnapshot(): MeetingControlSnapshot {
    return this.snapshot;
  }

  public get currentRevision(): number {
    return this.highestRevision;
  }

  public get selfRole(): PeerRole {
    return this.snapshot.self_role;
  }

  public get isHost(): boolean {
    return this.snapshot.self_role === "host";
  }

  public get isHostOrCohost(): boolean {
    return this.snapshot.self_role === "host" || this.snapshot.self_role === "cohost";
  }

  public get canSendChat(): boolean {
    return this.snapshot.policy.meeting_status === "active" && this.snapshot.self_permissions.can_chat;
  }

  public get canUseCamera(): boolean {
    return this.snapshot.policy.meeting_status === "active" && this.snapshot.self_permissions.can_camera;
  }

  public get canShareScreen(): boolean {
    return this.snapshot.policy.meeting_status === "active" && this.snapshot.self_permissions.can_screen_share;
  }

  public get canSelfUnmute(): boolean {
    return this.snapshot.policy.meeting_status === "active" && this.snapshot.self_permissions.can_self_unmute;
  }

  public get canRecord(): boolean {
    return this.snapshot.policy.meeting_status === "active" && (this.snapshot.self_permissions.can_record ?? true);
  }

  public get canAnnotate(): boolean {
    return this.snapshot.policy.meeting_status === "active" && (this.snapshot.self_permissions.can_annotate ?? true);
  }

  public get activeRecorders(): Array<{ peer_id: string; display_name: string }> {
    return this.snapshot.active_recorders ?? [];
  }

  public getPeerSnapshot(peerId: string): PeerSnapshot | undefined {
    return this.peerSnapshotsById.get(peerId);
  }

  public getAllPeerSnapshots(): PeerSnapshot[] {
    return Array.from(this.peerSnapshotsById.values());
  }

  public isRemotePeerAllowedToSendChat(senderPeerId: string): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") {
      return false;
    }
    if (policy.chat_permission === "disabled") {
      return false;
    }
    const peer = this.peerSnapshotsById.get(senderPeerId);
    if (!peer) {
      return false;
    }
    if (typeof peer.can_chat === "boolean") {
      return peer.can_chat;
    }
    if (peer.role === "host") return true;
    if (peer.role === "cohost") {
      return peer.chat_allowed !== null && peer.chat_allowed !== undefined
        ? peer.chat_allowed
        : policy.chat_permission === "all" || policy.chat_permission === "host_cohost";
    }
    return peer.chat_allowed !== null && peer.chat_allowed !== undefined
      ? peer.chat_allowed
      : policy.chat_permission === "all";
  }

  public isPeerAllowedToAnnotate(peerId: string, activePresenterPeerId?: string | null): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") return false;
    const annPolicy = policy.annotation_permission ?? "all";
    if (annPolicy === "disabled") return false;
    const peer = this.peerSnapshotsById.get(peerId);
    if (!peer) return false;
    if (peer.role === "host") return true;
    if (annPolicy === "presenter_only") {
      if (peer.annotation_allowed !== null && peer.annotation_allowed !== undefined) return peer.annotation_allowed;
      return peer.role === "cohost" || (Boolean(activePresenterPeerId) && activePresenterPeerId === peerId);
    }
    if (typeof peer.can_annotate === "boolean") return peer.can_annotate;
    if (peer.role === "cohost") {
      return peer.annotation_allowed !== null && peer.annotation_allowed !== undefined
        ? peer.annotation_allowed
        : annPolicy === "all" || annPolicy === "host_cohost";
    }
    return peer.annotation_allowed !== null && peer.annotation_allowed !== undefined
      ? peer.annotation_allowed
      : annPolicy === "all";
  }

  /** P2-01 (v0.7.12): Preserves knowledge of departed Host/Co-host peers within the current meeting session. */
  public wasPeerEverBoardManager(peerId: string): boolean {
    if (!peerId) return false;
    return this.historicalManagerPeerIds.has(peerId);
  }

  public isPeerAllowedToClearBoard(peerId: string, activePresenterPeerId?: string | null): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") return false;
    const peer = this.peerSnapshotsById.get(peerId);
    if (!peer) return false;
    if (peer.role === "host" || peer.role === "cohost") return true;
    return Boolean(activePresenterPeerId && activePresenterPeerId === peerId && this.isPeerAllowedToAnnotate(peerId, activePresenterPeerId));
  }

  /** P2-03 (v0.6.4): Receiver-side camera permission check for a remote peer. */
  public isRemotePeerAllowedCamera(peerId: string): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") return false;
    const peer = this.peerSnapshotsById.get(peerId);
    if (!peer) return false;
    if (typeof peer.can_camera === "boolean") return peer.can_camera;
    if (peer.role === "host") return true;
    if (peer.role === "cohost") {
      return peer.camera_allowed !== null && peer.camera_allowed !== undefined
        ? peer.camera_allowed
        : policy.camera_permission === "all" || policy.camera_permission === "host_cohost";
    }
    return peer.camera_allowed !== null && peer.camera_allowed !== undefined
      ? peer.camera_allowed
      : policy.camera_permission === "all";
  }

  /** P2-03 (v0.6.4): Receiver-side screen-share permission check for a remote peer. */
  public isRemotePeerAllowedScreenShare(peerId: string): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") return false;
    const peer = this.peerSnapshotsById.get(peerId);
    if (!peer) return false;
    if (typeof peer.can_screen_share === "boolean") return peer.can_screen_share;
    if (peer.role === "host") return true;
    if (peer.role === "cohost") {
      return peer.screen_share_allowed !== null && peer.screen_share_allowed !== undefined
        ? peer.screen_share_allowed
        : policy.screen_share_permission === "all" || policy.screen_share_permission === "host_cohost";
    }
    return peer.screen_share_allowed !== null && peer.screen_share_allowed !== undefined
      ? peer.screen_share_allowed
      : policy.screen_share_permission === "all";
  }

  /**
   * P2-03 (v0.6.4): Receiver-side audio permission check for a remote peer.
   * Blocks playback when meeting ended, peer is unknown, or peer is muted by host while
   * self-unmute is forbidden (prevents legacy/modified clients from talking while locked muted).
   */
  public isRemotePeerAllowedAudio(peerId: string): boolean {
    const policy = this.snapshot.policy;
    if (policy.meeting_status !== "active") return false;
    const peer = this.peerSnapshotsById.get(peerId);
    if (!peer) return false;
    if (peer.role === "host" || peer.role === "cohost") return true;
    const audioMod = peer.audio_moderation_state ?? "normal";
    const canUnmute =
      typeof peer.can_self_unmute === "boolean"
        ? peer.can_self_unmute
        : policy.self_unmute_allowed || audioMod === "unmute_requested";
    if (audioMod === "muted_by_host" && !canUnmute) {
      return false;
    }
    return true;
  }

  /**
   * Applies an authenticated server Meeting Control snapshot atomically.
   * P2-01 (v0.6.4): Revision gate runs FIRST before mutating `peerSnapshotsById` or any state!
   * Returns `true` ONLY when accepted, `false` when rejected as stale/missing-revision.
   */
  public applyServerSnapshot(
    next: MeetingControlSnapshot | undefined,
    peers?: PeerSnapshot[]
  ): boolean {
    if (!next) {
      // If a positive revision is already active, NEVER overwrite peers with an unversioned response!
      if (this.highestRevision > 0) {
        return false;
      }
      if (peers) {
        this.peerSnapshotsById.clear();
    this.historicalManagerPeerIds.clear();
        for (const p of peers) {
          this.peerSnapshotsById.set(p.peer_id, p);
      if (p.role === "host" || p.role === "cohost") {
        this.historicalManagerPeerIds.add(p.peer_id);
      }
        }
      }
      return true;
    }

    const nextRev = next.policy.meeting_policy_revision ?? 0;
    // Reject stale revisions AND reject revision <= 0 once any positive revision has been established!
    if (this.highestRevision > 0 && (nextRev <= 0 || nextRev < this.highestRevision)) {
      return false;
    }

    // Revision passed -> atomically replace peer snapshots + policy snapshot!
    if (peers) {
      this.peerSnapshotsById.clear();
      for (const p of peers) {
        this.peerSnapshotsById.set(p.peer_id, p);
      }
    }

    const prevCanCam = this.snapshot.self_permissions.can_camera;
    const prevCanShare = this.snapshot.self_permissions.can_screen_share;
    const prevAudioMod = this.lastAudioModState;
    const prevCamReq = this.lastCameraEnableRequested;

    this.highestRevision = Math.max(this.highestRevision, nextRev);
    this.snapshot = next;
    this.lastAudioModState = next.self_permissions.audio_moderation_state;
    this.lastCameraEnableRequested = next.self_permissions.camera_enable_requested;

    this.events.onSnapshotChanged?.(next);

    // P2-02 (v0.6.4): Fire one-shot force-mute STRICTLY once per new audio_mute_epoch!
    const nextMuteEpoch = next.self_permissions.audio_mute_epoch;
    if (typeof nextMuteEpoch === "number" && nextMuteEpoch > 0) {
      if (nextMuteEpoch > this.lastAppliedAudioMuteEpoch) {
        this.lastAppliedAudioMuteEpoch = nextMuteEpoch;
        if (next.self_permissions.audio_moderation_state === "muted_by_host") {
          this.events.onForceMuteAudio?.();
        }
      }
    } else if (
      next.self_permissions.audio_moderation_state === "muted_by_host" &&
      prevAudioMod !== "muted_by_host"
    ) {
      this.events.onForceMuteAudio?.();
    }

    // One-shot unmute request prompt (keyed by epoch if provided, else state transition)
    const nextUnmuteReqEpoch = next.self_permissions.unmute_request_epoch;
    if (typeof nextUnmuteReqEpoch === "number" && nextUnmuteReqEpoch > 0) {
      if (nextUnmuteReqEpoch > this.lastSeenUnmuteRequestEpoch) {
        this.lastSeenUnmuteRequestEpoch = nextUnmuteReqEpoch;
        if (next.self_permissions.audio_moderation_state === "unmute_requested") {
          this.events.onUnmuteRequestedByHost?.();
        }
      }
    } else if (
      next.self_permissions.audio_moderation_state === "unmute_requested" &&
      prevAudioMod !== "unmute_requested"
    ) {
      this.events.onUnmuteRequestedByHost?.();
    }

    if (!next.self_permissions.can_camera && prevCanCam) {
      this.events.onCameraRestricted?.();
    }

    const nextCamReqEpoch = next.self_permissions.camera_request_epoch;
    if (typeof nextCamReqEpoch === "number" && nextCamReqEpoch > 0) {
      if (nextCamReqEpoch > this.lastSeenCameraRequestEpoch) {
        this.lastSeenCameraRequestEpoch = nextCamReqEpoch;
        if (next.self_permissions.camera_enable_requested && next.self_permissions.can_camera) {
          this.events.onCameraEnableRequestedByHost?.();
        }
      }
    } else if (
      next.self_permissions.camera_enable_requested &&
      !prevCamReq &&
      next.self_permissions.can_camera
    ) {
      this.events.onCameraEnableRequestedByHost?.();
    }

    if (!next.self_permissions.can_screen_share && prevCanShare) {
      this.events.onScreenShareRestricted?.();
    }

    // P2-06 (v0.6.4): Deliver rotated host recovery token exclusively to the new Host
    if (
      next.self_role === "host" &&
      typeof next.host_recovery_token === "string" &&
      next.host_recovery_token !== "" &&
      next.host_recovery_token !== this.lastDeliveredRecoveryToken
    ) {
      this.lastDeliveredRecoveryToken = next.host_recovery_token;
      this.events.onHostRecoveryTokenReceived?.(next.host_recovery_token);
    }

    if (this.isHostOrCohost && Array.isArray(next.waiting_requests)) {
      const currentIds = new Set<string>();
      for (const req of next.waiting_requests) {
        currentIds.add(req.request_id);
        if (!this.seenWaitingRequestIds.has(req.request_id)) {
          this.seenWaitingRequestIds.add(req.request_id);
          this.events.onWaitingRequestArrived?.(req);
        }
      }
      for (const id of Array.from(this.seenWaitingRequestIds)) {
        if (!currentIds.has(id)) {
          this.seenWaitingRequestIds.delete(id);
        }
      }
    } else {
      this.seenWaitingRequestIds.clear();
    }

    return true;
  }

  public reset(role: PeerRole = "participant"): void {
    this.highestRevision = 0;
    this.peerSnapshotsById.clear();
    this.seenWaitingRequestIds.clear();
    this.lastAudioModState = "normal";
    this.lastAppliedAudioMuteEpoch = 0;
    this.lastSeenUnmuteRequestEpoch = 0;
    this.lastSeenCameraRequestEpoch = 0;
    this.lastCameraEnableRequested = false;
    this.lastDeliveredRecoveryToken = "";
    this.snapshot = createDefaultMeetingControlSnapshot(role);
    this.events.onSnapshotChanged?.(this.snapshot);
  }
}
