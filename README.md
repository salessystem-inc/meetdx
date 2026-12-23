<p align="right">
  <b>日本語</b> | <a href="./README.en.md">English</a>
</p>

# MeetDX

[![CI](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml/badge.svg)](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Rust](https://img.shields.io/badge/Rust-WASM-orange.svg)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB.svg)](https://v2.tauri.app/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Web-lightgrey.svg)](#ダウンロードインストール)
[![Protocol](https://img.shields.io/badge/Protocol-WebRTC-brightgreen.svg)](https://webrtc.org/)

**オンライン会議を、もっと軽く、もっと自由に。**

ブラウザから URL だけで参加できる Web アプリと、Tauri v2 + Rust で動作するデスクトップアプリの両方に対応した、セルフホスト型のオープンソースオンライン会議システムです。PHP 8.2 以上と SQLite（WAL モード）による常駐プロセス不要の基本構成で、HTTPS 対応サーバーへ FTP アップロードするだけで導入できます。

- **Version:** `v0.2.38`
- **Author:** [salessystem-inc](https://github.com/salessystem-inc)
- **Repository:** https://github.com/salessystem-inc/meetdx
- **License:** [MIT License](./LICENSE)

> [!NOTE]
> **コード署名・配布ステータスについて**
> 現時点の MeetDX デスクトップ版ビルド（CI 検証成果物・ローカルビルド成果物）は**未署名（Unsigned）**です。Windows の SmartScreen や macOS の Gatekeeper による警告が表示される場合があります。また、GitHub Actions の `ci.yml` で全 10 ジョブの自動ビルド・検証を実施しており、正式バイナリの公開は `v*` タグ発行時の `release.yml` ワークフローで行われます。

---

## 主な機能

| 機能 | 概要 |
| :--- | :--- |
| **PHP・SQLite による簡単セルフホスト** | 常駐サーバープロセス不要。静的ファイル（HTML/JS/CSS + Rust WASM）と `api/*.php` を HTTPS 対応サーバーへ FTP アップロードするだけで稼働します。 |
| **WebRTC P2P 映像・音声通信** | 接続確立時は PHP シグナリング（400ms ポーリング）を使用し、接続後は P2P 映像・音声および DataChannel へオフロード。安定時はハートビート（5 秒間隔）へ移行します。 |
| **マルチプラットフォーム対応** | Web ブラウザ（Chrome / Edge 等）に加え、Tauri v2 + Rust による Windows / macOS / Linux デスクトップ版に対応。Windows では `portable.flag` 同梱のポータブル動作も可能です。 |
| **URL 招待・ブラウザ参加** | デスクトップ版・Web 版のどちらからでも `?room=<room_id>` 形式の招待 URL をコピーでき、参加者はブラウザからそのまま入室できます。 |
| **画面共有** | 標準のブラウザ／WebView `getDisplayMedia` による画面共有（対応環境でのシステム音声共有含む）に対応。会議世代管理と専用コントローラーで退室時・接続失敗時のトラック解放を制御します。実験的な OS ネイティブキャプチャ（Windows WGC/WASAPI、macOS ScreenCaptureKit、Linux PipeWire/XDG Portal）は Cargo feature によるオプトイン構成です。 |
| **カメラ・マイク管理とミュート保証** | カメラ＋マイク・マイクのみ・カメラのみ・聴講のみの 4 パターンに対応。通話中の無切断デバイス切替、USB 切断時の自動復旧、接続処理中も含めた即時ミュート・退室時トラック停止を実装しています。 |
| **チャット・挙手・リアクション** | WebRTC DataChannel 経由でテキストチャット、挙手、絵文字リアクションをサーバー非経由でリアルタイム共有します。 |
| **大容量 P2P ファイル共有（最大 512 MiB）** | 専用 `transfer` DataChannel 上で 32 KiB チャンク送信・ストリーミング SHA-256 検証・受信側許可制・`transfer_credit` フロー制御・`transfer_progress` 進捗通知に対応。ネイティブ版は `.part` 経由でディスクへ直接原子的保存します。 |
| **高耐久ローカル録画** | 現在アクティブなローカル映像（画面共有中はその画面、それ以外はローカルカメラ・マイク）を録画します（※会議全体のサーバー合成録画ではありません）。ネイティブ版は `.part` 逐次追記・OS 排他ロック・結果の永続化（`.recording_outcomes.json`）・起動時自動復旧に対応。Web 版は合算 512 MiB 上限管理と再ダウンロード・明示解放に対応します。 |
| **ホスト管理・入室セキュリティ** | ルーム作成時のホスト認証、パスコード設定、入室ロック／解除、参加者キック（`PEER_NOT_FOUND` による即時切断・全トラック停止）を備えています。 |
| **自動再接続・TURN（coturn）対応** | 回線瞬断時はルーム退室せず世代番号（`generation + 1`）で `RTCPeerConnection` を再構築。`config.php` で STUN および coturn REST 準拠の短命 HMAC-SHA1 TURN 認証（UDP → TCP → TLS 順）を構成できます。 |
| **SQLite 非公開保存・データ保護** | 既定で `DOCUMENT_ROOT` 外のインスタンス別ディレクトリへ SQLite を自動隔離し、公開ディレクトリへのフォールバックは fail-closed（既定拒否）。移行時の排他ロック・整合性検査・バックアップ保護・所有者照合（`DB_MISMATCH` / `DB_MISSING`）を実装しています。 |
| **日英 UI 切替（JA / EN）** | ロビー画面右上のボタンで日本語・English を即座に切り替え可能。設定は自動保存されます。 |
| **3 OS 自動テスト・配布パイプライン** | GitHub Actions 上で Rust Core（3 OS）、Tauri 単体テスト（3 OS）、PHP 8.2 / SQLite 結合テスト、WASM・TypeScript・Web FTP ZIP 検証、Playwright WebRTC E2E、Windows NSIS/MSI/Portable ビルドの計 10 ジョブ（代表 OS 計 159 テスト）を自動検証します。 |

---

## ダウンロード・インストール

`release.yml`（タグ発行時）で生成される配布物は [GitHub Releases](https://github.com/salessystem-inc/meetdx/releases) に公開されます（ローカル環境では `BUILD_MEETDX_RELEASE.bat` で一括生成可能）。CI では毎コミット時に Windows インストーラ（NSIS / MSI）・ポータブル ZIP・Web FTP ZIP の生成と内容検証を行っています。

| OS | 配布ファイル | 特徴・動作要件 |
| :--- | :--- | :--- |
| **Windows（インストーラ）** | `MeetDX_0.2.38_x64-setup.exe`<br>`MeetDX_0.2.38_x64_en-US.msi` | Windows 10 / 11 (x64) + WebView2 ランタイム。NSIS はユーザー領域インストール（日本語・英語対応）、MSI は標準 Windows インストーラ形式。 |
| **Windows（ポータブル版）** | `MeetDX-Windows-Portable-v0.2.38.zip` | 解凍して `meetdx.exe` をそのまま起動。同梱の `portable.flag` により設定・録画・ダウンロードデータを同階層へ保存。 |
| **macOS** | `MeetDX_0.2.38_universal.dmg`（タグリリース時） | Apple Silicon / Intel 両対応（Universal Binary、`--target universal-apple-darwin`）。`release.yml` によるタグ発行時に生成。 |
| **Linux** | `MeetDX_0.2.38_amd64.AppImage` / `.deb`（タグリリース時） | Ubuntu 22.04 以降（WebKitGTK 4.1 ベース）。`release.yml` によるタグ発行時に生成。 |
| **Web 版（セルフホスト）** | `MeetDX-Web-FTP-v0.2.38.zip` | PHP 8.2 以上（`pdo_sqlite`, `sqlite3`, `mbstring`）+ HTTPS 対応 Web サーバー（Apache / Nginx / Plesk）。解凍した `meetdx-web/` の中身を FTP アップロードして導入。 |

チェックサムは `release.yml` の Web FTP ビルドで `SHA256SUMS-web-v0.2.38.txt`、ローカルの `BUILD_MEETDX_RELEASE.bat` では全配布物対象の `SHA256SUMS.txt` が生成されます。

---

## クイックスタート

### Windows（ソースからローカル実行・ビルド）

必要環境: Rust (stable) / Visual Studio C++ Build Tools（デスクトップ C++ 開発ワークロード）/ WebView2 ランタイム / Node.js 22+ / `wasm-pack` / （ローカル PHP シグナリング・結合テストを行う場合は PHP 8.2+）

1. リポジトリを取得し、Rust WASM ターゲット追加・依存パッケージ導入・WASM ビルドを実行します。
   ```bat
   git clone https://github.com/salessystem-inc/meetdx.git
   cd meetdx
   rustup target add wasm32-unknown-unknown
   npm install
   npm run build:wasm:release
   ```
2. 別ターミナルでローカル PHP シグナリングサーバーを起動します。
   ```bat
   php -S 127.0.0.1:8080 -t server-php
   ```
3. 開発サーバーまたはデスクトップアプリを起動します。
   ```bat
   npm run dev
   ```
   デスクトップ版を起動する場合は別ターミナルで以下を実行し、API URL に `http://127.0.0.1:8080/api` を入力します。
   ```bat
   npx tauri dev
   ```
4. 全自動テストを実行する場合は `test_all.bat`、対話式ローカルビルドは `build_local.bat`、全配布物（Web FTP ZIP + NSIS/MSI + ポータブル ZIP + `SHA256SUMS.txt`）の一括生成は `BUILD_MEETDX_RELEASE.bat` を使用します。

### macOS / Linux（ソースからローカル実行・ビルド）

1. 必要ツール（Rust, `wasm32-unknown-unknown`, `wasm-pack`, Node.js 22+, PHP 8.2+）を準備します。Linux (Ubuntu 22.04) では Tauri v2 依存ライブラリも導入します。
   ```bash
   sudo apt-get update
   sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf xdg-utils
   ```
2. 依存導入・WASM ビルド・テストを実行します。
   ```bash
   npm install
   npm run build:wasm:release
   npm run typecheck
   npm test
   cargo test -p meetdx-core --all-features
   cargo test --manifest-path src-tauri/Cargo.toml --lib
   php server-php/tests/run_tests.php
   ```
3. 開発起動または本番ビルドを実行します。
   ```bash
   npm run build
   npx tauri build
   ```

### Web 版の FTP 設置（Plesk / レンタルサーバー）

1. `MeetDX-Web-FTP-v0.2.38.zip` を解凍し、`meetdx-web/` 内のすべてのファイル（`.htaccess`・`data/.htaccess`・`index.html`・`assets/*.wasm`・`api/*.php`・`config.example.php`・`nginx.meetdx.conf.example`）を HTTPS 対応サーバーへ FTP アップロードします。
2. 必要に応じて `config.example.php` を `config.php` にコピーして設定します。
   - **SQLite 保存先:** 既定（`'db_path' => 'auto'`）では `DOCUMENT_ROOT` の 1 階層上の `meetdx-data/<instance_id>/meetdx.sqlite` へ自動隔離されます。共有レンタルサーバー等で親ディレクトリへ書き込めない場合は、非公開ディレクトリの絶対パスを `db_path` に明示指定してください。
   - **Nginx / Plesk Nginx プロキシ:** `.htaccess` が効かない構成では `nginx.meetdx.conf.example` の拒否ルールを適用してください。
   - **STUN / TURN:** 企業ファイアウォールや対称 NAT 環境で利用する場合は、`config.php` の `turn` セクションへ coturn の URL と `shared_secret` を設定します。
3. ブラウザで `https://あなたのドメイン/api/preflight.php` を開き、`"ready": true` であることを確認します。
4. `https://あなたのドメイン/` を開いてルームを作成・参加します。デスクトップ版からは API URL に `https://あなたのドメイン/api` を入力して接続できます。

### GitHub Actions リリース

`v0.2.38` などのバージョンタグをプッシュすると、`.github/workflows/release.yml` が `package.json`・`src-tauri/tauri.conf.json`・`src-tauri/Cargo.toml` のバージョン一致を検証したうえで、Windows / macOS / Linux デスクトップ配布物と Web FTP ZIP をドラフトリリースへ自動生成します。詳しい運用手順や管理者向けスクリプト（`push_to_github.bat` / `pull_from_github.bat`）は [ビルド・配布・運用ガイド](./docs/04_BUILD_AND_RELEASE_GUIDE.md) を参照してください。

---

## ドキュメント

| ドキュメント | 日本語 | English |
| :--- | :--- | :--- |
| **ドキュメント目次** | [docs/README.md](./docs/README.md) | [docs/en/README.md](./docs/en/README.md) |
| **テキスト版クイックマニュアル** | [README.txt](./README.txt) | [README.en.txt](./README.en.txt) |
| **変更履歴** | [CHANGELOG.md](./CHANGELOG.md) | [CHANGELOG.en.md](./CHANGELOG.en.md) |
| **コントリビューションガイド** | [CONTRIBUTING.md](./CONTRIBUTING.md) | [CONTRIBUTING.en.md](./CONTRIBUTING.en.md) |
| **全体仕様書** | [01_SYSTEM_SPECIFICATION.md](./docs/01_SYSTEM_SPECIFICATION.md) | [01_SYSTEM_SPECIFICATION.md](./docs/en/01_SYSTEM_SPECIFICATION.md) |
| **機能詳細仕様書** | [02_FUNCTIONAL_SPECIFICATION.md](./docs/02_FUNCTIONAL_SPECIFICATION.md) | [02_FUNCTIONAL_SPECIFICATION.md](./docs/en/02_FUNCTIONAL_SPECIFICATION.md) |
| **内部設計・アーキテクチャ仕様書** | [03_DESIGN_AND_ARCHITECTURE.md](./docs/03_DESIGN_AND_ARCHITECTURE.md) | [03_DESIGN_AND_ARCHITECTURE.md](./docs/en/03_DESIGN_AND_ARCHITECTURE.md) |
| **ビルド・配布・運用ガイド** | [04_BUILD_AND_RELEASE_GUIDE.md](./docs/04_BUILD_AND_RELEASE_GUIDE.md) | [04_BUILD_AND_RELEASE_GUIDE.md](./docs/en/04_BUILD_AND_RELEASE_GUIDE.md) |

---

## Author & License

- **Author:** Sales System Inc. ([salessystem-inc](https://github.com/salessystem-inc))
- **Copyright:** Copyright (c) 2026 Sales System Inc. / MeetDX Contributors
- **License:** [MIT License](./LICENSE)
