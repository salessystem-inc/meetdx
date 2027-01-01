<p align="right">
  <a href="../04_BUILD_AND_RELEASE_GUIDE.md">日本語</a> | <b>English</b>
</p>

# 04. Build, Release & Operations Guide

## 1. Automated Test Suite (606 Representative-OS Tests)

GitHub Actions (`.github/workflows/ci.yml`) runs 10 jobs on every commit:

| Test Suite | Command | Count (v0.10.15) |
| :--- | :--- | :--- |
| **Rust Core (`meetdx-core`)** | `cargo test -p meetdx-core --all-features` | 5 (3 OSes) |
| **Rust Tauri (`src-tauri`)** | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 36 (3 OSes) |
| **TypeScript / Vitest** | `npm run typecheck && npm test` | 454 |
| **PHP 8.2 / SQLite Integration** | `php server-php/tests/run_tests.php` | 77 |
| **Playwright WebRTC E2E** | `npm run test:e2e` | 19 |
| **Additional Verifications** | 4-manifest & docs consistency (`scripts/verify-release-metadata.mjs`), production WASM bundle check, Web FTP ZIP verification, live HTTP fail-closed SQLite check, Windows NSIS/MSI/Portable ZIP verification | — |

---

## 2. Automated Release Pipeline (`push_to_github.bat` + `release.yml`)

Whether running inside an existing Git clone or a freshly extracted full-source ZIP folder, `push_to_github.bat` automates the entire workflow from pushing source changes to publishing all multi-OS release packages on GitHub Releases.

### One-Time Prerequisites

1. Enable **Read and write permissions** under `Settings → Actions → General → Workflow permissions`.
2. Install Git and Node.js 22+ with working `git push` credentials (e.g., Git Credential Manager). GitHub CLI (`gh`) is optional (auto-discovered if installed; otherwise Git credentials and Node.js GitHub API are used automatically). Tokens are never stored inside batch scripts.

### `push_to_github.bat` Modes

```bat
rem Default (double-click to verify allowlist & push main -> CI 10/10 -> auto tag & publish)
push_to_github.bat

rem Optional flags
push_to_github.bat --push-only               & rem Push main only (skip release tag)
push_to_github.bat --wait                    & rem Stay open and poll CI + Release until done
push_to_github.bat --release --no-pause      & rem Unattended run without pause
```

Automated execution sequence:

1. Reads the version automatically from `package.json` (e.g. `0.10.15`) and verifies alignment across all 4 manifests (`package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `crates/meetdx-core/Cargo.toml`), bilingual `README`, bilingual `CHANGELOG`, and expected artifact names.
2. Safely attaches fresh extracted ZIP directories to `origin/main` history without `--force` and without losing commit history.
3. Scans working tree and staged files to block secrets, `server-php/config.php`, SQLite DBs, recordings, certificates, or tokens from being committed.
4. Displays a pre-execution summary and aborts if a published (non-draft) GitHub Release already exists for the target tag.
5. Commits (`Release MeetDX v0.10.15`), pushes to `main`, and waits for all 10 jobs of `ci.yml` on the exact pushed commit SHA to succeed.
6. In mode `[1]`, creates and pushes annotated tag `v0.10.15` (never deleting or moving an existing tag) and monitors `release.yml` through publication (closing the terminal does not interrupt GitHub Actions).

### `release.yml` Safety Guarantees & Artifacts

1. **Non-Bypassable CI Gate:** Even if a tag is pushed manually, `verify-and-prepare` verifies via the GitHub API that all 10 `ci.yml` jobs succeeded on the exact tagged commit SHA. Failed, cancelled, or missing CI runs block release publication.
2. **Draft-First All-or-Nothing Publishing:** Creates a draft release first and publishes (`draft: false`) ONLY after all 4 build jobs succeed:
   - **Windows:** `MeetDX_<ver>_x64-setup.exe` (NSIS), `MeetDX_<ver>_x64_en-US.msi` (MSI), `MeetDX-Windows-Portable-v<ver>.zip`
   - **macOS:** `MeetDX_<ver>_universal.dmg` (verified with `lipo -archs` for both `arm64` and `x86_64`)
   - **Linux:** `MeetDX_<ver>_amd64.deb`, `MeetDX_<ver>_amd64.AppImage`
   - **Web:** `MeetDX-Web-FTP-v<ver>.zip` (production WASM, PHP API, `.htaccess`, Nginx config example)
3. **Unified Checksums & Bilingual Notes:** Computes and self-verifies (`sha256sum -c`) a unified `SHA256SUMS.txt` across all 8 distribution files (7 binaries + verified `MeetDX_v<ver>_Source.zip`) (plus backward-compatible `SHA256SUMS-web-v<ver>.txt`) and extracts Japanese + English release notes directly from `CHANGELOG.md` and `CHANGELOG.en.md`.
4. **Pre-release vs. Stable Channel:** Defaults (`release_channel: auto`) to **Pre-release** for `v0.x` and hyphenated versions and **Stable** for `v1.0.0+` (overridable via `workflow_dispatch`).
5. **Optional Code Signing & Notarization:** Builds are unsigned by default; configuring the following GitHub Secrets enables automatic signing/notarization:
   - Windows: `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`, (optional) `WINDOWS_TIMESTAMP_URL`
   - macOS: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`

---

## 3. Local Windows Helper Scripts

| Script | Purpose |
| :--- | :--- |
| `push_to_github.bat` | Verify metadata → push `main` → verify all CI jobs → tag → publish GitHub Release |
| `pull_from_github.bat` | Pull latest source and download GitHub Release assets into `dist_releases\` |
| `test_all.bat` | Run Rust Core, Tauri, WASM, TypeScript, Vitest, and PHP tests sequentially |
| `build_local.bat` | Interactive builder for `[1]` Web FTP ZIP, `[2]` Windows Desktop, or `[3]` both (output: `dist_local\`) |
| `BUILD_MEETDX_RELEASE.bat` | Run tests and assemble Web FTP ZIP, NSIS/MSI, Portable ZIP, and `SHA256SUMS.txt` in `release_out\MeetDX_v<ver>\` |

---

## 4. Web Server Deployment (Plesk / Apache / Nginx)

1. Download `MeetDX-Web-FTP-v0.10.15.zip` from [GitHub Releases](https://github.com/salessystem-inc/meetdx/releases), extract it, and upload all contents of `meetdx-web/` to your HTTPS document root.
2. By default, SQLite is created outside `DOCUMENT_ROOT` under `../meetdx-data/<instance_id>/meetdx.sqlite`.
3. Only if your host forbids writing outside `DOCUMENT_ROOT`, explicitly opt in via `config.php` (public fallback is fail-closed by default):
   ```php
   <?php
   return [
       'db_path'               => __DIR__ . '/data/meetdx.sqlite',
       'allow_public_data_dir' => true,
       'trusted_base_url'      => 'https://your-domain.example.com/meetdx',
       // Set true ONLY after applying nginx.meetdx.conf.example on Nginx / Plesk proxy
       'nginx_protected'       => false,
   ];
   ```
4. Open `https://your-domain.example.com/api/preflight.php` and confirm `"ready": true` and `storage_protection.ok: true`.
5. For coturn TURN relay support, configure `turn` (`enabled => true`, `urls`, `shared_secret`) in `config.php`.
