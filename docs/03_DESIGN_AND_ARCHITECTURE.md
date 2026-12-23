<p align="right">
  <b>日本語</b> | <a href="./en/03_DESIGN_AND_ARCHITECTURE.md">English</a>
</p>

# 03. 内部設計・アーキテクチャ仕様書

## 1. 全体アーキテクチャ

```text
+-------------------------------------------------------------------+
|  Frontend (React 19 + TypeScript + Rust WASM core)                |
|  - App.tsx (Lobby / Call UI, i18n)                                |
|  - CallMediaController     (Camera/Mic, Mute, Epoch, Queue)       |
|  - ScreenShareController   (Share State Machine, Rollback)        |
|  - RecordingController     (Rec State, Salvage Poll, Web Budget)  |
|  - FileTransferController  (512MiB Streaming SHA-256, Credit)     |
|  - MeetClient / PeerLink   (WebRTC Mesh, Generation Recovery)     |
+------------------------------+------------------------------------+
                               |
          +--------------------+--------------------+
          | HTTPS (Signaling)                       | Tauri IPC (Desktop only)
          v                                         v
+----------------------------------+    +------------------------------------+
| PHP 8.2 Signaling API            |    | Tauri v2 / Rust (src-tauri)        |
| - api/index.php, signal.php      |    | - portable.rs (portable.flag)      |
| - api/preflight.php              |    | - transfer.rs (512MiB .part save)  |
| - SignalingService.php           |    | - media/recorder.rs (spawn_blocking|
| - bootstrap.php (SQLite isolation|    |   OS flock, .recording_outcomes)   |
|   migration, owner verification) |    | - media/capture.rs & audio.rs      |
+----------------------------------+    +------------------------------------+
```

---

## 2. 共有設計原則（3 つの保証）

MeetDX のすべての非同期コントローラー（`CallMediaController`・`ScreenShareController`・`RecordingController`・`FileTransferController`）は以下の 3 原則に沿って設計されています。

1. **所有権の保証:** すべての非同期操作（デバイス取得、画面共有開始／ロールバック、録画開始／停止、SHA-256 計算）に会議世代（`callEpoch`）および操作 ID を紐づけ、`await` の前後で再検証することで古い処理が新しい会議や操作の状態を破壊しないようにしています。
2. **終了の保証:** 成功・失敗・キャンセル・強制退室・タイムアウトのすべての経路で `MediaStreamTrack.stop()`、`AudioContext.close()`、Rust `.part` 解放を確実に実行します。
3. **結果の保証:** 実際のディスク保存・ダウンロード開始・部分保存・回収待ち・回収可能失敗・失敗の各状態を内部状態と UI 表示で一致させます。

---

## 3. WebRTC シグナリングと世代再接続

- **接続確立:** 入室後および再ネゴシエーション発生時は 400ms のショートポーリングで SDP / ICE を交換します。
- **Polite / Impolite 決定:** `crates/meetdx-core`（WASM / ネイティブ共通）が `peer_id` の辞書順比較により決定論的に役割を割り当て、Offer 衝突（glare）を回避します。
- **世代管理（`generation`）:** 接続断検知時は `generation + 1` を付与して `RTCPeerConnection` を再構築し、旧世代の遅延シグナルを破棄します。
- **オフロードと再起動:** 全ピア接続安定後は 5 秒間隔の `heartbeat` へ移行し、画面共有開始やデバイス切替時は DataChannel の `signal_wake` と `heartbeat` 応答の `pending_signals` で即座に高速ポーリングへ復帰します。

---

## 4. Rust 録画エンジン（`src-tauri/src/media/recorder.rs`）

- **非同期ワーカー分離:** `recording_start` / `recording_append_chunk` / `recording_stop` / `recording_abort` / `recording_status` / `recording_recover_incomplete` はすべて `async fn` + `tauri::async_runtime::spawn_blocking` で実行し、低速ディスク I/O が IPC コマンドスレッドを詰まらせない構造です。
- **スロット状態遷移:** `Active → Finalizing → Committed` または `Salvaging → Aborted`。`salvage_claimed: AtomicBool` により単一スレッドのみが部分回収を実行し、`TryLockError::WouldBlock` 時は最大 1 本の回収待機スレッド（`meetdx-rec-salvage`）がロック解放直後に回収を完遂します。
- **永続化と排他:** `.recording_outcomes.json` は `.recording_outcomes.lock` で排他制御し、最新ファイルの読み込み・マージ・temp ファイル `sync_all()`・非破壊的置換（Unix `rename` / Windows `MoveFileExW`）の順で更新します。`.meta.json` は永続化成功後にのみ削除されます。

---

## 5. PHP / SQLite ストレージ保護設計（`server-php/api/bootstrap.php`）

- **インスタンス隔離:** `DOCUMENT_ROOT` と設置ディレクトリの正規化パスから決定論的な `instance_id` を算出し、`dirname(DOCUMENT_ROOT)/meetdx-data/<instance_id>/meetdx.sqlite` へ隔離します。
- **通常運用の読み取り専用所有者検証:** 初期化済み DB の通常オープン時は `SELECT value FROM meta WHERE key = 'owner_instance_id'` のみで検証し、不要な `BEGIN IMMEDIATE` 書き込みロックを発生させません。初回初期化時のみ一時ロック＋`BEGIN IMMEDIATE`＋`INSERT OR IGNORE`＋再取得で所有者を原子的に確定します。
- **安全移行:** レガシー DB からの移行時は `flock(LOCK_EX)`＋`PRAGMA locking_mode = EXCLUSIVE`＋`.migration.state.json` 状態機械＋移行先＆非公開バックアップ双方の `PRAGMA integrity_check`＆行コンテンツ SHA-256 照合＋旧パスへの 4 KiB 非 SQLite センチネル置換を実施します。
