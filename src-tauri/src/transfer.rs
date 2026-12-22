use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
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
const MAX_PRE_ABORTED_TOMBSTONES: usize = 256;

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

/// P2-03: Tracks transfer across both Receiving and Finalizing phases so abort() can cancel
/// pre-commit work without ever deleting an already-committed final file.
enum TransferEntry {
    Receiving(ActiveTransfer),
    Finalizing { cancelled: Arc<AtomicBool> },
}

#[derive(Default)]
pub struct TransferManager {
    active: Mutex<HashMap<String, TransferEntry>>,
    /// P2-01: Bounded FIFO tombstones for transfer IDs aborted before `begin()` arrived.
    pre_aborted: Mutex<VecDeque<String>>,
    /// Lock ordering invariant: ALWAYS acquire `commit_lock` before `active` (if both needed).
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

        if meta.app != META_APP_TAG || !meta.part_filename.ends_with(".part") {
            continue;
        }
        if meta.part_filename.contains('/') || meta.part_filename.contains('\\') {
            continue;
        }
        if meta.pid == current_pid || is_process_alive(meta.pid) {
            continue;
        }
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
        // P2-01: Check if abort() arrived before begin() due to async IPC ordering
        if let Ok(mut tombstones) = self.pre_aborted.lock() {
            if let Some(pos) = tombstones.iter().position(|id| id == &req.transfer_id) {
                tombstones.remove(pos);
                return Err(format!(
                    "Transfer {} was already aborted before begin",
                    req.transfer_id
                ));
            }
        }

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
            TransferEntry::Receiving(ActiveTransfer {
                file,
                downloads_dir: downloads_dir.to_path_buf(),
                sanitized_name: sanitized_name.clone(),
                part_path: part_path.clone(),
                meta_path,
                expected_size: req.expected_size,
                expected_sha256: expected_sha,
                bytes_written: 0,
                hasher: Sha256::new(),
            }),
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
        let Some(entry) = guard.get_mut(transfer_id) else {
            return Err(format!("Unknown transfer_id: {transfer_id}"));
        };
        let TransferEntry::Receiving(tx) = entry else {
            return Err(format!("Transfer already finalizing: {transfer_id}"));
        };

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
        self.finish_internal(transfer_id, || {})
    }

    /// Internal finish implementation supporting a deterministic pre-commit test hook.
    fn finish_internal<F>(
        &self,
        transfer_id: &str,
        before_commit_hook: F,
    ) -> Result<TransferFinishResponse, String>
    where
        F: FnOnce(),
    {
        // Step 1: Transition Receiving -> Finalizing atomically under `active` lock
        let cancelled = Arc::new(AtomicBool::new(false));
        let mut tx = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "TransferManager lock poisoned".to_string())?;
            let Some(prev) = guard.remove(transfer_id) else {
                return Err(format!("Unknown transfer_id: {transfer_id}"));
            };
            match prev {
                TransferEntry::Receiving(active_tx) => {
                    guard.insert(
                        transfer_id.to_string(),
                        TransferEntry::Finalizing {
                            cancelled: cancelled.clone(),
                        },
                    );
                    active_tx
                }
                other @ TransferEntry::Finalizing { .. } => {
                    guard.insert(transfer_id.to_string(), other);
                    return Err(format!("Transfer already finalizing: {transfer_id}"));
                }
            }
        };

        let cleanup_entry = |part: &Path, meta: &Path| {
            let _ = fs::remove_file(part);
            let _ = fs::remove_file(meta);
            if let Ok(mut guard) = self.active.lock() {
                guard.remove(transfer_id);
            }
        };

        // Step 2: Flush, sync, and verify size + SHA-256 while still cancellable
        if let Err(e) = tx.file.flush().and_then(|_| tx.file.sync_all()) {
            drop(tx.file);
            cleanup_entry(&tx.part_path, &tx.meta_path);
            return Err(format!("Failed to flush transfer file: {e}"));
        }
        drop(tx.file);

        if cancelled.load(Ordering::SeqCst) {
            cleanup_entry(&tx.part_path, &tx.meta_path);
            return Err("Transfer aborted during finalization".to_string());
        }

        let actual_sha = format!("{:x}", tx.hasher.finalize());
        if tx.bytes_written != tx.expected_size || actual_sha != tx.expected_sha256 {
            cleanup_entry(&tx.part_path, &tx.meta_path);
            return Err(format!(
                "Transfer verification failed (size={}/{}, sha256 mismatch); .part discarded",
                tx.bytes_written, tx.expected_size
            ));
        }

        // Hook for unit testing cancellation right before atomic commit boundary
        before_commit_hook();

        // Step 3: Commit boundary — check `cancelled` one final time under `commit_lock`
        let _commit_guard = self
            .commit_lock
            .lock()
            .map_err(|_| "TransferManager commit lock poisoned".to_string())?;

        if cancelled.load(Ordering::SeqCst) {
            drop(_commit_guard);
            cleanup_entry(&tx.part_path, &tx.meta_path);
            return Err("Transfer aborted before commit".to_string());
        }

        let final_path = match commit_part_without_overwrite(
            &tx.part_path,
            &tx.downloads_dir,
            &tx.sanitized_name,
        ) {
            Ok(path) => path,
            Err(err) => {
                drop(_commit_guard);
                cleanup_entry(&tx.part_path, &tx.meta_path);
                return Err(err);
            }
        };

        // Committed successfully (point of no return): clean sidecar & remove from active map
        let _ = fs::remove_file(&tx.meta_path);
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(transfer_id);
        }

        Ok(TransferFinishResponse {
            transfer_id: transfer_id.to_string(),
            saved_path: final_path.to_string_lossy().into_owned(),
            bytes_written: tx.bytes_written,
            sha256: actual_sha,
        })
    }

    pub fn abort(&self, transfer_id: &str) {
        if let Ok(mut guard) = self.active.lock() {
            match guard.get(transfer_id) {
                Some(TransferEntry::Finalizing { cancelled }) => {
                    // Signal in-flight finish() to abort before commit; never touch committed files
                    cancelled.store(true, Ordering::SeqCst);
                }
                Some(TransferEntry::Receiving(_)) => {
                    if let Some(TransferEntry::Receiving(tx)) = guard.remove(transfer_id) {
                        drop(tx.file);
                        let _ = fs::remove_file(&tx.part_path);
                        let _ = fs::remove_file(&tx.meta_path);
                    }
                }
                None => {
                    // P2-01: Record tombstone so an in-flight begin() arriving later is rejected cleanly
                    if let Ok(mut tombstones) = self.pre_aborted.lock() {
                        if !tombstones.iter().any(|id| id == transfer_id) {
                            while tombstones.len() >= MAX_PRE_ABORTED_TOMBSTONES {
                                tombstones.pop_front();
                            }
                            tombstones.push_back(transfer_id.to_string());
                        }
                    }
                }
            }
        }
    }

    pub fn abort_all(&self) {
        if let Ok(mut guard) = self.active.lock() {
            let mut to_remove = Vec::new();
            for (id, entry) in guard.iter() {
                match entry {
                    TransferEntry::Finalizing { cancelled } => {
                        cancelled.store(true, Ordering::SeqCst);
                    }
                    TransferEntry::Receiving(_) => {
                        to_remove.push(id.clone());
                    }
                }
            }
            for id in to_remove {
                if let Some(TransferEntry::Receiving(tx)) = guard.remove(&id) {
                    drop(tx.file);
                    let _ = fs::remove_file(&tx.part_path);
                    let _ = fs::remove_file(&tx.meta_path);
                }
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
    fn p2_03_abort_during_finalizing_cancels_before_commit_and_post_commit_abort_keeps_file() {
        let dir = make_temp_dir("finalizing_cancel");
        let mgr = TransferManager::default();
        let payload = b"Cancel me during finalizing";
        let sha = format!("{:x}", Sha256::digest(payload));

        // 1. Abort triggered while in Finalizing phase before commit boundary
        let b1 = mgr
            .begin(
                &dir,
                TransferBeginRequest {
                    transfer_id: "tx_fin_abort".into(),
                    file_name: "cancelled.txt".into(),
                    expected_size: payload.len() as u64,
                    expected_sha256: sha.clone(),
                },
            )
            .unwrap();
        mgr.append_chunk("tx_fin_abort", payload).unwrap();

        let err = mgr
            .finish_internal("tx_fin_abort", || {
                // Simulates TS calling transfer_receive_abort() while Rust is flushing/hashing
                mgr.abort("tx_fin_abort");
            })
            .unwrap_err();
        assert!(err.contains("aborted"));
        assert!(!Path::new(&b1.part_path).exists());
        assert!(!dir.join("cancelled.txt").exists());

        // 2. Late abort after successful commit MUST NOT delete the saved file
        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "tx_fin_ok".into(),
                file_name: "committed.txt".into(),
                expected_size: payload.len() as u64,
                expected_sha256: sha,
            },
        )
        .unwrap();
        mgr.append_chunk("tx_fin_ok", payload).unwrap();
        let done = mgr.finish("tx_fin_ok").unwrap();
        mgr.abort("tx_fin_ok");
        assert!(Path::new(&done.saved_path).is_file());
        assert_eq!(fs::read(&done.saved_path).unwrap(), payload);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_07_strict_cleanup_preserves_unrelated_active_and_recent_parts() {
        let dir = make_temp_dir("strict_cleanup");
        let tmp_dir = dir.join(TEMP_SUBDIR_NAME);
        fs::create_dir_all(&tmp_dir).unwrap();
        let now = 2_000_000_000u64;

        let foreign_root = dir.join(".browser_download.part");
        fs::write(&foreign_root, b"foreign").unwrap();

        let foreign_tmp = tmp_dir.join("unknown.part");
        fs::write(&foreign_tmp, b"unowned").unwrap();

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

        let recent_part = tmp_dir.join("mdx_recent.part");
        let recent_meta = tmp_dir.join("mdx_recent.part.meta.json");
        fs::write(&recent_part, b"recent").unwrap();
        fs::write(
            &recent_meta,
            serde_json::to_string(&PartSidecarMeta {
                app: META_APP_TAG.to_string(),
                transfer_id: "recent".into(),
                pid: 0,
                created_at_sec: now - 30,
                part_filename: "mdx_recent.part".into(),
            })
            .unwrap(),
        )
        .unwrap();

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
    #[test]
    fn ci_512mib_full_streaming_receive_verify_and_atomic_save() {
        let dir = make_temp_dir("512mib");
        let mgr = TransferManager::default();
        let total_size: u64 = MAX_TRANSFER_FILE_BYTES; // 512 MiB exact upper limit
        let chunk = vec![0xA5u8; 1024 * 1024]; // 1 MiB reusable buffer (512 iterations)

        // Compute authoritative SHA-256 incrementally (takes ~1s with opt-level=3 on sha2)
        let mut ref_hasher = Sha256::new();
        for _ in 0..512 {
            ref_hasher.update(&chunk);
        }
        let expected_sha = format!("{:x}", ref_hasher.finalize());

        mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "tx_512mib".into(),
                file_name: "archive_512mib.bin".into(),
                expected_size: total_size,
                expected_sha256: expected_sha.clone(),
            },
        )
        .unwrap();

        let mut written = 0u64;
        for _ in 0..512 {
            written = mgr.append_chunk("tx_512mib", &chunk).unwrap();
        }
        assert_eq!(written, total_size);

        let done = mgr.finish("tx_512mib").unwrap();
        assert_eq!(done.bytes_written, total_size);
        assert_eq!(done.sha256, expected_sha);

        let saved_meta = fs::metadata(&done.saved_path).unwrap();
        assert_eq!(saved_meta.len(), total_size);

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_01_abort_before_begin_rejects_late_begin_with_zero_orphan_parts() {
        let dir = make_temp_dir("abort_before_begin");
        let mgr = TransferManager::default();
        let sha = format!("{:x}", Sha256::digest(b"hello"));

        // Abort arrives BEFORE begin() due to async IPC race
        mgr.abort("race_tx_1");

        let res = mgr.begin(
            &dir,
            TransferBeginRequest {
                transfer_id: "race_tx_1".into(),
                file_name: "orphan.bin".into(),
                expected_size: 5,
                expected_sha256: sha,
            },
        );
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("aborted before begin"));

        // Ensure .meetdx_tmp contains zero .part files
        let tmp_dir = dir.join(TEMP_SUBDIR_NAME);
        if tmp_dir.is_dir() {
            let count = fs::read_dir(&tmp_dir).unwrap().count();
            assert_eq!(count, 0);
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
