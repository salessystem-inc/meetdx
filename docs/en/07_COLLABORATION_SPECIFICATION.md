# MeetDX v0.10.15 Collaboration & Local Composite Recording Specification

**Target Version:** MeetDX v0.10.15
**Architecture:** Preserves MeetDX's zero-cloud, self-hosted PHP/SQLite signaling + WebRTC P2P design across all 26 Collaboration requirements without adding any external sync service or Node.js daemon.

---

## 1. Full Meeting Local Composite Recording (Items 01, 08–12, 18, 24)

* **Local-Only Non-Destructive Track Ownership (`src/media/meetingCompositeRecorder.ts`):** `MeetingCompositeSource` composites all participants (aspect-preserved video, display name, mute/speaker badges), shared screens with annotations, and the collaborative whiteboard onto a 2D Canvas while mixing local mic, remote peer audio, and screen audio into a dedicated `MediaStreamAudioDestinationNode` (never routed to `audioCtx.destination`, preventing echo). Disposing stops only composite-owned tracks/timers/AudioContext and never touches conference tracks.
* **Permissions & Participant Disclosure (`SignalingService.php`, `App.tsx`):** Hosts/Co-hosts configure `recording_permission` (`all` / `host_cohost` / `host_only`) and per-peer `recording_allowed`. Disallowed peers receive `403 RECORDING_RESTRICTED`. Active recorders are surfaced in `active_recorders` to all peers including late joiners. (OS-level screen capture cannot be prevented.)
* **Quality Presets, Runtime MIME Probe & Pause/Resume (`RecordingControlModal.tsx`, `platformMedia.ts`):** Offers Low (`960x540@15fps`), Standard (`1280x720@24fps`), and High (`1920x1080@30fps`) presets, displays only runtime-supported MIME types matching output extensions (`.webm`/`.mp4`), supports pause/resume where available, and preserves Desktop sequential disk writes / Web 512 MiB cap.

---

## 2. Screen Annotation, Laser Pointer & Collaborative Whiteboard (Items 02–04, 13–21)

* **Normalized Coordinates (`src/collab/collabBoardEngine.ts`):** Uses `[0, 1]` coordinates relative to the letterbox/pillarbox-corrected `ContentRect` for cross-resolution, cross-DPI alignment.
* **Tools, Per-User Undo/Redo & Generation-Stamped Clear All:** Supports 8 tools (Pen, Highlighter, Line, Arrow, Rect, Ellipse, Text, Eraser) + throttled ephemeral Laser Pointer (1.6s auto-fade, cleared on disconnect, excluded from history). `undoSelf()`/`redoSelf()` affects only the local peer's own strokes; `board_clear` increments `clearEpoch` to reject delayed pre-clear ops.
* **PNG & Validated JSON Export/Import:** Exports PNG locally and versioned `meetdx-board-json` v1 JSON; import enforces a 2 MiB size ceiling, schema/coordinate validation, and prototype-pollution rejection. Text renders via Canvas `fillText` (zero DOM injection).
* **Protocol & Receiver Enforcement (`crates/meetdx-core/src/protocol.rs`, `src/rtc/meetClient.ts`):** Reuses authenticated DataChannel `CollabOp` (64 KiB cap, `validate_dc_sender`). Receivers enforce `roomId`, `targetId`, `boardEpoch`, `opId` deduplication, 120 ops/s flood cap, transport-bound `authorPeerId`, and `annotation_permission` (`all` / `presenter_only` / `host_cohost` / `host_only` / `disabled`).

---

## 3. Pinning, Auto Active Speaker & Presenter Mode (Items 05–07, 22–23)

* **Deterministic Priority (`src/collab/layoutController.ts`):** `Local Pin (clears on departure) > Presenter Mode (screen/board + presenter) > Auto Active-Speaker Spotlight (hysteresis 0.14/0.06, 1800ms hold, ignores muted peers) > Default Grid`.

---

## 4. v0.6.9 Review Fixes Included (P1-01, P2-01..P2-03)

* **P1-01:** Mid-call strict/moderation tightening atomically revokes incompatible legacy peers (`client_mc_version < 2`) from SQLite and removes them from honest peers' lists while returning `426 CLIENT_UPGRADE_REQUIRED` before touching `last_seen_at` or issuing signals/TURN credentials.
* **P2-01:** `App.tsx` reuses a stable `hostRecoveryKeyRef` keyed by `(roomId, hostSecret)` across retries after dropped HTTP responses.
* **P2-02:** `MeetClient` separates microphone audio from screen-share system audio, disabling both screen video and system audio when screen sharing is restricted.
* **P2-03:** `getMeetingPolicy` and `roomControl` include network `policy_revision`, required before lifting `authLeaseSuspended`.


---

## 5. v0.10.15 Collaboration Stability Hardening (2 P1 + 8 P2 Fixes)

* **P1-01 (Strict Board Authorization):** Separated `board_replace` (`importJsonString`, requiring `canPeerClearAll`) from `snapshot_state` / `snapshot_chunk`; receivers reject unsolicited snapshots and all state updates from drawing-restricted peers.
* **P1-02 (Server-First Recording Auth & Mid-Call Revocation Stop):** `toggleRecording()` awaits server `setRecordingStatus(true)` before starting local recording, auto-stops & saves safely on permission revocation or auth-lease suspension, and clears `active-recorders-banner` on all stop paths.
* **P2-01 (Chunked Snapshot Transfer <= 64 KiB):** Splits >20 KiB snapshots into UTF-8 chunks (`<= 24 KiB`) with `snapshot_ack`, missing-chunk retransmit, timeout, and 2 MiB / 2,000-shape capacity.
* **P2-02 (Per-Shape Rev & Tombstones):** Converges Undo/Redo/Erase edits across disconnects via monotonic per-shape `rev`.
* **P2-03 (Convergent LWW Concurrent Clear All & Per-Page Clear):** Converges concurrent clears across 3+ peers to identical `(clearEpoch, clearId)` and isolates per-page clears.
* **P2-04 (Event-Driven DataChannel Sync):** Triggers sync directly from `onPeerDataChannelConnected` with bounded retries and chunk repair.
* **P2-05 (32-Participant Composite Layout):** Removes 6/12 caps so all 8/16/32 participants receive dedicated tiles with or without screen/whiteboard.
* **P2-06 (Real Remote Active-Speaker Audio):** Combines `RemoteAudioLevelMonitor` (`AnalyserNode`) and WebRTC `inbound-rtp` `audioLevel` while excluding screen-share system audio.
* **P2-07 (Dynamic Video Aspect & Multi-Screen Isolation):** Tracks live `<video>` `videoWidth`/`videoHeight` and binds a dedicated `CollabBoardEngine` per `screen:${stream.id}`.
* **P2-08 (Synchronized Multi-Page Navigation):** Collision-free page IDs, Follow Shared Page vs. Free View toggle, and LWW `page_add`/`page_select`/`page_delete` sync.


---

## 6. v0.10.15 Collaboration Reliability Architecture & Hardening (2 P1 + 6 P2)

* **Modularized Collaboration Core:** Split responsibilities into `src/collab/authz.ts` (authorization), `src/collab/state.ts` (transactional validation & deterministic convergence), `src/collab/transfer.ts` (compact wire encoding, per-peer ACK chunk transfers & multi-responder sync), and `src/collab/collabBoardEngine.ts` (orchestrator).
* **P1-01:** Blocked unauthorized foreign-shape deletions across every live op and snapshot/chunk path.
* **P1-02:** Added `RecordingController.forceCancelOrStopForPolicy()` and `recordingPolicyRevRef` so recording revocation or auth-lease suspension cancels/stops cleanly across `authorizing`, `starting`, `recording`, and `stopping` phases.
* **P2-01:** Added `compact_v1` quantized point encoding + 16 MiB / 1024-chunk live transfer budget (`< 64 KiB` per frame) while preserving the 2 MiB JSON file import limit.
* **P2-02 / P2-03:** Added `deletedPages` tombstones preventing deleted page/shape resurrection and deterministic `(createdAtMs, id)` page reconciliation converging concurrent 19→20 page additions.
* **P2-04 / P2-05 / P2-06:** Added per-recipient broadcast chunk ACK caching, multi-responder `pendingSyncRequests`, and atomic `validateAndStageSnapshot()` commit preventing partial mutation on malformed snapshots.


---

## 7. v0.10.15 Collaboration Integrity (2 P1 + 6 P2 Fixes & Multi-Seed Deterministic Convergence)

* **P1-01:** Enforced immutable `authorPeerId`, self-impersonation guards, and full-field (`rev`/`deleted`/`deletedByPeerId`) authorization across live ops and snapshots.
* **P1-02:** Protected confirmed and occupied existing pages in `reconcilePagesProtected()` so non-managers cannot evict existing pages/drawings via backdated `createdAtMs`.
* **P2-01:** Distinguished transport relay peer from original operation actor with `wasPeerEverBoardManager()` and `knownManagerPeerIds` (plus optional `signOriginOp`/`verifyOriginProof` hooks) so legitimate manager deletions/clears recover after host departure.
* **P2-02:** Implemented join-semilattice deterministic shape cap reconciliation (`reconcileShapesDeterministic`) converging identical 2,000 shapes across peers and guiding users at the limit.
* **P2-03:** Synthesized a deterministic non-tombstoned `page_recovery_<hash12>` page when concurrent deletions remove all pages.
* **P2-04:** Added `collab_hello` / `snapshot_request` capability negotiation falling back to standard JSON chunks for legacy v0.7.9 peers (`<= 2 MiB`) and emitting an explicit upgrade notice when `> 2 MiB`.
* **P2-05:** Enforced exact reassembled `totalBytes` verification and separated success ACK (`complete: true`) from explicit failure NACK (`complete: false, rejected: true`).
* **P2-06:** Deferred `MeetingCompositeSource` disposal via `deferredCompositeSourcesRef` + `onRecordingHoldReleased(holdKey)` with strict session matching whenever `allowImmediateTrackDisposal === false`.


---

## 8. v0.10.15 Collaboration Trust (Cryptographic Origin Proofs, Protected Convergence & 100-Seed Suite)

* **P1-01:** Added zero-dependency RFC 5114 2048-256 Schnorr proofs (`src/collab/proof.ts`), server-certified `room_collab_keys` (`SignalingService.php`), and fail-closed relayed verification (`src/collab/authz.ts`).
* **P1-02:** Protected existing confirmed shapes at the 2,000-shape cap across live `shape_add` and `reconcileShapesProtected()`.
* **P2-01:** Prevented local drawing from prematurely locking an unconfirmed 20th page and safely migrated shapes to the winning 20th page on reconciliation.
* **P2-02:** Separated shared page selection into a pure LWW register `(rev, clock, targetPageId)` with deterministic projection `projectEffectivePageId()`, passing all 5 previously failing seeds (38, 47, 52, 56, 92) and 100+ randomized seeds (2–32 peers).
* **P2-03:** Unified same-revision shape tie-breaking via `compareShapeVersions(rev, deleted, originOpId, lastModifiedByPeerId)` across live ops and snapshots.
* **P2-04:** Added retryable vs. non-retryable NACK classification, bounded auto-retransmit, continuous exponential-backoff re-sync, and `collabSyncFailedNotice`.
* **P2-05:** Decoupled `deferredCompositeSourcesRef` from `cleanupCallResources()` so active/detached recording streams stay intact across leave, waiting room handoff, or rejoin until `onRecordingHoldReleased(holdKey)`.


---

## 9. v0.10.15 Collaboration Authorization (Identity vs. Time-Scoped Authority Separation & 200-Seed Suite)

* **P1-01:** Separated pure secp256k1 identity (`room_collab_keys`) from monotonic `rooms.collab_authz_epoch` and server-attested `room_collab_receipts` (`authorize_collab_op`), rejecting post-revocation manager signatures while preserving pre-revocation syncability.
* **P1-02:** Eliminated `isFreshEmptyReceiver` authorization bypasses and added bounded `deferredSnapshots` replay on key/receipt arrival.
* **P2-01:** Added per-shape secp256k1 `createProof` binding creator and quantized content digest (`computeShapeContentDigest`) to block relayed author spoofing.
* **P2-02:** Implemented symmetric join-semilattice `reconcileShapesConvergent()` at the 2,000-shape cap while preserving overflow shapes in `overflowArchiveById` (`getOverflowShapes()` / `exportOverflowJsonString()`).
* **P2-03:** Enforced the 3-retry NACK limit and total byte budget across `logicalSessionId` even as each retry allocates a new `transferId`.
* **P2-04:** Scoped screen-presenter receipts strictly to `screen:<streamId>` and added bounded retry + explicit failure notice for `registerCollabKey`.


---

## 10. v0.10.15 Collaboration Authorization Stability (Server-First Receipts, Screen Ownership, Pagination & Archive UI)

* **P1-01:** Added server-authoritative `room_screen_shares` (`register_screen_share` / `end_screen_share`) and removed client-reported `is_screen_presenter` from `authorize_collab_op`.
* **P1-02:** Added server-first `*Authorized` manager methods and `requireReceiptForDirectOps: true` receiver verification so destructive board changes only commit after server authorization.
* **P2-01:** Added `get_collab_receipts` supporting cursor pagination (`after_seq`, `has_more`) and direct `receipt_ids` lookup for 300+ receipt meetings.
* **P2-02:** Separated invalid signatures (`"denied"`) from missing server receipts (`"missing_key_or_receipt"`), deferring safely and fetching missing receipts on demand.
* **P2-03:** Bound `createProof` to immutable `originPageId` so shapes migrated during 20-page conflict resolution verify cleanly on third-party resync.
* **P2-04:** Wired overflow archive UI (`collab-export-overflow-btn` / `collab-restore-overflow-btn`), bounded 2,000-item archive memory cap, and unsaved-overflow leave confirmation.
* **P2-05:** Made 2,000-shape retention strictly role-independent using immutable `(hash(id | authorPeerId), id)`.


---

## 11. v0.10.15 Collaboration Stability (Deferred Live-Op Preservation, Concurrent Authz Guard, Contiguous Receipt Backfill & Lossless Overflow)

* **M20-01 (P1):** Fixed `replayDeferredSnapshots()` / `deferLiveManagerOp()` so deferred live manager ops waiting for receipts are NEVER dropped by intermediate `syncCertifiedPeerKeys()` updates.
* **M20-02 (P2):** Enforced strict pre-commit state/receipt matching across all 4 `*Authorized` manager methods so concurrent operations abort cleanly instead of committing mismatched epochs/receipts.
* **M20-03 (P2):** Added `CollabReceiptBackfillTracker` separating contiguous synced sequence from latest-256 window max, and updated `validateAndStageSnapshot` + replay to collect and request ALL missing peer keys & receipt IDs.
* **M20-04 (P2):** Upgraded `restoreOverflowShapesToNewPage()` to chunked `shape_add_batch` / `shape_batch_ack` delivery (<=25 shapes / <=20 KiB per message) with retry and confirmation tracking.
* **M20-05 (P2):** Replaced silent overflow eviction with lossless compact spillover segments (`OverflowStorageAdapter` backed by `sessionStorage` in browsers) while keeping hot RAM bounded at 2,000 shapes.
* **M20-06 (P2):** Wired `hasUnsavedCollabOverflow` into `pageLeaveGuard` (`beforeunload`) and preserved unsaved overflow from ended screen shares into a persistent `detachedOverflowArchives` download/dismiss banner.
* **M20-07 (P2):** Added `ScreenShareRegistrationController` with bounded retry, failure notification, and pre-authorization self-healing.


---

## 12. v0.10.15 Collaboration Vault & Mixed-Version Compatibility

* **M22-01:** `OverflowStorageAdapter.writeSegment` returns `boolean` with read-back verification; failed writes retain `inlineCompact`, and `exportOverflowPackage()` blocks marking incomplete saves as exported.
* **M22-02:** `shape_add_batch` reconciles all shapes symmetrically, archives all displaced/excess shapes, and sends `rejected: true, reason: "receiver_shape_limit_overflow"` rather than a false `complete: true` ACK.
* **M22-03:** Tracks per-recipient `expectedPeers` ACKs on `OutboundRestoreBatch` and transitions timed-out/exhausted batches to `status: "failed"` with `onSyncError` while keeping shapes exportable.
* **M22-04:** `exportOverflowPackage()` always merges remaining overflow and unacknowledged/failed restored shapes.
* **M22-05:** `cleanupCallResources()` synchronously preserves unsaved whiteboard & screen-share overflow before releasing refs and displays the recovery banner in Lobby, Waiting Room, and Call screens.
* **M22-06:** Removed `.slice(-7)` truncation in `preserveDetachedOverflowFromEngine` so 9+ unsaved share archives are all retained.
* **M22-07:** Bumped `COLLAB_CAPABILITY_VERSION = 3` with `features: ["shape_add_batch_v1"]` and automatic compatible snapshot fallback / upgrade notice for legacy v0.7.20 peers.


---

## 13. v0.10.15 Collaboration Recovery UI & Fallback Contract Alignment

* **M24-01:** Added lightweight `getOverflowRecoveryStatus()` and updated `CollaborationOverlay` so the recovery Save JSON button remains visible for pending/failed-only restore batches while disabling only the Restore button when un-restored overflow is 0.
* **M24-02:** Extended `RestoreOverflowResult` with `syncStatus`, `failedPeers`, and `legacyUpgradeRequired` so failed/partial restores never overwrite upgrade/failure notices with generic success messages; updated outdated `v0.7.12` upgrade copy.
* **S24-C1:** Bound each legacy fallback transfer's exact `logicalSessionId` per peer in `OutboundRestoreBatch.legacyFallbackSessionByPeer` so unrelated `snapshot_ack`s never complete a restore batch.
* **S24-C2:** Forced chunked `snapshot_chunk` delivery (`forceChunked: true`) on manager legacy fallbacks even <=20 KiB so small restores receive `snapshot_ack` instead of timing out after 60s.
* **M24-03:** Updated `clearDetachedOverflowStorageKeys()` to always delete the derived per-entry key `${DETACHED_ITEM_PREFIX}${item.id}` so zero orphan `sessionStorage` payloads remain.


---

## 14. v0.10.15 Collaboration Legacy Dispatch & Transfer Lifecycle

* **M26-01:** Aggregated `emitWire()` boolean outcomes for non-manager <=100 single-op legacy restores, preserving failed batches and recovery JSON on `false`, and returning `syncStatus: "dispatched_unconfirmed"` (distinct from `"synced"`) when accepted without ACK.
* **M26-02:** Added `protectedForRestore` eviction protection on `OutboundChunkTransfer` and bounded 12-concurrent `queuedLegacyPeers` dispatch so 17–32 legacy peer restores never evict active transfers before ACK.
* **S26-C2:** Emitted `snapshot_ack(deferred: true)` for deferred snapshots, preserved sender lease/pending status, sent late `complete: true` ACK upon replay completion, and added delayed retry for legacy `missing_key_or_receipt` NACKs.
* **S26-P3-01:** Added `disposeOverflowStorage()` invoked after complete handoff or explicit discard to delete engine-owned `meetdx_ovf_*` spill segments.


---

## 15. v0.10.15 Collaboration Failure Recovery & Retry Lifecycle

* **M27-01:** Separated active send-slot lifetime from failed recovery-data retention via `legacyFallbackTransferIdByPeer` and `settleOutboundRestoreBatch()`. Expired (30s) and batch-timed-out (60s) legacy transfers release their slots immediately so queued peers and subsequent restores proceed while recovery shapes stay intact.
* **M27-02:** Added `unreadableSpillSegments` / `pendingSpillSegments` descriptors and `rehydrateDetachedOverflowEntry()` so incomplete handoffs re-read recovered `meetdx_ovf_*` spill segments on Save UI retry and clean up original spill keys after confirmed save or dismissal.
* **S27-C2:** Separated persistent per-peer retry count and byte-budget counters from transient `deferredLegacyRetryAtByPeer` schedules, releasing old transfers immediately and enforcing the 3-retry ceiling on legacy `missing_key_or_receipt` NACKs.


---

## 16. v0.10.15 Collaboration Ownership Isolation & Mixed-Batch Convergence

* **M28-01:** Assigned every `CollabBoardEngine` a unique `engineInstanceId` embedded in `meetdx_ovf_*` spill keys and wrapped spill payloads in a verified `meetdx-spill-segment-v1` envelope (`ownerId`, `segmentId`, `roomId`, `targetId`, `shapeIdsDigest`) checked on both rehydration and deletion.
* **M28-02:** Added `partitionDetachedOverflowForSave()` so complete detached archives download and clean up independently while incomplete entries remain protected with an explicit partial-save notice.
* **M28-03:** Unified modern retry exhaustion and `shape_batch_ack` rejection/completion into per-peer `settleOutboundRestoreBatch()` so queued legacy peers continue dispatching, and shared `consumeLogicalSessionRetryBudget()` across deferred and normal NACKs.
