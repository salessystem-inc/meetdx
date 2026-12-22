# MeetDX v0.2.17

Zoom のようにインストールして使えるデスクトップアプリと、Google Meet のようにブラウザから URL だけで参加できる Web アプリの両方に対応した、軽量・高耐久な OSS オンライン会議システムです。

## 主な特徴

- **FTP アップロードだけで即導入（Web 版 + PHP 8.2 / SQLite WAL）**: 常駐プロセス不要。静的ファイル（HTML/JS/CSS + Rust WASM）と `api/*.php` を HTTPS サーバーへアップロードし、`api/preflight.php` を開くだけで起動します。
- **WebRTC P2P + DataChannel オフロード**: 入室・接続確立時は PHP ショートポーリングを使い、接続後はチャット・ミュート状態・挙手・リアクション・ファイル転送をすべて WebRTC DataChannel へ逃がします。通話中の画面共有開始やカメラ切替時は `signal_wake` と `heartbeat(pending_signals)` で即座に再ネゴシエーションが成立します。
- **世代管理（generation）自動再接続 & coturn 短命認証**: 回線瞬断時はルーム退室せず `generation + 1` で `RTCPeerConnection` を自動再構築。TURN URL は UDP → TCP → TLS 順で試行し、`config.php` で coturn REST 準拠の短命 HMAC-SHA1 認証を有効化できます。
- **Tauri v2 + Rust デスクトップ版（Win / macOS / Linux）**:
  - 実行ファイルと同階層に `portable.flag` を置けばポータブルモードで動作し、設定（サーバーURL・表示名・言語・デバイス）を自動保存。
  - デスクトップ版から「招待URLコピー」を押すと、ブラウザ参加者がそのまま入れる Web 版 URL（`?room=...`）を自動生成。
  - クラッシュ耐性ローカル録画（`.part` 逐次追記＋起動時自動復旧）。
  - 実験的 OS ネイティブキャプチャ（WGC / WASAPI 等）は Cargo feature でオプトイン可能（既定は全OS安定ビルドの WebView 標準 `getDisplayMedia`）。
- **P2P ファイル共有**: 専用 `transfer` レーンによる 32KiB チャンク＋SHA-256 検証＋`.part` 原子的保存（PHP サーバー非経由）。
- **ホスト進行管理 & 日英即時切替（JA / EN）**: ルームロック・参加者キック・絵文字リアクション・通話中の無切断カメラ/マイク切替に対応。

## クイックスタート（Windows 開発環境）

### 1. 初回 GitHub プッシュ（`salessystem-inc/meetdx`）
1. GitHub リポジトリ `Settings → Actions → General → Workflow permissions` で **Read and write permissions** を有効にします。
2. 展開したフォルダ内で `push_to_github.bat` を実行します（未初期化でも自動で `git init` / `origin` 設定を行います）。

### 2. ローカル実機テスト（ブラウザ + デスクトップ同時通話）
1. ターミナル 1 で PHP シグナリングサーバーを起動:
   ```bat
   php -S 127.0.0.1:8080 -t server-php
   ```
2. ターミナル 2 で依存導入・テスト・開発サーバー起動:
   ```bat
   npm install
   test_all.bat
   npm run dev
   ```
3. ブラウザの 2 タブで `http://localhost:5173` を開くか、別ターミナルで `npx tauri dev` を起動（デスクトップ版の API URL に `http://127.0.0.1:8080/api` を入力）して通話・画面共有・ファイル送信を確認できます。

### 3. リリースビルド（インストーラ `.exe` / ポータブル ZIP / Web FTP ZIP 一括生成）
```bat
BUILD_MEETDX_RELEASE.bat
```
完了後、`release_out\MeetDX_v0.2.17\` に以下が生成されます。
- `MeetDX-Web-FTP-v0.2.17.zip`（解凍してそのまま FTP アップロード）
- `MeetDX_0.2.17_x64-setup.exe`（Windows インストーラ）
- `MeetDX-Windows-Portable-v0.2.17.zip`（`portable.flag` 同梱ポータブル版）
- `SHA256SUMS.txt` / `README_FIRST.txt`
