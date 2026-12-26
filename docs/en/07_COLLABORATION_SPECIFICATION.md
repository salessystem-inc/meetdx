# MeetDX v0.7.1 Collaboration & Local Composite Recording Specification

**Target Version:** MeetDX v0.7.1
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
