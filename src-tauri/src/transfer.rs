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
pub const TEMP_SUBDIR_NAME: &str = ".meetdx_tmp";
pub const DEFAULT_STALE_PART_MIN_AGE_SEC: u64 = 600;
const META_APP_TAG: &str = "meetdx";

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

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PartSidecarMeta {
    app: String,
    transfer_id: String,
    pid: u32,
    created_at_sec: u64,
    part_filename: String,
}

struct ActiveTransfer {
    file: File,
    downloads_dir: PathBuf,
    sanitized_name: String,
    part_path: PathBuf,
    meta_path: PathBuf,
    expected_size: u64,
    expected_sha256: String,
    bytes_written: u64,
    hasher: Sha256,
}

#[derive(Default)]
pub struct TransferManager {
    active: Mutex<HashMap<String, ActiveTransfer>>,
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

fn unix_now_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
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

/// Checks whether a process ID is currently alive on the host OS without external crates.
/// Conservative default: returns true if uncertain so live transfers are never deleted.
#[cfg(unix)]
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let rc = unsafe { kill(pid as i32, 0) };
    if rc == 0 {
        return true;
    }
    // ESRCH (3 on Linux/macOS) means no such process; EPERM (1) means alive but owned by another user
    match io::Error::last_os_error().raw_os_error() {
        Some(3) => false,
        _ => true,
    }
}

#[cfg(windows)]
fn is_process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            desired_access: u32,
            inherit_handle: i32,
            process_id: u32,
        ) -> *mut std::ffi::c_void;
        fn GetExitCodeProcess(handle: *mut std::ffi::c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            // ERROR_ACCESS_DENIED (5) means process exists; ERROR_INVALID_PARAMETER (87) means gone
            return matches!(io::Error::last_os_error().raw_os_error(), Some(5));
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(any(unix, windows)))]
fn is_process_alive(_pid: u32) -> bool {
    true
}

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

        match fs::hard_link(part_path, &candidate) {
            Ok(()) => {
                let _ = fs::remove_file(part_path);
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => match OpenOptions::new()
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
            },
        }
    }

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

/// P2-07: Strict startup cleanup restricted exclusively to `downloads_dir/.meetdx_tmp/`.
/// Only removes files that carry valid MeetDX sidecar metadata, belong to a confirmed dead PID,
/// and have exceeded `min_age_sec`. Never touches unrelated `.part` files or active instances.
pub fn cleanup_stale_parts(downloads_dir: &Path) -> usize {
    cleanup_stale_parts_with_policy(downloads_dir, DEFAULT_STALE_PART_MIN_AGE_SEC, unix_now_sec())
}

pub fn cleanup_stale_parts_with_policy(
    downloads_dir: &Path,
    min_age_sec: u64,
    now_sec: u64,
) -> usize {
    let tmp_dir = downloads_dir.join(TEMP_SUBDIR_NAME);
    let Ok(entries) = fs::read_dir(&tmp_dir) else {
        return 0;
    };

    let mut removed = 0;
    let current_pid = std::process::id();

    for entry in entries.flatten() {
        let meta_path = entry.path();
        let Some(name) = meta_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.ends_with(".part.meta.json") || !meta_path.is_file() {
            continue;
        }

        let Ok(raw) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<PartSidecarMeta>(&raw) else {
            continue;
        };

        // Must explicitly belong to MeetDX
        if meta.app != META_APP_TAG || !meta.part_filename.ends_with(".part") {
            continue;
        }
        // Reject path separators in sidecar filename
        if meta.part_filename.contains('/') || meta.part_filename.contains('\\') {
            continue;
        }

        // Never delete a transfer owned by the current or another still-running MeetDX process
        if meta.pid == current_pid || is_process_alive(meta.pid) {
            continue;
        }

        // Respect minimum elapsed age before reclaiming orphaned temp files
        let age_sec = now_sec.saturating_sub(meta.created_at_sec);
        if age_sec < min_age_sec {
            continue;
        }

        let part_path = tmp_dir.join(&meta.part_filename);
        let part_removed = if part_path.is_file() {
            fs::remove_file(&part_path).is_ok()
        } else {
            true
        };
        if part_removed {
            let _ = fs::remove_file(&meta_path);
            removed += 1;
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

        let tmp_dir = downloads_dir.join(TEMP_SUBDIR_NAME);
        fs::create_dir_all(&tmp_dir)
            .map_err(|e| format!("Failed to create MeetDX temp dir: {e}"))?;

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
        let part_filename = format!("mdx_{safe_id}_{nonce}.part");
        let part_path = tmp_dir.join(&part_filename);
        let meta_path = tmp_dir.join(format!("{part_filename}.meta.json"));

        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| format!("Failed to open .part file: {e}"))?;

        let sidecar = PartSidecarMeta {
            app: META_APP_TAG.to_string(),
            transfer_id: req.transfer_id.clone(),
            pid: std::process::id(),
            created_at_sec: unix_now_sec(),
            part_filename,
        };
        if let Ok(meta_json) = serde_json::to_string(&sidecar) {
            if let Err(e) = fs::write(&meta_path, meta_json) {
                drop(file);
                let _ = fs::remove_file(&part_path);
                return Err(format!("Failed to write .part metadata: {e}"));
            }
        }

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "TransferManager lock poisoned".to_string())?;
        if guard.contains_key(&req.transfer_id) {
            drop(file);
            let _ = fs::remove_file(&part_path);
            let _ = fs::remove_file(&meta_path);
            return Err(format!("Duplicate active transfer_id: {}", req.transfer_id));
        }

        guard.insert(
            req.transfer_id.clone(),
            ActiveTransfer {
                file,
                downloads_dir: downloads_dir.to_path_buf(),
                sanitized_name: sanitized_name.clone(),
                part_path: part_path.clone(),
                meta_path,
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
            let meta = tx.meta_path.clone();
            guard.remove(transfer_id);
            let _ = fs::remove_file(part);
            let _ = fs::remove_file(meta);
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
                let _ = fs::remove_file(&tx.meta_path);
                format!("Failed to flush transfer file: {e}")
            })?;
        drop(tx.file);

        let actual_sha = format!("{:x}", tx.hasher.finalize());
        if tx.bytes_written != tx.expected_size || actual_sha != tx.expected_sha256 {
            let _ = fs::remove_file(&tx.part_path);
            let _ = fs::remove_file(&tx.meta_path);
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
            let _ = fs::remove_file(&tx.meta_path);
            err
        })?;

        let _ = fs::remove_file(&tx.meta_path);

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
                let _ = fs::remove_file(&tx.meta_path);
            }
        }
    }

    pub fn abort_all(&self) {
        if let Ok(mut guard) = self.active.lock() {
            for (_, tx) in guard.drain() {
                drop(tx.file);
                let _ = fs::remove_file(&tx.part_path);
                let _ = fs::remove_file(&tx.meta_path);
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
    fn p2_07_strict_cleanup_preserves_unrelated_active_and_recent_parts() {
        let dir = make_temp_dir("strict_cleanup");
        let tmp_dir = dir.join(TEMP_SUBDIR_NAME);
        fs::create_dir_all(&tmp_dir).unwrap();
        let now = 2_000_000_000u64;

        // 1. Unrelated .part in downloads/ root must NEVER be touched
        let foreign_root = dir.join(".browser_download.part");
        fs::write(&foreign_root, b"foreign").unwrap();

        // 2. Unowned .part inside .meetdx_tmp without MeetDX metadata must NOT be touched
        let foreign_tmp = tmp_dir.join("unknown.part");
        fs::write(&foreign_tmp, b"unowned").unwrap();

        // 3. Active (current PID) MeetDX transfer must NOT be touched even if old
        let active_part = tmp_dir.join("mdx_active.part");
        let active_meta = tmp_dir.join("mdx_active.part.meta.json");
        fs::write(&active_part, b"alive").unwrap();
        fs::write(
            &active_meta,
            serde_json::to_string(&PartSidecarMeta {
                app: META_APP_TAG.to_string(),
                transfer_id: "active".into(),
                pid: std::process::id(),
                created_at_sec: now - 3600,
                part_filename: "mdx_active.part".into(),
            })
            .unwrap(),
        )
        .unwrap();

        // 4. Dead-PID transfer that is TOO RECENT (< min_age_sec) must NOT be deleted yet
        let recent_part = tmp_dir.join("mdx_recent.part");
        let recent_meta = tmp_dir.join("mdx_recent.part.meta.json");
        fs::write(&recent_part, b"recent").unwrap();
        fs::write(
            &recent_meta,
            serde_json::to_string(&PartSidecarMeta {
                app: META_APP_TAG.to_string(),
                transfer_id: "recent".into(),
                pid: 0, // guaranteed dead PID
                created_at_sec: now - 30,
                part_filename: "mdx_recent.part".into(),
            })
            .unwrap(),
        )
        .unwrap();

        // 5. Dead-PID MeetDX transfer older than min_age_sec MUST be cleaned up
        let stale_part = tmp_dir.join("mdx_stale.part");
        let stale_meta = tmp_dir.join("mdx_stale.part.meta.json");
        fs::write(&stale_part, b"stale").unwrap();
        fs::write(
            &stale_meta,
            serde_json::to_string(&PartSidecarMeta {
                app: META_APP_TAG.to_string(),
                transfer_id: "stale".into(),
                pid: 0,
                created_at_sec: now - 1200,
                part_filename: "mdx_stale.part".into(),
            })
            .unwrap(),
        )
        .unwrap();

        let removed = cleanup_stale_parts_with_policy(&dir, 600, now);
        assert_eq!(removed, 1);
        assert!(foreign_root.exists());
        assert!(foreign_tmp.exists());
        assert!(active_part.exists());
        assert!(recent_part.exists());
        assert!(!stale_part.exists());
        assert!(!stale_meta.exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
