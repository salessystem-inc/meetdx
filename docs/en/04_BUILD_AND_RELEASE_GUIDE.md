<p align="right">
  <a href="../04_BUILD_AND_RELEASE_GUIDE.md">日本語</a> | <b>English</b>
</p>

# 04. Build, Release & Operations Guide

## 1. Automated Test Suite (152 Representative-OS Tests)

GitHub Actions (`.github/workflows/ci.yml`) runs 10 jobs on every commit:

| Test Suite | Command | Count (v0.2.36) |
| :--- | :--- | :--- |
| **Rust Core (`meetdx-core`)** | `cargo test -p meetdx-core --all-features` | 5 (3 OSes) |
| **Rust Tauri (`src-tauri`)** | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 21 (3 OSes) |
| **TypeScript / Vitest** | `npm run typecheck && npm test` | 87 |
| **PHP 8.2 / SQLite Integration** | `php server-php/tests/run_tests.php` | 34 |
| **Playwright WebRTC E2E** | `npm run test:e2e` | 5 |
| **Additional Verifications** | Production WASM asset check, Web FTP ZIP verification, live HTTP fail-closed SQLite check, Windows NSIS/MSI/Portable ZIP verification | — |

---

## 2. Local Windows Helper Scripts

The repository includes Windows batch scripts for local testing and packaging:

| Script | Purpose |
| :--- | :--- |
| `test_all.bat` | Runs Rust Core, Tauri, WASM, TypeScript, Vitest, and PHP tests sequentially |
| `build_local.bat` | Interactive builder for `[1]` Web FTP ZIP, `[2]` Windows Desktop (NSIS/MSI + Portable ZIP), or `[3]` both (output: `dist_local\`) |
| `BUILD_MEETDX_RELEASE.bat` | Runs `test_all.bat`, compiles WASM + Web UI + Tauri installers, packages Web FTP ZIP and Portable ZIP, and writes `SHA256SUMS.txt` into `release_out\MeetDX_v<version>\` |

---

## 3. Web Server Deployment (Plesk / Apache / Nginx)

1. Extract `MeetDX-Web-FTP-v0.2.36.zip` and upload all files inside `meetdx-web/` to your HTTPS document root.
2. By default, SQLite is created outside `DOCUMENT_ROOT` under `../meetdx-data/<instance_id>/meetdx.sqlite`.
3. Only if your hosting environment forbids writing outside `DOCUMENT_ROOT`, explicitly opt in via `config.php` (public fallback is fail-closed by default):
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

---

## 4. Maintainer GitHub Release Operations

1. Enable **Read and write permissions** under `Settings → Actions → General → Workflow permissions`.
2. Ensure the version matches across all four manifests: `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, and `crates/meetdx-core/Cargo.toml`.
3. On Windows, `push_to_github.bat` assists with committing, pushing, and optionally tagging `v<version>`.
4. Pushing a `v*` tag runs `.github/workflows/release.yml`, uploading draft release artifacts for:
   - Windows: NSIS (`.exe`), MSI (`.msi`), and Portable ZIP (`MeetDX-Windows-Portable-v<ver>.zip`)
   - macOS: Universal Binary (`--target universal-apple-darwin`)
   - Linux: AppImage / `.deb`
   - Web: `MeetDX-Web-FTP-v<ver>.zip` and `SHA256SUMS-web-v<ver>.txt`
5. `pull_from_github.bat` pulls the latest source and downloads release artifacts into `dist_releases\`.
