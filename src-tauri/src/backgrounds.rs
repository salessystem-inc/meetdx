use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::AppState;

pub const BACKGROUNDS_DIR_NAME: &str = "backgrounds";
pub const INDEX_FILE_NAME: &str = "index.json";
pub const MAX_CUSTOM_BACKGROUNDS: usize = 50;
pub const MAX_BACKGROUND_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomBackgroundRecord {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub file_name: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    pub created_at_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomBackgroundWithData {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: u64,
    pub created_at_ms: u64,
    pub data_url: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct BackgroundIndex {
    items: Vec<CustomBackgroundRecord>,
}

pub fn backgrounds_dir(data_dir: &Path) -> PathBuf {
    data_dir.join(BACKGROUNDS_DIR_NAME)
}

pub fn detect_image_mime_and_ext(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.len() >= 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4E
        && bytes[3] == 0x47
        && bytes[4] == 0x0D
        && bytes[5] == 0x0A
        && bytes[6] == 0x1A
        && bytes[7] == 0x0A
    {
        return Some(("image/png", "png"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    None
}

pub fn validate_bg_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 64 {
        return Err("Invalid background ID length.".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("Background ID contains invalid characters.".to_string());
    }
    Ok(trimmed.to_string())
}

pub fn sanitize_bg_name(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    if clean.is_empty() {
        "Background".to_string()
    } else {
        clean
    }
}

fn b64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(((input.len() + 2) / 3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn b64_val(c: u8) -> Option<u8> {
    match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn b64_decode(raw: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = raw.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 || clean.is_empty() {
        return Err("Invalid base64 image payload.".to_string());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks(4) {
        let v0 = b64_val(chunk[0]).ok_or_else(|| "Invalid base64 character.".to_string())?;
        let v1 = b64_val(chunk[1]).ok_or_else(|| "Invalid base64 character.".to_string())?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        let v2 = if pad2 { 0 } else { b64_val(chunk[2]).ok_or_else(|| "Invalid base64 character.".to_string())? };
        let v3 = if pad3 { 0 } else { b64_val(chunk[3]).ok_or_else(|| "Invalid base64 character.".to_string())? };
        out.push((v0 << 2) | (v1 >> 4));
        if !pad2 { out.push((v1 << 4) | (v2 >> 2)); }
        if !pad3 { out.push((v2 << 6) | v3); }
    }
    Ok(out)
}

fn write_bytes_atomic(dest: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create backgrounds dir: {e}"))?;
    }
    let tmp_name = format!(
        ".{}.tmp.{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("bg.tmp"),
        std::process::id()
    );
    let tmp_path = dest.parent().map(|p| p.join(&tmp_name)).unwrap_or_else(|| PathBuf::from(&tmp_name));
    fs::write(&tmp_path, data).map_err(|e| format!("Failed to write temp background file: {e}"))?;
    if fs::rename(&tmp_path, dest).is_err() {
        let _ = fs::remove_file(dest);
        if let Err(e) = fs::rename(&tmp_path, dest) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to commit background file: {e}"));
        }
    }
    Ok(())
}

fn dir_has_existing_image_files(dir: &Path) -> Result<bool, String> {
    let entries =
        fs::read_dir(dir).map_err(|e| format!("Failed to inspect backgrounds directory: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read backgrounds directory entry: {e}"))?;
        let path = entry.path();
        if path.is_file() {
            if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                let lower = ext.to_ascii_lowercase();
                if matches!(lower.as_str(), "jpg" | "jpeg" | "png" | "webp") {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

fn load_index(dir: &Path) -> Result<BackgroundIndex, String> {
    let index_path = dir.join(INDEX_FILE_NAME);
    match fs::read_to_string(&index_path) {
        Ok(raw) => serde_json::from_str::<BackgroundIndex>(&raw)
            .map_err(|e| format!("Failed to parse background index JSON: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if dir.is_dir() && dir_has_existing_image_files(dir)? {
                return Err(
                    "Background index file is missing while background image files exist."
                        .to_string(),
                );
            }
            Ok(BackgroundIndex::default())
        }
        Err(e) => Err(format!("Failed to read background index: {e}")),
    }
}

fn save_index(dir: &Path, index: &BackgroundIndex) -> Result<(), String> {
    let json = serde_json::to_string_pretty(index)
        .map_err(|e| format!("Failed to serialize background index: {e}"))?;
    write_bytes_atomic(&dir.join(INDEX_FILE_NAME), json.as_bytes())
}

pub fn list_custom_backgrounds_in_dir(
    data_dir: &Path,
) -> Result<Vec<CustomBackgroundWithData>, String> {
    let dir = backgrounds_dir(data_dir);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let index = load_index(&dir)?;
    let mut out = Vec::new();
    let mut damaged_ids: Vec<String> = Vec::new();
    for rec in index.items {
        if validate_bg_id(&rec.id).is_err() {
            continue;
        }
        if rec.file_name.contains('/')
            || rec.file_name.contains('\\')
            || rec.file_name.contains("..")
        {
            continue;
        }
        let Ok(bytes) = fs::read(dir.join(&rec.file_name)) else {
            damaged_ids.push(rec.id);
            continue;
        };
        if bytes.is_empty() || bytes.len() > MAX_BACKGROUND_BYTES {
            damaged_ids.push(rec.id);
            continue;
        }
        let Some((mime, _)) = detect_image_mime_and_ext(&bytes) else {
            damaged_ids.push(rec.id);
            continue;
        };
        out.push(CustomBackgroundWithData {
            id: rec.id,
            name: rec.name,
            mime_type: mime.to_string(),
            width: rec.width,
            height: rec.height,
            size_bytes: bytes.len() as u64,
            created_at_ms: rec.created_at_ms,
            data_url: format!("data:{};base64,{}", mime, b64_encode(&bytes)),
        });
    }
    if !damaged_ids.is_empty() {
        return Err(format!(
            "Failed to load {} custom background image file(s): {}",
            damaged_ids.len(),
            damaged_ids.join(", ")
        ));
    }
    Ok(out)
}

pub fn add_custom_background_in_dir(
    data_dir: &Path,
    id: &str,
    name: &str,
    base64_payload: &str,
    width: u32,
    height: u32,
) -> Result<CustomBackgroundWithData, String> {
    let valid_id = validate_bg_id(id)?;
    let clean_name = sanitize_bg_name(name);
    let bytes = b64_decode(base64_payload)?;
    if bytes.is_empty() {
        return Err("Image file is empty.".to_string());
    }
    if bytes.len() > MAX_BACKGROUND_BYTES {
        return Err("Image exceeds maximum 20 MiB file size limit.".to_string());
    }
    let Some((mime, ext)) = detect_image_mime_and_ext(&bytes) else {
        return Err("Unsupported or corrupted image format. Only JPEG, PNG, and WebP are allowed.".to_string());
    };
    let dir = backgrounds_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create backgrounds directory: {e}"))?;
    let mut index = load_index(&dir)?;
    let replacing = index.items.iter().any(|i| i.id == valid_id);
    if !replacing && index.items.len() >= MAX_CUSTOM_BACKGROUNDS {
        return Err(format!("Maximum custom background limit ({MAX_CUSTOM_BACKGROUNDS}) reached."));
    }
    let file_name = format!("{valid_id}.{ext}");
    write_bytes_atomic(&dir.join(&file_name), &bytes)?;
    let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let record = CustomBackgroundRecord {
        id: valid_id.clone(),
        name: clean_name.clone(),
        mime_type: mime.to_string(),
        file_name,
        width,
        height,
        size_bytes: bytes.len() as u64,
        created_at_ms: now_ms,
    };
    index.items.retain(|i| i.id != valid_id);
    index.items.insert(0, record);
    save_index(&dir, &index)?;
    Ok(CustomBackgroundWithData {
        id: valid_id,
        name: clean_name,
        mime_type: mime.to_string(),
        width,
        height,
        size_bytes: bytes.len() as u64,
        created_at_ms: now_ms,
        data_url: format!("data:{};base64,{}", mime, b64_encode(&bytes)),
    })
}

pub fn rename_custom_background_in_dir(data_dir: &Path, id: &str, new_name: &str) -> Result<String, String> {
    let valid_id = validate_bg_id(id)?;
    let clean_name = sanitize_bg_name(new_name);
    let dir = backgrounds_dir(data_dir);
    let mut index = load_index(&dir)?;
    let Some(item) = index.items.iter_mut().find(|i| i.id == valid_id) else {
        return Err("Custom background not found.".to_string());
    };
    item.name = clean_name.clone();
    save_index(&dir, &index)?;
    Ok(clean_name)
}

pub fn delete_custom_backgrounds_in_dir(data_dir: &Path, ids: &[String]) -> Result<usize, String> {
    let dir = backgrounds_dir(data_dir);
    if !dir.is_dir() {
        return Ok(0);
    }
    let mut valid_ids = Vec::new();
    for raw in ids {
        valid_ids.push(validate_bg_id(raw)?);
    }
    let mut index = load_index(&dir)?;
    let mut removed = 0usize;
    let mut files_to_remove: Vec<String> = Vec::new();
    index.items.retain(|item| {
        if valid_ids.iter().any(|id| id == &item.id) {
            if !item.file_name.contains('/') && !item.file_name.contains('\\') && !item.file_name.contains("..") {
                files_to_remove.push(item.file_name.clone());
            }
            removed += 1;
            false
        } else {
            true
        }
    });
    // M925-03 (P2): Commit updated index atomically FIRST so a disk-full / index-save error
    // NEVER leaves dangling index entries pointing at already-deleted image files!
    save_index(&dir, &index)?;
    for file_name in files_to_remove {
        let _ = fs::remove_file(dir.join(&file_name));
    }
    Ok(removed)
}

#[tauri::command]
pub fn bg_list_custom_backgrounds(state: State<'_, AppState>) -> Result<Vec<CustomBackgroundWithData>, String> {
    list_custom_backgrounds_in_dir(&state.paths.data_dir)
}

#[tauri::command]
pub fn bg_add_custom_background(
    state: State<'_, AppState>,
    id: String,
    name: String,
    base64_payload: String,
    width: u32,
    height: u32,
) -> Result<CustomBackgroundWithData, String> {
    add_custom_background_in_dir(&state.paths.data_dir, &id, &name, &base64_payload, width, height)
}

#[tauri::command]
pub fn bg_rename_custom_background(state: State<'_, AppState>, id: String, new_name: String) -> Result<String, String> {
    rename_custom_background_in_dir(&state.paths.data_dir, &id, &new_name)
}

#[tauri::command]
pub fn bg_delete_custom_backgrounds(state: State<'_, AppState>, ids: Vec<String>) -> Result<usize, String> {
    delete_custom_backgrounds_in_dir(&state.paths.data_dir, &ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("meetdx_bg_{label}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sample_png_bytes() -> Vec<u8> {
        vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D]
    }

    #[test]
    fn validates_magic_bytes_and_rejects_corrupt_or_path_traversal() {
        assert!(detect_image_mime_and_ext(&sample_png_bytes()).is_some());
        assert!(detect_image_mime_and_ext(&[0xFF, 0xD8, 0xFF, 0xE0]).is_some());
        assert!(detect_image_mime_and_ext(b"RIFF\x00\x00\x00\x00WEBP").is_some());
        assert!(detect_image_mime_and_ext(b"<html>not an image</html>").is_none());
        assert!(validate_bg_id("../escape").is_err());
        assert!(validate_bg_id("a/b").is_err());
        assert_eq!(validate_bg_id("bg_custom_01").unwrap(), "bg_custom_01");
    }

    #[test]
    fn adds_lists_renames_and_batch_deletes_custom_backgrounds() {
        let dir = make_temp_dir("crud");
        let b64 = b64_encode(&sample_png_bytes());
        let added1 = add_custom_background_in_dir(&dir, "bg_001", "Company Logo", &b64, 1280, 720).unwrap();
        assert_eq!(added1.id, "bg_001");
        assert!(added1.data_url.starts_with("data:image/png;base64,"));
        let _added2 = add_custom_background_in_dir(&dir, "bg_002", "Office 2", &b64, 1280, 720).unwrap();
        let renamed = rename_custom_background_in_dir(&dir, "bg_001", "Sales Room Banner").unwrap();
        assert_eq!(renamed, "Sales Room Banner");
        let list = list_custom_backgrounds_in_dir(&dir).unwrap();
        assert_eq!(list.len(), 2);
        let removed = delete_custom_backgrounds_in_dir(&dir, &["bg_001".into(), "bg_002".into()]).unwrap();
        assert_eq!(removed, 2);
        assert!(list_custom_backgrounds_in_dir(&dir).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_invalid_image_payload_without_writing_files() {
        let dir = make_temp_dir("reject_invalid");
        let bad_b64 = b64_encode(b"plain text disguised as image");
        assert!(add_custom_background_in_dir(&dir, "bg_bad", "Bad", &bad_b64, 100, 100).is_err());
        assert!(list_custom_backgrounds_in_dir(&dir).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_max_50_custom_backgrounds_cap() {
        let dir = make_temp_dir("max_50");
        let b64 = b64_encode(&sample_png_bytes());
        for i in 0..MAX_CUSTOM_BACKGROUNDS {
            let id = format!("bg_cap_{i:02}");
            add_custom_background_in_dir(&dir, &id, &id, &b64, 640, 360).unwrap();
        }
        assert!(add_custom_background_in_dir(&dir, "bg_cap_50", "Overflow", &b64, 640, 360).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn corrupt_index_returns_error_and_prevents_add_or_delete_overwrite() {
        let dir = make_temp_dir("corrupt_index");
        let bg_dir = backgrounds_dir(&dir);
        fs::create_dir_all(&bg_dir).unwrap();
        let corrupt_bytes = b"{not-valid-json!}";
        fs::write(bg_dir.join(INDEX_FILE_NAME), corrupt_bytes).unwrap();

        assert!(list_custom_backgrounds_in_dir(&dir).is_err());

        let b64 = b64_encode(&sample_png_bytes());
        assert!(add_custom_background_in_dir(&dir, "bg_new", "New", &b64, 640, 360).is_err());
        assert_eq!(fs::read(bg_dir.join(INDEX_FILE_NAME)).unwrap(), corrupt_bytes);

        assert!(delete_custom_backgrounds_in_dir(&dir, &["bg_old".into()]).is_err());
        assert_eq!(fs::read(bg_dir.join(INDEX_FILE_NAME)).unwrap(), corrupt_bytes);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_registered_image_or_missing_index_with_orphans_returns_error() {
        let dir = make_temp_dir("missing_img");
        let b64 = b64_encode(&sample_png_bytes());
        add_custom_background_in_dir(&dir, "bg_keep", "Keep", &b64, 640, 360).unwrap();
        let bg_dir = backgrounds_dir(&dir);

        fs::remove_file(bg_dir.join("bg_keep.png")).unwrap();
        assert!(list_custom_backgrounds_in_dir(&dir).is_err());

        fs::write(bg_dir.join("bg_keep.png"), sample_png_bytes()).unwrap();
        fs::remove_file(bg_dir.join(INDEX_FILE_NAME)).unwrap();
        assert!(list_custom_backgrounds_in_dir(&dir).is_err());
        assert!(add_custom_background_in_dir(&dir, "bg_extra", "Extra", &b64, 640, 360).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn m925_03_delete_preserves_image_file_when_index_save_fails() {
        let dir = make_temp_dir("m925_03_atomic_delete");
        let b64 = b64_encode(&sample_png_bytes());
        let added = add_custom_background_in_dir(&dir, "bg_atomic_1", "Atomic BG", &b64, 1, 1)
            .expect("add background");
        let bg_dir = backgrounds_dir(&dir);
        let img_path = bg_dir.join(format!("{}.png", added.id));
        assert!(img_path.is_file(), "image file should exist before delete");

        let blocking_tmp_dir = bg_dir.join(format!(".{INDEX_FILE_NAME}.tmp.{}", std::process::id()));
        fs::create_dir_all(&blocking_tmp_dir).expect("create blocking tmp dir");

        let del_res = delete_custom_backgrounds_in_dir(&dir, &[added.id.clone()]);
        assert!(del_res.is_err(), "delete must return Err when index temp write fails");
        assert!(
            img_path.is_file(),
            "image file MUST remain intact on disk when save_index fails"
        );

        let _ = fs::remove_dir_all(&blocking_tmp_dir);
        let listed = list_custom_backgrounds_in_dir(&dir).expect("catalog remains readable");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, added.id);
        let _ = fs::remove_dir_all(&dir);
    }
}
