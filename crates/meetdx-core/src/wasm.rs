use wasm_bindgen::prelude::*;

use crate::protocol::{
    determine_negotiation_role, parse_dc_message, serialize_dc_message, validate_room_id,
    DataChannelMessage,
};
use crate::state::{PeerSnapshot, RoomState};

#[wasm_bindgen]
pub fn wasm_validate_room_id(input: &str) -> Result<String, JsValue> {
    validate_room_id(input).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub fn wasm_negotiation_role(local_peer_id: &str, remote_peer_id: &str) -> Result<JsValue, JsValue> {
    let role = determine_negotiation_role(local_peer_id, remote_peer_id)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    serde_wasm_bindgen::to_value(&role).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub fn wasm_serialize_dc_message(msg: JsValue) -> Result<String, JsValue> {
    let parsed: DataChannelMessage =
        serde_wasm_bindgen::from_value(msg).map_err(|e| JsValue::from_str(&e.to_string()))?;
    serialize_dc_message(&parsed).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub fn wasm_parse_dc_message(raw: &str) -> Result<JsValue, JsValue> {
    let msg = parse_dc_message(raw).map_err(|e| JsValue::from_str(&e.to_string()))?;
    serde_wasm_bindgen::to_value(&msg).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub struct WasmRoomSession {
    inner: RoomState,
}

#[wasm_bindgen]
impl WasmRoomSession {
    #[wasm_bindgen(constructor)]
    pub fn new(room_id: String, local_peer_id: String) -> Self {
        Self {
            inner: RoomState::new(room_id, local_peer_id),
        }
    }

    pub fn reconcile_peers(&mut self, peers: JsValue) -> Result<JsValue, JsValue> {
        let snapshots: Vec<PeerSnapshot> =
            serde_wasm_bindgen::from_value(peers).map_err(|e| JsValue::from_str(&e.to_string()))?;
        let diff = self.inner.reconcile_peers(&snapshots);
        serde_wasm_bindgen::to_value(&diff).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    pub fn set_dc_connected(&mut self, peer_id: &str, connected: bool) {
        self.inner.set_dc_connected(peer_id, connected);
    }

    pub fn apply_dc_message(&mut self, raw: &str) -> Result<JsValue, JsValue> {
        let msg = parse_dc_message(raw).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner.apply_dc_message(&msg);
        serde_wasm_bindgen::to_value(&msg).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    /// Parses and verifies that the claimed sender matches `from_peer_id` before mutating state.
    pub fn apply_dc_message_from(
        &mut self,
        from_peer_id: &str,
        raw: &str,
    ) -> Result<JsValue, JsValue> {
        let msg = parse_dc_message(raw).map_err(|e| JsValue::from_str(&e.to_string()))?;
        self.inner
            .apply_dc_message_from(from_peer_id, &msg)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        serde_wasm_bindgen::to_value(&msg).map_err(|e| JsValue::from_str(&e.to_string()))
    }

    pub fn recommended_cadence(&self) -> Result<JsValue, JsValue> {
        serde_wasm_bindgen::to_value(&self.inner.recommended_cadence())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }

    pub fn peers_snapshot(&self) -> Result<JsValue, JsValue> {
        serde_wasm_bindgen::to_value(&self.inner.peers_snapshot())
            .map_err(|e| JsValue::from_str(&e.to_string()))
    }
}
