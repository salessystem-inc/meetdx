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

export type PeerRole = "host" | "participant";
export type NegotiationRole = "polite" | "impolite";
export type PollCadence = "fast_signaling" | "idle_heartbeat";
export type StreamKind = "camera" | "screen";
export type SessionTerminationReason = "kicked" | "room_closed" | "unauthorized" | "policy_changed";

export interface PeerSnapshot {
  peer_id: string;
  display_name: string;
  role: PeerRole;
  joined_at?: number;
  last_seen_at?: number;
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

export interface CreateRoomResponse {
  ok: true;
  room_id: string;
  title: string;
  host_secret: string;
  requires_passcode: boolean;
  max_peers: number;
  mode: "p2p" | "sfu";
  server_time: number;
}

export interface JoinRoomResponse {
  ok: true;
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
  server_time: number;
}

export interface HeartbeatResponse {
  ok: true;
  peers: PeerSnapshot[];
  locked: boolean;
  pending_signals?: number;
  policy_revision?: string;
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
