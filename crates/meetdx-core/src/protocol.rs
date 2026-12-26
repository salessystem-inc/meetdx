use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MAX_CHAT_CHARS: usize = 2000;
pub const MAX_DC_PAYLOAD_BYTES: usize = 64 * 1024;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum CoreError {
    #[error("Invalid room_id format (4-64 chars, ASCII alphanumeric, '_' or '-')")]
    InvalidRoomId,
    #[error("Peer IDs must be non-empty and distinct")]
    InvalidPeerPair,
    #[error("DataChannel payload exceeds size limit")]
    PayloadTooLarge,
    #[error("Chat message is empty or too long")]
    InvalidChatMessage,
    #[error("DataChannel sender mismatch: expected '{expected}', got '{claimed}'")]
    SenderMismatch { expected: String, claimed: String },
    #[error("JSON serialization/deserialization error: {0}")]
    Json(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerRole {
    Host,
    Cohost,
    Participant,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NegotiationRole {
    Polite,
    Impolite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StreamKind {
    Camera,
    Screen,
}

pub fn validate_room_id(input: &str) -> Result<String, CoreError> {
    let trimmed = input.trim();
    let len = trimmed.len();
    if !(4..=64).contains(&len) {
        return Err(CoreError::InvalidRoomId);
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CoreError::InvalidRoomId);
    }
    Ok(trimmed.to_string())
}

pub fn determine_negotiation_role(
    local_peer_id: &str,
    remote_peer_id: &str,
) -> Result<NegotiationRole, CoreError> {
    if local_peer_id.is_empty() || remote_peer_id.is_empty() || local_peer_id == remote_peer_id {
        return Err(CoreError::InvalidPeerPair);
    }
    if local_peer_id < remote_peer_id {
        Ok(NegotiationRole::Polite)
    } else {
        Ok(NegotiationRole::Impolite)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DataChannelMessage {
    Chat {
        id: String,
        sender_id: String,
        text: String,
        sent_at_ms: u64,
    },
    MediaState {
        peer_id: String,
        audio_muted: bool,
        video_muted: bool,
        screen_sharing: bool,
    },
    StreamMeta {
        peer_id: String,
        stream_id: String,
        kind: StreamKind,
        active: bool,
    },
    HandRaise {
        peer_id: String,
        raised: bool,
    },
    Reaction {
        peer_id: String,
        emoji: String,
        sent_at_ms: u64,
    },
    SyncRequest {
        requester_id: String,
    },
    SignalWake {
        peer_id: String,
        generation: u32,
    },
    ControlSync {
        peer_id: String,
        meeting_policy_revision: u64,
    },
    CollabOp {
        peer_id: String,
        payload: String,
    },
}

impl DataChannelMessage {
    /// Returns the peer ID claimed inside the message payload.
    pub fn claimed_sender_id(&self) -> &str {
        match self {
            DataChannelMessage::Chat { sender_id, .. } => sender_id,
            DataChannelMessage::MediaState { peer_id, .. }
            | DataChannelMessage::StreamMeta { peer_id, .. }
            | DataChannelMessage::HandRaise { peer_id, .. }
            | DataChannelMessage::Reaction { peer_id, .. }
            | DataChannelMessage::SignalWake { peer_id, .. }
            | DataChannelMessage::ControlSync { peer_id, .. }
            | DataChannelMessage::CollabOp { peer_id, .. } => peer_id,
            DataChannelMessage::SyncRequest { requester_id } => requester_id,
        }
    }
}

/// Verifies that the peer ID claimed inside the DataChannel message matches the authenticated
/// P2P transport peer ID (`from_peer_id`), preventing peer impersonation.
pub fn validate_dc_sender(
    expected_peer_id: &str,
    msg: &DataChannelMessage,
) -> Result<(), CoreError> {
    let claimed = msg.claimed_sender_id();
    if expected_peer_id.is_empty() || claimed != expected_peer_id {
        return Err(CoreError::SenderMismatch {
            expected: expected_peer_id.to_string(),
            claimed: claimed.to_string(),
        });
    }
    Ok(())
}

pub fn serialize_dc_message(msg: &DataChannelMessage) -> Result<String, CoreError> {
    if let DataChannelMessage::Chat { text, .. } = msg {
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.chars().count() > MAX_CHAT_CHARS {
            return Err(CoreError::InvalidChatMessage);
        }
    }
    let json = serde_json::to_string(msg).map_err(|e| CoreError::Json(e.to_string()))?;
    if json.len() > MAX_DC_PAYLOAD_BYTES {
        return Err(CoreError::PayloadTooLarge);
    }
    Ok(json)
}

pub fn parse_dc_message(raw: &str) -> Result<DataChannelMessage, CoreError> {
    if raw.len() > MAX_DC_PAYLOAD_BYTES {
        return Err(CoreError::PayloadTooLarge);
    }
    let msg: DataChannelMessage =
        serde_json::from_str(raw).map_err(|e| CoreError::Json(e.to_string()))?;
    if let DataChannelMessage::Chat { text, .. } = &msg {
        if text.trim().is_empty() || text.chars().count() > MAX_CHAT_CHARS {
            return Err(CoreError::InvalidChatMessage);
        }
    }
    Ok(msg)
}
