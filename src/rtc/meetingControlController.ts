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
}

export function createDefaultMeetingPolicy(): MeetingControlPolicy {
  return {
    waiting_room_enabled: false,
    room_locked: false,
    screen_share_permission: "all",
    chat_permission: "all",
    camera_permission: "all",
    self_unmute_allowed: true,
    mute_on_entry: false,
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
    audio_moderation_state: "normal",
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
  };
}

export class MeetingControlController {
  private readonly events: MeetingControlEvents;
  private snapshot: MeetingControlSnapshot = createDefaultMeetingControlSnapshot();
  private peerSnapshotsById = new Map<string, PeerSnapshot>();
  private highestRevision = 0;
  private seenWaitingRequestIds = new Set<string>();
  private lastAudioModState: AudioModerationState = "normal";
  private lastCameraEnableRequested = false;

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

  public applyServerSnapshot(
    next: MeetingControlSnapshot | undefined,
    peers?: PeerSnapshot[]
  ): boolean {
    if (peers) {
      this.peerSnapshotsById.clear();
      for (const p of peers) {
        this.peerSnapshotsById.set(p.peer_id, p);
      }
    }
    if (!next) {
      return false;
    }
    const nextRev = next.policy.meeting_policy_revision ?? 0;
    if (nextRev > 0 && nextRev < this.highestRevision) {
      return false;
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

    if (next.self_permissions.audio_moderation_state === "muted_by_host" && prevAudioMod !== "muted_by_host") {
      this.events.onForceMuteAudio?.();
    }
    if (
      next.self_permissions.audio_moderation_state === "unmute_requested" &&
      prevAudioMod !== "unmute_requested"
    ) {
      this.events.onUnmuteRequestedByHost?.();
    }
    if (!next.self_permissions.can_camera && prevCanCam) {
      this.events.onCameraRestricted?.();
    }
    if (next.self_permissions.camera_enable_requested && !prevCamReq && next.self_permissions.can_camera) {
      this.events.onCameraEnableRequestedByHost?.();
    }
    if (!next.self_permissions.can_screen_share && prevCanShare) {
      this.events.onScreenShareRestricted?.();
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
    this.lastCameraEnableRequested = false;
    this.snapshot = createDefaultMeetingControlSnapshot(role);
    this.events.onSnapshotChanged?.(this.snapshot);
  }
}
