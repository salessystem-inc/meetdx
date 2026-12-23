<p align="right">
  <a href="./CHANGELOG.md">日本語</a> | <b>English</b>
</p>

# Changelog

## v0.2.36 (2026-12-23)
Resolved all 4 remaining P2 items from the v0.2.35 review (4th consecutive review with 0 P0 / 0 P1 issues) and unified all GitHub documentation into the DX Series bilingual standard format.

### Quality & Reliability Fixes (P2)
- **P2-01 Multi-process lock & merge for persisted recording outcomes (`src-tauri/src/media/recorder.rs`)**: Added cross-process exclusive locking (`.recording_outcomes.lock`, Unix `flock(LOCK_EX)` / Windows `share_mode(0)`) with read-latest, merge, and atomic write-back so concurrent MeetDX processes never overwrite each other's outcomes. `status()` also refreshes from disk when an ID is not cached locally.
- **P2-02 Atomic commit -> persist -> metadata cleanup transition (`src-tauri/src/media/recorder.rs`)**:
  - `.meta.json` is now deleted ONLY after outcome persistence returns `Ok(())`.
  - Replaced Windows fallback deletion with non-destructive `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` so a replace failure never destroys existing persisted outcomes.
  - Enhanced startup `recover_incomplete()` to reconcile already-committed `final_path` or `partial_` files whose `.meta.json` remained after a crash before outcome persistence completed.
- **P2-03 Unified Web recording budget across Active, Finalizing, and Retained (`src/media/recordingController.ts`)**: Added `reservedWebBudgets` so active and detached finalizing Web recordings keep their memory reservations until completion, ensuring starting a new meeting's recording can never exceed the combined 512 MiB cap.
- **P2-04 Idempotent recording result registration & URL protection (`src/media/recordingController.ts`, `src/App.tsx`)**: Duplicate delivery of the same `recordingId` and `downloadUrl` is now a clean no-op that never revokes the active Blob URL and never double-notifies. Added a `beforeunload` confirmation guard when retained Web recordings are still held in memory.

### GitHub Documentation Unification (DX Series Standard)
- Standardized bilingual documentation with Japanese default and top-right `日本語 | English` switchers across `README.md` / `README.en.md`, `CONTRIBUTING.md` / `CONTRIBUTING.en.md`, `CHANGELOG.md` / `CHANGELOG.en.md`, and `README.txt` / `README.en.txt`.
- Added 10 structured specification and operations guides under `docs/` (Japanese) and `docs/en/` (English), separating maintainer GitHub push workflows from the user-facing README.

### CI & Regression Tests
- **Rust Tauri unit tests (21)**: Added multi-manager outcome merge test (P2-01) and post-commit persist-failure non-destructive rollback + restart reconciliation test (P2-02).
- **Vitest unit tests (87)**: Added detached finalizing budget enforcement test (P2-03) and duplicate-delivery Blob URL fetchability + single-notification test (P2-04).

---

## v0.2.35 (2026-12-23)
- Persisted Rust `OutcomeStore` to `.recording_outcomes.json` (up to 256 records) across process restarts and recorded startup recoveries under original `recording_id`.
- Kept `unknown` status entries until explicit user dismissal instead of silently dropping them.
- Removed silent eviction of unsaved retained Web recordings, enforced combined Web recording budget before starting new recordings, and added confirmation dialog before releasing retained Web recordings.
- Coalesced concurrent auto-polling and manual recheck status queries per recording ID.
- Added `failed_recoverable` outcome preserving `.part` file path and byte size when final rename fails.

## v0.2.34 (2026-12-23)
- Connected pending recording salvage recheck UI (`recording-salvage-banner` / `recheck-salvage-btn`) and Web recording re-download/release UI (`retained-recordings-banner`) in both Lobby and Call screens, with `localStorage` persistence for pending salvage IDs.
- Guaranteed post-leave notifications on all detached stop/start error paths.
- Prevented 0-byte recordings from being committed as valid final files in both Rust and TypeScript.
- Distinguished `partial_download_started` for Web partial recordings and added Playwright E2E Test 5.

## v0.2.33 (2026-12-23)
- Unified Rust recording salvage ownership atomically under `inner_guard` with explicit `SlotPhase::Salvaging` state.
- Preserved `pending_salvage` when status poll attempts reach limit and exposed `recheckPendingSalvages()`.
- Eliminated `BEGIN IMMEDIATE` write locks during steady-state SQLite owner verification in `meetdx_open_db()`.
- Introduced `download_started` outcome for Web recordings and separated clean natural stream endings from partial truncations.

## v0.2.30 – v0.2.32 (2026-12-22)
- Fixed screen-share rollback `await` race by re-verifying share and call epochs after async stop completion.
- Atomized first-time SQLite `owner_instance_id` registration (`PRAGMA busy_timeout` before WAL, `BEGIN IMMEDIATE`, init lock) and verified with concurrent multi-process PHP tests.
- Added dedicated Rust background salvage waiter thread on `TryLockError::WouldBlock` and post-timeout `recording_status` resolution + background salvage polling.

## v0.2.26 – v0.2.29 (2026-12-22)
- Isolated screen-share `ended` listeners per share epoch (`endedCleanupsByEpoch`) so stale rejections (e.g. `NotAllowedError`) never disrupt a newer active share.
- Hashed per-DB SQLite initialization marker filenames (`SHA-256`) and strictly verified both marker and internal `meta.owner_instance_id`.
- Offloaded all 5 Rust recording commands onto `tauri::async_runtime::spawn_blocking` and added `recording_status`.
- Added strict MediaRecorder stop outcome discrimination (`stopped | timeout | error`), Web final-chunk cap non-reentrancy, `NativeAudioBridge` failure cleanup, and full WebM end-to-end playback + audio verification in Playwright E2E Test 4.

## v0.2.20 – v0.2.25 (2026-12-22)
- Completed `CallMediaController` (`pendingStreams`, actual `getSettings().deviceId` fallback sync, live-track hardware recovery, cancelable partial acquisition), `RecordingController`, and `ScreenShareController`.
- Hardened SQLite migration state machine (`absent | valid | corrupt`, permanent completion record, `.db.initialized.json` missing-DB guard, fail-closed lock handling).
- Added Rust `RecorderManager::abort()`, OS-level `.part` locking (`flock` / `share_mode(0)`), and recording chunk/finalize timeouts.

## v0.2.10 – v0.2.19 (2026-12-22)
- Implemented zero-dependency incremental `StreamingSha256` (up to 512 MiB files in 1 MiB slices), `transfer_credit` receiver-paced disk flow control, `transfer_progress` ACK extension, and verified 512 MiB end-to-end tests in TypeScript and Rust.
- Hardened SQLite migration with `PRAGMA locking_mode = EXCLUSIVE`, dual integrity + content SHA-256 verification, read-only retirement sentinel, non-public backup preservation, and two-phase `origin_probe` HTTP protection check.
- Added Playwright 3-browser WebRTC E2E and forced-kick media-teardown E2E tests.

## v0.2.4 – v0.2.9 (2026-12-21 – 2026-12-22)
- Established 3-OS GitHub Actions CI/Release pipeline (Rust Core, Tauri v2, WASM, PHP 8.2/SQLite, Playwright WebRTC E2E, Windows NSIS/MSI/Portable, Web FTP ZIP).
- Implemented WebRTC generation recovery, DataChannel offload, host lock/kick controls, transfer accept handshake, and outside-webroot per-instance SQLite isolation.
