use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
pub struct RecordingStartRequest {
    pub room_id: String,
    pub mime_type: String,
    pub custom_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingHandle {
    pub recording_id: String,
    pub part_path: String,
    pub final_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingProgress {
    pub recording_id: String,
    pub last_seq: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecordingResult {
    pub recording_id: String,
    pub final_path: String,
    pub total_bytes: u64,
    pub duration_sec: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct RecoveredRecording {
    pub original_part_path: String,
    pub recovered_path: String,
    pub total_bytes: u64,
    pub room_id: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct RecordingMeta {
    recording_id: String,
    room_id: String,
    mime_type: String,
    started_at_sec: u64,
    #[serde(default)]
    pid: u32,
    part_filename: String,
    final_filename: String,
}

struct ActiveRecording {
    file: File,
    part_path: PathBuf,
    final_path: PathBuf,
    meta_path: PathBuf,
    started_at_sec: u64,
    last_seq: u64,
    total_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SlotPhase {
    Active,
    Finalizing,
    Committed,
    Aborted,
}

/// P2-03 (v0.2.27): Per-recording slot retained in `active` across `Active -> Finalizing`
/// so `abort()` can signal cancellation immediately even while disk flush/sync is in progress.
struct RecordingSlot {
    cancelled: AtomicBool,
    phase: Mutex<SlotPhase>,
    inner: Mutex<Option<ActiveRecording>>,
}

#[derive(Clone, Default)]
pub struct RecorderManager {
    active: Arc<Mutex<HashMap<String, Arc<RecordingSlot>>>>,
}

#[cfg(unix)]
fn open_recording_part_exclusive(part_path: &Path) -> Result<File, String> {
    use std::os::unix::io::AsRawFd;
    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;

    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(part_path)
        .map_err(|e| format!("Failed to create part file: {e}"))?;

    let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
    if rc != 0 {
        drop(file);
        let _ = fs::remove_file(part_path);
        return Err("Failed to acquire exclusive flock on recording .part file".to_string());
    }
    Ok(file)
}

#[cfg(windows)]
fn open_recording_part_exclusive(part_path: &Path) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .share_mode(0)
        .open(part_path)
        .map_err(|e| format!("Failed to create exclusive part file: {e}"))
}

#[cfg(not(any(unix, windows)))]
fn open_recording_part_exclusive(part_path: &Path) -> Result<File, String> {
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(part_path)
        .map_err(|e| format!("Failed to create part file: {e}"))
}

#[cfg(unix)]
fn is_part_file_actively_locked(part_path: &Path) -> bool {
    use std::os::unix::io::AsRawFd;
    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;
    const LOCK_UN: i32 = 8;

    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }

    let Ok(file) = OpenOptions::new().read(true).write(true).open(part_path) else {
        return true;
    };
    let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
    if rc != 0 {
        return true;
    }
    unsafe {
        let _ = flock(file.as_raw_fd(), LOCK_UN);
    }
    false
}

#[cfg(windows)]
fn is_part_file_actively_locked(part_path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(part_path)
        .is_err()
}

#[cfg(not(any(unix, windows)))]
fn is_part_file_actively_locked(_part_path: &Path) -> bool {
    false
}

#[cfg(unix)]
fn is_other_process_alive(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let rc = unsafe { kill(pid as i32, 0) };
    if rc == 0 {
        return true;
    }
    !matches!(std::io::Error::last_os_error().raw_os_error(), Some(3))
}

#[cfg(windows)]
fn is_other_process_alive(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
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
            return matches!(std::io::Error::last_os_error().raw_os_error(), Some(5));
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(not(any(unix, windows)))]
fn is_other_process_alive(_pid: u32) -> bool {
    false
}

fn finalize_aborted_recording(
    recording_id: &str,
    mut rec: ActiveRecording,
) -> Option<RecordingResult> {
    let _ = rec.file.flush();
    let _ = rec.file.sync_all();
    drop(rec.file);

    let disk_bytes = fs::metadata(&rec.part_path)
        .map(|m| m.len())
        .unwrap_or(rec.total_bytes);
    let salvaged_bytes = rec.total_bytes.max(disk_bytes);

    if salvaged_bytes == 0 {
        let _ = fs::remove_file(&rec.part_path);
        let _ = fs::remove_file(&rec.meta_path);
        return None;
    }

    let partial_name = rec
        .final_path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| format!("partial_{n}"))
        .unwrap_or_else(|| format!("partial_{recording_id}.webm"));
    let partial_path = rec
        .final_path
        .parent()
        .map(|p| p.join(&partial_name))
        .unwrap_or_else(|| PathBuf::from(&partial_name));

    let final_location = if fs::rename(&rec.part_path, &partial_path).is_ok() {
        let _ = fs::remove_file(&rec.meta_path);
        partial_path
    } else {
        rec.part_path.clone()
    };

    let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
    Some(RecordingResult {
        recording_id: recording_id.to_string(),
        final_path: final_location.to_string_lossy().into_owned(),
        total_bytes: salvaged_bytes,
        duration_sec,
    })
}

impl RecorderManager {
    pub fn start(
        &self,
        default_dir: &Path,
        req: RecordingStartRequest,
    ) -> Result<RecordingHandle, String> {
        let target_dir = match &req.custom_dir {
            Some(dir) if !dir.trim().is_empty() => PathBuf::from(dir.trim()),
            _ => default_dir.to_path_buf(),
        };
        fs::create_dir_all(&target_dir)
            .map_err(|e| format!("Failed to create recordings dir: {e}"))?;

        let now_sec = unix_now_sec();
        let now_ms = unix_now_millis();
        let safe_room: String = req
            .room_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(32)
            .collect();
        let ext = if req.mime_type.contains("mp4") {
            "mp4"
        } else {
            "webm"
        };

        let recording_id = format!("rec_{now_ms}_{safe_room}");
        let final_filename = format!("meetdx_{safe_room}_{now_ms}.{ext}");
        let part_filename = format!("{final_filename}.part");
        let meta_filename = format!("{final_filename}.meta.json");

        let part_path = target_dir.join(&part_filename);
        let final_path = target_dir.join(&final_filename);
        let meta_path = target_dir.join(&meta_filename);

        let file = open_recording_part_exclusive(&part_path)?;

        let meta = RecordingMeta {
            recording_id: recording_id.clone(),
            room_id: req.room_id,
            mime_type: req.mime_type,
            started_at_sec: now_sec,
            pid: std::process::id(),
            part_filename,
            final_filename,
        };
        let meta_json = serde_json::to_string_pretty(&meta)
            .map_err(|e| format!("Failed to serialize recording meta: {e}"))?;
        if let Err(e) = fs::write(&meta_path, meta_json) {
            drop(file);
            let _ = fs::remove_file(&part_path);
            return Err(format!("Failed to write recording meta: {e}"));
        }

        let handle = RecordingHandle {
            recording_id: recording_id.clone(),
            part_path: part_path.to_string_lossy().into_owned(),
            final_path: final_path.to_string_lossy().into_owned(),
        };

        let slot = Arc::new(RecordingSlot {
            cancelled: AtomicBool::new(false),
            phase: Mutex::new(SlotPhase::Active),
            inner: Mutex::new(Some(ActiveRecording {
                file,
                part_path,
                final_path,
                meta_path,
                started_at_sec: now_sec,
                last_seq: 0,
                total_bytes: 0,
            })),
        });

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "RecorderManager lock poisoned".to_string())?;
        guard.insert(recording_id, slot);

        Ok(handle)
    }

    pub fn append_chunk(
        &self,
        recording_id: &str,
        seq: u64,
        bytes: &[u8],
    ) -> Result<RecordingProgress, String> {
        let slot = {
            let guard = self
                .active
                .lock()
                .map_err(|_| "RecorderManager lock poisoned".to_string())?;
            guard
                .get(recording_id)
                .cloned()
                .ok_or_else(|| format!("Unknown recording_id: {recording_id}"))?
        };

        if slot.cancelled.load(Ordering::SeqCst) {
            return Err(format!("Recording {recording_id} was cancelled"));
        }

        let mut inner_guard = slot
            .inner
            .lock()
            .map_err(|_| "RecordingSlot lock poisoned".to_string())?;

        if slot.cancelled.load(Ordering::SeqCst) {
            if let Some(rec) = inner_guard.take() {
                drop(inner_guard);
                self.finish_slot_abort(recording_id, &slot, rec);
            }
            return Err(format!("Recording {recording_id} was cancelled"));
        }

        let rec = inner_guard
            .as_mut()
            .ok_or_else(|| format!("Recording {recording_id} already finalized"))?;

        if seq == 0 || seq <= rec.last_seq {
            return Err(format!(
                "Out-of-order or duplicate chunk seq={seq} (last={})",
                rec.last_seq
            ));
        }

        rec.file
            .write_all(bytes)
            .map_err(|e| format!("Failed to write recording chunk: {e}"))?;

        if seq % 5 == 0 {
            rec.file
                .sync_data()
                .map_err(|e| format!("Failed to sync recording file: {e}"))?;
        }

        rec.last_seq = seq;
        rec.total_bytes += bytes.len() as u64;

        let progress = RecordingProgress {
            recording_id: recording_id.to_string(),
            last_seq: rec.last_seq,
            total_bytes: rec.total_bytes,
        };

        // If abort() was signaled while write_all/sync_data was executing, salvage immediately now!
        if slot.cancelled.load(Ordering::SeqCst) {
            if let Some(rec_owned) = inner_guard.take() {
                drop(inner_guard);
                self.finish_slot_abort(recording_id, &slot, rec_owned);
            }
            return Err(format!("Recording {recording_id} aborted during chunk write"));
        }

        Ok(progress)
    }

    pub fn stop(&self, recording_id: &str) -> Result<RecordingResult, String> {
        self.stop_internal(recording_id, || {})
    }

    /// P2-03 (v0.2.27): Keeps `slot` registered in `active` during `SlotPhase::Finalizing`
    /// so `abort()` can cancel cleanly right up to the atomic `fs::rename` commit boundary.
    fn stop_internal<F>(
        &self,
        recording_id: &str,
        before_commit_hook: F,
    ) -> Result<RecordingResult, String>
    where
        F: FnOnce(),
    {
        let slot = {
            let guard = self
                .active
                .lock()
                .map_err(|_| "RecorderManager lock poisoned".to_string())?;
            guard
                .get(recording_id)
                .cloned()
                .ok_or_else(|| format!("Unknown recording_id: {recording_id}"))?
        };

        {
            let mut phase_guard = slot
                .phase
                .lock()
                .map_err(|_| "RecordingSlot phase lock poisoned".to_string())?;
            if *phase_guard != SlotPhase::Active {
                return Err(format!("Recording {recording_id} is not active ({:?})", *phase_guard));
            }
            if slot.cancelled.load(Ordering::SeqCst) {
                return Err(format!("Recording {recording_id} was cancelled"));
            }
            *phase_guard = SlotPhase::Finalizing;
        }

        let mut inner_guard = slot
            .inner
            .lock()
            .map_err(|_| "RecordingSlot lock poisoned".to_string())?;

        let Some(mut rec) = inner_guard.take() else {
            drop(inner_guard);
            self.remove_slot(recording_id);
            return Err(format!("Unknown recording_id: {recording_id}"));
        };

        if let Err(e) = rec.file.flush().and_then(|_| rec.file.sync_all()) {
            drop(inner_guard);
            self.finish_slot_abort(recording_id, &slot, rec);
            return Err(format!("Failed to flush recording file: {e}"));
        }

        // Hook for testing cancellation right before atomic commit while slot is Finalizing
        before_commit_hook();

        // Check if abort() arrived during flush/sync BEFORE promoting final file
        if slot.cancelled.load(Ordering::SeqCst) {
            drop(inner_guard);
            self.finish_slot_abort(recording_id, &slot, rec);
            return Err(format!("Recording {recording_id} was aborted during finalization"));
        }

        drop(rec.file);

        if let Err(e) = fs::rename(&rec.part_path, &rec.final_path) {
            drop(inner_guard);
            if let Ok(mut pg) = slot.phase.lock() {
                *pg = SlotPhase::Aborted;
            }
            self.remove_slot(recording_id);
            return Err(format!("Failed to finalize recording file: {e}"));
        }
        let _ = fs::remove_file(&rec.meta_path);

        if let Ok(mut pg) = slot.phase.lock() {
            *pg = SlotPhase::Committed;
        }
        drop(inner_guard);
        self.remove_slot(recording_id);

        let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
        Ok(RecordingResult {
            recording_id: recording_id.to_string(),
            final_path: rec.final_path.to_string_lossy().into_owned(),
            total_bytes: rec.total_bytes,
            duration_sec,
        })
    }

    /// P2-03 (v0.2.27): Non-blocking cancellation signal!
    /// - Sets `cancelled = true` immediately so any blocked `append_chunk`/`stop` knows to salvage.
    /// - Uses `try_lock()` on `slot.inner`: if I/O is idle, salvages/cleans up immediately;
    ///   if I/O is currently blocked in OS write/sync, returns cleanly without hanging the caller
    ///   and leaves cleanup to the finishing I/O thread (or startup recovery).
    pub fn abort(&self, recording_id: &str) -> Result<Option<RecordingResult>, String> {
        let slot = {
            let guard = self
                .active
                .lock()
                .map_err(|_| "RecorderManager lock poisoned".to_string())?;
            match guard.get(recording_id) {
                Some(s) => s.clone(),
                None => return Ok(None),
            }
        };

        slot.cancelled.store(true, Ordering::SeqCst);

        let result = match slot.inner.try_lock() {
            Ok(mut inner_guard) => {
                let rec_opt = inner_guard.take();
                drop(inner_guard);
                if let Ok(mut pg) = slot.phase.lock() {
                    if *pg != SlotPhase::Committed {
                        *pg = SlotPhase::Aborted;
                    }
                }
                self.remove_slot(recording_id);
                Ok(rec_opt.and_then(|rec| finalize_aborted_recording(recording_id, rec)))
            }
            Err(TryLockError::WouldBlock) => {
                // Disk I/O is currently blocked inside OS write/sync. Cancellation flag is set,
                // so finishing I/O will immediately salvage/abort rather than promoting a final file.
                Err(format!(
                    "Recording {recording_id} abort signaled while disk I/O is busy; partial file will be salvaged once I/O unblocks or on next startup"
                ))
            }
            Err(TryLockError::Poisoned(_)) => Err("RecordingSlot lock poisoned".to_string()),
        };
        result
    }

    pub fn abort_all(&self) {
        let ids: Vec<String> = match self.active.lock() {
            Ok(guard) => guard.keys().cloned().collect(),
            Err(_) => Vec::new(),
        };
        for id in ids {
            let _ = self.abort(&id);
        }
    }

    fn finish_slot_abort(&self, recording_id: &str, slot: &RecordingSlot, rec: ActiveRecording) {
        let _ = finalize_aborted_recording(recording_id, rec);
        if let Ok(mut pg) = slot.phase.lock() {
            if *pg != SlotPhase::Committed {
                *pg = SlotPhase::Aborted;
            }
        }
        self.remove_slot(recording_id);
    }

    fn remove_slot(&self, recording_id: &str) {
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(recording_id);
        }
    }

    pub fn recover_incomplete(&self, dir: &Path) -> Result<Vec<RecoveredRecording>, String> {
        if !dir.is_dir() {
            return Ok(Vec::new());
        }

        let active_ids: Vec<String> = match self.active.lock() {
            Ok(guard) => guard.keys().cloned().collect(),
            Err(_) => Vec::new(),
        };

        let mut recovered = Vec::new();
        let entries =
            fs::read_dir(dir).map_err(|e| format!("Failed to scan recordings dir: {e}"))?;

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !name.ends_with(".meta.json") {
                continue;
            }

            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(meta) = serde_json::from_str::<RecordingMeta>(&raw) else {
                continue;
            };

            if active_ids.iter().any(|id| id == &meta.recording_id) {
                continue;
            }
            if is_other_process_alive(meta.pid) {
                continue;
            }

            let part_path = dir.join(&meta.part_filename);
            if !part_path.is_file() {
                let _ = fs::remove_file(&path);
                continue;
            }

            if is_part_file_actively_locked(&part_path) {
                continue;
            }

            let size = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
            if size == 0 {
                let _ = fs::remove_file(&part_path);
                let _ = fs::remove_file(&path);
                continue;
            }

            let recovered_name = format!("recovered_{}", meta.final_filename);
            let recovered_path = dir.join(&recovered_name);
            if fs::rename(&part_path, &recovered_path).is_ok() {
                let _ = fs::remove_file(&path);
                recovered.push(RecoveredRecording {
                    original_part_path: part_path.to_string_lossy().into_owned(),
                    recovered_path: recovered_path.to_string_lossy().into_owned(),
                    total_bytes: size,
                    room_id: meta.room_id,
                });
            }
        }

        Ok(recovered)
    }
}

fn unix_now_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn unix_now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("meetdx_rec_{label}_{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn records_and_recovers_after_simulated_crash() {
        let dir = make_temp_dir("crash");
        let mgr = RecorderManager::default();

        let h1 = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-01".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h1.recording_id, 1, b"chunk-1").unwrap();
        mgr.append_chunk(&h1.recording_id, 2, b"chunk-2").unwrap();
        assert!(mgr.append_chunk(&h1.recording_id, 2, b"dup").is_err());
        let res = mgr.stop(&h1.recording_id).unwrap();
        assert_eq!(fs::read(&res.final_path).unwrap(), b"chunk-1chunk-2");

        {
            let crashed = RecorderManager::default();
            let h2 = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-crash".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            crashed
                .append_chunk(&h2.recording_id, 1, b"salvaged-bytes")
                .unwrap();
        }

        let recovered = mgr.recover_incomplete(&dir).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].room_id, "room-crash");
        assert_eq!(fs::read(&recovered[0].recovered_path).unwrap(), b"salvaged-bytes");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_02_abort_cleans_zero_byte_start_failure_and_salvages_partial_bytes() {
        let dir = make_temp_dir("abort");
        let mgr = RecorderManager::default();

        let h_empty = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-empty".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        let res_empty = mgr.abort(&h_empty.recording_id).unwrap();
        assert!(res_empty.is_none());
        assert!(!Path::new(&h_empty.part_path).exists());

        let h_part = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-partial".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h_part.recording_id, 1, b"salvaged-video-data")
            .unwrap();
        let salvaged = mgr.abort(&h_part.recording_id).unwrap().unwrap();
        assert_eq!(salvaged.total_bytes, 19);
        assert_eq!(fs::read(&salvaged.final_path).unwrap(), b"salvaged-video-data");
        assert!(mgr.abort(&h_part.recording_id).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_abort_during_finalizing_cancels_promotion_and_salvages_partial_without_deadlock() {
        let dir = make_temp_dir("fin_abort");
        let mgr = RecorderManager::default();

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-fin".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h.recording_id, 1, b"partial-video-frame")
            .unwrap();

        let stop_err = mgr
            .stop_internal(&h.recording_id, || {
                // While stop() holds slot.inner in Finalizing phase, abort() must NOT deadlock!
                let abort_res = mgr.abort(&h.recording_id);
                assert!(abort_res.is_err());
                assert!(abort_res.unwrap_err().contains("abort signaled"));
            })
            .unwrap_err();
        assert!(stop_err.contains("aborted during finalization"));
        assert!(!Path::new(&h.final_path).exists());

        // Partial salvaged file must exist instead of the normal final file
        let partial_entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .map(|n| n.starts_with("partial_"))
                    .unwrap_or(false)
            })
            .collect();
        assert_eq!(partial_entries.len(), 1);
        assert_eq!(
            fs::read(partial_entries[0].path()).unwrap(),
            b"partial-video-frame"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_04_recover_incomplete_excludes_actively_locked_recording_from_second_instance() {
        let dir = make_temp_dir("active_lock");
        let live_instance = RecorderManager::default();
        let second_instance = RecorderManager::default();

        let h = live_instance
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-live".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        live_instance
            .append_chunk(&h.recording_id, 1, b"live-recording-frame-1")
            .unwrap();

        let recovered = second_instance.recover_incomplete(&dir).unwrap();
        assert_eq!(recovered.len(), 0);
        assert!(Path::new(&h.part_path).is_file());

        live_instance
            .append_chunk(&h.recording_id, 2, b"-frame-2")
            .unwrap();
        let done = live_instance.stop(&h.recording_id).unwrap();
        assert_eq!(
            fs::read(&done.final_path).unwrap(),
            b"live-recording-frame-1-frame-2"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
