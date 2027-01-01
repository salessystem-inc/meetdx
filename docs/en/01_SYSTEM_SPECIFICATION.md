<p align="right">
  <a href="../01_SYSTEM_SPECIFICATION.md">日本語</a> | <b>English</b>
</p>

# 01. System Specification

## 1. Overview

MeetDX is a self-hosted open-source online meeting system that connects browser-based Web clients and native desktop applications (Tauri v2 + Rust) through a shared PHP 8.2+ and SQLite (WAL mode) signaling backend requiring no persistent server daemon.

- **Current Version:** `v0.10.15`
- **License:** MIT License
- **Repository:** https://github.com/salessystem-inc/meetdx

---

## 2. System Components

| Layer | Directory | Responsibility |
| :--- | :--- | :--- |
| **Shared Core (Rust / WASM)** | `crates/meetdx-core/` | Room ID validation, deterministic Polite/Impolite negotiation roles, session state transitions, protocol types |
| **Desktop Native (Rust / Tauri v2)** | `src-tauri/` | Portable runtime path resolution, atomic settings persistence, 512 MiB `.part` file reception, crash-resilient local recording, opt-in native capture |
| **Frontend UI & WebRTC (TypeScript / React 19)** | `src/` | Lobby and call UI, WebRTC mesh P2P management, four dedicated lifecycle controllers, JA/EN i18n |
| **Signaling Backend (PHP 8.2 / SQLite WAL)** | `server-php/` | Room creation/join/auth, SDP/ICE relay, host controls, coturn REST credentials, rate limiting, SQLite isolation & protection |

---

## 3. Supported Environments & Requirements

### Clients

| Platform | Requirements |
| :--- | :--- |
| **Web Edition** | Modern WebRTC-capable browser over HTTPS (or `localhost`), e.g. Chrome / Edge |
| **Windows Desktop** | Windows 10 / 11 (x64) + WebView2 Runtime |
| **macOS Desktop** | macOS (Universal Binary for Apple Silicon & Intel, built on tagged releases) |
| **Linux Desktop** | Ubuntu 22.04+ (WebKitGTK 4.1 based, built on tagged releases) |

### Signaling Server (Web Self-Hosting)

- **PHP:** 8.2 or newer (`pdo_sqlite`, `sqlite3`, `mbstring` extensions)
- **Web Server:** Apache (with `.htaccess`), Nginx (with `nginx.meetdx.conf.example`), or Plesk
- **Transport:** HTTPS required in production for browser `getUserMedia` / `getDisplayMedia`
- **NAT Traversal:** Uses STUN by default; optional coturn (TURN) configurable in `config.php` for restrictive networks

---

## 4. Default Limits & Specifications

| Parameter | Default Value | Source |
| :--- | :--- | :--- |
| Default / Maximum Peers per Room | 8 / up to 32 | `server-php/config.example.php` |
| Signaling Poll Interval (Connecting / Stable) | 400 ms / 5,000 ms | `server-php/config.example.php` |
| Max P2P File Transfer Size | 512 MiB per file | `src/rtc/fileTransfer.ts`, `src-tauri/src/transfer.rs` |
| P2P File Transfer Chunk Size | 32 KiB | `src/rtc/fileTransfer.ts` |
| Web Local Recording Combined Cap (Active + Finalizing + Retained) | 512 MiB / max 3 retained | `src/media/platformMedia.ts`, `src/media/recordingController.ts` |
| Rust Persisted Recording Outcome History | 256 entries | `src-tauri/src/media/recorder.rs` |

---

## 5. Security & Data Protection Policy

1. **Out-of-Webroot SQLite Isolation (Fail-Closed):** With `'db_path' => 'auto'`, MeetDX isolates SQLite per installation outside `DOCUMENT_ROOT`. Public directory fallback is refused by default (`503 STORAGE_UNSAFE`) and requires explicit opt-in plus two-phase `origin_probe` and `.sqlite` / `.sqlite-wal` / `.sqlite-shm` HTTP denial verification.
2. **Owner Verification & Missing-DB Guard:** Both internal `meta.owner_instance_id` and hashed per-DB initialization markers (`.<name>.<sha256>.initialized.json`) are checked, failing closed with `503 DB_MISMATCH` on cross-instance access and `503 DB_MISSING` if an initialized database disappears.
3. **Media Privacy Guarantee:** Call-epoch isolation spans camera/mic acquisition, device switching, screen sharing, and recording so mute and leave actions immediately halt media tracks including in-flight replacements.
