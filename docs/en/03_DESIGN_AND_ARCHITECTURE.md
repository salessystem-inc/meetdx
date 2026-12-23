<p align="right">
  <a href="../03_DESIGN_AND_ARCHITECTURE.md">日本語</a> | <b>English</b>
</p>

# 03. Design & Architecture

## 1. High-Level Architecture

```text
+-------------------------------------------------------------------+
|  Frontend (React 19 + TypeScript + Rust WASM core)                |
|  - App.tsx (Lobby / Call UI, i18n)                                |
|  - CallMediaController     (Camera/Mic, Mute, Epoch, Queue)       |
|  - ScreenShareController   (Share State Machine, Rollback)        |
|  - RecordingController     (Rec State, Salvage Poll, Web Budget)  |
|  - FileTransferController  (512MiB Streaming SHA-256, Credit)     |
|  - MeetClient / PeerLink   (WebRTC Mesh, Generation Recovery)     |
+------------------------------+------------------------------------+
                               |
          +--------------------+--------------------+
          | HTTPS (Signaling)                       | Tauri IPC (Desktop only)
          v                                         v
+----------------------------------+    +------------------------------------+
| PHP 8.2 Signaling API            |    | Tauri v2 / Rust (src-tauri)        |
| - api/index.php, signal.php      |    | - portable.rs (portable.flag)      |
| - api/preflight.php              |    | - transfer.rs (512MiB .part save)  |
| - SignalingService.php           |    | - media/recorder.rs (spawn_blocking|
| - bootstrap.php (SQLite isolation|    |   OS flock, .recording_outcomes)   |
|   migration, owner verification) |    | - media/capture.rs & audio.rs      |
+----------------------------------+    +------------------------------------+
```

---

## 2. Shared Controller Design Guarantees

All four async lifecycle controllers (`CallMediaController`, `ScreenShareController`, `RecordingController`, and `FileTransferController`) follow three invariants:

1. **Ownership Guarantee:** Every async operation carries a call epoch and operation ID verified both before and after `await` boundaries so stale tasks never overwrite or clear a newer meeting's state.
2. **Teardown Guarantee:** All exit paths (success, failure, cancellation, forced kick, timeout) release `MediaStreamTrack`, `AudioContext`, and Rust `.part` handles cleanly.
3. **Outcome Consistency Guarantee:** Disk state, internal controller state, and user-facing notifications remain aligned across normal save, download start, partial save, pending salvage, recoverable failure, and failure.

---

## 3. WebRTC Signaling & Generation Recovery

- **Connection Establishment:** Uses 400ms short polling during join and renegotiation to exchange SDP and ICE candidates.
- **Deterministic Roles:** `crates/meetdx-core` (compiled to both WASM and native Rust) deterministically assigns Polite/Impolite roles by comparing `peer_id` strings to resolve offer glare cleanly.
- **Generation Recovery:** On transient disconnect, `PeerLink` rebuilds `RTCPeerConnection` with `generation + 1` and drops stale signals from earlier generations.
- **Steady-State Heartbeat & Wake:** Once stable, polling backs off to a 5-second `heartbeat`. Mid-call screen share or track changes trigger DataChannel `signal_wake` and server `pending_signals` counts to resume fast polling immediately.

---

## 4. Rust Recording Engine (`src-tauri/src/media/recorder.rs`)

- **Async Blocking Offload:** All six recording Tauri commands (`recording_start`, `recording_append_chunk`, `recording_stop`, `recording_abort`, `recording_status`, `recording_recover_incomplete`) run via `tauri::async_runtime::spawn_blocking` so slow disk I/O never stalls the IPC command thread.
- **Slot State Machine:** Transitions `Active → Finalizing → Committed` or `Salvaging → Aborted`. Single-owner `salvage_claimed: AtomicBool` ensures exactly one thread performs salvage; on `TryLockError::WouldBlock`, at most one background salvage waiter thread (`meetdx-rec-salvage`) completes salvage immediately once disk I/O unlocks.
- **Locked Outcome Persistence:** `.recording_outcomes.json` updates acquire `.recording_outcomes.lock`, merge latest disk outcomes from sibling processes, `sync_all()` a temp file, and perform non-destructive atomic replacement (Unix `rename` / Windows `MoveFileExW`). `.meta.json` is deleted only after persistence succeeds.

---

## 5. PHP / SQLite Storage Protection (`server-php/api/bootstrap.php`)

- **Per-Instance Isolation:** Derives a deterministic `instance_id` from canonicalized paths and isolates SQLite at `dirname(DOCUMENT_ROOT)/meetdx-data/<instance_id>/meetdx.sqlite`.
- **Read-Only Steady-State Verification:** Already-initialized opens verify `meta.owner_instance_id` via `SELECT` without acquiring a write lock (`BEGIN IMMEDIATE` is reserved strictly for first-time atomic owner claim).
- **Safe Legacy Migration:** Uses `flock(LOCK_EX)`, SQLite `PRAGMA locking_mode = EXCLUSIVE`, `.migration.state.json`, dual `PRAGMA integrity_check` + content SHA-256 verification across both target and non-public backup, and atomic retirement of the legacy path into a 4 KiB non-SQLite sentinel.
