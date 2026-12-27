export type NetworkRoutingMode = "standard" | "private" | "closed";
export type IceTransportPolicyMode = "all" | "relay";

export interface NetworkPolicySummary {
  signaling: "self_hosted";
  stun: "google" | "self_hosted" | "disabled";
  media: "p2p_direct" | "p2p_with_turn" | "turn_relay_forced";
}

export type NetworkUiDisabledReason =
  | "config_locked"
  | "admin_unconfigured"
  | "setup_token_consumed"
  | null;

export interface NetworkPolicyPublic {
  ok?: boolean;
  mode: NetworkRoutingMode;
  policy_revision?: string;
  ice_transport_policy: IceTransportPolicyMode;
  force_turn_relay: boolean;
  external_stun_used: boolean;
  external_stun_urls: string[];
  stun_urls: string[];
  turn_enabled: boolean;
  turn_urls: string[];
  turn_ttl_sec: number;
  turn_secret_configured: boolean;
  source: "database" | "config";
  ui_editable?: boolean;
  ui_disabled_reason?: NetworkUiDisabledReason;
  admin_configured: boolean;
  admin_managed_by_config: boolean;
  admin_setup_available?: boolean;
  summary: NetworkPolicySummary;
  server_time?: number;
}

export interface NetworkPolicyCorruptInfo {
  error: string;
  message: string;
  policy_state: "corrupt" | "io_error";
  ui_editable: boolean;
  ui_disabled_reason?: NetworkUiDisabledReason;
  admin_configured: boolean;
  admin_managed_by_config: boolean;
  admin_setup_available: boolean;
}

export interface SaveNetworkConfigRequest {
  mode?: NetworkRoutingMode;
  stun_urls?: string[];
  turn_enabled?: boolean;
  turn_urls?: string[];
  turn_shared_secret?: string;
  clear_turn_secret?: boolean;
  turn_ttl_sec?: number;
  force_turn_relay?: boolean;
  reset_to_config?: boolean;
  admin_secret?: string;
  new_admin_secret?: string;
  setup_token?: string;
}

export interface RefreshIceResponse {
  ok: true;
  ice_servers: RTCIceServer[];
  ice_transport_policy: IceTransportPolicyMode;
  policy_revision: string;
  turn_expires_at: number | null;
  network_policy?: NetworkPolicyPublic;
  server_time: number;
}

export const MEETING_CONTROL_PROTOCOL_VERSION = 2;
export type PeerRole = "host" | "cohost" | "participant";
export interface ClientCapabilities {
  meeting_control_version: number;
}
export type TriPermissionScope = "all" | "host_cohost" | "host_only";
export type ChatPermissionScope = "all" | "host_cohost" | "host_only" | "disabled";
export type AnnotationPermissionScope = "all" | "presenter_only" | "host_cohost" | "host_only" | "disabled";
export type AudioModerationState = "normal" | "muted_by_host" | "unmute_requested";
export type MeetingStatus = "active" | "ended";
export type WaitingAdmissionStatus = "waiting" | "approved" | "redeemed" | "rejected" | "expired" | "cancelled" | "ended" | "admitted";
export type NegotiationRole = "polite" | "impolite";
export type PollCadence = "fast_signaling" | "idle_heartbeat";
export type StreamKind = "camera" | "screen";
export type SessionTerminationReason =
  | "kicked"
  | "room_closed"
  | "meeting_ended"
  | "moved_to_waiting_room"
  | "client_upgrade_required"
  | "unauthorized"
  | "policy_changed";

export interface PeerEffectivePermissions {
  can_chat: boolean;
  can_screen_share: boolean;
  can_camera: boolean;
  can_self_unmute: boolean;
  can_record?: boolean;
  can_annotate?: boolean;
  is_recording?: boolean;
  audio_moderation_state: AudioModerationState;
  audio_mute_epoch?: number;
  unmute_request_epoch?: number;
  camera_request_epoch?: number;
  camera_enable_requested: boolean;
  unmute_request_pending: boolean;
  screen_share_request_pending: boolean;
  camera_allowed: boolean | null;
  screen_share_allowed: boolean | null;
  chat_allowed: boolean | null;
  recording_allowed?: boolean | null;
  annotation_allowed?: boolean | null;
}

export interface MeetingControlPolicy {
  waiting_room_enabled: boolean;
  room_locked: boolean;
  screen_share_permission: TriPermissionScope;
  chat_permission: ChatPermissionScope;
  camera_permission: TriPermissionScope;
  recording_permission?: TriPermissionScope;
  annotation_permission?: AnnotationPermissionScope;
  self_unmute_allowed: boolean;
  mute_on_entry: boolean;
  require_meeting_control_protocol?: boolean;
  meeting_status: MeetingStatus;
  meeting_policy_revision: number;
}

export interface WaitingRoomRequest {
  request_id: string;
  display_name: string;
  status: string;
  created_at: number;
  expires_at: number;
}

export interface MeetingControlSnapshot {
  policy: MeetingControlPolicy;
  self_role: PeerRole;
  self_permissions: PeerEffectivePermissions;
  waiting_count: number;
  waiting_requests: WaitingRoomRequest[];
  active_recorders?: Array<{ peer_id: string; display_name: string }>;
  collab_authz_epoch?: number;
  collab_keys?: Array<{ peer_id: string; public_key: string; issued_at: number }>;
  collab_receipts_total?: number;
  collab_receipts_latest_seq?: number;
  collab_receipts?: Array<{
    seq?: number;
    receipt_id: string;
    room_id: string;
    target_id: string;
    actor_peer_id: string;
    role_at_op: "host" | "cohost" | "presenter";
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    board_epoch: number;
    detail: string;
    authz_epoch: number;
    issued_at: number;
  }>;
  auth_lease_ttl_sec?: number;
  host_recovery_token?: string;
}

export interface MovedToWaitingRoomHandoff {
  room_id: string;
  title: string;
  request_id: string;
  waiting_token: string;
}

export interface PeerSnapshot {
  peer_id: string;
  display_name: string;
  role: PeerRole;
  joined_at?: number;
  last_seen_at?: number;
  peer_policy_revision?: number;
  can_chat?: boolean;
  can_screen_share?: boolean;
  can_camera?: boolean;
  can_self_unmute?: boolean;
  can_record?: boolean;
  can_annotate?: boolean;
  is_recording?: boolean;
  recording_allowed?: boolean | null;
  annotation_allowed?: boolean | null;
  audio_moderation_state?: AudioModerationState;
  audio_mute_epoch?: number;
  unmute_request_epoch?: number;
  camera_request_epoch?: number;
  camera_enable_requested?: boolean;
  unmute_request_pending?: boolean;
  screen_share_request_pending?: boolean;
  camera_allowed?: boolean | null;
  screen_share_allowed?: boolean | null;
  chat_allowed?: boolean | null;
}

export interface PeerState {
  peer_id: string;
  display_name: string;
  role: PeerRole;
  audio_muted: boolean;
  video_muted: boolean;
  screen_sharing: boolean;
  hand_raised: boolean;
  dc_connected: boolean;
}

export interface ReconcileDiff {
  added_peer_ids: string[];
  removed_peer_ids: string[];
}

export type SignalType = "offer" | "answer" | "ice" | "renegotiate" | "bye";
export type SignalHandleResult =
  | "handled"
  | "obsolete"
  | "deferred"
  | "retry_required"
  | "unrecoverable";

export interface PeerIceBufferStats {
  pendingCount: number;
  futureGenCount: number;
  totalCandidateCount: number;
  totalBytes: number;
}

export interface SdpSignalPayload {
  sdp: string;
  type: "offer" | "answer";
  generation: number;
  protocol_version: number;
  capabilities?: string[];
}

export interface IceSignalPayload {
  candidate: RTCIceCandidateInit;
  generation: number;
}

export interface ByeSignalPayload {
  generation: number;
  reason?: string;
}

export type SignalPayload =
  | SdpSignalPayload
  | IceSignalPayload
  | ByeSignalPayload
  | Record<string, unknown>;

export interface IncomingSignal {
  id: number;
  from_peer_id: string;
  type: SignalType;
  payload: SignalPayload;
  created_at: number;
}

export type DataChannelMessage =
  | {
      type: "chat";
      id: string;
      sender_id: string;
      text: string;
      sent_at_ms: number;
    }
  | {
      type: "media_state";
      peer_id: string;
      audio_muted: boolean;
      video_muted: boolean;
      screen_sharing: boolean;
    }
  | {
      type: "stream_meta";
      peer_id: string;
      stream_id: string;
      kind: StreamKind;
      active: boolean;
    }
  | {
      type: "hand_raise";
      peer_id: string;
      raised: boolean;
    }
  | {
      type: "reaction";
      peer_id: string;
      emoji: string;
      sent_at_ms: number;
    }
  | {
      type: "sync_request";
      requester_id: string;
    }
  | {
      type: "signal_wake";
      peer_id: string;
      generation: number;
    }
  | {
      type: "control_sync";
      peer_id: string;
      meeting_policy_revision: number;
    }
  | {
      type: "collab_op";
      peer_id: string;
      payload: string;
    };

export interface PreflightResponse {
  ok: boolean;
  ready: boolean;
  checks: {
    php_version: { ok: boolean; value: string; required: string };
    pdo_sqlite: { ok: boolean };
    mbstring: { ok: boolean; recommended: boolean };
    https: { ok: boolean; note: string };
    sqlite_wal: { ok: boolean; mode: string; error: string };
    storage_protection: {
      ok: boolean;
      outside_webroot: boolean;
      mode: string;
      note: string;
    };
  };
  network_policy?: NetworkPolicyPublic | null;
  server_time: number;
}

export interface CreateRoomMeetingOptions {
  waiting_room_enabled?: boolean;
  mute_on_entry?: boolean;
  screen_share_permission?: TriPermissionScope;
  chat_permission?: ChatPermissionScope;
  camera_permission?: TriPermissionScope;
  recording_permission?: TriPermissionScope;
  annotation_permission?: AnnotationPermissionScope;
  self_unmute_allowed?: boolean;
  require_meeting_control_protocol?: boolean;
}

export interface CreateRoomResponse {
  ok: true;
  room_id: string;
  title: string;
  host_secret: string;
  requires_passcode: boolean;
  waiting_room_enabled?: boolean;
  max_peers: number;
  mode: "p2p" | "sfu";
  meeting_policy?: MeetingControlPolicy;
  server_time: number;
}

export interface WaitingRoomJoinResponse {
  ok: true;
  admission_status: "waiting";
  request_id: string;
  waiting_token: string;
  room_id: string;
  title: string;
  display_name: string;
  expires_at: number;
  poll_interval_ms: number;
  server_time: number;
}

export interface WaitingStatusResponse {
  ok: true;
  room_id: string;
  title: string;
  request_id: string;
  display_name?: string;
  admission_status: WaitingAdmissionStatus;
  redeem_recoverable?: boolean;
  reason?: string | null;
  admission_expires_at?: number | null;
  poll_interval_ms?: number;
  server_time: number;
}

export interface CollabReceiptWire {
  seq?: number;
  receipt_id: string;
  room_id: string;
  target_id: string;
  actor_peer_id: string;
  role_at_op: "host" | "cohost" | "presenter";
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  board_epoch: number;
  detail: string;
  authz_epoch: number;
  issued_at: number;
}

export interface RoomControlResponse {
  receipt?: CollabReceiptWire;
  receipts?: CollabReceiptWire[];
  missing_ids?: string[];
  next_after_seq?: number;
  has_more?: boolean;
  ok: true;
  locked?: boolean;
  meeting_status?: MeetingStatus;
  policy_revision?: string;
  meeting_policy_revision?: number;
  meeting_control?: MeetingControlSnapshot;
  auth_lease_ttl_sec?: number;
  peers?: PeerSnapshot[];
  waiting_requests?: WaitingRoomRequest[];
  kicked_peer_id?: string;
  moved_peer_id?: string;
  approved_request_id?: string;
  approved_request_ids?: string[];
  rejected_request_id?: string;
  server_time: number;
}

export interface JoinRoomResponse {
  ok: true;
  admission_status?: "admitted";
  room_id: string;
  title: string;
  peer_id: string;
  token: string;
  role: PeerRole;
  mode: "p2p" | "sfu";
  locked: boolean;
  peers: PeerSnapshot[];
  ice_servers: RTCIceServer[];
  ice_transport_policy?: IceTransportPolicyMode;
  policy_revision?: string;
  meeting_policy_revision?: number;
  meeting_control?: MeetingControlSnapshot;
  auth_lease_ttl_sec?: number;
  host_recovery_token?: string;
  turn_expires_at?: number | null;
  network_policy?: NetworkPolicyPublic;
  sfu: { enabled: boolean; endpoint?: string };
  poll_interval_ms: number;
  heartbeat_interval_ms: number;
  server_time: number;
}

export interface PollSignalsResponse {
  ok: true;
  signals: IncomingSignal[];
  last_id: number;
  peers: PeerSnapshot[];
  locked: boolean;
  policy_revision?: string;
  meeting_policy_revision?: number;
  meeting_control?: MeetingControlSnapshot;
  auth_lease_ttl_sec?: number;
  server_time: number;
}

export interface HeartbeatResponse {
  ok: true;
  peers: PeerSnapshot[];
  locked: boolean;
  pending_signals?: number;
  policy_revision?: string;
  meeting_policy_revision?: number;
  meeting_control?: MeetingControlSnapshot;
  auth_lease_ttl_sec?: number;
  server_time: number;
}

export type CandidateRouteClass =
  | "direct-host"
  | "stun-p2p"
  | "turn-relay"
  | "unknown";

export interface PeerTelemetry {
  peerId: string;
  generation: number;
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  dcConnected: boolean;
  routeClass: CandidateRouteClass;
  currentRoundTripTimeMs: number | null;
}

export interface LocalMediaFlags {
  audioMuted: boolean;
  videoMuted: boolean;
  screenSharing: boolean;
}
