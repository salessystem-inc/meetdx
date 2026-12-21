use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::ipc::{InvokeBody, Request};
use tauri::State;

use crate::AppState;

pub const MAX_TRANSFER_FILE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Deserialize)]
pub struct TransferBeginRequest {
    pub transfer_id: String,
    pub file_name: String,
    pub expected_size: u64,
    pub expected_sha256: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferBeginResponse {
    pub transfer_id: String,
    pub sanitized_name: String,
    pub part_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferFinishResponse {
    pub transfer_id: String,
    pub saved_path: String,
    pub bytes_written: u64,
    pub sha256: String,
}

struct ActiveTransfer {
    file: File,
    part_path: PathBuf,
    final_path: PathBuf,
    expected_size: u64,
    expected_sha256: String,
    bytes_written: u64,
    hasher: Sha256,
}

#[derive(Default)]
pub struct TransferManager {
    active: Mutex<HashMap<String, ActiveTransfer>>,
}

pub fn sanitize_file_name(raw: &str) -> String {
    let base = raw
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or("file");

    let cleaned: String = base
        .chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
        .collect();

    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "received_file.bin".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

fn unique_target_path(dir: &Path, sanitized_name: &str) -> PathBuf {
    let candidate = dir.join(sanitized_name);
    if !candidate.exists() {
        return candidate;
    }
    let stem = Path::new(sanitized_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = Path::new(sanitized_name)
        .extension()
        .and_then(|s| s.to_str());

    for n in 1..10_000u32 {
        let name = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let next = dir.join(name);
        if !next.exists() {
            return next;
        }
    }
    dir.join(format!("{stem}_{}", std::process::id()))
}

impl TransferManager {
    pub fn begin(
        &self,
        downloads_dir: &Path,
        req: TransferBeginRequest,
    ) -> Result<TransferBeginResponse, String> {
        if req.expected_size > MAX_TRANSFER_FILE_BYTES {
            return Err("File exceeds 512 MiB safety limit".to_string());
        }
        let expected_sha = req.expected_sha256.trim().to_ascii_lowercase();
        if expected_sha.len() != 64 || !expected_sha.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid expected SHA-256 hex digest".to_string());
        }

        fs::create_dir_all(downloads_dir)
            .map_err(|e| format!("Failed to create downloads dir: {e}"))?;

        let sanitized_name = sanitize_file_name(&req.file_name);
        let final_path = unique_target_path(downloads_dir, &sanitized_name);
        let safe_id: String = req
            .transfer_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(40)
            .collect();
        let part_path = downloads_dir.join(format!(".{safe_id}_{sanitized_name}.part"));

        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| format!("Failed to open .part file: {e}"))?;

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "TransferManager lock poisoned".to_string())?;
        guard.insert(
            req.transfer_id.clone(),
            ActiveTransfer {
                file,
                part_path: part_path.clone(),
                final_path,
                expected_size: req.expected_size,
                expected_sha256: expected_sha,
                bytes_written: 0,
                hasher: Sha256::new(),
            },
        );

        Ok(TransferBeginResponse {
            transfer_id: req.transfer_id,
            sanitized_name,
            part_path: part_path.to_string_lossy().into_owned(),
        })
    }

    pub fn append_chunk(&self, transfer_id: &str, bytes: &[u8]) -> Result<u64, String> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| "TransferManager lock poisoned".to_string())?;
        let tx = guard
            .get_mut(transfer_id)
            .ok_or_else(|| format!("Unknown transfer_id: {transfer_id}"))?;

        let next_total = tx.bytes_written.saturating_add(bytes.len() as u64);
        if next_total > tx.expected_size || next_total > MAX_TRANSFER_FILE_BYTES {
            let part = tx.part_path.clone();
            guard.remove(transfer_id);
            let _ = fs::remove_file(part);
            return Err("Received bytes exceeded declared file size; .part discarded".to_string());
        }

        tx.file
            .write_all(bytes)
            .map_err(|e| format!("Failed to write transfer chunk: {e}"))?;
        tx.hasher.update(bytes);
        tx.bytes_written = next_total;

        Ok(tx.bytes_written)
    }

    pub fn finish(&self, transfer_id: &str) -> Result<TransferFinishResponse, String> {
        let mut tx = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "TransferManager lock poisoned".to_string())?;
            guard
                .remove(transfer_id)
                .ok_or_else(|| format!("Unknown transfer_id: {transfer_id}"))?
        };

        tx.file
            .flush()
            .and_then(|_| tx.file.sync_all())
            .map_err(|e| format!("Failed to flush transfer file: {e}"))?;
        drop(tx.file);

        let actual_sha = format!("{:x}", tx.hasher.finalize());
        if tx.bytes_written != tx.expected_size || actual_sha != tx.expected_sha256 {
            let _ = fs::remove_file(&tx.part_path);
            return Err(format!(
                "Transfer verification failed (size={}/{}, sha256 mismatch); .part discarded",
                tx.bytes_written, tx.expected_size
            ));
        }

        fs::rename(&tx.part_path, &tx.final_path).map_err(|e| {
            let _ = fs::remove_file(&tx.part_path);
            format!("Failed to finalize transfer file: {e}")
        })?;

        Ok(TransferFinishResponse {
            transfer_id: transfer_id.to_string(),
            saved_path: tx.final_path.to_string_lossy().into_owned(),
            bytes_written: tx.bytes_written,
            sha256: actual_sha,
        })
    }

    pub fn abort(&self, transfer_id: &str) {
        if let Ok(mut guard) = self.active.lock() {
            if let Some(tx) = guard.remove(transfer_id) {
                drop(tx.file);
                let _ = fs::remove_file(&tx.part_path);
            }
        }
    }
}

#[tauri::command]
pub fn transfer_receive_begin(
    state: State<'_, AppState>,
    req: TransferBeginRequest,
) -> Result<TransferBeginResponse, String> {
    let dir = state.paths.data_dir.join("downloads");
    state.transfer.begin(&dir, req)
}

#[tauri::command]
pub fn transfer_receive_chunk(
    state: State<'_, AppState>,
    request: Request<'_>,
) -> Result<u64, String> {
    let transfer_id = request
        .headers()
        .get("x-transfer-id")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "Missing x-transfer-id header".to_string())?;
    let bytes = match request.body() {
        InvokeBody::Raw(data) => data.as_slice(),
        InvokeBody::Json(_) => return Err("Expected Raw binary payload".to_string()),
    };
    state.transfer.append_chunk(transfer_id, bytes)
}

#[tauri::command]
pub fn transfer_receive_finish(
    state: State<'_, AppState>,
    transfer_id: String,
) -> Result<TransferFinishResponse, String> {
    state.transfer.finish(&transfer_id)
}

#[tauri::command]
pub fn transfer_receive_abort(state: State<'_, AppState>, transfer_id: String) {
    state.transfer.abort(&transfer_id);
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
        let dir = std::env::temp_dir().join(format!("meetdx_tx_{label}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitizes_traversal_and_illegal_chars() {
        assert_eq!(sanitize_file_name("../../evil/report:1.pdf"), "report1.pdf");
        assert_eq!(sanitize_file_name("..."), "received_file.bin");
    }

    #[test]
    fn verifies_sha256_and_discards_corrupted_part() {
        let dir = make_temp_dir("sha");
        let mgr = TransferManager::default();
        let payload = b"MeetDX P2P file payload";
        let expected_sha = format!("{:x}", Sha256::digest(payload));

        // 1. Valid transfer commits atomically
        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "tx1".into(),
                file_name: "notes.txt".into(),
                expected_size: payload.len() as u64,
                expected_sha256: expected_sha.clone(),
            },
        )
        .unwrap();
        mgr.append_chunk("tx1", &payload[..8]).unwrap();
        mgr.append_chunk("tx1", &payload[8..]).unwrap();
        let done = mgr.finish("tx1").unwrap();
        assert_eq!(done.sha256, expected_sha);
        assert_eq!(fs::read(&done.saved_path).unwrap(), payload);

        // 2. Corrupted payload discards .part and errors
        let begin2 = mgr
            .begin(
                &dir,
                TransferBeginRequest {
                    transfer_id: "tx2".into(),
                    file_name: "bad.txt".into(),
                    expected_size: payload.len() as u64,
                    expected_sha256: expected_sha,
                },
            )
            .unwrap();
        mgr.append_chunk("tx2", b"MeetDX P2P file CORRUPT").unwrap();
        assert!(mgr.finish("tx2").is_err());
        assert!(!Path::new(&begin2.part_path).exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
