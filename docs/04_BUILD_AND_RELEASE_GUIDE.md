<p align="right">
  <b>日本語</b> | <a href="./en/04_BUILD_AND_RELEASE_GUIDE.md">English</a>
</p>

# 04. ビルド・配布・運用ガイド

## 1. 自動テストスイート（代表 OS 計 600 件）

MeetDX は GitHub Actions（`.github/workflows/ci.yml`）の 10 ジョブで以下を毎コミット自動検証します。

| テストスイート | コマンド | 件数（v0.10.11） |
| :--- | :--- | :--- |
| **Rust Core (`meetdx-core`)** | `cargo test -p meetdx-core --all-features` | 5 件（3 OS 実行） |
| **Rust Tauri (`src-tauri`)** | `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 36 件（3 OS 実行） |
| **TypeScript / Vitest** | `npm run typecheck && npm test` | 448 件 |
| **PHP 8.2 / SQLite 結合テスト** | `php server-php/tests/run_tests.php` | 77 件 |
| **Playwright WebRTC E2E** | `npm run test:e2e` | 19 件 |
| **追加検証** | 4 マニフェスト＆ドキュメント整合チェック（`scripts/verify-release-metadata.mjs`）、WASM バンドル確認、Web FTP ZIP 検証、SQLite 実 HTTP 保護確認、Windows NSIS/MSI/Portable ZIP 検証 | — |

---

## 2. 自動リリース体制（`push_to_github.bat` ＋ `release.yml`）

完全ソース ZIP を解凍した新しいディレクトリでも、既存のクローン済みディレクトリでも、`push_to_github.bat` を実行するだけで GitHub へのソース反映から全 OS 配布物の自動公開まで一貫実行できます。

### 事前準備（初回のみ）

1. GitHub リポジトリ `Settings → Actions → General → Workflow permissions` で **Read and write permissions** を有効にします。
2. ローカル環境に Git と Node.js 22+ を導入し、`git push` が通る認証状態（Git Credential Manager 等）にしておきます。GitHub CLI (`gh`) は任意です（導入済み・認証済みなら自動検出し、未導入環境でも Git 認証情報および Node.js の GitHub API で動作します）。認証トークンを BAT ファイルへ直接記載することはありません。

### `push_to_github.bat` の操作モード

```bat
rem 対話モード（Enter のみで [1] 自動リリースを選択）
push_to_github.bat

rem 非対話モード
push_to_github.bat --release     --no-pause   & rem [1] ソース更新・CI 確認・リリース公開
push_to_github.bat --push-only   --no-pause   & rem [2] ソース更新・CI 確認のみ
```

実行フロー（自動処理）:

1. `package.json` からバージョン（例: `0.10.11`）を自動取得し、4 マニフェスト（`package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml`・`crates/meetdx-core/Cargo.toml`）・日英 `README`・日英 `CHANGELOG`・配布ファイル名の整合性を検証。
2. 新規解凍ディレクトリ（`.git` なし）でも `origin/main` の履歴へ安全に接続（`--force` 不使用・履歴保持）。
3. 秘密情報・`server-php/config.php`・SQLite DB・録画ファイル・証明書・トークンがコミット対象に含まれていないことを検証。
4. 実行前サマリー（対象リポジトリ・ブランチ・バージョン・コミットメッセージ・変更ファイル）を表示し、既存公開済みリリースの上書きを防止。
5. `Release MeetDX v0.10.11` でコミット・`main` へプッシュし、プッシュしたコミット SHA の `ci.yml` 全 10 ジョブの成功を確認。
6. モード `[1]` の場合、注釈付きタグ（`v0.10.11`）を作成・プッシュ（既存タグの削除・再作成は禁止）し、`release.yml` の進行状況と最終的な Releases URL を表示（途中で BAT を閉じても GitHub Actions 側は継続実行されます）。

### `release.yml` の安全設計と配布物

1. **CI ゲート再確認（迂回不可）:** 手動でタグを発行した場合でも、`verify-and-prepare` ジョブが対象コミット SHA の `ci.yml` 全 10 ジョブ成功を API で再検証します。CI 未完了・失敗・キャンセル時は公開を拒否します。
2. **ドラフト先行作成と全 OS 成功条件:** `draft: true` でリリースを先行作成し、以下 4 ビルドが**すべて成功した場合のみ** `publish-release` がドラフト解除・公開を実行します。1 つでも失敗した場合はドラフトのまま留まり、修正後に安全に再実行できます。
   - **Windows:** `MeetDX_<ver>_x64-setup.exe`（NSIS）、`MeetDX_<ver>_x64_en-US.msi`（MSI）、`MeetDX-Windows-Portable-v<ver>.zip`
   - **macOS:** `MeetDX_<ver>_universal.dmg`（`lipo -archs` で `arm64` + `x86_64` 両搭載を検証）
   - **Linux:** `MeetDX_<ver>_amd64.deb`、`MeetDX_<ver>_amd64.AppImage`
   - **Web:** `MeetDX-Web-FTP-v<ver>.zip`（本番 WASM・PHP API・`.htaccess`・Nginx 設定例同梱）
3. **共通チェックサムと日英リリースノート:** 全 8 配布ファイル（7 バイナリ＋`MeetDX_v<ver>_Source.zip`）を対象とした `SHA256SUMS.txt`（および後方互換の `SHA256SUMS-web-v<ver>.txt`）を生成・自己検証（`sha256sum -c`）して添付し、`CHANGELOG.md` / `CHANGELOG.en.md` から日英リリースノートを自動生成します。
4. **Pre-release / 正式版自動判定:** 既定（`release_channel: auto`）では `v0.x` 系およびハイフン付きバージョンを **Pre-release**、`v1.0.0` 以降を安定版として公開します（`workflow_dispatch` から `prerelease` / `stable` を明示指定可能）。
5. **コード署名・公証（オプション）:** 現時点の既定ビルドは未署名ですが、将来的に以下の GitHub Secrets を設定すると自動的に署名・公証が有効化されます。
   - Windows: `WINDOWS_CERT_PFX_BASE64`, `WINDOWS_CERT_PASSWORD`, （任意）`WINDOWS_TIMESTAMP_URL`
   - macOS: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`

---

## 3. ローカルビルド支援スクリプト（Windows）

| スクリプト | 用途 |
| :--- | :--- |
| `push_to_github.bat` | マニフェスト検証 → `main` プッシュ → CI 全ジョブ確認 → タグ発行 → 自動リリース公開 |
| `pull_from_github.bat` | 最新ソースの `git pull` および GitHub Releases 配布物の `dist_releases\` 取得 |
| `test_all.bat` | Rust Core / Tauri / WASM / TypeScript / Vitest / PHP の全ローカルテストを一括実行 |
| `build_local.bat` | `[1]` Web FTP ZIP / `[2]` Windows Desktop / `[3]` 両方を対話式にビルド（出力先: `dist_local\`） |
| `BUILD_MEETDX_RELEASE.bat` | 全テスト＋Web FTP ZIP＋NSIS/MSI＋ポータブル ZIP＋`SHA256SUMS.txt` を `release_out\MeetDX_v<ver>\` へ一括生成 |

---

## 4. Web サーバー（Plesk / Apache / Nginx）への運用設置

1. [GitHub Releases](https://github.com/salessystem-inc/meetdx/releases) から `MeetDX-Web-FTP-v0.10.11.zip` をダウンロードして解凍し、`meetdx-web/` の中身を公開ディレクトリへアップロードします。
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
