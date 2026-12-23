<p align="right">
  <a href="./CONTRIBUTING.md">日本語</a> | <b>English</b>
</p>

# Contributing to MeetDX

Thank you for your interest in contributing to MeetDX. Bug reports, quality improvements, documentation updates, test additions, and translations are all welcome.

---

## Development Environment

MeetDX is built with the following toolchain:

| Component | Technology & Requirements |
| :--- | :--- |
| **Core Logic (Shared WASM / Native)** | Rust (stable), `wasm32-unknown-unknown`, `wasm-pack` |
| **Desktop App** | Tauri v2 (`src-tauri/`) |
| **Frontend UI & WebRTC** | TypeScript 5.7, React 19, Vite 6, Vitest 3, Playwright |
| **Signaling Backend** | PHP 8.2+ (`pdo_sqlite`, `sqlite3`, `mbstring`), SQLite WAL |
| **Linux Desktop Build Libraries** | `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `xdg-utils` |

---

## Local Build & Test Steps

1. Fork and clone the repository, then install Node dependencies:
   ```bash
   git clone https://github.com/<your-account>/meetdx.git
   cd meetdx
   npm install
   ```
2. Build the Rust WASM core and run typechecks and automated tests:
   ```bash
   # Rust Core (meetdx-core)
   cargo clippy -p meetdx-core --all-targets -- -D warnings
   cargo test -p meetdx-core --all-features

   # Rust Desktop (src-tauri)
   cargo test --manifest-path src-tauri/Cargo.toml --lib

   # Manifest & docs consistency + WASM + TypeScript + Vitest
   node scripts/verify-release-metadata.mjs
   npm run build:wasm:release
   npm run typecheck
   npm test

   # PHP syntax check + SQLite integration tests
   find server-php -name '*.php' -print0 | xargs -0 -n1 php -l
   php server-php/tests/run_tests.php
   ```
3. To run Playwright WebRTC E2E tests (with Playwright Chromium installed):
   ```bash
   npm run build
   PHP_CLI_SERVER_WORKERS=4 php -S 127.0.0.1:8080 -t server-php &
   npm run preview &
   npm run test:e2e
   ```
   On Windows, `test_all.bat` runs Rust, WASM, TypeScript, and PHP tests in a single command.

---

## Contributing New Languages & Translations

MeetDX supports FTPDX-compatible **external JSON language packs** alongside built-in Japanese (`ja`) and English (`en`) dictionaries in `src/i18n/messages.ts`.

To create, test, or contribute a new language:

1. Open the top-right language dropdown in MeetDX and click **"Export Language Template (JSON)..."** (Desktop writes `<data_dir>/languages/template.json`; Web downloads `meetdx-language-template.json`).
2. Set `code` (e.g. `"ko"`, `"zh-cn"`, `"fr"`) and `name` (e.g. `"한국어"`), then translate the entries under `strings`.
3. Import via **"Add Language File (JSON)..."**, or place `<code>.json` into the folder opened by **"Open Languages Folder"** and click **"Reload Language List"** to preview immediately.
4. Submit improvements to built-in `ja`/`en` translations or new language files via Pull Request after verifying `npm run typecheck`, `npm test`, and `cargo test`.

---

## Pull Request Workflow

1. Create a feature or fix branch from `main` (for example, `fix/recording-recovery`).
2. Add or update unit, integration, or E2E tests covering your change.
3. Verify all local checks (`typecheck`, `npm test`, `cargo test`, and `php server-php/tests/run_tests.php`) succeed.
4. If your change affects documented behavior, update both Japanese and English documentation together.
5. Open a Pull Request clearly describing the motivation, scope, and test verification. All 10 GitHub Actions CI jobs (`ci.yml`) must pass before merge.

---

## Security & Credentials Policy

**Never commit** any of the following sensitive data or live artifacts to the repository:

- `server-php/config.php` (production server configuration, CORS origins, `trusted_base_url`)
- coturn / TURN `shared_secret` or relay credentials
- Session bearer tokens, host secrets, or room passcodes
- Production SQLite databases (`.sqlite`, `-wal`, `-shm`), backup snapshots, or `.migration.state.json`
- Personal recordings (`.webm`, `.mp4`, `.part`, `.meta.json`, `.recording_outcomes.json`) or transferred user files
- Code signing certificates, private keys, API keys, or GitHub tokens

If you discover a security vulnerability, please contact the repository maintainers privately before disclosing details in a public issue.
