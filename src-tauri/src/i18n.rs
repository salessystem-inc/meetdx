use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::AppState;

pub const LANGUAGES_DIR_NAME: &str = "languages";
pub const TEMPLATE_FILE_NAME: &str = "template.json";
const MAX_LANGUAGE_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalLanguagePack {
    pub code: String,
    pub name: String,
    pub strings: BTreeMap<String, String>,
    #[serde(default)]
    pub file_path: Option<String>,
}

pub fn languages_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(LANGUAGES_DIR_NAME)
}

pub fn validate_language_code(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 2 || trimmed.len() > 16 {
        return Err("Language code must be 2 to 16 ASCII characters (e.g. zh, ko, fr, pt-BR).".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Language code may only contain ASCII letters, digits, '-' or '_'.".to_string());
    }
    let normalized = trimmed.to_ascii_lowercase();
    if normalized == "template" {
        return Err("Language code 'template' is reserved for exported templates.".to_string());
    }
    Ok(normalized)
}

/// Parses either FTPDX-style `{ "code", "name", "strings": { ... } }`
/// OR flat `{ "code", "name", "appTitle": "...", ... }` language JSON.
pub fn parse_language_pack_json(
    raw_json: &str,
    fallback_code: Option<&str>,
) -> Result<ExternalLanguagePack, String> {
    if raw_json.len() as u64 > MAX_LANGUAGE_FILE_BYTES {
        return Err("Language JSON file exceeds 2 MiB limit.".to_string());
    }
    let val: serde_json::Value = serde_json::from_str(raw_json)
        .map_err(|e| format!("Invalid language JSON: {e}"))?;
    let obj = val
        .as_object()
        .ok_or_else(|| "Language JSON root must be an object.".to_string())?;

    let raw_code = obj
        .get("code")
        .and_then(|v| v.as_str())
        .or(fallback_code)
        .ok_or_else(|| "Language JSON is missing required 'code' field.".to_string())?;
    let code = validate_language_code(raw_code)?;

    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| code.clone());

    let mut strings = BTreeMap::new();
    if let Some(nested) = obj.get("strings").and_then(|v| v.as_object()) {
        for (k, v) in nested {
            if let Some(s) = v.as_str() {
                strings.insert(k.clone(), s.to_string());
            }
        }
    } else {
        for (k, v) in obj {
            if matches!(k.as_str(), "code" | "name" | "_comment" | "version") {
                continue;
            }
            if let Some(s) = v.as_str() {
                strings.insert(k.clone(), s.to_string());
            }
        }
    }

    if strings.is_empty() {
        return Err("Language JSON must contain at least one translation string.".to_string());
    }

    Ok(ExternalLanguagePack {
        code,
        name,
        strings,
        file_path: None,
    })
}

fn write_file_atomic(dest: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create languages dir: {e}"))?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}",
        dest.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("lang.json"),
        std::process::id()
    );
    let tmp_path = dest
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| PathBuf::from(&tmp_name));

    fs::write(&tmp_path, content.as_bytes())
        .map_err(|e| format!("Failed to write temp language file: {e}"))?;

    if fs::rename(&tmp_path, dest).is_err() {
        // Windows fallback when destination already exists
        let _ = fs::remove_file(dest);
        if let Err(e) = fs::rename(&tmp_path, dest) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to save language file: {e}"));
        }
    }
    Ok(())
}

pub fn list_language_packs_in_dir(data_dir: &Path) -> Result<Vec<ExternalLanguagePack>, String> {
    let dir = languages_dir(data_dir);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }

    let mut packs = Vec::new();
    let entries =
        fs::read_dir(&dir).map_err(|e| format!("Failed to read languages directory: {e}"))?;

    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !fname.to_ascii_lowercase().ends_with(".json")
            || fname.eq_ignore_ascii_case(TEMPLATE_FILE_NAME)
            || fname.starts_with('.')
        {
            continue;
        }
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.len() == 0 || meta.len() > MAX_LANGUAGE_FILE_BYTES {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&path) else {
            continue;
        };
        let stem = path.file_stem().and_then(|s| s.to_str());
        if let Ok(mut pack) = parse_language_pack_json(&raw, stem) {
            pack.file_path = Some(path.to_string_lossy().into_owned());
            packs.push(pack);
        }
    }

    packs.sort_by(|a, b| a.code.cmp(&b.code));
    Ok(packs)
}

pub fn save_language_pack_in_dir(
    data_dir: &Path,
    code_hint: Option<&str>,
    raw_json: &str,
) -> Result<ExternalLanguagePack, String> {
    let mut pack = parse_language_pack_json(raw_json, code_hint)?;
    let dir = languages_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create languages directory: {e}"))?;

    let dest = dir.join(format!("{}.json", pack.code));
    let canonical = serde_json::to_string_pretty(&serde_json::json!({
        "code": pack.code,
        "name": pack.name,
        "strings": pack.strings,
    }))
    .map_err(|e| format!("Failed to serialize language pack: {e}"))?;

    write_file_atomic(&dest, &canonical)?;
    pack.file_path = Some(dest.to_string_lossy().into_owned());
    Ok(pack)
}

pub fn export_language_template_in_dir(data_dir: &Path, raw_json: &str) -> Result<String, String> {
    let dir = languages_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create languages directory: {e}"))?;
    let dest = dir.join(TEMPLATE_FILE_NAME);
    write_file_atomic(&dest, raw_json)?;
    Ok(dest.to_string_lossy().into_owned())
}

#[cfg(target_os = "windows")]
fn open_folder_in_os(dir: &Path) -> Result<(), String> {
    Command::new("explorer")
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open languages folder in Explorer: {e}"))
}

#[cfg(target_os = "macos")]
fn open_folder_in_os(dir: &Path) -> Result<(), String> {
    Command::new("open")
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open languages folder in Finder: {e}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_folder_in_os(dir: &Path) -> Result<(), String> {
    Command::new("xdg-open")
        .arg(dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to open languages folder via xdg-open: {e}"))
}

#[cfg(not(any(target_os = "windows", unix)))]
fn open_folder_in_os(_dir: &Path) -> Result<(), String> {
    Err("Opening local folders is not supported on this OS.".to_string())
}

#[tauri::command]
pub fn i18n_list_language_packs(
    state: State<'_, AppState>,
) -> Result<Vec<ExternalLanguagePack>, String> {
    list_language_packs_in_dir(&state.paths.data_dir)
}

#[tauri::command]
pub fn i18n_save_language_pack(
    state: State<'_, AppState>,
    code: Option<String>,
    raw_json: String,
) -> Result<ExternalLanguagePack, String> {
    save_language_pack_in_dir(&state.paths.data_dir, code.as_deref(), &raw_json)
}

#[tauri::command]
pub fn i18n_export_language_template(
    state: State<'_, AppState>,
    raw_json: String,
) -> Result<String, String> {
    export_language_template_in_dir(&state.paths.data_dir, &raw_json)
}

#[tauri::command]
pub fn i18n_open_languages_folder(state: State<'_, AppState>) -> Result<String, String> {
    let dir = languages_dir(&state.paths.data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create languages directory: {e}"))?;
    open_folder_in_os(&dir)?;
    Ok(dir.to_string_lossy().into_owned())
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
        let dir = std::env::temp_dir().join(format!("meetdx_i18n_{label}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_path_traversal_and_invalid_language_codes() {
        assert!(validate_language_code("../evil").is_err());
        assert!(validate_language_code("a/b").is_err());
        assert!(validate_language_code("template").is_err());
        assert!(validate_language_code("x").is_err());
        assert!(validate_language_code("abcdefghijklmnopq").is_err());
        assert_eq!(validate_language_code("pt-BR").unwrap(), "pt-br");
        assert_eq!(validate_language_code("KO").unwrap(), "ko");
    }

    #[test]
    fn saves_and_lists_external_language_packs_skipping_template_and_invalid_json() {
        let dir = make_temp_dir("list_packs");

        let ko_json = r#"{
            "code": "ko",
            "name": "한국어",
            "strings": {
                "joinRoom": "회의 참가",
                "leave": "나가기"
            }
        }"#;
        let saved = save_language_pack_in_dir(&dir, None, ko_json).unwrap();
        assert_eq!(saved.code, "ko");
        assert_eq!(saved.name, "한국어");
        assert_eq!(saved.strings.get("joinRoom").map(String::as_str), Some("회의 참가"));

        // Export template.json and place a corrupt JSON file -> BOTH must be skipped by list!
        export_language_template_in_dir(&dir, r#"{"code":"xx","name":"Template","strings":{"appTitle":"MeetDX"}}"#).unwrap();
        fs::write(languages_dir(&dir).join("broken.json"), "{ not json").unwrap();

        let listed = list_language_packs_in_dir(&dir).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].code, "ko");
        assert_eq!(listed[0].name, "한국어");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_both_nested_strings_and_flat_language_json_formats() {
        let flat_json = r#"{
            "code": "fr",
            "name": "Français",
            "joinRoom": "Rejoindre",
            "leave": "Quitter"
        }"#;
        let pack = parse_language_pack_json(flat_json, None).unwrap();
        assert_eq!(pack.code, "fr");
        assert_eq!(pack.name, "Français");
        assert_eq!(pack.strings.get("joinRoom").map(String::as_str), Some("Rejoindre"));
        assert!(!pack.strings.contains_key("code"));
        assert!(!pack.strings.contains_key("name"));
    }

    #[test]
    fn exports_language_template_atomically_to_languages_dir() {
        let dir = make_temp_dir("export_tpl");
        let tpl = r#"{"code":"xx","name":"Custom","strings":{"appTitle":"MeetDX"}}"#;
        let path_str = export_language_template_in_dir(&dir, tpl).unwrap();
        assert!(Path::new(&path_str).is_file());
        assert_eq!(fs::read_to_string(&path_str).unwrap(), tpl);
        let _ = fs::remove_dir_all(&dir);
    }
}
