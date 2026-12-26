use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::protocol::{validate_dc_sender, CoreError, DataChannelMessage, PeerRole, StreamKind};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerSnapshot {
    pub peer_id: String,
    pub display_name: String,
    pub role: PeerRole,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeerState {
    pub peer_id: String,
    pub display_name: String,
    pub role: PeerRole,
    pub audio_muted: bool,
    pub video_muted: bool,
    pub screen_sharing: bool,
    pub hand_raised: bool,
    pub dc_connected: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcileDiff {
    pub added_peer_ids: Vec<String>,
    pub removed_peer_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PollCadence {
    FastSignaling,
    IdleHeartbeat,
}

#[derive(Debug, Clone)]
pub struct RoomState {
    room_id: String,
    local_peer_id: String,
    peers: BTreeMap<String, PeerState>,
    connected_dcs: BTreeSet<String>,
}

impl RoomState {
    pub fn new(room_id: String, local_peer_id: String) -> Self {
        Self {
            room_id,
            local_peer_id,
            peers: BTreeMap::new(),
            connected_dcs: BTreeSet::new(),
        }
    }

    pub fn room_id(&self) -> &str {
        &self.room_id
    }

    pub fn local_peer_id(&self) -> &str {
        &self.local_peer_id
    }

    pub fn reconcile_peers(&mut self, snapshots: &[PeerSnapshot]) -> ReconcileDiff {
        let mut incoming_ids = BTreeSet::new();
        let mut added_peer_ids = Vec::new();

        for snap in snapshots {
            incoming_ids.insert(snap.peer_id.clone());
            if let Some(existing) = self.peers.get_mut(&snap.peer_id) {
                existing.display_name = snap.display_name.clone();
                existing.role = snap.role;
            } else {
                let is_local = snap.peer_id == self.local_peer_id;
                let dc_connected = is_local || self.connected_dcs.contains(&snap.peer_id);
                self.peers.insert(
                    snap.peer_id.clone(),
                    PeerState {
                        peer_id: snap.peer_id.clone(),
                        display_name: snap.display_name.clone(),
                        role: snap.role,
                        audio_muted: false,
                        video_muted: false,
                        screen_sharing: false,
                        hand_raised: false,
                        dc_connected,
                    },
                );
                if !is_local {
                    added_peer_ids.push(snap.peer_id.clone());
                }
            }
        }

        let removed_peer_ids: Vec<String> = self
            .peers
            .keys()
            .filter(|id| !incoming_ids.contains(*id))
            .cloned()
            .collect();

        for id in &removed_peer_ids {
            self.peers.remove(id);
            self.connected_dcs.remove(id);
        }

        ReconcileDiff {
            added_peer_ids,
            removed_peer_ids,
        }
    }

    pub fn set_dc_connected(&mut self, peer_id: &str, connected: bool) {
        if peer_id == self.local_peer_id {
            return;
        }
        if connected {
            self.connected_dcs.insert(peer_id.to_string());
        } else {
            self.connected_dcs.remove(peer_id);
        }
        if let Some(peer) = self.peers.get_mut(peer_id) {
            peer.dc_connected = connected;
        }
    }

    /// Validates that the message sender matches `from_peer_id` before updating room state.
    pub fn apply_dc_message_from(
        &mut self,
        from_peer_id: &str,
        msg: &DataChannelMessage,
    ) -> Result<(), CoreError> {
        validate_dc_sender(from_peer_id, msg)?;
        self.apply_dc_message(msg);
        Ok(())
    }

    pub fn apply_dc_message(&mut self, msg: &DataChannelMessage) {
        match msg {
            DataChannelMessage::MediaState {
                peer_id,
                audio_muted,
                video_muted,
                screen_sharing,
            } => {
                if let Some(peer) = self.peers.get_mut(peer_id) {
                    peer.audio_muted = *audio_muted;
                    peer.video_muted = *video_muted;
                    peer.screen_sharing = *screen_sharing;
                }
            }
            DataChannelMessage::StreamMeta {
                peer_id,
                kind,
                active,
                ..
            } => {
                if *kind == StreamKind::Screen {
                    if let Some(peer) = self.peers.get_mut(peer_id) {
                        peer.screen_sharing = *active;
                    }
                }
            }
            DataChannelMessage::HandRaise { peer_id, raised } => {
                if let Some(peer) = self.peers.get_mut(peer_id) {
                    peer.hand_raised = *raised;
                }
            }
            DataChannelMessage::Chat { .. }
            | DataChannelMessage::Reaction { .. }
            | DataChannelMessage::SyncRequest { .. }
            | DataChannelMessage::SignalWake { .. }
            | DataChannelMessage::ControlSync { .. }
            | DataChannelMessage::CollabOp { .. } => {}
        }
    }

    pub fn recommended_cadence(&self) -> PollCadence {
        let has_unconnected_remote = self
            .peers
            .values()
            .any(|p| p.peer_id != self.local_peer_id && !p.dc_connected);

        if has_unconnected_remote {
            PollCadence::FastSignaling
        } else {
            PollCadence::IdleHeartbeat
        }
    }

    pub fn peers_snapshot(&self) -> Vec<PeerState> {
        self.peers.values().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        determine_negotiation_role, parse_dc_message, serialize_dc_message, validate_room_id,
        NegotiationRole,
    };

    #[test]
    fn room_id_validation_matches_php_rules() {
        assert_eq!(validate_room_id("abc-1234-xyz").unwrap(), "abc-1234-xyz");
        assert_eq!(validate_room_id("  room_01  ").unwrap(), "room_01");
        assert_eq!(validate_room_id("ab"), Err(CoreError::InvalidRoomId));
        assert_eq!(
            validate_room_id("../etc/passwd"),
            Err(CoreError::InvalidRoomId)
        );
    }

    #[test]
    fn negotiation_roles_are_always_opposite() {
        let a_to_b = determine_negotiation_role("peer_a", "peer_b").unwrap();
        let b_to_a = determine_negotiation_role("peer_b", "peer_a").unwrap();
        assert_eq!(a_to_b, NegotiationRole::Polite);
        assert_eq!(b_to_a, NegotiationRole::Impolite);
        assert_eq!(
            determine_negotiation_role("peer_a", "peer_a"),
            Err(CoreError::InvalidPeerPair)
        );
    }

    #[test]
    fn datachannel_message_roundtrip_including_v020_types() {
        let messages = vec![
            DataChannelMessage::Chat {
                id: "m1".into(),
                sender_id: "peer_a".into(),
                text: "こんにちは MeetDX".into(),
                sent_at_ms: 1_700_000_000_000,
            },
            DataChannelMessage::StreamMeta {
                peer_id: "peer_a".into(),
                stream_id: "stream-screen-1".into(),
                kind: StreamKind::Screen,
                active: true,
            },
            DataChannelMessage::SignalWake {
                peer_id: "peer_a".into(),
                generation: 2,
            },
        ];

        for msg in messages {
            let raw = serialize_dc_message(&msg).unwrap();
            let parsed = parse_dc_message(&raw).unwrap();
            assert_eq!(msg, parsed);
        }
    }

    #[test]
    fn rejects_spoofed_datachannel_sender_across_all_message_types() {
        let mut state = RoomState::new("room-sec".into(), "p_local".into());
        state.reconcile_peers(&[
            PeerSnapshot {
                peer_id: "p_local".into(),
                display_name: "Me".into(),
                role: PeerRole::Host,
            },
            PeerSnapshot {
                peer_id: "p_alice".into(),
                display_name: "Alice".into(),
                role: PeerRole::Participant,
            },
            PeerSnapshot {
                peer_id: "p_mallory".into(),
                display_name: "Mallory".into(),
                role: PeerRole::Participant,
            },
        ]);

        let spoofed_cases = vec![
            DataChannelMessage::Chat {
                id: "c1".into(),
                sender_id: "p_alice".into(),
                text: "spoofed".into(),
                sent_at_ms: 1,
            },
            DataChannelMessage::MediaState {
                peer_id: "p_alice".into(),
                audio_muted: true,
                video_muted: true,
                screen_sharing: true,
            },
            DataChannelMessage::StreamMeta {
                peer_id: "p_alice".into(),
                stream_id: "s1".into(),
                kind: StreamKind::Screen,
                active: true,
            },
            DataChannelMessage::HandRaise {
                peer_id: "p_alice".into(),
                raised: true,
            },
            DataChannelMessage::Reaction {
                peer_id: "p_alice".into(),
                emoji: "👍".into(),
                sent_at_ms: 1,
            },
            DataChannelMessage::SyncRequest {
                requester_id: "p_alice".into(),
            },
            DataChannelMessage::SignalWake {
                peer_id: "p_alice".into(),
                generation: 1,
            },
        ];

        for msg in spoofed_cases {
            let err = state.apply_dc_message_from("p_mallory", &msg).unwrap_err();
            assert!(matches!(err, CoreError::SenderMismatch { .. }));
        }

        // Alice's state must remain untouched by Mallory's spoofed messages
        let alice = state
            .peers_snapshot()
            .into_iter()
            .find(|p| p.peer_id == "p_alice")
            .unwrap();
        assert!(!alice.audio_muted);
        assert!(!alice.video_muted);
        assert!(!alice.screen_sharing);
        assert!(!alice.hand_raised);

        // Authentic message from Alice succeeds
        state
            .apply_dc_message_from(
                "p_alice",
                &DataChannelMessage::HandRaise {
                    peer_id: "p_alice".into(),
                    raised: true,
                },
            )
            .unwrap();
        let alice_after = state
            .peers_snapshot()
            .into_iter()
            .find(|p| p.peer_id == "p_alice")
            .unwrap();
        assert!(alice_after.hand_raised);
    }

    #[test]
    fn room_state_reconciles_peers_and_switches_cadence() {
        let mut state = RoomState::new("abc-1234-xyz".into(), "p_local".into());
        assert_eq!(state.room_id(), "abc-1234-xyz");
        assert_eq!(state.local_peer_id(), "p_local");
        assert_eq!(state.recommended_cadence(), PollCadence::IdleHeartbeat);

        let diff1 = state.reconcile_peers(&[
            PeerSnapshot {
                peer_id: "p_local".into(),
                display_name: "Me".into(),
                role: PeerRole::Host,
            },
            PeerSnapshot {
                peer_id: "p_remote".into(),
                display_name: "Guest".into(),
                role: PeerRole::Participant,
            },
        ]);
        assert_eq!(diff1.added_peer_ids, vec!["p_remote"]);
        assert!(diff1.removed_peer_ids.is_empty());
        assert_eq!(state.recommended_cadence(), PollCadence::FastSignaling);

        state.set_dc_connected("p_remote", true);
        assert_eq!(state.recommended_cadence(), PollCadence::IdleHeartbeat);

        state
            .apply_dc_message_from(
                "p_remote",
                &DataChannelMessage::StreamMeta {
                    peer_id: "p_remote".into(),
                    stream_id: "scr-1".into(),
                    kind: StreamKind::Screen,
                    active: true,
                },
            )
            .unwrap();
        assert!(
            state
                .peers_snapshot()
                .into_iter()
                .find(|p| p.peer_id == "p_remote")
                .unwrap()
                .screen_sharing
        );

        state
            .apply_dc_message_from(
                "p_remote",
                &DataChannelMessage::StreamMeta {
                    peer_id: "p_remote".into(),
                    stream_id: "scr-1".into(),
                    kind: StreamKind::Screen,
                    active: false,
                },
            )
            .unwrap();
        assert!(
            !state
                .peers_snapshot()
                .into_iter()
                .find(|p| p.peer_id == "p_remote")
                .unwrap()
                .screen_sharing
        );
    }

    #[test]
    fn cohost_role_and_control_sync_roundtrip() {
        let mut room = RoomState::new("room_v06".to_string(), "peer_host".to_string());
        let diff = room.reconcile_peers(&[
            PeerSnapshot {
                peer_id: "peer_host".into(),
                display_name: "Host".into(),
                role: PeerRole::Host,
            },
            PeerSnapshot {
                peer_id: "peer_co".into(),
                display_name: "CoHost".into(),
                role: PeerRole::Cohost,
            },
        ]);
        assert_eq!(diff.added_peer_ids, vec!["peer_co".to_string()]);
        let co = room.peers_snapshot().into_iter().find(|p| p.peer_id == "peer_co").unwrap();
        assert_eq!(co.role, PeerRole::Cohost);

        let sync_msg = DataChannelMessage::ControlSync {
            peer_id: "peer_co".into(),
            meeting_policy_revision: 7,
        };
        let encoded = serialize_dc_message(&sync_msg).unwrap();
        let decoded = parse_dc_message(&encoded).unwrap();
        assert_eq!(decoded, sync_msg);
        assert!(room.apply_dc_message_from("peer_co", &decoded).is_ok());
        assert!(room.apply_dc_message_from("peer_other", &decoded).is_err());
    }

    #[test]
    fn collab_op_roundtrip_and_sender_impersonation_guard() {
        let mut room = RoomState::new("room_v07".to_string(), "peer_a".to_string());
        let msg = DataChannelMessage::CollabOp {
            peer_id: "peer_a".into(),
            payload: r#"{"v":1,"kind":"laser","x":0.5,"y":0.25}"#.into(),
        };
        let encoded = serialize_dc_message(&msg).unwrap();
        let decoded = parse_dc_message(&encoded).unwrap();
        assert_eq!(decoded, msg);
        assert!(room.apply_dc_message_from("peer_a", &decoded).is_ok());
        assert!(room.apply_dc_message_from("peer_spoof", &decoded).is_err());
    }
}
