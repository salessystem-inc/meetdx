use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, TryLockError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const MAX_RECORDED_OUTCOMES: usize = 256;
const OUTCOMES_FILENAME: &str = ".recording_outcomes.json";
const OUTCOMES_LOCK_FILENAME: &str = ".recording_outcomes.lock";

static OUTCOMES_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingStatusSnapshot {
    pub recording_id: String,
    /// "active" | "finalizing" | "salvaging" | "committed" | "partial_salvaged" | "failed_recoverable" | "aborted_empty" | "failed" | "unknown"
    pub state: String,
    pub final_path: Option<String>,
    pub total_bytes: u64,
    pub error: Option<String>,
    #[serde(default)]
    pub updated_at_ms: u64,
    #[serde(default)]
    pub revision: u64,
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
    Salvaging,
    Committed,
    Aborted,
}

struct RecordingSlot {
    cancelled: AtomicBool,
    /// P2-02 (v0.2.30): Ensures exactly ONE thread ever executes salvage/abort finalization.
    salvage_claimed: AtomicBool,
    /// Ensures at most ONE background salvage waiter thread is spawned on WouldBlock.
    abort_waiter_spawned: AtomicBool,
    phase: Mutex<SlotPhase>,
    inner: Mutex<Option<ActiveRecording>>,
}

/// P2-01 (v0.2.39): Reusable cross-process exclusive file lock shared by
/// `.recording_outcomes.lock` and per-recording-ID recovery locks under `.recovery_locks/`.
#[cfg(unix)]
struct ExclusiveFileLock {
    file: File,
}

#[cfg(unix)]
impl ExclusiveFileLock {
    fn acquire(lock_path: &Path) -> Result<Self, String> {
        use std::os::unix::io::AsRawFd;
        const LOCK_EX: i32 = 2;

        extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }

        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create lock dir: {e}"))?;
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(lock_path)
            .map_err(|e| format!("Failed to open lock file: {e}"))?;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX) };
        if rc != 0 {
            return Err(format!(
                "Failed to acquire exclusive flock: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(Self { file })
    }
}

#[cfg(unix)]
impl Drop for ExclusiveFileLock {
    fn drop(&mut self) {
        use std::os::unix::io::AsRawFd;
        const LOCK_UN: i32 = 8;
        extern "C" {
            fn flock(fd: i32, operation: i32) -> i32;
        }
        unsafe {
            let _ = flock(self.file.as_raw_fd(), LOCK_UN);
        }
    }
}

#[cfg(windows)]
struct ExclusiveFileLock {
    _file: File,
}

#[cfg(windows)]
impl ExclusiveFileLock {
    fn acquire(lock_path: &Path) -> Result<Self, String> {
        use std::os::windows::fs::OpenOptionsExt;
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create lock dir: {e}"))?;
        }
        for _ in 0..200 {
            match OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .share_mode(0)
                .open(lock_path)
            {
                Ok(file) => return Ok(Self { _file: file }),
                Err(_) => std::thread::sleep(std::time::Duration::from_millis(15)),
            }
        }
        Err("Timed out acquiring exclusive lock file".to_string())
    }
}

#[cfg(not(any(unix, windows)))]
struct ExclusiveFileLock;

#[cfg(not(any(unix, windows)))]
impl ExclusiveFileLock {
    fn acquire(_lock_path: &Path) -> Result<Self, String> {
        Ok(Self)
    }
}

fn acquire_outcomes_lock(dir: &Path) -> Result<ExclusiveFileLock, String> {
    ExclusiveFileLock::acquire(&dir.join(OUTCOMES_LOCK_FILENAME))
}

fn acquire_recording_recovery_lock(
    dir: &Path,
    recording_id: &str,
) -> Result<ExclusiveFileLock, String> {
    let safe_id: String = recording_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    let filename = if safe_id.is_empty() {
        "unknown.lock".to_string()
    } else {
        format!("{safe_id}.lock")
    };
    ExclusiveFileLock::acquire(&dir.join(".recovery_locks").join(filename))
}

/// P2-02 (v0.2.36): Non-destructive atomic file replacement.
/// Never removes `dst` before replacement succeeds, so an error preserves the existing file intact.
#[cfg(unix)]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(src, dst).map_err(|e| format!("Failed to atomically replace outcomes file: {e}"))
}

#[cfg(windows)]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;

    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let src_w: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_w: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(format!(
            "MoveFileExW failed while replacing outcomes file: {}",
            std::io::Error::last_os_error()
        ))
    }
}

#[cfg(not(any(unix, windows)))]
fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), String> {
    fs::rename(src, dst).map_err(|e| format!("Failed to replace outcomes file: {e}"))
}

fn outcome_state_priority(state: &str) -> u8 {
    match state {
        "committed" => 6,
        "partial_salvaged" => 5,
        "failed_recoverable" => 4,
        "failed" | "aborted_empty" => 3,
        "salvaging" => 2,
        "finalizing" => 1,
        _ => 0,
    }
}

fn is_positive_outcome(snap: &RecordingStatusSnapshot) -> bool {
    matches!(snap.state.as_str(), "committed" | "partial_salvaged")
        && snap.total_bytes > 0
        && snap
            .final_path
            .as_deref()
            .map(|p| !p.trim().is_empty())
            .unwrap_or(false)
}

/// P2-01 (v0.2.39): Guarantees valid monotonic recording state transitions so a confirmed
/// positive outcome (`committed` or `partial_salvaged` with saved bytes) can NEVER be downgraded
/// to `aborted_empty`, `failed`, or `failed_recoverable` regardless of revision numbers.
fn is_valid_outcome_transition(
    existing: &RecordingStatusSnapshot,
    incoming: &RecordingStatusSnapshot,
) -> bool {
    if existing.state == "committed" && is_positive_outcome(existing) {
        return incoming.state == "committed" && is_positive_outcome(incoming);
    }
    if existing.state == "partial_salvaged" && is_positive_outcome(existing) {
        return is_positive_outcome(incoming);
    }
    true
}

/// P2-01 & P2-03 (v0.2.39): Deterministic precedence rule respecting valid state transitions first,
/// then `(revision, updated_at_ms, state_priority)`.
fn should_replace_snapshot(
    existing: &RecordingStatusSnapshot,
    incoming: &RecordingStatusSnapshot,
) -> bool {
    if !is_valid_outcome_transition(existing, incoming) {
        return false;
    }
    if !is_valid_outcome_transition(incoming, existing) {
        return true;
    }
    if incoming.revision != existing.revision {
        return incoming.revision > existing.revision;
    }
    if incoming.updated_at_ms != existing.updated_at_ms {
        return incoming.updated_at_ms > existing.updated_at_ms;
    }
    outcome_state_priority(&incoming.state) >= outcome_state_priority(&existing.state)
}

/// P2-02 (v0.2.39): Explicit 4-way classification for reading `.recording_outcomes.json`.
/// Never conflates `Corrupt` or `IoError` with `Absent`.
enum OutcomesReadState {
    Absent,
    Valid(PersistedOutcomesFile),
    Corrupt(String),
    IoError(String),
}

#[derive(Default)]
struct OutcomeStore {
    map: HashMap<String, RecordingStatusSnapshot>,
    order: VecDeque<String>,
    file_revision: u64,
    persist_path: Option<PathBuf>,
    #[cfg(test)]
    fail_next_replace: bool,
    #[cfg(test)]
    fail_next_read_io: bool,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedOutcomesFile {
    #[serde(default)]
    file_revision: u64,
    outcomes: Vec<RecordingStatusSnapshot>,
}

impl OutcomeStore {
    fn load_from_path(path: PathBuf) -> Self {
        let mut store = Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            file_revision: 0,
            persist_path: Some(path.clone()),
            #[cfg(test)]
            fail_next_replace: false,
            #[cfg(test)]
            fail_next_read_io: false,
        };
        store.refresh_from_disk();
        store
    }

    fn set_persist_dir_if_unset(&mut self, dir: &Path) {
        if self.persist_path.is_some() {
            return;
        }
        self.persist_path = Some(dir.join(OUTCOMES_FILENAME));
        self.refresh_from_disk();
    }

    fn read_disk_file_unlocked(&mut self, path: &Path) -> OutcomesReadState {
        #[cfg(test)]
        if self.fail_next_read_io {
            self.fail_next_read_io = false;
            return OutcomesReadState::IoError(
                "Simulated transient I/O error reading outcomes file".to_string(),
            );
        }

        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return OutcomesReadState::Absent;
            }
            Err(e) => {
                return OutcomesReadState::IoError(format!(
                    "Failed to stat outcomes file: {e}"
                ));
            }
            Ok(meta) => {
                if !meta.is_file() {
                    return OutcomesReadState::Corrupt(
                        "Outcomes path exists but is not a regular file".to_string(),
                    );
                }
            }
        }

        let raw = match fs::read_to_string(path) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return OutcomesReadState::Absent;
            }
            Err(e) => {
                return OutcomesReadState::IoError(format!(
                    "Failed to read outcomes file: {e}"
                ));
            }
        };

        if raw.trim().is_empty() {
            return OutcomesReadState::Corrupt("Outcomes file is empty".to_string());
        }

        match serde_json::from_str::<PersistedOutcomesFile>(&raw) {
            Ok(parsed) => OutcomesReadState::Valid(parsed),
            Err(e) => OutcomesReadState::Corrupt(format!("Corrupted outcomes JSON: {e}")),
        }
    }

    fn merge_into_map(
        map: &mut HashMap<String, RecordingStatusSnapshot>,
        incoming: RecordingStatusSnapshot,
    ) {
        let id = incoming.recording_id.clone();
        match map.get(&id) {
            Some(existing) if !should_replace_snapshot(existing, &incoming) => {}
            _ => {
                map.insert(id, incoming);
            }
        }
    }

    fn rebuild_deterministic_order(
        map: &mut HashMap<String, RecordingStatusSnapshot>,
    ) -> VecDeque<String> {
        let mut keys: Vec<(u64, u64, String)> = map
            .values()
            .map(|s| (s.updated_at_ms, s.revision, s.recording_id.clone()))
            .collect();
        keys.sort();
        if keys.len() > MAX_RECORDED_OUTCOMES {
            let excess = keys.len() - MAX_RECORDED_OUTCOMES;
            for (_, _, evicted_id) in keys.drain(0..excess) {
                map.remove(&evicted_id);
            }
        }
        keys.into_iter().map(|(_, _, id)| id).collect()
    }

    fn refresh_from_disk(&mut self) {
        let Some(path) = self.persist_path.clone() else {
            return;
        };
        let Some(parent) = path.parent() else {
            return;
        };
        if !path.exists() {
            return;
        }
        if let Ok(_lock) = acquire_outcomes_lock(parent) {
            if let OutcomesReadState::Valid(parsed) = self.read_disk_file_unlocked(&path) {
                self.file_revision = self.file_revision.max(parsed.file_revision);
                for snap in parsed.outcomes {
                    Self::merge_into_map(&mut self.map, snap);
                }
                self.order = Self::rebuild_deterministic_order(&mut self.map);
            }
        }
    }

    fn insert_in_memory_monotonic(&mut self, mut snap: RecordingStatusSnapshot) {
        if let Some(existing) = self.map.get(&snap.recording_id) {
            if !is_valid_outcome_transition(existing, &snap) {
                return;
            }
        }
        let (prev_rev, prev_ts) = self
            .map
            .get(&snap.recording_id)
            .map(|s| (s.revision, s.updated_at_ms))
            .unwrap_or((0, 0));
        let now_ms = unix_now_millis() as u64;
        snap.revision = prev_rev.saturating_add(1);
        snap.updated_at_ms = now_ms.max(prev_ts.saturating_add(1));
        Self::merge_into_map(&mut self.map, snap);
        self.order = Self::rebuild_deterministic_order(&mut self.map);
    }

    /// P2-01, P2-02, P2-03 (v0.2.39): Fail-closed, lock-synchronized, transition-safe persistence.
    /// - Refuses to overwrite `.recording_outcomes.json` on `Corrupt` or `IoError`, keeping both
    ///   the original outcomes file and the recording's `.meta.json` intact for recovery.
    /// - Refuses to downgrade an already-persisted positive outcome (`committed` / `partial_salvaged`).
    fn record(&mut self, mut snap: RecordingStatusSnapshot) -> Result<(), String> {
        let Some(path) = self.persist_path.clone() else {
            self.insert_in_memory_monotonic(snap);
            return Ok(());
        };
        let parent = path
            .parent()
            .ok_or_else(|| "Outcomes persist path has no parent directory".to_string())?;
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create outcomes dir: {e}"))?;

        let _lock = acquire_outcomes_lock(parent)?;

        let mut working_map = self.map.clone();
        let mut next_file_rev = self.file_revision;

        match self.read_disk_file_unlocked(&path) {
            OutcomesReadState::Absent => {}
            OutcomesReadState::Valid(parsed) => {
                next_file_rev = next_file_rev.max(parsed.file_revision);
                for disk_snap in parsed.outcomes {
                    Self::merge_into_map(&mut working_map, disk_snap);
                }
            }
            OutcomesReadState::Corrupt(reason) => {
                // P2-02: NEVER overwrite a corrupted outcomes file! Preserve it for inspection/recovery.
                return Err(format!(
                    "Refusing to overwrite corrupted outcomes file: {reason}"
                ));
            }
            OutcomesReadState::IoError(reason) => {
                // P2-02: NEVER overwrite an unreadable outcomes file with stale cache!
                return Err(format!(
                    "Refusing to overwrite unreadable outcomes file: {reason}"
                ));
            }
        }

        // P2-01: Guard against invalid state downgrade (e.g., partial_salvaged -> aborted_empty)
        if let Some(existing) = working_map.get(&snap.recording_id) {
            if !is_valid_outcome_transition(existing, &snap) {
                self.map = working_map;
                self.order = Self::rebuild_deterministic_order(&mut self.map);
                self.file_revision = next_file_rev;
                return Ok(());
            }
        }

        let (prev_rev, prev_ts) = working_map
            .get(&snap.recording_id)
            .map(|s| (s.revision, s.updated_at_ms))
            .unwrap_or((0, 0));
        let now_ms = unix_now_millis() as u64;
        snap.revision = prev_rev.saturating_add(1);
        snap.updated_at_ms = now_ms.max(prev_ts.saturating_add(1));

        Self::merge_into_map(&mut working_map, snap);
        let working_order = Self::rebuild_deterministic_order(&mut working_map);
        next_file_rev = next_file_rev.saturating_add(1);

        let ordered: Vec<RecordingStatusSnapshot> = working_order
            .iter()
            .filter_map(|id| working_map.get(id).cloned())
            .collect();
        let payload = PersistedOutcomesFile {
            file_revision: next_file_rev,
            outcomes: ordered,
        };
        let json = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("Failed to serialize outcomes JSON: {e}"))?;

        let seq = OUTCOMES_TMP_SEQ.fetch_add(1, Ordering::SeqCst);
        let tmp_name = format!(
            "{}.tmp.{}.{}.{}",
            OUTCOMES_FILENAME,
            std::process::id(),
            unix_now_millis(),
            seq
        );
        let tmp_path = parent.join(&tmp_name);

        let mut tmp_file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create outcomes temp file: {e}"))?;
        if let Err(e) = tmp_file
            .write_all(json.as_bytes())
            .and_then(|_| tmp_file.sync_all())
        {
            drop(tmp_file);
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("Failed to write outcomes temp file: {e}"));
        }
        drop(tmp_file);

        #[cfg(test)]
        if self.fail_next_replace {
            self.fail_next_replace = false;
            let _ = fs::remove_file(&tmp_path);
            return Err("Simulated atomic replace failure on outcomes file".to_string());
        }

        if let Err(replace_err) = atomic_replace_file(&tmp_path, &path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(replace_err);
        }

        self.map = working_map;
        self.order = working_order;
        self.file_revision = next_file_rev;
        Ok(())
    }
}

#[derive(Clone, Default)]
pub struct RecorderManager {
    active: Arc<Mutex<HashMap<String, Arc<RecordingSlot>>>>,
    outcomes: Arc<Mutex<OutcomeStore>>,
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

/// P2-03 (v0.3.0): Explicit 4-way file existence & size classification.
/// Never conflates transient I/O / permission errors with `Missing` or `Empty` (0 bytes).
#[derive(Debug, Clone, PartialEq, Eq)]
enum FileProbeState {
    Missing,
    Empty,
    NonEmpty(u64),
    IoError(String),
}

fn probe_file_state(path: &Path) -> FileProbeState {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileProbeState::Missing,
        Err(e) => FileProbeState::IoError(format!("Failed to stat file: {e}")),
        Ok(meta) => {
            if !meta.is_file() {
                return FileProbeState::IoError("Target path is not a regular file".to_string());
            }
            let len = meta.len();
            if len == 0 {
                FileProbeState::Empty
            } else {
                FileProbeState::NonEmpty(len)
            }
        }
    }
}

struct AbortedCleanupPlan {
    result: Option<RecordingResult>,
    meta_to_remove: Option<PathBuf>,
    zero_part_to_remove: Option<PathBuf>,
    /// Set when file probe returned IoError while tracked bytes == 0; preserves `.part` & `.meta.json`!
    probe_error_part_path: Option<PathBuf>,
    probe_error: Option<String>,
}

fn finalize_aborted_recording(
    recording_id: &str,
    rec: ActiveRecording,
) -> AbortedCleanupPlan {
    finalize_aborted_recording_with_probe(recording_id, rec, probe_file_state)
}

fn finalize_aborted_recording_with_probe<P>(
    recording_id: &str,
    mut rec: ActiveRecording,
    mut probe_fn: P,
) -> AbortedCleanupPlan
where
    P: FnMut(&Path) -> FileProbeState,
{
    let _ = rec.file.flush();
    let _ = rec.file.sync_all();
    drop(rec.file);

    let salvaged_bytes = match probe_fn(&rec.part_path) {
        FileProbeState::NonEmpty(disk_bytes) => rec.total_bytes.max(disk_bytes),
        FileProbeState::Empty | FileProbeState::Missing => rec.total_bytes,
        FileProbeState::IoError(err_msg) => {
            if rec.total_bytes > 0 {
                rec.total_bytes
            } else {
                // P2-03 (v0.3.0): Cannot verify file size due to I/O error — NEVER delete `.part` or `.meta.json`!
                return AbortedCleanupPlan {
                    result: None,
                    meta_to_remove: None,
                    zero_part_to_remove: None,
                    probe_error_part_path: Some(rec.part_path),
                    probe_error: Some(err_msg),
                };
            }
        }
    };

    if salvaged_bytes == 0 {
        // Confirmed empty/missing with 0 tracked bytes: defer deletion until outcome persistence succeeds
        return AbortedCleanupPlan {
            result: None,
            meta_to_remove: Some(rec.meta_path),
            zero_part_to_remove: Some(rec.part_path),
            probe_error_part_path: None,
            probe_error: None,
        };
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

    let (final_location, can_remove_meta_after_persist) =
        if fs::rename(&rec.part_path, &partial_path).is_ok() {
            (partial_path, true)
        } else {
            (rec.part_path.clone(), false)
        };

    let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
    AbortedCleanupPlan {
        result: Some(RecordingResult {
            recording_id: recording_id.to_string(),
            final_path: final_location.to_string_lossy().into_owned(),
            total_bytes: salvaged_bytes,
            duration_sec,
        }),
        meta_to_remove: if can_remove_meta_after_persist {
            Some(rec.meta_path)
        } else {
            None
        },
        zero_part_to_remove: None,
        probe_error_part_path: None,
        probe_error: None,
    }
}

impl RecorderManager {
    /// P2-01 (v0.2.35): Creates a RecorderManager backed by `<storage_dir>/.recording_outcomes.json`
    /// so recording outcomes survive full process restarts.
    pub fn with_storage_dir(storage_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&storage_dir);
        let store = OutcomeStore::load_from_path(storage_dir.join(OUTCOMES_FILENAME));
        Self {
            active: Arc::new(Mutex::new(HashMap::new())),
            outcomes: Arc::new(Mutex::new(store)),
        }
    }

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
        if let Ok(mut store) = self.outcomes.lock() {
            store.set_persist_dir_if_unset(default_dir);
        }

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
            salvage_claimed: AtomicBool::new(false),
            abort_waiter_spawned: AtomicBool::new(false),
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
        self.append_chunk_internal(
            recording_id,
            seq,
            bytes,
            |file, data, do_sync| {
                file.write_all(data)
                    .map_err(|e| format!("Failed to write recording chunk: {e}"))?;
                if do_sync {
                    file.sync_data()
                        .map_err(|e| format!("Failed to sync recording file: {e}"))?;
                }
                Ok(())
            },
            || {},
        )
    }

    /// P2-02 (v0.2.30): Unified write/cancellation path with single-owner `salvage_claimed` guard.
    fn append_chunk_internal<F, H>(
        &self,
        recording_id: &str,
        seq: u64,
        bytes: &[u8],
        write_op: F,
        after_check_before_unlock_hook: H,
    ) -> Result<RecordingProgress, String>
    where
        F: FnOnce(&mut File, &[u8], bool) -> Result<(), String>,
        H: FnOnce(),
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

        if slot.cancelled.load(Ordering::SeqCst) {
            return Err(format!("Recording {recording_id} was cancelled"));
        }

        let mut inner_guard = slot
            .inner
            .lock()
            .map_err(|_| "RecordingSlot lock poisoned".to_string())?;

        if slot.cancelled.load(Ordering::SeqCst) {
            let _ = self.execute_locked_salvage(
                recording_id,
                &slot,
                inner_guard,
                Some("Cancelled before chunk write".to_string()),
            );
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

        let write_result = write_op(&mut rec.file, bytes, seq % 5 == 0);

        // Always inspect `cancelled` on BOTH Ok and Err paths so a failed write during abort never leaks!
        match write_result {
            Ok(()) => {
                rec.last_seq = seq;
                rec.total_bytes += bytes.len() as u64;
                let progress = RecordingProgress {
                    recording_id: recording_id.to_string(),
                    last_seq: rec.last_seq,
                    total_bytes: rec.total_bytes,
                };

                if slot.cancelled.load(Ordering::SeqCst) {
                    let _ = self.execute_locked_salvage(
                        recording_id,
                        &slot,
                        inner_guard,
                        Some("Aborted during chunk write".to_string()),
                    );
                    return Err(format!("Recording {recording_id} aborted during chunk write"));
                }

                after_check_before_unlock_hook();
                Ok(progress)
            }
            Err(write_err) => {
                if slot.cancelled.load(Ordering::SeqCst) {
                    let _ = self.execute_locked_salvage(
                        recording_id,
                        &slot,
                        inner_guard,
                        Some(write_err.clone()),
                    );
                }
                Err(write_err)
            }
        }
    }

    pub fn stop(&self, recording_id: &str) -> Result<RecordingResult, String> {
        self.stop_internal_with_probe(recording_id, || {}, probe_file_state)
    }

    #[cfg(test)]
    fn stop_internal<F>(
        &self,
        recording_id: &str,
        before_commit_hook: F,
    ) -> Result<RecordingResult, String>
    where
        F: FnOnce(),
    {
        self.stop_internal_with_probe(recording_id, before_commit_hook, probe_file_state)
    }

    /// P2-03 (v0.3.0): Atomic commit boundary with strict 4-way `FileProbeState`.
    fn stop_internal_with_probe<F, P>(
        &self,
        recording_id: &str,
        before_commit_hook: F,
        mut probe_fn: P,
    ) -> Result<RecordingResult, String>
    where
        F: FnOnce(),
        P: FnMut(&Path) -> FileProbeState,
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

        let mut inner_guard = slot
            .inner
            .lock()
            .map_err(|_| "RecordingSlot lock poisoned".to_string())?;

        // Lock ordering: always `inner` -> `phase`
        {
            let mut phase_guard = slot
                .phase
                .lock()
                .map_err(|_| "RecordingSlot phase lock poisoned".to_string())?;
            if *phase_guard != SlotPhase::Active {
                return Err(format!(
                    "Recording {recording_id} is not active ({:?})",
                    *phase_guard
                ));
            }
            if slot.cancelled.load(Ordering::SeqCst) {
                drop(phase_guard);
                let _ = self.execute_locked_salvage(
                    recording_id,
                    &slot,
                    inner_guard,
                    Some("Cancelled before stop".to_string()),
                );
                return Err(format!("Recording {recording_id} was cancelled"));
            }
            *phase_guard = SlotPhase::Finalizing;
        }

        let Some(mut rec) = inner_guard.take() else {
            drop(inner_guard);
            self.remove_slot(recording_id);
            return Err(format!("Unknown recording_id: {recording_id}"));
        };

        if let Err(e) = rec.file.flush().and_then(|_| rec.file.sync_all()) {
            let err_msg = format!("Failed to flush recording file: {e}");
            // Put `rec` back while STILL holding `inner_guard`, then claim salvage atomically!
            *inner_guard = Some(rec);
            let _ = self.execute_locked_salvage(recording_id, &slot, inner_guard, Some(err_msg.clone()));
            return Err(err_msg);
        }

        before_commit_hook();

        // Atomic commit boundary under `slot.phase` lock: either abort OR commit+rename, never both!
        let commit_res: Result<RecordingResult, String> = {
            let mut phase_guard = slot
                .phase
                .lock()
                .map_err(|_| "RecordingSlot phase lock poisoned".to_string())?;

            if slot.cancelled.load(Ordering::SeqCst) || *phase_guard == SlotPhase::Aborted {
                drop(phase_guard);
                // Put `rec` back while STILL holding `inner_guard`, then claim salvage atomically!
                *inner_guard = Some(rec);
                let _ = self.execute_locked_salvage(
                    recording_id,
                    &slot,
                    inner_guard,
                    Some("Recording aborted during finalization".to_string()),
                );
                return Err(format!(
                    "Recording {recording_id} was aborted during finalization"
                ));
            }

            drop(rec.file);

            // P2-03 (v0.3.0): Strict 4-state file probe — NEVER treat an I/O error as 0 bytes!
            let actual_bytes = match probe_fn(&rec.part_path) {
                FileProbeState::NonEmpty(disk_bytes) => rec.total_bytes.max(disk_bytes),
                FileProbeState::Empty | FileProbeState::Missing => rec.total_bytes,
                FileProbeState::IoError(probe_err) => {
                    if rec.total_bytes > 0 {
                        rec.total_bytes
                    } else {
                        // Cannot confirm 0 bytes due to I/O error: keep `.part` AND `.meta.json` intact!
                        *phase_guard = SlotPhase::Aborted;
                        drop(phase_guard);
                        drop(inner_guard);
                        let err_msg = format!(
                            "Unable to verify recording file size during stop ({probe_err}); preserving files for recovery"
                        );
                        let _ = self.persist_outcome_and_cleanup_meta(
                            RecordingStatusSnapshot {
                                recording_id: recording_id.to_string(),
                                state: "failed_recoverable".to_string(),
                                final_path: Some(rec.part_path.to_string_lossy().into_owned()),
                                total_bytes: 0,
                                error: Some(err_msg.clone()),
                                updated_at_ms: 0,
                                revision: 0,
                            },
                            None,
                            None,
                        );
                        self.remove_slot(recording_id);
                        return Err(err_msg);
                    }
                }
            };

            if actual_bytes == 0 {
                *phase_guard = SlotPhase::Aborted;
                drop(phase_guard);
                drop(inner_guard);
                let err_msg = "No recording data was captured (0 bytes)".to_string();
                let _ = self.persist_outcome_and_cleanup_meta(
                    RecordingStatusSnapshot {
                        recording_id: recording_id.to_string(),
                        state: "failed".to_string(),
                        final_path: None,
                        total_bytes: 0,
                        error: Some(err_msg.clone()),
                        updated_at_ms: 0,
                        revision: 0,
                    },
                    Some(&rec.meta_path),
                    Some(&rec.part_path),
                );
                self.remove_slot(recording_id);
                return Err(err_msg);
            }

            if let Err(e) = fs::rename(&rec.part_path, &rec.final_path) {
                let err_msg = format!("Failed to finalize recording file: {e}");
                *phase_guard = SlotPhase::Aborted;
                drop(phase_guard);
                drop(inner_guard);
                let _ = self.persist_outcome_and_cleanup_meta(
                    RecordingStatusSnapshot {
                        recording_id: recording_id.to_string(),
                        state: "failed_recoverable".to_string(),
                        final_path: Some(rec.part_path.to_string_lossy().into_owned()),
                        total_bytes: actual_bytes,
                        error: Some(err_msg.clone()),
                        updated_at_ms: 0,
                        revision: 0,
                    },
                    None,
                    None,
                );
                self.remove_slot(recording_id);
                return Err(err_msg);
            }
            *phase_guard = SlotPhase::Committed;
            let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
            let final_path_str = rec.final_path.to_string_lossy().into_owned();
            let res = RecordingResult {
                recording_id: recording_id.to_string(),
                final_path: final_path_str.clone(),
                total_bytes: actual_bytes,
                duration_sec,
            };
            let _ = self.persist_outcome_and_cleanup_meta(
                RecordingStatusSnapshot {
                    recording_id: recording_id.to_string(),
                    state: "committed".to_string(),
                    final_path: Some(final_path_str),
                    total_bytes: actual_bytes,
                    error: None,
                    updated_at_ms: 0,
                    revision: 0,
                },
                Some(&rec.meta_path),
                None,
            );
            Ok(res)
        };

        drop(inner_guard);
        self.remove_slot(recording_id);
        commit_res
    }

    /// P2-01 & P2-02 (v0.2.33): Atomically claims `salvage_claimed`, takes `ActiveRecording`,
    /// and transitions `slot.phase = SlotPhase::Salvaging` ALL inside `inner_guard` before releasing
    /// the mutex. `status()` reports `"salvaging"` while file flush/rename executes, and transitions
    /// to `OutcomeStore` (`partial_salvaged` / `aborted_empty`) strictly AFTER salvage completes.
    fn execute_locked_salvage(
        &self,
        recording_id: &str,
        slot: &RecordingSlot,
        inner_guard: std::sync::MutexGuard<'_, Option<ActiveRecording>>,
        error: Option<String>,
    ) -> Option<RecordingResult> {
        self.execute_locked_salvage_with_hook(recording_id, slot, inner_guard, error, || {})
    }

    fn execute_locked_salvage_with_hook<H>(
        &self,
        recording_id: &str,
        slot: &RecordingSlot,
        mut inner_guard: std::sync::MutexGuard<'_, Option<ActiveRecording>>,
        error: Option<String>,
        during_salvage_hook: H,
    ) -> Option<RecordingResult>
    where
        H: FnOnce(),
    {
        let already_committed = slot
            .phase
            .lock()
            .map(|p| *p == SlotPhase::Committed)
            .unwrap_or(false);
        if already_committed {
            drop(inner_guard);
            self.remove_slot(recording_id);
            return None;
        }

        // Claim ownership AND take `ActiveRecording` atomically under `inner_guard`!
        if slot
            .salvage_claimed
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            drop(inner_guard);
            return None;
        }

        let rec_opt = inner_guard.take();
        if let Ok(mut pg) = slot.phase.lock() {
            if *pg != SlotPhase::Committed {
                *pg = SlotPhase::Salvaging;
            }
        }
        drop(inner_guard);

        during_salvage_hook();

        let plan = match rec_opt {
            Some(rec) => finalize_aborted_recording(recording_id, rec),
            None => AbortedCleanupPlan {
                result: None,
                meta_to_remove: None,
                zero_part_to_remove: None,
                probe_error_part_path: None,
                probe_error: None,
            },
        };
        let snap = if let Some(res) = &plan.result {
            RecordingStatusSnapshot {
                recording_id: recording_id.to_string(),
                state: "partial_salvaged".to_string(),
                final_path: Some(res.final_path.clone()),
                total_bytes: res.total_bytes,
                error,
                updated_at_ms: 0,
                revision: 0,
            }
        } else if let Some(part_path) = &plan.probe_error_part_path {
            // P2-03 (v0.3.0): File probe failed with I/O error -> preserve `.part` & `.meta.json`!
            RecordingStatusSnapshot {
                recording_id: recording_id.to_string(),
                state: "failed_recoverable".to_string(),
                final_path: Some(part_path.to_string_lossy().into_owned()),
                total_bytes: 0,
                error: plan.probe_error.clone().or(error),
                updated_at_ms: 0,
                revision: 0,
            }
        } else {
            RecordingStatusSnapshot {
                recording_id: recording_id.to_string(),
                state: "aborted_empty".to_string(),
                final_path: None,
                total_bytes: 0,
                error,
                updated_at_ms: 0,
                revision: 0,
            }
        };
        let _ = self.persist_outcome_and_cleanup_meta(
            snap,
            plan.meta_to_remove.as_deref(),
            plan.zero_part_to_remove.as_deref(),
        );
        let salvaged = plan.result;
        if let Ok(mut pg) = slot.phase.lock() {
            if *pg != SlotPhase::Committed {
                *pg = SlotPhase::Aborted;
            }
        }
        self.remove_slot(recording_id);
        salvaged
    }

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
            Ok(inner_guard) => Ok(self.execute_locked_salvage(recording_id, &slot, inner_guard, None)),
            Err(TryLockError::WouldBlock) => {
                // P2-02 (v0.2.30): Spawn at most ONE dedicated salvage waiter thread so even if
                // the busy append_chunk thread already passed its `cancelled` check right before
                // unlocking, salvage ALWAYS runs immediately upon unlock!
                if slot
                    .abort_waiter_spawned
                    .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    let mgr_bg = self.clone();
                    let slot_bg = slot.clone();
                    let id_bg = recording_id.to_string();
                    let _ = std::thread::Builder::new()
                        .name("meetdx-rec-salvage".to_string())
                        .spawn(move || {
                            if let Ok(guard) = slot_bg.inner.lock() {
                                if slot_bg.cancelled.load(Ordering::SeqCst) {
                                    let _ = mgr_bg.execute_locked_salvage(
                                        &id_bg,
                                        &slot_bg,
                                        guard,
                                        Some("Salvaged after busy disk I/O completed".to_string()),
                                    );
                                }
                            }
                        });
                }
                Err(format!(
                    "Recording {recording_id} abort signaled while disk I/O is busy; partial file will be salvaged once I/O unblocks or on next startup"
                ))
            }
            Err(TryLockError::Poisoned(_)) => Err("RecordingSlot lock poisoned".to_string()),
        };
        result
    }

    /// P2-03 & P2-04 (v0.2.29): Allows TS/UI to query the latest status or final salvaged path
    /// of an active or recently completed/aborted recording.
    pub fn status(&self, recording_id: &str) -> RecordingStatusSnapshot {
        let active_slot = self
            .active
            .lock()
            .ok()
            .and_then(|guard| guard.get(recording_id).cloned());

        if let Some(slot) = active_slot {
            let phase = slot.phase.lock().map(|p| *p).unwrap_or(SlotPhase::Active);
            match phase {
                SlotPhase::Active => {
                    return RecordingStatusSnapshot {
                        recording_id: recording_id.to_string(),
                        state: "active".to_string(),
                        final_path: None,
                        total_bytes: 0,
                        error: None,
                        updated_at_ms: 0,
                        revision: 0,
                    };
                }
                SlotPhase::Finalizing => {
                    return RecordingStatusSnapshot {
                        recording_id: recording_id.to_string(),
                        state: "finalizing".to_string(),
                        final_path: None,
                        total_bytes: 0,
                        error: None,
                        updated_at_ms: 0,
                        revision: 0,
                    };
                }
                SlotPhase::Salvaging => {
                    return RecordingStatusSnapshot {
                        recording_id: recording_id.to_string(),
                        state: "salvaging".to_string(),
                        final_path: None,
                        total_bytes: 0,
                        error: None,
                        updated_at_ms: 0,
                        revision: 0,
                    };
                }
                SlotPhase::Committed | SlotPhase::Aborted => {
                    // Fall through to OutcomeStore for authoritative terminal result!
                }
            }
        }

        if let Ok(mut store) = self.outcomes.lock() {
            // P2-03 (v0.2.37): Always reconcile with disk before returning so newer outcomes
            // persisted by sibling MeetDX processes (e.g. failed_recoverable -> partial_salvaged)
            // immediately supersede stale local cache entries!
            store.refresh_from_disk();
            if let Some(snap) = store.map.get(recording_id) {
                return snap.clone();
            }
        }

        RecordingStatusSnapshot {
            recording_id: recording_id.to_string(),
            state: "unknown".to_string(),
            final_path: None,
            total_bytes: 0,
            error: None,
            updated_at_ms: 0,
            revision: 0,
        }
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

    /// P2-03 (v0.2.39): Unified persistence-first cleanup helper shared by ALL recording exit paths:
    /// 1) Persists outcome safely via `record_outcome()`
    /// 2) ONLY upon `Ok(())`, removes optional 0-byte `.part` and `.meta.json`
    /// 3) Upon `Err(_)`, leaves recovery metadata intact on disk for future retry/reconciliation.
    fn persist_outcome_and_cleanup_meta(
        &self,
        snap: RecordingStatusSnapshot,
        meta_path: Option<&Path>,
        zero_part_path: Option<&Path>,
    ) -> bool {
        if self.record_outcome(snap).is_ok() {
            if let Some(p) = zero_part_path {
                let _ = fs::remove_file(p);
            }
            if let Some(m) = meta_path {
                let _ = fs::remove_file(m);
            }
            true
        } else {
            false
        }
    }

    fn record_outcome(&self, snap: RecordingStatusSnapshot) -> Result<(), String> {
        let mut store = self
            .outcomes
            .lock()
            .map_err(|_| "OutcomeStore lock poisoned".to_string())?;
        store.record(snap)
    }

    fn remove_slot(&self, recording_id: &str) {
        if let Ok(mut guard) = self.active.lock() {
            guard.remove(recording_id);
        }
    }

    pub fn recover_incomplete(&self, dir: &Path) -> Result<Vec<RecoveredRecording>, String> {
        self.recover_incomplete_with_probe(dir, probe_file_state)
    }

    #[cfg(test)]
    fn recover_incomplete_with_size_reader<F>(
        &self,
        dir: &Path,
        mut read_file_size: F,
    ) -> Result<Vec<RecoveredRecording>, String>
    where
        F: FnMut(&Path) -> Result<u64, std::io::Error>,
    {
        self.recover_incomplete_with_probe(dir, |p| match read_file_size(p) {
            Ok(0) => FileProbeState::Empty,
            Ok(n) => FileProbeState::NonEmpty(n),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileProbeState::Missing,
            Err(e) => FileProbeState::IoError(e.to_string()),
        })
    }

    /// P2-01 & P2-03 (v0.3.0): Serialized per-recording-ID recovery using strict 4-way
    /// `FileProbeState` (`Missing | Empty | NonEmpty(u64) | IoError`).
    /// Never uses `Path::is_file()` or `Path::exists()` on target video files, so transient I/O
    /// errors can NEVER cause false `Missing` or 0-byte deletion.
    fn recover_incomplete_with_probe<P>(
        &self,
        dir: &Path,
        mut probe_fn: P,
    ) -> Result<Vec<RecoveredRecording>, String>
    where
        P: FnMut(&Path) -> FileProbeState,
    {
        if !dir.is_dir() {
            return Ok(Vec::new());
        }
        if let Ok(mut store) = self.outcomes.lock() {
            store.set_persist_dir_if_unset(dir);
        }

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

            let is_locally_active = self
                .active
                .lock()
                .map(|g| g.contains_key(&meta.recording_id))
                .unwrap_or(false);
            if is_locally_active || is_other_process_alive(meta.pid) {
                continue;
            }

            let Ok(_rec_lock) = acquire_recording_recovery_lock(dir, &meta.recording_id) else {
                continue;
            };

            // Re-verify `.meta.json` via strict probe after acquiring lock
            match probe_fn(&path) {
                FileProbeState::NonEmpty(_) => {}
                _ => continue,
            }
            let is_locally_active_locked = self
                .active
                .lock()
                .map(|g| g.contains_key(&meta.recording_id))
                .unwrap_or(false);
            if is_locally_active_locked || is_other_process_alive(meta.pid) {
                continue;
            }

            let part_path = dir.join(&meta.part_filename);
            let final_path = dir.join(&meta.final_filename);
            let partial_path = dir.join(format!("partial_{}", meta.final_filename));
            let recovered_path = dir.join(format!("recovered_{}", meta.final_filename));

            let existing_status = self.status(&meta.recording_id);
            let part_state = probe_fn(&part_path);

            // If another process ALREADY persisted a positive outcome AND `.part` is confirmed Missing, clean `.meta.json`
            if is_positive_outcome(&existing_status) && matches!(part_state, FileProbeState::Missing) {
                let _ = fs::remove_file(&path);
                continue;
            }

            match part_state {
                FileProbeState::IoError(_) => {
                    // Cannot inspect `.part` due to I/O error -> preserve everything for later recovery!
                    continue;
                }
                FileProbeState::Empty => {
                    if is_part_file_actively_locked(&part_path) {
                        continue;
                    }
                    let _ = self.persist_outcome_and_cleanup_meta(
                        RecordingStatusSnapshot {
                            recording_id: meta.recording_id.clone(),
                            state: "aborted_empty".to_string(),
                            final_path: None,
                            total_bytes: 0,
                            error: Some(
                                "Zero-byte incomplete recording cleaned up on startup".to_string(),
                            ),
                            updated_at_ms: 0,
                            revision: 0,
                        },
                        Some(&path),
                        Some(&part_path),
                    );
                    continue;
                }
                FileProbeState::NonEmpty(size) => {
                    if is_part_file_actively_locked(&part_path) {
                        continue;
                    }
                    if fs::rename(&part_path, &recovered_path).is_ok() {
                        let recovered_str = recovered_path.to_string_lossy().into_owned();
                        let _ = self.persist_outcome_and_cleanup_meta(
                            RecordingStatusSnapshot {
                                recording_id: meta.recording_id.clone(),
                                state: "partial_salvaged".to_string(),
                                final_path: Some(recovered_str.clone()),
                                total_bytes: size,
                                error: Some(
                                    "Recovered incomplete recording on startup".to_string(),
                                ),
                                updated_at_ms: 0,
                                revision: 0,
                            },
                            Some(&path),
                            None,
                        );
                        recovered.push(RecoveredRecording {
                            original_part_path: part_path.to_string_lossy().into_owned(),
                            recovered_path: recovered_str,
                            total_bytes: size,
                            room_id: meta.room_id,
                        });
                    }
                    continue;
                }
                FileProbeState::Missing => {
                    // Proceed below to strictly probe `final`, `partial_`, and `recovered_`
                }
            }

            let mut any_probe_error = false;

            match probe_fn(&final_path) {
                FileProbeState::NonEmpty(final_size) => {
                    let final_str = final_path.to_string_lossy().into_owned();
                    let _ = self.persist_outcome_and_cleanup_meta(
                        RecordingStatusSnapshot {
                            recording_id: meta.recording_id.clone(),
                            state: "committed".to_string(),
                            final_path: Some(final_str),
                            total_bytes: final_size,
                            error: None,
                            updated_at_ms: 0,
                            revision: 0,
                        },
                        Some(&path),
                        None,
                    );
                    continue;
                }
                FileProbeState::IoError(_) => {
                    any_probe_error = true;
                }
                FileProbeState::Missing | FileProbeState::Empty => {}
            }

            match probe_fn(&partial_path) {
                FileProbeState::NonEmpty(partial_size) => {
                    let partial_str = partial_path.to_string_lossy().into_owned();
                    let _ = self.persist_outcome_and_cleanup_meta(
                        RecordingStatusSnapshot {
                            recording_id: meta.recording_id.clone(),
                            state: "partial_salvaged".to_string(),
                            final_path: Some(partial_str),
                            total_bytes: partial_size,
                            error: Some("Reconciled partial recording on startup".to_string()),
                            updated_at_ms: 0,
                            revision: 0,
                        },
                        Some(&path),
                        None,
                    );
                    continue;
                }
                FileProbeState::IoError(_) => {
                    any_probe_error = true;
                }
                FileProbeState::Missing | FileProbeState::Empty => {}
            }

            match probe_fn(&recovered_path) {
                FileProbeState::NonEmpty(rec_size) => {
                    let rec_str = recovered_path.to_string_lossy().into_owned();
                    let _ = self.persist_outcome_and_cleanup_meta(
                        RecordingStatusSnapshot {
                            recording_id: meta.recording_id.clone(),
                            state: "partial_salvaged".to_string(),
                            final_path: Some(rec_str.clone()),
                            total_bytes: rec_size,
                            error: Some(
                                "Reconciled previously recovered recording on startup".to_string(),
                            ),
                            updated_at_ms: 0,
                            revision: 0,
                        },
                        Some(&path),
                        None,
                    );
                    recovered.push(RecoveredRecording {
                        original_part_path: part_path.to_string_lossy().into_owned(),
                        recovered_path: rec_str,
                        total_bytes: rec_size,
                        room_id: meta.room_id,
                    });
                    continue;
                }
                FileProbeState::IoError(_) => {
                    any_probe_error = true;
                }
                FileProbeState::Missing | FileProbeState::Empty => {}
            }

            // If ANY candidate path could not be probed due to I/O error, NEVER declare missing/failed!
            if any_probe_error {
                continue;
            }

            let already_terminal = existing_status.state != "unknown"
                && existing_status.state != "active"
                && existing_status.state != "finalizing"
                && existing_status.state != "salvaging";
            if already_terminal {
                let _ = fs::remove_file(&path);
            } else {
                let _ = self.persist_outcome_and_cleanup_meta(
                    RecordingStatusSnapshot {
                        recording_id: meta.recording_id.clone(),
                        state: "failed".to_string(),
                        final_path: None,
                        total_bytes: 0,
                        error: Some("Recording file missing during startup recovery".to_string()),
                        updated_at_ms: 0,
                        revision: 0,
                    },
                    Some(&path),
                    None,
                );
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
                let abort_res = mgr.abort(&h.recording_id);
                assert!(abort_res.is_err());
                assert!(abort_res.unwrap_err().contains("abort signaled"));
            })
            .unwrap_err();
        assert!(stop_err.contains("aborted during finalization"));
        assert!(!Path::new(&h.final_path).exists());

        let st = mgr.status(&h.recording_id);
        assert_eq!(st.state, "partial_salvaged");
        assert_eq!(st.total_bytes, 19);
        assert!(st.final_path.is_some());
        assert_eq!(
            fs::read(st.final_path.unwrap()).unwrap(),
            b"partial-video-frame"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_v0229_write_error_during_cancelled_append_cleans_slot_and_salvages_prior_bytes() {
        let dir = make_temp_dir("write_err_abort");
        let mgr = RecorderManager::default();

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-werr".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h.recording_id, 1, b"good-first-chunk")
            .unwrap();

        // Simulate disk I/O failing while abort() was concurrently signaled (WouldBlock)
        let write_err = mgr
            .append_chunk_internal(
                &h.recording_id,
                2,
                b"failing-second-chunk",
                |_f, _d, _s| {
                    let abort_res = mgr.abort(&h.recording_id);
                    assert!(abort_res.is_err());
                    Err("No space left on device".to_string())
                },
                || {},
            )
            .unwrap_err();
        assert!(write_err.contains("No space left on device"));

        // Slot MUST be cleaned from active map and prior 16 bytes salvaged & queryable via status()!
        let st = mgr.status(&h.recording_id);
        assert_eq!(st.state, "partial_salvaged");
        assert_eq!(st.total_bytes, 16);
        let saved_path = st.final_path.expect("expected salvaged partial path");
        assert_eq!(fs::read(&saved_path).unwrap(), b"good-first-chunk");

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
    #[test]
    fn p2_02_v0230_abort_arriving_after_cancelled_check_before_unlock_still_salvages_and_clears_slot() {
        let dir = make_temp_dir("post_check_race");
        let mgr = RecorderManager::default();

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-race-unlock".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();

        // Trigger abort() strictly AFTER append_chunk passed its cancelled check and BEFORE it drops inner_guard!
        let progress = mgr
            .append_chunk_internal(
                &h.recording_id,
                1,
                b"race-window-payload",
                |file, data, _| {
                    file.write_all(data).map_err(|e| e.to_string())?;
                    Ok(())
                },
                || {
                    let abort_res = mgr.abort(&h.recording_id);
                    assert!(abort_res.is_err());
                    assert!(abort_res.unwrap_err().contains("abort signaled"));
                },
            )
            .unwrap();
        assert_eq!(progress.total_bytes, 19);

        // Background salvage waiter thread MUST acquire inner_guard immediately after unlock and salvage!
        let mut final_snap = mgr.status(&h.recording_id);
        for _ in 0..50 {
            if final_snap.state == "partial_salvaged" {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
            final_snap = mgr.status(&h.recording_id);
        }

        assert_eq!(final_snap.state, "partial_salvaged");
        assert_eq!(final_snap.total_bytes, 19);
        let saved = final_snap.final_path.expect("expected salvaged path");
        assert_eq!(fs::read(&saved).unwrap(), b"race-window-payload");

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_01_p2_02_v0233_salvaging_state_visible_and_competing_abort_never_steals_or_overwrites_salvage() {
        let dir = make_temp_dir("salvage_atomic");
        let mgr = RecorderManager::default();

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-atomic".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h.recording_id, 1, b"precious-video-bytes")
            .unwrap();

        let slot = mgr
            .active
            .lock()
            .unwrap()
            .get(&h.recording_id)
            .unwrap()
            .clone();
        slot.cancelled.store(true, Ordering::SeqCst);
        let guard = slot.inner.lock().unwrap();

        let salvaged = mgr.execute_locked_salvage_with_hook(
            &h.recording_id,
            &slot,
            guard,
            Some("disk slow".to_string()),
            || {
                // While salvage is in flight AFTER inner_guard was released:
                // 1) status() MUST report "salvaging" (NEVER "aborted_empty"!)
                let mid = mgr.status(&h.recording_id);
                assert_eq!(mid.state, "salvaging");

                // 2) A competing abort() acquires inner_guard (now None), sees salvage_claimed==true,
                //    returns Ok(None), and MUST NOT overwrite OutcomeStore or remove the active slot prematurely!
                let competing = mgr.abort(&h.recording_id).unwrap();
                assert!(competing.is_none());
                assert_eq!(mgr.status(&h.recording_id).state, "salvaging");
            },
        );

        let res = salvaged.expect("primary owner must salvage bytes");
        assert_eq!(res.total_bytes, 20);
        assert_eq!(fs::read(&res.final_path).unwrap(), b"precious-video-bytes");

        // Final authoritative status MUST be "partial_salvaged" with exact 20 bytes
        let final_st = mgr.status(&h.recording_id);
        assert_eq!(final_st.state, "partial_salvaged");
        assert_eq!(final_st.total_bytes, 20);
        assert_eq!(final_st.final_path.as_deref(), Some(res.final_path.as_str()));

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_04_v0234_stop_rejects_zero_byte_recording_and_cleans_temp_files() {
        let dir = make_temp_dir("zero_byte");
        let mgr = RecorderManager::default();

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-zero".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();

        // Stop immediately with 0 bytes written -> MUST fail, NOT promote an empty final file
        let err = mgr.stop(&h.recording_id).unwrap_err();
        assert!(err.contains("0 bytes"));
        assert!(!Path::new(&h.final_path).exists());
        assert!(!Path::new(&h.part_path).exists());

        let st = mgr.status(&h.recording_id);
        assert_eq!(st.state, "failed");
        assert_eq!(st.total_bytes, 0);
        assert!(st.final_path.is_none());

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn ci_01_v0235_persisted_outcomes_survive_full_manager_restart_and_startup_recovery() {
        let dir = make_temp_dir("persist_restart");

        let committed_id: String;
        let committed_path: String;
        let salvaged_id: String;
        let salvaged_path: String;
        let crashed_id: String;

        // --- Process Run #1 ---
        {
            let mgr1 = RecorderManager::with_storage_dir(dir.clone());

            // 1. Committed recording
            let h1 = mgr1
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-c".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            mgr1.append_chunk(&h1.recording_id, 1, b"committed-payload")
                .unwrap();
            let r1 = mgr1.stop(&h1.recording_id).unwrap();
            committed_id = h1.recording_id;
            committed_path = r1.final_path;

            // 2. Salvaged partial recording
            let h2 = mgr1
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-s".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            mgr1.append_chunk(&h2.recording_id, 1, b"partial-payload")
                .unwrap();
            let r2 = mgr1.abort(&h2.recording_id).unwrap().unwrap();
            salvaged_id = h2.recording_id;
            salvaged_path = r2.final_path;

            // 3. Crashed recording (never stopped or aborted before process exit)
            let h3 = mgr1
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-x".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            mgr1.append_chunk(&h3.recording_id, 1, b"crashed-payload")
                .unwrap();
            crashed_id = h3.recording_id;
        } // mgr1 dropped -> simulates full process termination!

        // --- Process Run #2 (brand-new RecorderManager reading persisted JSON from disk) ---
        let mgr2 = RecorderManager::with_storage_dir(dir.clone());

        let st1 = mgr2.status(&committed_id);
        assert_eq!(st1.state, "committed");
        assert_eq!(st1.final_path.as_deref(), Some(committed_path.as_str()));
        assert_eq!(st1.total_bytes, 17);

        let st2 = mgr2.status(&salvaged_id);
        assert_eq!(st2.state, "partial_salvaged");
        assert_eq!(st2.final_path.as_deref(), Some(salvaged_path.as_str()));
        assert_eq!(st2.total_bytes, 15);

        // Startup recovery recovers crashed recording AND persists its outcome under crashed_id!
        let rec_list = mgr2.recover_incomplete(&dir).unwrap();
        assert_eq!(rec_list.len(), 1);
        let st3 = mgr2.status(&crashed_id);
        assert_eq!(st3.state, "partial_salvaged");
        assert_eq!(st3.total_bytes, 15);
        assert_eq!(
            st3.final_path.as_deref(),
            Some(rec_list[0].recovered_path.as_str())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ci_03_v0235_finalize_rename_failure_preserves_part_file_and_reports_failed_recoverable() {
        let dir = make_temp_dir("rename_fail");
        let mgr = RecorderManager::with_storage_dir(dir.clone());

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-renfail".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h.recording_id, 1, b"salvageable-bytes-12345")
            .unwrap();

        // Block `fs::rename(&part_path, &final_path)` by placing a non-empty directory at `final_path`!
        fs::create_dir_all(&h.final_path).unwrap();
        fs::write(Path::new(&h.final_path).join("blocker.txt"), b"x").unwrap();

        let err = mgr.stop(&h.recording_id).unwrap_err();
        assert!(err.contains("Failed to finalize recording file"));

        // .part file MUST remain intact with exact data and status() MUST report "failed_recoverable"!
        assert!(Path::new(&h.part_path).is_file());
        assert_eq!(fs::read(&h.part_path).unwrap(), b"salvageable-bytes-12345");

        let st = mgr.status(&h.recording_id);
        assert_eq!(st.state, "failed_recoverable");
        assert_eq!(st.final_path.as_deref(), Some(h.part_path.as_str()));
        assert_eq!(st.total_bytes, 23);
        assert!(st.error.as_deref().unwrap_or("").contains("Failed to finalize"));

        // Verify persisted across restart as well
        let mgr2 = RecorderManager::with_storage_dir(dir.clone());
        let st2 = mgr2.status(&h.recording_id);
        assert_eq!(st2.state, "failed_recoverable");
        assert_eq!(st2.final_path.as_deref(), Some(h.part_path.as_str()));
        assert_eq!(st2.total_bytes, 23);

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_01_v0236_multiple_recorder_managers_merge_outcomes_without_overwriting_each_other() {
        let dir = make_temp_dir("multi_mgr_merge");

        // Seed an initial persisted recording ("prior")
        let mgr_seed = RecorderManager::with_storage_dir(dir.clone());
        let h_prior = mgr_seed
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "prior".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr_seed
            .append_chunk(&h_prior.recording_id, 1, b"prior-data")
            .unwrap();
        mgr_seed.stop(&h_prior.recording_id).unwrap();

        // Two separate MeetDX instances A & B BOTH start up seeing only "prior"
        let mgr_a = RecorderManager::with_storage_dir(dir.clone());
        let mgr_b = RecorderManager::with_storage_dir(dir.clone());

        // Instance A records & commits rec_a
        let h_a = mgr_a
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "inst-a".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr_a.append_chunk(&h_a.recording_id, 1, b"video-a").unwrap();
        mgr_a.stop(&h_a.recording_id).unwrap();

        // Instance B (whose in-memory snapshot predated rec_a!) records & commits rec_b
        let h_b = mgr_b
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "inst-b".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr_b.append_chunk(&h_b.recording_id, 1, b"video-b").unwrap();
        mgr_b.stop(&h_b.recording_id).unwrap();

        // Fresh reader & BOTH managers MUST see ALL THREE outcomes (prior, rec_a, rec_b)!
        let mgr_fresh = RecorderManager::with_storage_dir(dir.clone());
        assert_eq!(mgr_fresh.status(&h_prior.recording_id).state, "committed");
        assert_eq!(mgr_fresh.status(&h_a.recording_id).state, "committed");
        assert_eq!(mgr_fresh.status(&h_b.recording_id).state, "committed");
        assert_eq!(mgr_a.status(&h_b.recording_id).state, "committed");
        assert_eq!(mgr_b.status(&h_a.recording_id).state, "committed");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_02_v0236_persist_failure_after_commit_preserves_existing_outcomes_and_reconciles_meta_on_restart() {
        let dir = make_temp_dir("persist_fail_reconcile");

        // 1. Persist an existing recording ("existing") to .recording_outcomes.json
        let mgr = RecorderManager::with_storage_dir(dir.clone());
        let h_existing = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "existing".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h_existing.recording_id, 1, b"existing-ok")
            .unwrap();
        mgr.stop(&h_existing.recording_id).unwrap();

        // 2. Start a second recording, then inject atomic replace failure during stop()!
        let h_new = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "post-commit-fail".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h_new.recording_id, 1, b"committed-video-data")
            .unwrap();

        mgr.outcomes.lock().unwrap().fail_next_replace = true;
        let stop_res = mgr.stop(&h_new.recording_id).unwrap();
        assert_eq!(fs::read(&stop_res.final_path).unwrap(), b"committed-video-data");

        // Verify:
        //  (a) Existing persisted outcomes file STILL exists and retains `h_existing` intact!
        let raw_on_disk = fs::read_to_string(dir.join(OUTCOMES_FILENAME)).unwrap();
        assert!(raw_on_disk.contains(&h_existing.recording_id));

        //  (b) Because persistence failed, `.meta.json` for `h_new` was KEPT on disk!
        let meta_path = format!("{}.meta.json", h_new.final_path);
        assert!(Path::new(&meta_path).is_file());

        // 3. Simulate app restart: fresh RecorderManager runs recover_incomplete(&dir)
        //    -> reconciles already-committed `final_path` into OutcomeStore & cleans `.meta.json`!
        let mgr_restarted = RecorderManager::with_storage_dir(dir.clone());
        assert_eq!(mgr_restarted.status(&h_existing.recording_id).state, "committed");
        let _ = mgr_restarted.recover_incomplete(&dir).unwrap();

        let reconciled = mgr_restarted.status(&h_new.recording_id);
        assert_eq!(reconciled.state, "committed");
        assert_eq!(reconciled.final_path.as_deref(), Some(h_new.final_path.as_str()));
        assert_eq!(reconciled.total_bytes, 20);
        assert!(!Path::new(&meta_path).exists());

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_02_v0237_recovery_persist_failure_keeps_meta_and_reconciles_recovered_file_on_next_restart() {
        let dir = make_temp_dir("recover_refail");

        let crashed_id: String;
        let final_path_str: String;
        {
            let crashed = RecorderManager::with_storage_dir(dir.clone());
            let h = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-refail".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            crashed
                .append_chunk(&h.recording_id, 1, b"recovered-twice-payload")
                .unwrap();
            crashed_id = h.recording_id;
            final_path_str = h.final_path;
        }

        let meta_path = PathBuf::from(format!("{final_path_str}.meta.json"));
        let final_name = Path::new(&final_path_str)
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        let recovered_path = dir.join(format!("recovered_{final_name}"));

        // Startup #1: recover_incomplete renames `.part` -> `recovered_...`, BUT outcome persistence FAILS!
        {
            let mgr1 = RecorderManager::with_storage_dir(dir.clone());
            mgr1.outcomes.lock().unwrap().fail_next_replace = true;
            let list1 = mgr1.recover_incomplete(&dir).unwrap();
            assert_eq!(list1.len(), 1);
            assert!(recovered_path.is_file());
            assert!(meta_path.is_file());
        }

        // Startup #2: `recover_incomplete` MUST match `recovered_` file, persist outcome, and remove `.meta.json`!
        let mgr2 = RecorderManager::with_storage_dir(dir.clone());
        let list2 = mgr2.recover_incomplete(&dir).unwrap();
        assert_eq!(list2.len(), 1);
        assert!(!meta_path.exists());

        let st = mgr2.status(&crashed_id);
        assert_eq!(st.state, "partial_salvaged");
        assert_eq!(st.total_bytes, 23);
        assert_eq!(
            st.final_path.as_deref(),
            Some(recovered_path.to_string_lossy().as_ref())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_02_v0237_missing_file_recovery_persists_failure_before_deleting_meta() {
        let dir = make_temp_dir("missing_meta");

        let orphan_id: String;
        let part_path_str: String;
        let meta_path: PathBuf;
        {
            let crashed = RecorderManager::with_storage_dir(dir.clone());
            let h = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-missing".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            orphan_id = h.recording_id;
            part_path_str = h.part_path;
            meta_path = PathBuf::from(format!("{}.meta.json", h.final_path));
        }

        fs::remove_file(&part_path_str).unwrap();
        assert!(meta_path.is_file());

        // First recovery attempt fails persistence -> MUST NOT delete `.meta.json`!
        let mgr1 = RecorderManager::with_storage_dir(dir.clone());
        mgr1.outcomes.lock().unwrap().fail_next_replace = true;
        let _ = mgr1.recover_incomplete(&dir).unwrap();
        assert!(meta_path.is_file());

        // Second recovery attempt succeeds -> persists "failed" AND deletes `.meta.json`!
        let mgr2 = RecorderManager::with_storage_dir(dir.clone());
        let _ = mgr2.recover_incomplete(&dir).unwrap();
        assert!(!meta_path.exists());
        let st = mgr2.status(&orphan_id);
        assert_eq!(st.state, "failed");
        assert_eq!(st.total_bytes, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_v0237_cross_process_status_refreshes_stale_cached_entry_and_trims_deterministically() {
        let dir = make_temp_dir("cross_proc_refresh");

        let mgr_a = RecorderManager::with_storage_dir(dir.clone());
        let h = mgr_a
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-stale".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr_a
            .append_chunk(&h.recording_id, 1, b"recoverable-data-99")
            .unwrap();

        fs::create_dir_all(&h.final_path).unwrap();
        fs::write(Path::new(&h.final_path).join("block.txt"), b"x").unwrap();
        assert!(mgr_a.stop(&h.recording_id).is_err());

        let st_a_before = mgr_a.status(&h.recording_id);
        assert_eq!(st_a_before.state, "failed_recoverable");
        assert_eq!(st_a_before.revision, 1);

        // Instance B recovers `.part` -> persists `partial_salvaged` (revision 2)
        let mgr_b = RecorderManager::with_storage_dir(dir.clone());
        let recovered = mgr_b.recover_incomplete(&dir).unwrap();
        assert_eq!(recovered.len(), 1);
        let st_b = mgr_b.status(&h.recording_id);
        assert_eq!(st_b.state, "partial_salvaged");
        assert_eq!(st_b.revision, 2);

        // Instance A ALREADY cached `h.recording_id`, yet `mgr_a.status()` MUST refresh & return `partial_salvaged` (rev 2)!
        let st_a_after = mgr_a.status(&h.recording_id);
        assert_eq!(st_a_after.state, "partial_salvaged");
        assert_eq!(st_a_after.revision, 2);
        assert_eq!(st_a_after.final_path, st_b.final_path);
        assert_eq!(st_a_after.total_bytes, 19);

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_01_v0239_concurrent_recovery_by_two_managers_never_overwrites_success_with_failure() {
        let dir = make_temp_dir("concurrent_recover");

        let crashed_id: String;
        {
            let crashed = RecorderManager::with_storage_dir(dir.clone());
            let h = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-race-rec".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            crashed
                .append_chunk(&h.recording_id, 1, b"concurrent-recovery-bytes")
                .unwrap();
            crashed_id = h.recording_id;
        }

        let barrier = Arc::new(std::sync::Barrier::new(2));
        let mgr_a = RecorderManager::with_storage_dir(dir.clone());
        let mgr_b = RecorderManager::with_storage_dir(dir.clone());

        let dir_a = dir.clone();
        let bar_a = barrier.clone();
        let ma = mgr_a.clone();
        let t_a = std::thread::spawn(move || {
            bar_a.wait();
            ma.recover_incomplete(&dir_a).unwrap()
        });

        let dir_b = dir.clone();
        let bar_b = barrier.clone();
        let mb = mgr_b.clone();
        let t_b = std::thread::spawn(move || {
            bar_b.wait();
            mb.recover_incomplete(&dir_b).unwrap()
        });

        let list_a = t_a.join().unwrap();
        let list_b = t_b.join().unwrap();

        // Exactly ONE of the two concurrent managers recovered the file (serialized by per-ID lock)
        assert_eq!(list_a.len() + list_b.len(), 1);

        // BOTH managers MUST observe `partial_salvaged` with exact 25 bytes (NEVER aborted_empty/failed!)
        let st_a = mgr_a.status(&crashed_id);
        let st_b = mgr_b.status(&crashed_id);
        assert_eq!(st_a.state, "partial_salvaged");
        assert_eq!(st_b.state, "partial_salvaged");
        assert_eq!(st_a.total_bytes, 25);
        assert_eq!(st_b.total_bytes, 25);
        assert_eq!(st_a.final_path, st_b.final_path);
        assert_eq!(
            fs::read(st_a.final_path.unwrap()).unwrap(),
            b"concurrent-recovery-bytes"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_01_v0239_metadata_size_read_error_never_treated_as_zero_and_never_downgrades_salvaged_outcome() {
        let dir = make_temp_dir("meta_size_err");

        let crashed_id: String;
        let final_path_str: String;
        {
            let crashed = RecorderManager::with_storage_dir(dir.clone());
            let h = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-size-err".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            crashed
                .append_chunk(&h.recording_id, 1, b"valid-11-bt")
                .unwrap();
            crashed_id = h.recording_id;
            final_path_str = h.final_path;
        }
        let meta_path = PathBuf::from(format!("{final_path_str}.meta.json"));

        // 1. Manager A encounters an I/O error reading `.part` size -> MUST NOT record `aborted_empty` or delete `.meta.json`!
        let mgr_a = RecorderManager::with_storage_dir(dir.clone());
        let list_a = mgr_a
            .recover_incomplete_with_size_reader(&dir, |_| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "Simulated metadata read failure",
                ))
            })
            .unwrap();
        assert_eq!(list_a.len(), 0);
        assert!(meta_path.is_file());
        assert_eq!(mgr_a.status(&crashed_id).state, "unknown");

        // 2. Manager B runs normal recovery -> succeeds and persists `partial_salvaged` (11 bytes)!
        let mgr_b = RecorderManager::with_storage_dir(dir.clone());
        let list_b = mgr_b.recover_incomplete(&dir).unwrap();
        assert_eq!(list_b.len(), 1);
        assert_eq!(mgr_b.status(&crashed_id).state, "partial_salvaged");
        assert_eq!(mgr_b.status(&crashed_id).total_bytes, 11);

        // 3. Even if a stale worker subsequently tries to write `aborted_empty` for the same ID,
        //    OutcomeStore state-transition guard MUST refuse to downgrade `partial_salvaged`!
        mgr_a
            .record_outcome(RecordingStatusSnapshot {
                recording_id: crashed_id.clone(),
                state: "aborted_empty".to_string(),
                final_path: None,
                total_bytes: 0,
                error: Some("stale empty attempt".to_string()),
                updated_at_ms: 0,
                revision: 0,
            })
            .unwrap();

        let final_st = mgr_a.status(&crashed_id);
        assert_eq!(final_st.state, "partial_salvaged");
        assert_eq!(final_st.total_bytes, 11);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_02_v0239_corrupted_outcomes_json_is_never_overwritten_while_video_and_meta_stay_protected() {
        let dir = make_temp_dir("corrupt_outcomes");
        let outcomes_path = dir.join(OUTCOMES_FILENAME);
        let corrupt_content = "{ \"file_revision\": 7, \"outcomes\": [ CORRUPTED_JSON ";
        fs::write(&outcomes_path, corrupt_content).unwrap();

        let mgr = RecorderManager::with_storage_dir(dir.clone());
        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-corrupt-out".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr.append_chunk(&h.recording_id, 1, b"precious-video-under-corrupt-store")
            .unwrap();

        // stop() commits the actual video file safely while refusing to overwrite corrupt outcomes file!
        let res = mgr.stop(&h.recording_id).unwrap();
        assert_eq!(
            fs::read(&res.final_path).unwrap(),
            b"precious-video-under-corrupt-store"
        );

        // 1. Corrupted `.recording_outcomes.json` MUST remain completely untouched (NOT overwritten!)
        assert_eq!(fs::read_to_string(&outcomes_path).unwrap(), corrupt_content);

        // 2. `.meta.json` MUST remain on disk so recording can be reconciled once outcomes file is fixed!
        let meta_path = PathBuf::from(format!("{}.meta.json", h.final_path));
        assert!(meta_path.is_file());

        // 3. Admin fixes/removes corrupted outcomes file -> next startup `recover_incomplete` reconciles it!
        fs::remove_file(&outcomes_path).unwrap();
        let mgr_after = RecorderManager::with_storage_dir(dir.clone());
        let _ = mgr_after.recover_incomplete(&dir).unwrap();
        assert!(!meta_path.exists());
        let st = mgr_after.status(&h.recording_id);
        assert_eq!(st.state, "committed");
        assert_eq!(st.total_bytes, 34);
        assert_eq!(st.final_path.as_deref(), Some(h.final_path.as_str()));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_02_v0239_outcomes_read_io_error_refuses_to_overwrite_existing_valid_history() {
        let dir = make_temp_dir("io_err_outcomes");
        let outcomes_path = dir.join(OUTCOMES_FILENAME);

        // 1. Seed a valid persisted recording ("history-1")
        let mgr_seed = RecorderManager::with_storage_dir(dir.clone());
        let h_old = mgr_seed
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "history-1".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr_seed
            .append_chunk(&h_old.recording_id, 1, b"history-bytes")
            .unwrap();
        mgr_seed.stop(&h_old.recording_id).unwrap();
        let snapshot_before = fs::read_to_string(&outcomes_path).unwrap();
        assert!(snapshot_before.contains(&h_old.recording_id));

        // 2. Second manager suffers transient I/O read failure when recording a new video
        let mgr2 = RecorderManager::with_storage_dir(dir.clone());
        let h_new = mgr2
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "new-during-ioerr".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();
        mgr2.append_chunk(&h_new.recording_id, 1, b"new-video-ok")
            .unwrap();

        mgr2.outcomes.lock().unwrap().fail_next_read_io = true;
        let res_new = mgr2.stop(&h_new.recording_id).unwrap();
        assert_eq!(fs::read(&res_new.final_path).unwrap(), b"new-video-ok");

        // Existing valid outcomes file MUST be completely preserved AND new `.meta.json` retained!
        assert_eq!(fs::read_to_string(&outcomes_path).unwrap(), snapshot_before);
        let meta_new = PathBuf::from(format!("{}.meta.json", h_new.final_path));
        assert!(meta_new.is_file());

        // 3. Once transient I/O error clears, recovery reconciles BOTH old and new outcomes cleanly!
        let mgr3 = RecorderManager::with_storage_dir(dir.clone());
        let _ = mgr3.recover_incomplete(&dir).unwrap();
        assert!(!meta_new.exists());
        assert_eq!(mgr3.status(&h_old.recording_id).state, "committed");
        assert_eq!(mgr3.status(&h_new.recording_id).state, "committed");
        assert_eq!(mgr3.status(&h_new.recording_id).total_bytes, 12);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_v0239_zero_byte_stop_keeps_meta_when_persistence_fails_and_reconciles_on_restart() {
        let dir = make_temp_dir("zero_byte_persist_fail");

        let mgr = RecorderManager::with_storage_dir(dir.clone());
        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-zero-fail".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();

        // Inject persistence failure during 0-byte stop()!
        mgr.outcomes.lock().unwrap().fail_next_replace = true;
        let err = mgr.stop(&h.recording_id).unwrap_err();
        assert!(err.contains("0 bytes"));

        // Because persistence failed, `.meta.json` and 0-byte `.part` MUST remain on disk (NOT deleted prematurely!)
        let meta_path = PathBuf::from(format!("{}.meta.json", h.final_path));
        assert!(meta_path.is_file());
        assert!(Path::new(&h.part_path).is_file());

        // On restart, `recover_incomplete()` persists `aborted_empty` AND cleans up BOTH `.part` and `.meta.json`!
        let mgr_restarted = RecorderManager::with_storage_dir(dir.clone());
        let _ = mgr_restarted.recover_incomplete(&dir).unwrap();
        assert!(!meta_path.exists());
        assert!(!Path::new(&h.part_path).exists());

        let st = mgr_restarted.status(&h.recording_id);
        assert_eq!(st.state, "aborted_empty");
        assert_eq!(st.total_bytes, 0);

        let _ = fs::remove_dir_all(&dir);
    }
    #[test]
    fn p2_03_v030_stop_metadata_io_error_with_zero_tracked_bytes_preserves_part_and_meta() {
        let dir = make_temp_dir("stop_probe_ioerr");
        let mgr = RecorderManager::with_storage_dir(dir.clone());

        let h = mgr
            .start(
                &dir,
                RecordingStartRequest {
                    room_id: "room-stop-io".into(),
                    mime_type: "video/webm".into(),
                    custom_dir: None,
                },
            )
            .unwrap();

        // Simulate partial write directly to disk that failed before total_bytes was incremented
        let _ = mgr.append_chunk_internal(
            &h.recording_id,
            1,
            b"unaccounted-disk-bytes",
            |file, data, _| {
                file.write_all(data).map_err(|e| e.to_string())?;
                Err("Simulated disk error after partial write".to_string())
            },
            || {},
        );

        // Now stop() runs while metadata probe fails with IoError -> MUST NOT delete `.part` or `.meta.json`!
        let err = mgr
            .stop_internal_with_probe(
                &h.recording_id,
                || {},
                |_| FileProbeState::IoError("EIO: disk busy".to_string()),
            )
            .unwrap_err();
        assert!(err.contains("Unable to verify recording file size"));

        let meta_path = PathBuf::from(format!("{}.meta.json", h.final_path));
        assert!(Path::new(&h.part_path).is_file());
        assert!(meta_path.is_file());
        assert_eq!(fs::read(&h.part_path).unwrap(), b"unaccounted-disk-bytes");
        assert_eq!(mgr.status(&h.recording_id).state, "failed_recoverable");

        // Subsequent recovery once disk I/O clears MUST salvage the 22 bytes!
        let recovered = mgr.recover_incomplete(&dir).unwrap();
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].total_bytes, 22);
        assert_eq!(mgr.status(&h.recording_id).state, "partial_salvaged");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_v030_abort_metadata_io_error_with_zero_tracked_bytes_preserves_part_and_meta() {
        let dir = make_temp_dir("abort_probe_ioerr");
        let part_path = dir.join("meetdx_room_1.webm.part");
        let final_path = dir.join("meetdx_room_1.webm");
        let meta_path = dir.join("meetdx_room_1.webm.meta.json");

        fs::write(&part_path, b"partial-write-before-error").unwrap();
        fs::write(&meta_path, b"{}").unwrap();
        let file = OpenOptions::new().write(true).open(&part_path).unwrap();

        let rec = ActiveRecording {
            file,
            part_path: part_path.clone(),
            final_path,
            meta_path: meta_path.clone(),
            started_at_sec: unix_now_sec(),
            last_seq: 0,
            total_bytes: 0,
        };

        let plan = finalize_aborted_recording_with_probe("rec_abort_io", rec, |_| {
            FileProbeState::IoError("EIO: stat failed".to_string())
        });

        assert!(plan.result.is_none());
        assert!(plan.meta_to_remove.is_none());
        assert!(plan.zero_part_to_remove.is_none());
        assert_eq!(plan.probe_error_part_path.as_deref(), Some(part_path.as_path()));
        // Actual files on disk MUST remain completely intact!
        assert!(part_path.is_file());
        assert!(meta_path.is_file());
        assert_eq!(fs::read(&part_path).unwrap(), b"partial-write-before-error");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn p2_03_v030_recover_incomplete_probe_io_error_never_classifies_as_missing_or_empty() {
        let dir = make_temp_dir("recover_probe_ioerr");

        let crashed_id: String;
        let part_path_str: String;
        let final_path_str: String;
        {
            let crashed = RecorderManager::with_storage_dir(dir.clone());
            let h = crashed
                .start(
                    &dir,
                    RecordingStartRequest {
                        room_id: "room-probe-err".into(),
                        mime_type: "video/webm".into(),
                        custom_dir: None,
                    },
                )
                .unwrap();
            crashed
                .append_chunk(&h.recording_id, 1, b"precious-data-probe")
                .unwrap();
            crashed_id = h.recording_id;
            part_path_str = h.part_path;
            final_path_str = h.final_path;
        }
        let meta_path = PathBuf::from(format!("{final_path_str}.meta.json"));

        // Inject IoError when probing `.part` (while `.meta.json` itself probes normally)
        let mgr = RecorderManager::with_storage_dir(dir.clone());
        let list_ioerr = mgr
            .recover_incomplete_with_probe(&dir, |p| {
                if p == Path::new(&meta_path) {
                    probe_file_state(p)
                } else {
                    FileProbeState::IoError("EIO: storage temporarily unavailable".to_string())
                }
            })
            .unwrap();

        // MUST NOT delete `.part` or `.meta.json`, and MUST NOT record `failed` or `aborted_empty`!
        assert_eq!(list_ioerr.len(), 0);
        assert!(Path::new(&part_path_str).is_file());
        assert!(meta_path.is_file());
        assert_eq!(mgr.status(&crashed_id).state, "unknown");

        // Once disk recovers, normal `recover_incomplete` salvages the full 19 bytes cleanly!
        let list_ok = mgr.recover_incomplete(&dir).unwrap();
        assert_eq!(list_ok.len(), 1);
        assert_eq!(list_ok[0].total_bytes, 19);
        assert_eq!(mgr.status(&crashed_id).state, "partial_salvaged");

        let _ = fs::remove_dir_all(&dir);
    }
}
