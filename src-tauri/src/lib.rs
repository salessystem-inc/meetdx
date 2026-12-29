mod backgrounds;
mod clipboard;
mod i18n;
mod media;
mod portable;
mod transfer;

use std::sync::Mutex;

use meetdx_core::{determine_negotiation_role, validate_room_id, NegotiationRole};
use portable::{
    load_settings_from_disk, resolve_runtime_paths, save_settings_atomic, AppSettings, RuntimePaths,
};
use serde::Serialize;
use tauri::{Manager, State, WindowEvent};

pub(crate) struct AppState {
    pub paths: RuntimePaths,
    pub settings: Mutex<AppSettings>,
    pub media: media::MediaManager,
    pub recorder: media::recorder::RecorderManager,
    pub transfer: transfer::TransferManager,
}

#[derive(Debug, Serialize)]
struct RuntimeInfo {
    version: String,
    is_portable: bool,
    data_dir: String,
    os: String,
    arch: String,
}

#[tauri::command]
fn get_runtime_info(state: State<'_, AppState>) -> RuntimeInfo {
    RuntimeInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        is_portable: state.paths.is_portable,
        data_dir: state.paths.data_dir.to_string_lossy().into_owned(),
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
    }
}

#[tauri::command]
fn load_settings(state: State<'_, AppState>) -> Result<AppSettings, String> {
    let guard = state
        .settings
        .lock()
        .map_err(|_| "Settings lock poisoned".to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<(), String> {
    save_settings_atomic(&state.paths.settings_path, &settings)?;
    let mut guard = state
        .settings
        .lock()
        .map_err(|_| "Settings lock poisoned".to_string())?;
    *guard = settings;
    Ok(())
}

#[tauri::command]
fn core_validate_room_id(input: String) -> Result<String, String> {
    validate_room_id(&input).map_err(|e| e.to_string())
}

#[tauri::command]
fn core_negotiation_role(
    local_peer_id: String,
    remote_peer_id: String,
) -> Result<NegotiationRole, String> {
    determine_negotiation_role(&local_peer_id, &remote_peer_id).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|parent| parent.to_path_buf()));

            let standard_app_data = app
                .path()
                .app_data_dir()
                .map_err(|e| format!("Failed to resolve OS app_data_dir: {e}"))?;

            let paths = resolve_runtime_paths(exe_dir.as_deref(), &standard_app_data)?;
            let initial_settings = load_settings_from_disk(&paths.settings_path);
            let _ = transfer::cleanup_stale_parts(&paths.data_dir.join("downloads"));

            let recordings_dir = paths.data_dir.join("recordings");
            app.manage(AppState {
                paths,
                settings: Mutex::new(initial_settings),
                media: media::MediaManager::default(),
                recorder: media::recorder::RecorderManager::with_storage_dir(recordings_dir),
                transfer: transfer::TransferManager::default(),
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                if let Some(state) = window.try_state::<AppState>() {
                    state.media.stop_all();
                    state.transfer.abort_all();
                    state.recorder.abort_all();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_runtime_info,
            load_settings,
            save_settings,
            core_validate_room_id,
            core_negotiation_role,
            media::media_check_permissions,
            media::media_list_sources,
            media::media_start_screen_capture,
            media::media_stop_screen_capture,
            media::media_start_system_audio,
            media::media_stop_system_audio,
            media::recording_start,
            media::recording_append_chunk,
            media::recording_stop,
            media::recording_abort,
            media::recording_status,
            media::recording_recover_incomplete,
            transfer::transfer_receive_begin,
            transfer::transfer_receive_chunk,
            transfer::transfer_receive_finish,
            transfer::transfer_receive_abort,
            i18n::i18n_list_language_packs,
            i18n::i18n_save_language_pack,
            i18n::i18n_export_language_template,
            i18n::i18n_open_languages_folder,
            backgrounds::bg_list_custom_backgrounds,
            backgrounds::bg_add_custom_background,
            backgrounds::bg_rename_custom_background,
            backgrounds::bg_delete_custom_backgrounds,
            clipboard::clipboard_write_text,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MeetDX desktop application");
}
