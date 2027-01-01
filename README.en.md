<p align="right">
  <a href="./README.md">日本語</a> | <b>English</b>
</p>

# MeetDX

[![CI](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml/badge.svg)](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/salessystem-inc/meetdx?include_prereleases&label=Release)](https://github.com/salessystem-inc/meetdx/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Rust](https://img.shields.io/badge/Rust-WASM-orange.svg)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB.svg)](https://v2.tauri.app/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Web-lightgrey.svg)](#download--installation)
[![Protocol](https://img.shields.io/badge/Protocol-WebRTC-brightgreen.svg)](https://webrtc.org/)

**Online meetings, lighter and freer.**

A self-hosted open-source online meeting system supporting both browser-based Web access via URL and native desktop apps built with Tauri v2 and Rust. With a PHP 8.2+ and SQLite (WAL mode) signaling backend that requires no always-on daemon process, you can deploy it simply by uploading files over FTP to an HTTPS web server.

- **Version:** `v0.10.11`
- **Author:** [salessystem-inc](https://github.com/salessystem-inc)
- **Repository:** https://github.com/salessystem-inc/meetdx
- **License:** [MIT License](./LICENSE)

> [!NOTE]
> **Code Signing & Release Channel**
> Current MeetDX desktop builds (Windows / macOS / Linux) are **unsigned** (optional signing & notarization hooks are built into `release.yml` and activate automatically once certificates and GitHub Secrets are configured). Windows SmartScreen or macOS Gatekeeper may show a warning on first launch. All `v0.x` releases are automatically published as **Pre-releases** on GitHub Releases, while `v1.0.0+` publishes as stable.

---

## Key Features

| Feature | Overview |
| :--- | :--- |
| **Simple Self-Hosting (PHP & SQLite)** | No background daemon required. Upload static assets (HTML/JS/CSS + Rust WASM) and `api/*.php` over FTP to an HTTPS server to start. |
| **WebRTC P2P Video & Audio** | Uses short-polling PHP signaling (400ms) during connection setup, then offloads video, audio, and DataChannel traffic directly to P2P, switching to a 5-second heartbeat when stable. |
| **Cross-Platform Support** | Works in modern Web browsers (Chrome / Edge, etc.) and as Tauri v2 + Rust desktop apps on Windows, macOS, and Linux. Windows also supports portable mode via `portable.flag`. |
| **URL Invites & Browser Join** | Copy `?room=<room_id>` invite links from either the Web or Desktop app so guests can join directly in a browser. |
| **Screen Sharing** | Standard browser/WebView `getDisplayMedia` screen sharing (with system audio where supported), managed by a dedicated controller with call-epoch isolation and atomic failure rollback. Experimental OS-native capture (Windows WGC/WASAPI, macOS ScreenCaptureKit, Linux PipeWire/XDG Portal) is available as opt-in Cargo features. |
| **Camera/Mic Control & Mute Guarantee** | Handles all four device combinations (both, mic-only, camera-only, listen-only), seamless mid-call device switching, USB disconnect recovery, and authoritative immediate mute/stop even during pending `replaceTrack` calls. |
| **Chat, Hand Raise & Reactions** | Real-time text chat, hand raise, and emoji reactions delivered directly over WebRTC DataChannels without traversing the PHP server. |
| **Large P2P File Sharing (up to 512 MiB)** | Dedicated `transfer` DataChannel with 32 KiB chunks, streaming SHA-256 verification, receiver accept handshake, `transfer_credit` flow control, and `transfer_progress` heartbeats. Desktop writes directly to disk via `.part` atomic commit. |
| **Resilient Local Recording** | Records the active local stream (active screen share if sharing, otherwise local camera/mic; not full server-side multi-participant compositing). Desktop supports incremental `.part` writes, OS exclusive file locks, disk-persisted outcome history (`.recording_outcomes.json`), and crash recovery. Web enforces a combined 512 MiB cap with re-download retention and explicit release. |
| **Host Controls & Room Security** | Host authentication, room passcode, room lock/unlock, and participant kick (terminating remote sessions via `PEER_NOT_FOUND` and stopping all tracks). |
| **Background Blur, Virtual Backgrounds & Chroma Key (100% On-Device)** | Free on-device Background Blur (3 presets + slider), Virtual Backgrounds (12 built-in WebP + up to 50 custom images), and lightweight AI-free Chroma Key (color presets, mirror-aware eyedropper, spill removal) with zero external AI/CDN calls and fail-closed privacy protection. |
| **3-Mode Network Routing & Admin UI (Zero-Google Ready)** | Manage **Standard Mode** (Google STUN), **Private Mode** (blocks known public STUN; admin-specified STUN/TURN only), and **Closed Intranet Mode** (external STUN disabled; LAN/VPN direct or forced self-hosted TURN relay via `iceTransportPolicy: relay`) from the UI (requires `admin_secret` or one-time `admin_setup_token` in `config.php`, with fail-closed policy protection, mid-call policy change detection, and automatic TURN credential refresh). Note: True network-layer isolation also requires VPN/firewall/internal DNS controls. |
| **SQLite Isolation & Data Protection** | Automatically isolates SQLite outside `DOCUMENT_ROOT` per installation with fail-closed defaults (public fallback disabled unless explicitly configured and verified). Includes exclusive migration locks, integrity checks, backup preservation, and owner verification (`DB_MISMATCH` / `DB_MISSING`). |
| **Rich UI/UX, Themes & Extensible JSON Languages** | FTPDX-style language dropdown (`日本語 (ja)`, `English (en)`, Add JSON Language File, Export JSON Template, Open Languages Folder, Reload List) paired with dual Sun/Moon Light/Dark buttons (light default), screen-share spotlight, SVG icons, call timer, and transfer progress bars. |
| **3-OS CI & Packaging Pipeline** | GitHub Actions runs 10 automated jobs (600 representative-OS tests) covering Rust Core (3 OSes), Tauri unit tests (3 OSes), PHP 8.2/SQLite integration tests, WASM/TypeScript/Web FTP ZIP checks, Playwright WebRTC E2E, and Windows NSIS/MSI/Portable builds. |

---

## Download & Installation

Download the latest packages (`v0.x` published as Pre-releases) directly from **[GitHub Releases](https://github.com/salessystem-inc/meetdx/releases)** (or build Windows/Web packages locally using `BUILD_MEETDX_RELEASE.bat`).

| OS | Package | Features & Requirements |
| :--- | :--- | :--- |
| **Windows (Installers)** | `MeetDX_0.10.11_x64-setup.exe`<br>`MeetDX_0.10.11_x64_en-US.msi` | Windows 10 / 11 (x64) + WebView2 Runtime. NSIS installs per-user (Japanese & English UI); MSI provides standard Windows Installer deployment. |
| **Windows (Portable)** | `MeetDX-Windows-Portable-v0.10.11.zip` | Extract and run `meetdx.exe` directly. Includes `portable.flag`, bilingual manuals, and `LICENSE` to keep settings, recordings, and downloads beside the binary. |
| **macOS** | `MeetDX_0.10.11_universal.dmg` | Universal Binary for Apple Silicon (arm64) & Intel (x86_64), verified with `lipo -archs` during release builds. |
| **Linux** | `MeetDX_0.10.11_amd64.deb`<br>`MeetDX_0.10.11_amd64.AppImage` | Ubuntu 22.04+ (x64, WebKitGTK 4.1 based). Distributed as both `.deb` and single-file `.AppImage`. |
| **Web (Self-Hosted)** | `MeetDX-Web-FTP-v0.10.11.zip` | PHP 8.2+ (`pdo_sqlite`, `sqlite3`, `mbstring`) + HTTPS web server (Apache / Nginx / Plesk). Extract `meetdx-web/` and upload via FTP. |
| **Full Source ZIP (Verified)** | `MeetDX_v0.10.11_Source.zip` | Official reproducible source archive built by GitHub Actions from exact Git `HEAD` (`git archive`), verified with `package-lock.json`, 100% file-hash parity, and clean-extract `npm ci`. |
| **Checksums** | `SHA256SUMS.txt` | Unified SHA-256 checksums covering all 8 distribution files above (plus backward-compatible `SHA256SUMS-web-v0.10.11.txt`). |

### Verifying Checksums

Verify downloaded packages against `SHA256SUMS.txt` before installation:

```powershell
# Windows (PowerShell)
Get-FileHash .\MeetDX_0.10.11_x64-setup.exe -Algorithm SHA256
```

```bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing   # macOS
sha256sum -c SHA256SUMS.txt --ignore-missing       # Linux
```

---

## Quick Start

### Windows (Local Development & Build)

Prerequisites: Rust (stable), Visual Studio C++ Build Tools (Desktop development with C++), WebView2 Runtime, Node.js 22+, `wasm-pack`, and PHP 8.2+ (for local PHP signaling & tests).

1. Clone the repository, add the Rust WASM target, install dependencies, and compile the WASM core:
   ```bat
   git clone https://github.com/salessystem-inc/meetdx.git
   cd meetdx
   rustup target add wasm32-unknown-unknown
   npm install
   npm run build:wasm:release
   ```
2. Start the local PHP signaling server in a separate terminal:
   ```bat
   php -S 127.0.0.1:8080 -t server-php
   ```
3. Launch the Web dev server or Desktop app:
   ```bat
   npm run dev
   ```
   For the Desktop app, run the following in another terminal and enter `http://127.0.0.1:8080/api` as the API URL:
   ```bat
   npx tauri dev
   ```
4. Use `test_all.bat` to run all local test suites, `build_local.bat` for interactive Web/Windows builds, or `BUILD_MEETDX_RELEASE.bat` to produce the full release folder (Web FTP ZIP + NSIS/MSI + Portable ZIP + `SHA256SUMS.txt`).

### macOS / Linux (Local Development & Build)

1. Install prerequisites (Rust, `wasm32-unknown-unknown`, `wasm-pack`, Node.js 22+, PHP 8.2+). On Ubuntu 22.04, also install Tauri v2 system libraries:
   ```bash
   sudo apt-get update
   sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf xdg-utils
   ```
2. Install packages, compile the Rust WASM core, and run all tests:
   ```bash
   npm install
   npm run build:wasm:release
   npm run typecheck
   npm test
   cargo test -p meetdx-core --all-features
   cargo test --manifest-path src-tauri/Cargo.toml --lib
   php server-php/tests/run_tests.php
   ```
3. Build production Web assets and the Desktop bundle:
   ```bash
   npm run build
   npx tauri build
   ```

### Web FTP Deployment (Plesk / Shared Hosting)

1. Extract `MeetDX-Web-FTP-v0.10.11.zip` and upload all contents of `meetdx-web/` (including `.htaccess`, `data/.htaccess`, `index.html`, `assets/*.wasm`, `api/*.php`, `config.example.php`, and `nginx.meetdx.conf.example`) to your HTTPS server via FTP.
2. Optionally copy `config.example.php` to `config.php` and customize:
   - **SQLite storage:** With the default `'db_path' => 'auto'`, MeetDX isolates SQLite outside `DOCUMENT_ROOT` under `../meetdx-data/<instance_id>/meetdx.sqlite`. If your host forbids writing above `DOCUMENT_ROOT`, set `db_path` explicitly to a non-public directory.
   - **Nginx / Plesk Nginx proxy:** Because Nginx ignores `.htaccess`, apply the deny rules in `nginx.meetdx.conf.example`.
   - **STUN / TURN:** For corporate firewalls or symmetric NATs, configure coturn URLs and `shared_secret` under `turn` in `config.php`.
3. Open `https://your-domain/api/preflight.php` in a browser and confirm `"ready": true`.
4. Open `https://your-domain/` to create or join a room. Desktop clients connect by setting API URL to `https://your-domain/api`.

### GitHub Actions Release

On Windows, double-clicking `push_to_github.bat` runs allowlist & secret safety checks and pushes `main` immediately. Only after all 10 `ci.yml` jobs succeed on GitHub Actions does `release.yml` automatically create tag `v0.10.11`, build all OS & Web binaries, perform strict pre-publish draft asset auditing, generate unified `SHA256SUMS.txt`, and publish to [GitHub Releases](https://github.com/salessystem-inc/meetdx/releases) (`v0.x` as Pre-release). See the [Build & Release Guide](./docs/en/04_BUILD_AND_RELEASE_GUIDE.md) for details.

---

## Documentation

| Document | 日本語 | English |
| :--- | :--- | :--- |
| **Documentation Index** | [docs/README.md](./docs/README.md) | [docs/en/README.md](./docs/en/README.md) |
| **Text Quick Manual** | [README.txt](./README.txt) | [README.en.txt](./README.en.txt) |
| **Changelog** | [CHANGELOG.md](./CHANGELOG.md) | [CHANGELOG.en.md](./CHANGELOG.en.md) |
| **Contributing Guide** | [CONTRIBUTING.md](./CONTRIBUTING.md) | [CONTRIBUTING.en.md](./CONTRIBUTING.en.md) |
| **System Specification** | [01_SYSTEM_SPECIFICATION.md](./docs/01_SYSTEM_SPECIFICATION.md) | [01_SYSTEM_SPECIFICATION.md](./docs/en/01_SYSTEM_SPECIFICATION.md) |
| **Functional Specification** | [02_FUNCTIONAL_SPECIFICATION.md](./docs/02_FUNCTIONAL_SPECIFICATION.md) | [02_FUNCTIONAL_SPECIFICATION.md](./docs/en/02_FUNCTIONAL_SPECIFICATION.md) |
| **Design & Architecture** | [03_DESIGN_AND_ARCHITECTURE.md](./docs/03_DESIGN_AND_ARCHITECTURE.md) | [03_DESIGN_AND_ARCHITECTURE.md](./docs/en/03_DESIGN_AND_ARCHITECTURE.md) |
| **Build & Release Guide** | [04_BUILD_AND_RELEASE_GUIDE.md](./docs/04_BUILD_AND_RELEASE_GUIDE.md) | [04_BUILD_AND_RELEASE_GUIDE.md](./docs/en/04_BUILD_AND_RELEASE_GUIDE.md) |

---

## Author & License

- **Author:** Sales System Inc. ([salessystem-inc](https://github.com/salessystem-inc))
- **Copyright:** Copyright (c) 2026 Sales System Inc. / MeetDX Contributors
- **License:** [MIT License](./LICENSE)
