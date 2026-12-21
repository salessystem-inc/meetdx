import type {
  DataChannelMessage,
  NegotiationRole,
  PeerSnapshot,
  PeerState,
  PollCadence,
  ReconcileDiff,
} from "./types";

export interface RoomSessionCore {
  reconcilePeers(peers: PeerSnapshot[]): ReconcileDiff;
  setDcConnected(peerId: string, connected: boolean): void;
  applyDcMessageFrom(fromPeerId: string, raw: string): DataChannelMessage;
  recommendedCadence(): PollCadence;
  peersSnapshot(): PeerState[];
  dispose(): void;
}

export interface CoreRuntime {
  readonly isWasm: boolean;
  validateRoomId(input: string): string;
  negotiationRole(localPeerId: string, remotePeerId: string): NegotiationRole;
  serializeDcMessage(msg: DataChannelMessage): string;
  parseDcMessage(raw: string): DataChannelMessage;
  createRoomSession(roomId: string, localPeerId: string): RoomSessionCore;
}

interface WasmModuleShape {
  default: () => Promise<unknown>;
  wasm_validate_room_id(input: string): string;
  wasm_negotiation_role(localPeerId: string, remotePeerId: string): NegotiationRole;
  wasm_serialize_dc_message(msg: DataChannelMessage): string;
  wasm_parse_dc_message(raw: string): DataChannelMessage;
  WasmRoomSession: new (
    roomId: string,
    localPeerId: string
  ) => {
    reconcile_peers(peers: PeerSnapshot[]): ReconcileDiff;
    set_dc_connected(peerId: string, connected: boolean): void;
    apply_dc_message_from(fromPeerId: string, raw: string): DataChannelMessage;
    recommended_cadence(): PollCadence;
    peers_snapshot(): PeerState[];
    free(): void;
  };
}

export function claimedSenderOf(msg: DataChannelMessage): string {
  switch (msg.type) {
    case "chat":
      return msg.sender_id;
    case "sync_request":
      return msg.requester_id;
    case "media_state":
    case "stream_meta":
    case "hand_raise":
    case "reaction":
    case "signal_wake":
      return msg.peer_id;
  }
}

export function assertDcSenderMatches(
  expectedPeerId: string,
  msg: DataChannelMessage
): void {
  const claimed = claimedSenderOf(msg);
  if (!expectedPeerId || claimed !== expectedPeerId) {
    throw new Error(
      `DataChannel sender mismatch: expected '${expectedPeerId}', got '${claimed}'`
    );
  }
}

export function createFallbackCoreRuntime(): CoreRuntime {
  const ROOM_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;

  const parseDcMessage = (raw: string): DataChannelMessage => {
    if (raw.length > 16 * 1024) {
      throw new Error("DataChannel payload exceeds size limit");
    }
    const msg = JSON.parse(raw) as DataChannelMessage;
    if (msg.type === "chat" && (msg.text.trim().length === 0 || msg.text.length > 2000)) {
      throw new Error("Chat message is empty or too long");
    }
    return msg;
  };

  return {
    isWasm: false,
    validateRoomId(input: string): string {
      const trimmed = input.trim();
      if (!ROOM_ID_RE.test(trimmed)) {
        throw new Error("Invalid room_id format");
      }
      return trimmed;
    },
    negotiationRole(localPeerId: string, remotePeerId: string): NegotiationRole {
      if (!localPeerId || !remotePeerId || localPeerId === remotePeerId) {
        throw new Error("Peer IDs must be non-empty and distinct");
      }
      return localPeerId < remotePeerId ? "polite" : "impolite";
    },
    serializeDcMessage(msg: DataChannelMessage): string {
      if (msg.type === "chat" && (msg.text.trim().length === 0 || msg.text.length > 2000)) {
        throw new Error("Chat message is empty or too long");
      }
      const json = JSON.stringify(msg);
      if (json.length > 16 * 1024) {
        throw new Error("DataChannel payload exceeds size limit");
      }
      return json;
    },
    parseDcMessage,
    createRoomSession(_roomId: string, localPeerId: string): RoomSessionCore {
      const peers = new Map<string, PeerState>();
      const connectedDcs = new Set<string>();

      return {
        reconcilePeers(snapshots: PeerSnapshot[]): ReconcileDiff {
          const incoming = new Set<string>();
          const added_peer_ids: string[] = [];

          for (const snap of snapshots) {
            incoming.add(snap.peer_id);
            const existing = peers.get(snap.peer_id);
            if (existing) {
              existing.display_name = snap.display_name;
              existing.role = snap.role;
            } else {
              const isLocal = snap.peer_id === localPeerId;
              peers.set(snap.peer_id, {
                peer_id: snap.peer_id,
                display_name: snap.display_name,
                role: snap.role,
                audio_muted: false,
                video_muted: false,
                screen_sharing: false,
                hand_raised: false,
                dc_connected: isLocal || connectedDcs.has(snap.peer_id),
              });
              if (!isLocal) added_peer_ids.push(snap.peer_id);
            }
          }

          const removed_peer_ids: string[] = [];
          for (const id of peers.keys()) {
            if (!incoming.has(id)) {
              removed_peer_ids.push(id);
            }
          }
          for (const id of removed_peer_ids) {
            peers.delete(id);
            connectedDcs.delete(id);
          }

          return { added_peer_ids, removed_peer_ids };
        },
        setDcConnected(peerId: string, connected: boolean): void {
          if (peerId === localPeerId) return;
          if (connected) connectedDcs.add(peerId);
          else connectedDcs.delete(peerId);
          const peer = peers.get(peerId);
          if (peer) peer.dc_connected = connected;
        },
        applyDcMessageFrom(fromPeerId: string, raw: string): DataChannelMessage {
          const msg = parseDcMessage(raw);
          assertDcSenderMatches(fromPeerId, msg);
          if (msg.type === "media_state") {
            const peer = peers.get(msg.peer_id);
            if (peer) {
              peer.audio_muted = msg.audio_muted;
              peer.video_muted = msg.video_muted;
              peer.screen_sharing = msg.screen_sharing;
            }
          } else if (msg.type === "stream_meta" && msg.kind === "screen") {
            const peer = peers.get(msg.peer_id);
            if (peer) peer.screen_sharing = msg.active;
          } else if (msg.type === "hand_raise") {
            const peer = peers.get(msg.peer_id);
            if (peer) peer.hand_raised = msg.raised;
          }
          return msg;
        },
        recommendedCadence(): PollCadence {
          for (const peer of peers.values()) {
            if (peer.peer_id !== localPeerId && !peer.dc_connected) {
              return "fast_signaling";
            }
          }
          return "idle_heartbeat";
        },
        peersSnapshot(): PeerState[] {
          return Array.from(peers.values());
        },
        dispose(): void {
          peers.clear();
          connectedDcs.clear();
        },
      };
    },
  };
}

export async function loadCoreRuntime(): Promise<CoreRuntime> {
  try {
    const wasmPath = "../wasm/meetdx_core.js";
    const mod = (await import(/* @vite-ignore */ wasmPath)) as unknown as WasmModuleShape;
    await mod.default();

    return {
      isWasm: true,
      validateRoomId: (input) => mod.wasm_validate_room_id(input),
      negotiationRole: (localId, remoteId) =>
        mod.wasm_negotiation_role(localId, remoteId),
      serializeDcMessage: (msg) => mod.wasm_serialize_dc_message(msg),
      parseDcMessage: (raw) => mod.wasm_parse_dc_message(raw),
      createRoomSession(roomId: string, localPeerId: string): RoomSessionCore {
        const inner = new mod.WasmRoomSession(roomId, localPeerId);
        return {
          reconcilePeers: (peers) => inner.reconcile_peers(peers),
          setDcConnected: (peerId, connected) =>
            inner.set_dc_connected(peerId, connected),
          applyDcMessageFrom: (fromPeerId, raw) =>
            inner.apply_dc_message_from(fromPeerId, raw),
          recommendedCadence: () => inner.recommended_cadence(),
          peersSnapshot: () => inner.peers_snapshot(),
          dispose: () => inner.free(),
        };
      },
    };
  } catch {
    return createFallbackCoreRuntime();
  }
}
