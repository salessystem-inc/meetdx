<p align="right">
  <a href="../02_FUNCTIONAL_SPECIFICATION.md">日本語</a> | <b>English</b>
</p>

# 02. Functional Specification

## 1. Lobby & Room Management

- **Server Preflight:** `api/preflight.php` checks PHP version, SQLite WAL availability, and storage protection status.
- **Room Creation & Join:** Supports optional room passcodes and host secrets (`host_secret`).
- **URL Invites:** Both Web and Desktop apps generate `?room=<room_id>` invite links (Desktop derives the public Web URL from the configured API URL).
- **Host Controls:** Room lock/unlock and participant kick (kicked peers receive `401 PEER_NOT_FOUND`, stop all local tracks immediately, and return to the lobby).

---

## 2. Audio/Video Calling & Device Management

- **All Four Device Combinations:** Supports camera+mic, mic-only, camera-only, and listen-only join. If a saved `deviceId` is unavailable, MeetDX falls back to the system default, reads the actual acquired ID via `MediaStreamTrack.getSettings().deviceId`, and synchronizes UI selectors with a notice.
- **In-Call Device Switching & Hardware Recovery:** Serialized per call epoch (latest-wins) with rollback on failure. Ended USB tracks recover automatically via `devicechange` or unmute.
- **Immediate Mute & Leave Teardown:** `CallMediaController` tracks `activeStream`, in-flight `pendingStreams`, and per-operation partial streams so mute and leave actions immediately disable or stop every track.

---

## 3. Screen Sharing

- **Standard Screen Sharing:** Uses browser/WebView `getDisplayMedia` (with system audio where supported).
- **State Machine & Rollback:** `ScreenShareController` (`idle → starting → sharing → stopping`) prevents duplicate starts, performs atomic rollback (stopping all tracks, detaching peers, clearing handles) on attach failure, and isolates `ended` listeners per share epoch so stale rejections or slow rollbacks never disrupt a newer active share.
- **Experimental Native Capture (Opt-In):** Platform-native capture bridges (`native-capture-windows`, `native-capture-macos`, `native-capture-linux`) are opt-in Cargo features and disabled in default builds.

---

## 4. Chat, Reactions & P2P File Sharing

- **DataChannel Messaging:** Text chat, hand raise, and emoji reactions flow directly between peers over WebRTC DataChannels.
- **P2P File Sharing (up to 512 MiB):**
  - Computes streaming SHA-256 in 1 MiB slices before sending (cancelable via `AbortSignal`).
  - Uses explicit `transfer_begin` / `transfer_accept` negotiation before transmitting 32 KiB `MDXT` binary chunks.
  - Native desktop applies `transfer_credit` receiver-paced disk flow control and atomic `.part` disk saves.
  - Sends `transfer_progress` heartbeats during slow verification/save so sender ACK deadlines stay synchronized. Web retains received blobs until explicitly released with confirmation.

---

## 5. Local Recording & Recovery

> [!NOTE]
> MeetDX local recording captures the **currently active local stream** (the active screen share if sharing, otherwise the local camera and microphone). It is not a server-side multi-participant composite recorder.

- **Desktop (Tauri Native):**
  - `RecorderManager` appends chunks incrementally to an OS-locked `.part` file (Unix `flock` / Windows `share_mode(0)`), syncing periodically.
  - Persists recording outcomes to `<recordings_dir>/.recording_outcomes.json` using cross-process exclusive locking, latest-state merge, and non-destructive atomic replacement (Unix `rename` / Windows `MoveFileExW`).
  - Deletes `.meta.json` only after outcome persistence succeeds; on startup, `recover_incomplete()` salvages `.part` files and reconciles already-committed files whose `.meta.json` survived a crash.
  - Rejects 0-byte commits and preserves recoverable `.part` paths as `failed_recoverable` if final rename fails.
  - Supports background status polling and an explicit UI "Check Save Status" button for `pending_salvage` recordings.
- **Web Edition:**
  - Enforces a unified 512 MiB budget (max 3 retained recordings) across Active, Finalizing, and Retained recordings without silently evicting unsaved recordings.
  - Distinguishes `download_started` / `partial_download_started` from native disk save, retains Blob URLs idempotently for re-download until confirmed release, and warns on `beforeunload` while unsaved recordings remain.


---

## 6. 3-Mode Network Routing & Admin UI (v0.4.0+)

Administrators can inspect the active communication path and switch between 3 modes directly from the Lobby UI without editing PHP files (persisted in SQLite `meta` behind administrator authentication, or lockable to `config.php` via `allow_ui_network_config => false`):

| Mode | STUN | Media Path |
| :--- | :--- | :--- |
| **Standard (`standard`)** | Google STUN | Direct P2P (+ optional self-hosted TURN) |
| **Private (`private`)** | Public STUN blocked; self-hosted STUN only | Direct P2P + self-hosted TURN (Recommended) |
| **Closed Intranet (`closed`)** | External STUN disabled | Direct LAN/VPN communication, or forced self-hosted TURN relay (`iceTransportPolicy: "relay"`) |

> [!IMPORTANT]
> **Application Policy vs. Network-Layer Isolation (P2-02)**
> - MeetDX network modes enforce **application-layer WebRTC ICE / STUN / TURN routing policy**. Disabling STUN alone does not prevent an endpoint with public routing from reaching external networks.
> - For strict air-gapped or closed-network operation, combine Closed Intranet mode (with forced self-hosted TURN relay) with infrastructure controls: corporate LAN/VPN, outbound firewall rules, internal DNS, and hosting both the PHP signaling server and coturn inside the closed network.
> - UI policy management requires either `admin_secret` or a one-time `admin_setup_token` (16+ chars) in `server-php/config.php` (read-only by default). Setting `allow_ui_network_config => false` strictly ignores SQLite overrides in favor of `config.php`, and corrupted DB policies fail closed with HTTP 503 instead of falling back to Google STUN.
