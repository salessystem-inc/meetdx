<p align="right">
  <b>日本語</b> | <a href="./README.en.md">English</a>
</p>

# MeetDX

[![CI](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml/badge.svg)](https://github.com/salessystem-inc/meetdx/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/salessystem-inc/meetdx?include_prereleases&label=Release)](https://github.com/salessystem-inc/meetdx/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Rust](https://img.shields.io/badge/Rust-WASM-orange.svg)](https://www.rust-lang.org/)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB.svg)](https://v2.tauri.app/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux%20%7C%20Web-lightgrey.svg)](#ダウンロードインストール)
[![Protocol](https://img.shields.io/badge/Protocol-WebRTC-brightgreen.svg)](https://webrtc.org/)

**オンライン会議を、もっと軽く、もっと自由に。**

ブラウザから URL だけで参加できる Web アプリと、Tauri v2 + Rust で動作するデスクトップアプリの両方に対応した、セルフホスト型のオープンソースオンライン会議システムです。PHP 8.2 以上と SQLite（WAL モード）による常駐プロセス不要の基本構成で、HTTPS 対応サーバーへ FTP アップロードするだけで導入できます。

- **Version:** `v0.10.13`
- **Author:** [salessystem-inc](https://github.com/salessystem-inc)
- **Repository:** https://github.com/salessystem-inc/meetdx
- **License:** [MIT License](./LICENSE)

> [!NOTE]
> **コード署名・リリースチャネルについて**
> 現時点の MeetDX デスクトップ版ビルド（Windows / macOS / Linux）は**未署名（Unsigned）**です（証明書・GitHub Secrets を設定した場合に自動署名・公証を有効化できるフックを備えています）。初回起動時に Windows SmartScreen や macOS Gatekeeper の警告が表示される場合があります。また、`v0.x` 系は検証・テスト段階のため GitHub Releases では **Pre-release** として公開され、`v1.0.0` 以降が安定版リリースとなります。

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
| **背景ぼかし・バーチャル背景・クロマキー（完全端末内処理）** | 外部 AI API・CDN を使わず端末内のみで動作する背景ぼかし（3 プリセット＋強度調整）・バーチャル背景（標準 12 種 WebP 同梱＋独自画像 50 件登録）・AI 非依存の軽量クロマキー（色指定・反転補正スポイト・色かぶり除去）を無料搭載。エラー時は元映像を無断送信しない Fail-Closed 保護付き。 |
| **3種類の通信モード＆管理UI（Google 非依存対応）** | ロビー画面の「現在の通信経路」カードから **標準モード**（Google STUN）／**プライベートモード**（公開 STUN 拒否・管理者指定 STUN/TURN のみ）／**完全閉域モード**（外部 STUN 無効・LAN/VPN 直接または自社 TURN 強制中継 `iceTransportPolicy: relay`）を管理可能（初回は `config.php` の `admin_secret` または 1 回限り `admin_setup_token` 必須、破損時は Fail-Closed）。※ネットワーク層の完全閉域化には VPN・ファイアウォール・社内 DNS の併用が必要です。短命 TURN 認証の自動更新・通話中ポリシー変更検知にも対応します。 |
| **SQLite 非公開保存・データ保護** | 既定で `DOCUMENT_ROOT` 外のインスタンス別ディレクトリへ SQLite を自動隔離し、公開ディレクトリへのフォールバックは fail-closed（既定拒否）。移行時の排他ロック・整合性検査・バックアップ保護・所有者照合（`DB_MISMATCH` / `DB_MISSING`）を実装しています。 |
| **リッチ UI/UX・テーマ＆拡張多言語 (JSON)** | FTPDX 準拠の言語ドロップダウン（`日本語 (ja)` / `English (en)` / JSON 言語ファイル追加 / テンプレート出力 / 言語フォルダを開く / リスト再読込）と太陽・月ライト／ダーク切替（既定ライト）を搭載。画面共有スポットライト・アバター・SVG アイコン・通話タイマー・転送プログレスバーを備えます。 |
| **3 OS 自動テスト・配布パイプライン** | GitHub Actions 上で Rust Core（3 OS）、Tauri 単体テスト（3 OS）、PHP 8.2 / SQLite 結合テスト、WASM・TypeScript・Web FTP ZIP 検証、Playwright WebRTC E2E、Windows NSIS/MSI/Portable ビルドの計 10 ジョブ（代表 OS 計 604 テスト）を自動検証します。 |

---

## ダウンロード・インストール

最新の配布ファイル（`v0.x` 系は Pre-release として公開）は **[GitHub Releases](https://github.com/salessystem-inc/meetdx/releases)** からダウンロードできます（ローカル環境では `BUILD_MEETDX_RELEASE.bat` で Windows / Web 配布物を一括生成可能）。

| OS | 配布ファイル | 特徴・動作要件 |
| :--- | :--- | :--- |
| **Windows（インストーラ）** | `MeetDX_0.10.13_x64-setup.exe`<br>`MeetDX_0.10.13_x64_en-US.msi` | Windows 10 / 11 (x64) + WebView2 ランタイム。NSIS はユーザー領域インストール（日本語・英語対応）、MSI は標準 Windows インストーラ形式。 |
| **Windows（ポータブル版）** | `MeetDX-Windows-Portable-v0.10.13.zip` | 解凍して `meetdx.exe` をそのまま起動。同梱の `portable.flag`・日英マニュアル・`LICENSE` により設定・録画・ダウンロードデータを同階層へ保存。 |
| **macOS** | `MeetDX_0.10.13_universal.dmg` | Apple Silicon (arm64) / Intel (x86_64) 両対応 Universal Binary（`lipo -archs` で両アーキテクチャ検証済み）。 |
| **Linux** | `MeetDX_0.10.13_amd64.deb`<br>`MeetDX_0.10.13_amd64.AppImage` | Ubuntu 22.04 以降 (x64, WebKitGTK 4.1 ベース)。DEB パッケージおよび単一実行ファイル形式 AppImage を提供。 |
| **Web 版（セルフホスト）** | `MeetDX-Web-FTP-v0.10.13.zip` | PHP 8.2 以上（`pdo_sqlite`, `sqlite3`, `mbstring`）+ HTTPS 対応 Web サーバー（Apache / Nginx / Plesk）。解凍した `meetdx-web/` の中身を FTP アップロードして導入。 |
| **完全ソース ZIP（検証済み）** | `MeetDX_v0.10.13_Source.zip` | GitHub Actions が対象コミット（`git archive HEAD`）から自動生成し、`package-lock.json` 同梱・全ファイル一致・展開後 `npm ci` 成功まで検証した完全ソースアーカイブ。 |
| **チェックサム** | `SHA256SUMS.txt` | 上記全 8 配布ファイルを対象とした共通 SHA-256 チェックサム一覧（Web 単体互換の `SHA256SUMS-web-v0.10.13.txt` も併設）。 |

### チェックサムの検証方法

ダウンロード後、`SHA256SUMS.txt` と比較してファイル改ざんや破損がないことを確認できます。

```powershell
# Windows (PowerShell)
Get-FileHash .\MeetDX_0.10.13_x64-setup.exe -Algorithm SHA256
```

```bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing   # macOS
sha256sum -c SHA256SUMS.txt --ignore-missing       # Linux
```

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

1. `MeetDX-Web-FTP-v0.10.13.zip` を解凍し、`meetdx-web/` 内のすべてのファイル（`.htaccess`・`data/.htaccess`・`index.html`・`assets/*.wasm`・`api/*.php`・`config.example.php`・`nginx.meetdx.conf.example`）を HTTPS 対応サーバーへ FTP アップロードします。
2. 必要に応じて `config.example.php` を `config.php` にコピーして設定します。
   - **SQLite 保存先:** 既定（`'db_path' => 'auto'`）では `DOCUMENT_ROOT` の 1 階層上の `meetdx-data/<instance_id>/meetdx.sqlite` へ自動隔離されます。共有レンタルサーバー等で親ディレクトリへ書き込めない場合は、非公開ディレクトリの絶対パスを `db_path` に明示指定してください。
   - **Nginx / Plesk Nginx プロキシ:** `.htaccess` が効かない構成では `nginx.meetdx.conf.example` の拒否ルールを適用してください。
   - **STUN / TURN:** 企業ファイアウォールや対称 NAT 環境で利用する場合は、`config.php` の `turn` セクションへ coturn の URL と `shared_secret` を設定します。
3. ブラウザで `https://あなたのドメイン/api/preflight.php` を開き、`"ready": true` であることを確認します。
4. `https://あなたのドメイン/` を開いてルームを作成・参加します。デスクトップ版からは API URL に `https://あなたのドメイン/api` を入力して接続できます。

### GitHub Actions リリース

Windows 環境では `push_to_github.bat` をダブルクリックするだけで、許可リスト＋秘密情報検証 → `main` プッシュまで即完了します。GitHub Actions 上で `ci.yml` 全 10 ジョブが成功した後にのみ `release.yml` が自動で `v0.10.13` 注釈付きタグを発行し、全 OS ビルド・厳格アセット監査・共通 `SHA256SUMS.txt` 生成・[GitHub Releases](https://github.com/salessystem-inc/meetdx/releases) への自動公開（`v0.x` 系は Pre-release）を実行します。詳細は [ビルド・配布・運用ガイド](./docs/04_BUILD_AND_RELEASE_GUIDE.md) を参照してください。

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
