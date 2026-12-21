pub mod protocol;
pub mod state;

#[cfg(target_arch = "wasm32")]
pub mod wasm;

pub use protocol::{
    determine_negotiation_role, parse_dc_message, serialize_dc_message, validate_dc_sender,
    validate_room_id, CoreError, DataChannelMessage, NegotiationRole, PeerRole, StreamKind,
};
pub use state::{PeerSnapshot, PeerState, PollCadence, ReconcileDiff, RoomState};
