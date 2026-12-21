use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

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
    downloads_dir: PathBuf,
    sanitized_name: String,
    part_path: PathBuf,
    expected_size: u64,
    expected_sha256: String,
    bytes_written: u64,
    hasher: Sha256,
}

#[derive(Default)]
pub struct TransferManager {
    active: Mutex<HashMap<String, ActiveTransfer>>,
    /// Serializes final path reservation + atomic commit across concurrent finishes.
    commit_lock: Mutex<()>,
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
                && !matches!(
                    c,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
        })
        .collect();

    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "received_file.bin".to_string()
    } else {
        trimmed.chars().take(180).collect()
    }
}

fn candidate_name(sanitized_name: &str, index: u32) -> String {
    if index == 0 {
        return sanitized_name.to_string();
    }
    let stem = Path::new(sanitized_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let ext = Path::new(sanitized_name)
        .extension()
        .and_then(|s| s.to_str());
    match ext {
        Some(e) => format!("{stem} ({index}).{e}"),
        None => format!("{stem} ({index})"),
    }
}

/// Checks case-insensitively whether an existing file in `dir` matches `name`,
/// ensuring consistent collision avoidance on both case-sensitive (Linux) and
/// case-insensitive (Windows/macOS) filesystems.
fn exists_case_insensitive(dir: &Path, name: &str) -> bool {
    let target_lower = name.to_lowercase();
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        if let Some(existing) = entry.file_name().to_str() {
            if existing.to_lowercase() == target_lower {
                return true;
            }
        }
    }
    false
}

/// Atomically commits `part_path` to a non-existing target file inside `downloads_dir`
/// without EVER overwriting an existing file (even under concurrent same-name finishes
/// or case-variant filenames).
fn commit_part_without_overwrite(
    part_path: &Path,
    downloads_dir: &Path,
    sanitized_name: &str,
) -> Result<PathBuf, String> {
    for idx in 0..10_000u32 {
        let name = candidate_name(sanitized_name, idx);
        if exists_case_insensitive(downloads_dir, &name) {
            continue;
        }
        let candidate = downloads_dir.join(&name);

        // Preferred atomic path: hard_link fails with AlreadyExists if target exists
        // (including case-insensitive matches on Windows/macOS) and never overwrites.
        match fs::hard_link(part_path, &candidate) {
            Ok(()) => {
                let _ = fs::remove_file(part_path);
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // Fallback for filesystems without hard-link support (e.g. FAT32/exFAT):
                // create_new(true) guarantees atomic non-overwriting creation.
                match OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&candidate)
                {
                    Ok(mut dst) => {
                        let mut src = File::open(part_path).map_err(|err| {
                            let _ = fs::remove_file(&candidate);
                            format!("Failed to reopen .part for fallback commit: {err}")
                        })?;
                        if let Err(err) = io::copy(&mut src, &mut dst)
                            .and_then(|_| dst.flush())
                            .and_then(|_| dst.sync_all())
                        {
                            drop(dst);
                            let _ = fs::remove_file(&candidate);
                            return Err(format!("Failed to copy .part into final file: {err}"));
                        }
                        drop(src);
                        drop(dst);
                        let _ = fs::remove_file(part_path);
                        return Ok(candidate);
                    }
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(e) => {
                        return Err(format!("Failed to create target file: {e}"));
                    }
                }
            }
        }
    }

    // Final unique fallback using monotonic timestamp + pid
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let fallback_name = format!("{}_{}_{}", std::process::id(), nanos, sanitized_name);
    let candidate = downloads_dir.join(fallback_name);
    fs::hard_link(part_path, &candidate)
        .map(|()| {
            let _ = fs::remove_file(part_path);
        })
        .map_err(|e| format!("Failed to commit file to fallback unique path: {e}"))?;
    Ok(candidate)
}

/// Removes orphaned `.part` temporary files left behind by a prior hard crash.
pub fn cleanup_stale_parts(downloads_dir: &Path) -> usize {
    let Ok(entries) = fs::read_dir(downloads_dir) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            if name.starts_with('.') && name.ends_with(".part") && path.is_file() {
                if fs::remove_file(&path).is_ok() {
                    removed += 1;
                }
            }
        }
    }
    removed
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
        let safe_id: String = req
            .transfer_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(40)
            .collect();
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let part_path =
            downloads_dir.join(format!(".{safe_id}_{nonce}_{sanitized_name}.part"));

        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| format!("Failed to open .part file: {e}"))?;

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "TransferManager lock poisoned".to_string())?;
        if guard.contains_key(&req.transfer_id) {
            drop(file);
            let _ = fs::remove_file(&part_path);
            return Err(format!("Duplicate active transfer_id: {}", req.transfer_id));
        }

        guard.insert(
            req.transfer_id.clone(),
            ActiveTransfer {
                file,
                downloads_dir: downloads_dir.to_path_buf(),
                sanitized_name: sanitized_name.clone(),
                part_path: part_path.clone(),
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
            .map_err(|e| {
                let _ = fs::remove_file(&tx.part_path);
                format!("Failed to flush transfer file: {e}")
            })?;
        drop(tx.file);

        let actual_sha = format!("{:x}", tx.hasher.finalize());
        if tx.bytes_written != tx.expected_size || actual_sha != tx.expected_sha256 {
            let _ = fs::remove_file(&tx.part_path);
            return Err(format!(
                "Transfer verification failed (size={}/{}, sha256 mismatch); .part discarded",
                tx.bytes_written, tx.expected_size
            ));
        }

        let _commit_guard = self
            .commit_lock
            .lock()
            .map_err(|_| "TransferManager commit lock poisoned".to_string())?;

        let final_path = commit_part_without_overwrite(
            &tx.part_path,
            &tx.downloads_dir,
            &tx.sanitized_name,
        )
        .map_err(|err| {
            let _ = fs::remove_file(&tx.part_path);
            err
        })?;

        Ok(TransferFinishResponse {
            transfer_id: transfer_id.to_string(),
            saved_path: final_path.to_string_lossy().into_owned(),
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

    pub fn abort_all(&self) {
        if let Ok(mut guard) = self.active.lock() {
            for (_, tx) in guard.drain() {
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

    #[test]
    fn prevents_overwrite_on_concurrent_same_filename_and_case_variants() {
        let dir = make_temp_dir("concurrent");
        let mgr = TransferManager::default();

        let data_a = b"Content from Peer A";
        let data_b = b"Content from Peer B (must not overwrite A)";
        let data_c = b"Content with UPPERCASE variant";

        let sha_a = format!("{:x}", Sha256::digest(data_a));
        let sha_b = format!("{:x}", Sha256::digest(data_b));
        let sha_c = format!("{:x}", Sha256::digest(data_c));

        // Both begin BEFORE either finishes (classic TOCTOU race)
        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "peerA_1".into(),
                file_name: "proposal.pdf".into(),
                expected_size: data_a.len() as u64,
                expected_sha256: sha_a,
            },
        )
        .unwrap();
        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "peerB_1".into(),
                file_name: "proposal.pdf".into(),
                expected_size: data_b.len() as u64,
                expected_sha256: sha_b,
            },
        )
        .unwrap();
        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "peerC_1".into(),
                file_name: "PROPOSAL.PDF".into(),
                expected_size: data_c.len() as u64,
                expected_sha256: sha_c,
            },
        )
        .unwrap();

        mgr.append_chunk("peerA_1", data_a).unwrap();
        mgr.append_chunk("peerB_1", data_b).unwrap();
        mgr.append_chunk("peerC_1", data_c).unwrap();

        let res_a = mgr.finish("peerA_1").unwrap();
        let res_b = mgr.finish("peerB_1").unwrap();
        let res_c = mgr.finish("peerC_1").unwrap();

        assert_ne!(res_a.saved_path.to_lowercase(), res_b.saved_path.to_lowercase());
        assert_ne!(res_a.saved_path.to_lowercase(), res_c.saved_path.to_lowercase());
        assert_ne!(res_b.saved_path.to_lowercase(), res_c.saved_path.to_lowercase());

        assert_eq!(fs::read(&res_a.saved_path).unwrap(), data_a);
        assert_eq!(fs::read(&res_b.saved_path).unwrap(), data_b);
        assert_eq!(fs::read(&res_c.saved_path).unwrap(), data_c);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn abort_all_and_cleanup_stale_parts_remove_temp_files() {
        let dir = make_temp_dir("cleanup");
        let mgr = TransferManager::default();
        let payload = b"partial";
        let sha = format!("{:x}", Sha256::digest(payload));

        let b = mgr
            .begin(
                &dir,
                TransferBeginRequest {
                    transfer_id: "tx_abort".into(),
                    file_name: "aborted.bin".into(),
                    expected_size: 1024,
                    expected_sha256: sha,
                },
            )
            .unwrap();
        assert!(Path::new(&b.part_path).exists());
        mgr.abort_all();
        assert!(!Path::new(&b.part_path).exists());

        let stale = dir.join(".orphan_123_test.bin.part");
        fs::write(&stale, b"stale").unwrap();
        assert_eq!(cleanup_stale_parts(&dir), 1);
        assert!(!stale.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
