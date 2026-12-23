<p align="right">
  <b>日本語</b> | <a href="./en/04_BUILD_AND_RELEASE_GUIDE.md">English</a>
</p>

# 04. ビルド・配布・運用ガイド

## 1. 自動テストスイート（代表 OS 計 152 件）

MeetDX は GitHub Actions（`.github/workflows/ci.yml`）の 10 ジョブで以下を毎コミット自動検証します。

| テストスイート | コマンド | 件数（v0.2.36） |
| :--- | :--- | :--- |
| **Rust Core (`meetdx-core`)** | `cargo test -p meetdx-core --all-features` | 5 件（3 OS 実行） |
| **Rust Tauri (`src-tauri`)** | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 21 件（3 OS 実行） |
| **TypeScript / Vitest** | `npm run typecheck && npm test` | 87 件 |
| **PHP 8.2 / SQLite 結合テスト** | `php server-php/tests/run_tests.php` | 34 件 |
| **Playwright WebRTC E2E** | `npm run test:e2e` | 5 件 |
| **追加検証** | WASM バンドル確認、Web FTP ZIP 検証、SQLite 実 HTTP 保護確認、Windows NSIS/MSI/Portable ZIP 検証 | — |

---

## 2. ローカルビルド手順（Windows スクリプト）

リポジトリ直下に Windows 向け支援スクリプトを同梱しています。

| スクリプト | 用途 |
| :--- | :--- |
| `test_all.bat` | Rust Core / Tauri / WASM / TypeScript / Vitest / PHP の全ローカルテストを一括実行 |
| `build_local.bat` | `[1]` Web FTP ZIP のみ / `[2]` Windows Desktop（NSIS/MSI + ポータブル ZIP） / `[3]` 両方を対話式にビルド（出力先: `dist_local\`） |
| `BUILD_MEETDX_RELEASE.bat` | `test_all.bat` → WASM & Web ビルド → Tauri ビルド → 全配布物と `SHA256SUMS.txt` を `release_out\MeetDX_v<version>\` へ一括生成 |

---

## 3. Web サーバー（Plesk / Apache / Nginx）への運用設置

1. `MeetDX-Web-FTP-v0.2.36.zip` を解凍し、`meetdx-web/` の中身を公開ディレクトリへアップロードします。
2. 既定では `DOCUMENT_ROOT` の 1 階層上に `meetdx-data/<instance_id>/meetdx.sqlite` が自動作成されます。
3. 公開ディレクトリ外への書き込みが制限された共有サーバーでやむを得ず `data/` を使用する場合のみ、`config.php` で以下を明示設定します（既定では fail-closed 拒否されます）。
   ```php
   <?php
   return [
       'db_path'               => __DIR__ . '/data/meetdx.sqlite',
       'allow_public_data_dir' => true,
       'trusted_base_url'      => 'https://your-domain.example.com/meetdx',
       // Nginx / Plesk Nginx プロキシ使用時は nginx.meetdx.conf.example を適用した上で true
       'nginx_protected'       => false,
   ];
   ```
4. `https://your-domain.example.com/api/preflight.php` を開き、`"ready": true` と `storage_protection.ok: true` を確認します。
5. TURN サーバー（coturn）を併用する場合は、`config.php` の `turn` 配列へ `enabled => true`・`urls`・`shared_secret` を設定します。

---

## 4. リポジトリ管理者向け GitHub 運用・リリース手順

1. リポジトリの `Settings → Actions → General → Workflow permissions` で **Read and write permissions** を有効にします。
2. `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml`・`crates/meetdx-core/Cargo.toml` の 4 マニフェストのバージョンを一致させます。
3. Windows 環境では `push_to_github.bat` を使用してコミット・プッシュおよび任意での `v<version>` タグ発行を行えます。
4. `v*` タグをプッシュすると `.github/workflows/release.yml` が起動し、以下をドラフトリリースへ自動アップロードします。
   - Windows: NSIS インストーラ（`.exe`）、MSI インストーラ（`.msi`）、ポータブル ZIP（`MeetDX-Windows-Portable-v<ver>.zip`）
   - macOS: Universal Binary 配布物（`--target universal-apple-darwin`）
   - Linux: AppImage / `.deb`
   - Web: `MeetDX-Web-FTP-v<ver>.zip` および `SHA256SUMS-web-v<ver>.txt`
5. `pull_from_github.bat` を実行すると、最新ソースの `git pull` とリリース成果物の `dist_releases\` への取得を行えます。
