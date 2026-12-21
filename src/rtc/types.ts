export type PeerRole = "host" | "participant";
export type NegotiationRole = "polite" | "impolite";
export type PollCadence = "fast_signaling" | "idle_heartbeat";
export type StreamKind = "camera" | "screen";
export type SessionTerminationReason = "kicked" | "room_closed" | "unauthorized";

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
  server_time: number;
}

export interface HeartbeatResponse {
  ok: true;
  peers: PeerSnapshot[];
  locked: boolean;
  pending_signals?: number;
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
