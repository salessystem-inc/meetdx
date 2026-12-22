use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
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

#[derive(Default)]
pub struct RecorderManager {
    active: Mutex<HashMap<String, ActiveRecording>>,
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

        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| format!("Failed to create part file: {e}"))?;

        let meta = RecordingMeta {
            recording_id: recording_id.clone(),
            room_id: req.room_id,
            mime_type: req.mime_type,
            started_at_sec: now_sec,
            part_filename,
            final_filename,
        };
        let meta_json = serde_json::to_string_pretty(&meta)
            .map_err(|e| format!("Failed to serialize recording meta: {e}"))?;
        fs::write(&meta_path, meta_json)
            .map_err(|e| format!("Failed to write recording meta: {e}"))?;

        let handle = RecordingHandle {
            recording_id: recording_id.clone(),
            part_path: part_path.to_string_lossy().into_owned(),
            final_path: final_path.to_string_lossy().into_owned(),
        };

        let mut guard = self
            .active
            .lock()
            .map_err(|_| "RecorderManager lock poisoned".to_string())?;
        guard.insert(
            recording_id,
            ActiveRecording {
                file,
                part_path,
                final_path,
                meta_path,
                started_at_sec: now_sec,
                last_seq: 0,
                total_bytes: 0,
            },
        );

        Ok(handle)
    }

    pub fn append_chunk(
        &self,
        recording_id: &str,
        seq: u64,
        bytes: &[u8],
    ) -> Result<RecordingProgress, String> {
        let mut guard = self
            .active
            .lock()
            .map_err(|_| "RecorderManager lock poisoned".to_string())?;
        let rec = guard
            .get_mut(recording_id)
            .ok_or_else(|| format!("Unknown recording_id: {recording_id}"))?;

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

        Ok(RecordingProgress {
            recording_id: recording_id.to_string(),
            last_seq: rec.last_seq,
            total_bytes: rec.total_bytes,
        })
    }

    pub fn stop(&self, recording_id: &str) -> Result<RecordingResult, String> {
        let mut rec = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "RecorderManager lock poisoned".to_string())?;
            guard
                .remove(recording_id)
                .ok_or_else(|| format!("Unknown recording_id: {recording_id}"))?
        };

        rec.file
            .flush()
            .and_then(|_| rec.file.sync_all())
            .map_err(|e| format!("Failed to flush recording file: {e}"))?;
        drop(rec.file);

        fs::rename(&rec.part_path, &rec.final_path)
            .map_err(|e| format!("Failed to finalize recording file: {e}"))?;
        let _ = fs::remove_file(&rec.meta_path);

        let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
        Ok(RecordingResult {
            recording_id: recording_id.to_string(),
            final_path: rec.final_path.to_string_lossy().into_owned(),
            total_bytes: rec.total_bytes,
            duration_sec,
        })
    }

    /// P2-02 (v0.2.22): Releases the active recording handle on start/write failure.
    /// - If 0 bytes were written, cleans up the empty `.part` and `.meta.json` cleanly.
    /// - If >0 bytes were written, flushes and preserves the salvaged data as `partial_<final>`
    ///   (or retains `.part` + `.meta.json` for startup recovery if rename fails).
    pub fn abort(&self, recording_id: &str) -> Result<Option<RecordingResult>, String> {
        let mut rec = {
            let mut guard = self
                .active
                .lock()
                .map_err(|_| "RecorderManager lock poisoned".to_string())?;
            match guard.remove(recording_id) {
                Some(r) => r,
                None => return Ok(None),
            }
        };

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
            return Ok(None);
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
            // Keep .part + .meta.json intact so startup recover_incomplete() can salvage it
            rec.part_path.clone()
        };

        let duration_sec = unix_now_sec().saturating_sub(rec.started_at_sec);
        Ok(Some(RecordingResult {
            recording_id: recording_id.to_string(),
            final_path: final_location.to_string_lossy().into_owned(),
            total_bytes: salvaged_bytes,
            duration_sec,
        }))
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

    pub fn recover_incomplete(&self, dir: &Path) -> Result<Vec<RecoveredRecording>, String> {
        if !dir.is_dir() {
            return Ok(Vec::new());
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

            let part_path = dir.join(&meta.part_filename);
            if !part_path.is_file() {
                let _ = fs::remove_file(&path);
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

        // 1. Normal flow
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

        // 2. Simulated crash (drop manager without calling stop)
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

        // 1. Start failure (0 bytes written) -> abort cleans .part & .meta.json and returns None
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

        // 2. Mid-recording write failure (>0 bytes already written) -> abort salvages partial file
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
        // Idempotent second abort returns Ok(None)
        assert!(mgr.abort(&h_part.recording_id).unwrap().is_none());

        let _ = fs::remove_dir_all(&dir);
    }
}
