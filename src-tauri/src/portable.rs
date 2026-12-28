use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const PORTABLE_FLAG_NAME: &str = "portable.flag";
pub const SETTINGS_FILE_NAME: &str = "settings.json";

#[derive(Debug, Clone)]
pub struct RuntimePaths {
    pub is_portable: bool,
    pub data_dir: PathBuf,
    pub settings_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    pub display_name: String,
    pub server_url: String,
    pub theme: String,
    pub locale: String,
    pub default_audio_muted: bool,
    pub default_video_muted: bool,
    pub preferred_audio_device_id: Option<String>,
    pub preferred_video_device_id: Option<String>,
    pub preferred_speaker_device_id: Option<String>,
    pub video_effects: Option<serde_json::Value>,
    pub audio_processing: Option<serde_json::Value>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            display_name: String::new(),
            server_url: String::new(),
            theme: "light".to_string(),
            locale: "ja".to_string(),
            default_audio_muted: false,
            default_video_muted: false,
            preferred_audio_device_id: None,
            preferred_video_device_id: None,
            preferred_speaker_device_id: None,
            video_effects: None,
            audio_processing: None,
        }
    }
}

pub fn resolve_runtime_paths(
    exe_dir: Option<&Path>,
    standard_app_data_dir: &Path,
) -> Result<RuntimePaths, String> {
    let is_portable = exe_dir
        .map(|dir| dir.join(PORTABLE_FLAG_NAME).is_file())
        .unwrap_or(false);

    let data_dir = if is_portable {
        exe_dir
            .ok_or_else(|| "Executable directory unavailable".to_string())?
            .join("data")
    } else {
        standard_app_data_dir.to_path_buf()
    };

    fs::create_dir_all(&data_dir)
        .map_err(|e| format!("Failed to create data_dir ({}): {e}", data_dir.display()))?;

    let settings_path = data_dir.join(SETTINGS_FILE_NAME);
    Ok(RuntimePaths {
        is_portable,
        data_dir,
        settings_path,
    })
}

pub fn load_settings_from_disk(path: &Path) -> AppSettings {
    let Ok(raw) = fs::read_to_string(path) else {
        return AppSettings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_settings_atomic(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create settings dir: {e}"))?;
    }

    let json = serde_json::to_string_pretty(settings)
        .map_err(|e| format!("Failed to serialize settings: {e}"))?;
    let tmp_path = path.with_extension("json.tmp");

    fs::write(&tmp_path, json).map_err(|e| format!("Failed to write temp settings: {e}"))?;
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Failed to commit settings file: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("meetdx_{label}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn uses_local_data_dir_when_portable_flag_exists() {
        let exe_dir = make_temp_dir("portable_exe");
        let app_data = make_temp_dir("portable_appdata");
        fs::write(exe_dir.join(PORTABLE_FLAG_NAME), "portable=true").unwrap();

        let paths = resolve_runtime_paths(Some(&exe_dir), &app_data).unwrap();
        assert!(paths.is_portable);
        assert_eq!(paths.data_dir, exe_dir.join("data"));
        assert!(paths.data_dir.is_dir());

        let mut cfg = AppSettings::default();
        cfg.display_name = "SapporoHost".into();
        save_settings_atomic(&paths.settings_path, &cfg).unwrap();
        assert_eq!(load_settings_from_disk(&paths.settings_path), cfg);

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&app_data);
    }

    #[test]
    fn uses_standard_appdata_when_portable_flag_absent() {
        let exe_dir = make_temp_dir("std_exe");
        let app_data = make_temp_dir("std_appdata");

        let paths = resolve_runtime_paths(Some(&exe_dir), &app_data).unwrap();
        assert!(!paths.is_portable);
        assert_eq!(paths.data_dir, app_data);

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&app_data);
    }
}
