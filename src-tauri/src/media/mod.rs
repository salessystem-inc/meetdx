pub mod audio;
pub mod capture;
pub mod recorder;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::State;

use crate::AppState;

/// 24-byte little-endian binary frame header:
/// [0..4]   magic ("MDXF" = video / "MDXA" = audio)
/// [4..12]  timestamp_us (u64)
/// [12..16] width or sample_rate (u32)
/// [16..20] height or channels (u32)
/// [20..24] format_code (4=RGBA8, 10=PCM_F32LE)
/// [24..]   raw payload bytes
#[allow(dead_code)]
pub fn pack_binary_frame(
    magic: [u8; 4],
    timestamp_us: u64,
    dim_a: u32,
    dim_b: u32,
    format_code: u32,
    payload: &[u8],
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(24 + payload.len());
    buf.extend_from_slice(&magic);
    buf.extend_from_slice(&timestamp_us.to_le_bytes());
    buf.extend_from_slice(&dim_a.to_le_bytes());
    buf.extend_from_slice(&dim_b.to_le_bytes());
    buf.extend_from_slice(&format_code.to_le_bytes());
    buf.extend_from_slice(payload);
    buf
}

#[derive(Debug, Clone, Serialize)]
pub struct MediaPermissionStatus {
    pub screen_capture: String,
    pub system_audio: String,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CaptureSourceInfo {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub thumbnail_data_url: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct ScreenCaptureConfig {
    pub source_id: String,
    pub target_fps: u32,
    pub max_width: Option<u32>,
    pub capture_cursor: bool,
    pub exclude_self_window: bool,
    pub restore_token: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CaptureSessionInfo {
    pub session_id: String,
    pub negotiated_width: u32,
    pub negotiated_height: u32,
    pub restore_token: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
pub struct SystemAudioConfig {
    pub target_source_id: Option<String>,
    pub sample_rate: u32,
    pub channels: u16,
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioSessionInfo {
    pub session_id: String,
    pub sample_rate: u32,
    pub channels: u16,
}

#[derive(Default)]
pub struct MediaManager {
    screen_stops: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
    audio_stops: Mutex<HashMap<String, Arc<std::sync::atomic::AtomicBool>>>,
}

impl MediaManager {
    pub fn stop_all(&self) {
        if let Ok(mut map) = self.screen_stops.lock() {
            for (_, flag) in map.drain() {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
        if let Ok(mut map) = self.audio_stops.lock() {
            for (_, flag) in map.drain() {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }
}

#[tauri::command]
pub fn media_check_permissions() -> MediaPermissionStatus {
    capture::check_os_permissions()
}

#[tauri::command]
pub fn media_list_sources(include_thumbnails: bool) -> Result<Vec<CaptureSourceInfo>, String> {
    capture::enumerate_os_sources(include_thumbnails)
}

#[tauri::command]
pub fn media_start_screen_capture(
    state: State<'_, AppState>,
    req: ScreenCaptureConfig,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<CaptureSessionInfo, String> {
    let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let info = capture::spawn_capture_worker(req, stop_flag.clone(), on_frame)?;

    let mut guard = state
        .media
        .screen_stops
        .lock()
        .map_err(|_| "MediaManager lock poisoned".to_string())?;
    guard.insert(info.session_id.clone(), stop_flag);
    Ok(info)
}

#[tauri::command]
pub fn media_stop_screen_capture(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let mut guard = state
        .media
        .screen_stops
        .lock()
        .map_err(|_| "MediaManager lock poisoned".to_string())?;
    if let Some(flag) = guard.remove(&session_id) {
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
pub fn media_start_system_audio(
    state: State<'_, AppState>,
    req: SystemAudioConfig,
    on_audio: Channel<InvokeResponseBody>,
) -> Result<AudioSessionInfo, String> {
    let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let info = audio::spawn_loopback_worker(req, stop_flag.clone(), on_audio)?;

    let mut guard = state
        .media
        .audio_stops
        .lock()
        .map_err(|_| "MediaManager lock poisoned".to_string())?;
    guard.insert(info.session_id.clone(), stop_flag);
    Ok(info)
}

#[tauri::command]
pub fn media_stop_system_audio(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let mut guard = state
        .media
        .audio_stops
        .lock()
        .map_err(|_| "MediaManager lock poisoned".to_string())?;
    if let Some(flag) = guard.remove(&session_id) {
        flag.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
pub async fn recording_start(
    state: State<'_, AppState>,
    req: recorder::RecordingStartRequest,
) -> Result<recorder::RecordingHandle, String> {
    let base_dir = state.paths.data_dir.join("recordings");
    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.start(&base_dir, req))
        .await
        .map_err(|e| format!("Recording start task failed: {e}"))?
}

#[tauri::command]
pub async fn recording_append_chunk(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<recorder::RecordingProgress, String> {
    let recording_id = request
        .headers()
        .get("x-recording-id")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing x-recording-id header".to_string())?
        .to_string();

    let seq = request
        .headers()
        .get("x-chunk-seq")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .ok_or_else(|| "Missing or invalid x-chunk-seq header".to_string())?;

    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.to_vec(),
        InvokeBody::Json(_) => {
            return Err("Expected Raw binary payload for recording chunk".to_string());
        }
    };

    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.append_chunk(&recording_id, seq, &bytes))
        .await
        .map_err(|e| format!("Recording append task failed: {e}"))?
}

#[tauri::command]
pub async fn recording_stop(
    state: State<'_, AppState>,
    recording_id: String,
) -> Result<recorder::RecordingResult, String> {
    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.stop(&recording_id))
        .await
        .map_err(|e| format!("Recording stop task failed: {e}"))?
}

#[tauri::command]
pub async fn recording_abort(
    state: State<'_, AppState>,
    recording_id: String,
) -> Result<Option<recorder::RecordingResult>, String> {
    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.abort(&recording_id))
        .await
        .map_err(|e| format!("Recording abort task failed: {e}"))?
}

#[tauri::command]
pub async fn recording_status(
    state: State<'_, AppState>,
    recording_id: String,
) -> Result<recorder::RecordingStatusSnapshot, String> {
    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.status(&recording_id))
        .await
        .map_err(|e| format!("Recording status task failed: {e}"))
}

#[tauri::command]
pub async fn recording_recover_incomplete(
    state: State<'_, AppState>,
) -> Result<Vec<recorder::RecoveredRecording>, String> {
    let base_dir = state.paths.data_dir.join("recordings");
    let rec_mgr = state.recorder.clone();
    tauri::async_runtime::spawn_blocking(move || rec_mgr.recover_incomplete(&base_dir))
        .await
        .map_err(|e| format!("Recording recovery task failed: {e}"))?
}
