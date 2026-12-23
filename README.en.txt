MeetDX v0.2.38 Quick Manual
====================================================================

Online meetings, lighter and freer.
A self-hosted open-source online meeting system supporting both
browser-based Web access and Windows / macOS / Linux desktop apps.

1. Web Edition Deployment (FTP Upload Only)
   - Extract MeetDX-Web-FTP-v0.2.38.zip and upload all files inside meetdx-web/
     (including .htaccess, data/.htaccess, assets/*.wasm, api/*.php) to an
     HTTPS server running PHP 8.2+ with PDO SQLite enabled.
   - Open https://your-domain/api/preflight.php and verify "ready": true.
   - Open https://your-domain/ to create or join a meeting room.
   - By default, SQLite is isolated outside DOCUMENT_ROOT under
     ../meetdx-data/<instance_id>/meetdx.sqlite.

2. Windows Desktop Edition
   - Install via MeetDX_0.2.38_x64-setup.exe / .msi, or extract
     MeetDX-Windows-Portable-v0.2.38.zip and run meetdx.exe directly.
   - Enter https://your-domain/api as the API URL to join rooms with Web users.
   - Because current builds are unsigned, Windows SmartScreen may show a warning
     on first launch (click "More info" -> "Run anyway" if trusted).

3. Local Build & Test Scripts (Windows Developers)
   - test_all.bat             : Run Rust, WASM, TypeScript, and PHP tests
   - build_local.bat          : Interactive Web FTP ZIP / Windows Desktop build
   - BUILD_MEETDX_RELEASE.bat : Build all packages + SHA256SUMS.txt

4. Further Documentation
   - Overview      : README.en.md / README.md
   - Docs & Specs  : docs/en/README.md / docs/README.md
   - Contributing  : CONTRIBUTING.en.md / CONTRIBUTING.md
   - Changelog     : CHANGELOG.en.md / CHANGELOG.md
   - License       : LICENSE (MIT License)
