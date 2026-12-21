# Changelog

## v0.2.4 (2026-12-21)
- **PHP/SQLite `SQLSTATE[HY000]: General error: 6 database table is locked` 修正**:
  - `server-php/api/SignalingService.php` および `server-php/api/rate_limit.php` の単一行 `fetch()` / `fetchColumn()` 呼び出し直後にすべて `closeCursor()` を追加。`cleanup()` 内の `$lastStmt` カーソルが未解放のまま `PRAGMA wal_checkpoint(PASSIVE)` を実行して発生していた同一接続内 `SQLITE_LOCKED (6)` を根絶。
  - `PRAGMA wal_checkpoint(PASSIVE)` の結果行も `query() -> fetchAll() -> closeCursor()` で確実にドレインするよう改善。
- **PHP SQLite 結合テスト修正・拡充（計 11 項目）**: `server-php/tests/run_tests.php` の Test 6 のタイムスタンプ（`+125s` だと `heartbeat` 自身が先に空ルームを掃除する仕様だった点）を `+115s` に整理し、さらに `heartbeat` 経由の非強制 `cleanup(..., false)`＋WAL チェックポイントを直接検証する Test 11 を追加。

## v0.2.3 (2026-12-21)
- **Windows `.bat` 全 5 本の完全 ASCII 化・堅牢化**: `push_to_github.bat`・`pull_from_github.bat`・`test_all.bat`・`build_local.bat`・`BUILD_MEETDX_RELEASE.bat` から `chcp 65001` と非 ASCII 文字列、および括弧ブロック内の遅延展開依存を全廃し、`cmd.exe` の UTF-8 読み取り位置ズレ（`'ll' is not recognized...` 等）を根本解消。
- **別履歴リポジトリからの安全なプッシュ復旧 (`push_to_github.bat`)**: リモートに既存コミットがある状態で通常プッシュが拒否された際、`git fetch` ＋ `git merge-base` で共通履歴の有無を判定し、`--force` を使わずコンフリクトなしで反映できる `[S]` (`git reset --soft origin/main` → コミット → プッシュ) モードを追加。
- **`build_local.bat` の PowerShell 引用符バグ修正**: ポータブル ZIP 生成時のネストしたダブルクォートを `Join-Path`＋シングルクォートへ修正。

## v0.2.2 (2026-12-21)
- **WASM ビルド修正 (`wasm-opt` / `target_features`)**: ルート `Cargo.toml` の `[profile.release]` から `strip = true` を削除し、`wasm32-unknown-unknown` 出力の `target_features` カスタムセクションを保持することで、`wasm-bindgen` の警告および `wasm-opt` の `Bulk memory operations require bulk memory [--enable-bulk-memory]` 検証エラーを解消。
- **Cargo 警告修正**: ルート `Cargo.toml` の `[workspace.package]` から未使用の `rust-version = "1.80"` を削除し、`cargo::unused_workspace_package_fields` 警告を解消。

## v0.2.1 (2026-12-21)
- **TypeScript strict ビルド修正 (`TS6133`)**: `src/media/nativeAudioBridge.ts` の未使用フィールド `destination` を削除し、`npm run typecheck` (`tsc --noEmit`) をエラー 0 件化。
- **Rust コンパイラ警告ゼロ化**: 既定フィーチャービルド時に出ていた `src-tauri/src/media/{mod,capture,audio}.rs` の 5 件の未使用警告（`Ordering` / `pack_binary_frame` / 設定構造体フィールド）を解消。

## v0.2.0 (2026-12-21)
オンライン会議の実戦疎通・3OS ビルド安定性・画面共有の確実な反映を徹底修正したリリースです。

### 致命的バグ修正 (P0)
- **入室時の初回 Offer 衝突・カメラ映像欠落を修正**: `MeetClient.join()` に `initialStreams` を導入し、`PeerLink` 生成前にカメラ/マイクを登録。さらに `PeerLink` へ `pendingNegotiation` 機構を追加し、`makingOffer` 中の再ネゴシエーション要求の取りこぼしを根絶。
- **`idle_heartbeat` 移行後の画面共有・途中カメラONが相手に届かない問題を修正**:
  - `server-php/api/signal.php` (`action=heartbeat`) に `after_id` と `pending_signals` 応答を追加。
  - シグナル送信側も 6 秒間の `signalingGraceUntil` で即座に `fast_signaling` へ復帰し、開いている `control` DataChannel 経由で相手へ `signal_wake` を即時送信して 0.1 秒以内に再ネゴシエーションを成立させる3重保証を実装。
- **WebKitGTK / Safari 互換の明示的 SDP ネゴシエーション**: 引数なし `setLocalDescription()` を廃し、`createOffer()` / `createAnswer()` + 明示的 `setLocalDescription(desc)` および衝突時の明示的 `rollback` へ統一。
- **画面共有停止時のリモート静止画残留 & カメラOFF未反映を修正**: `meetdx-core` の DataChannel プロトコルに `StreamMeta` を追加。画面共有の開始・停止とカメラ/画面共有の種別を確実に同期し、`track.onmute` / `stream.onremovetrack` も監視。
- **Tauri デスクトップ版の設定永続化と招待URL修正**: `load_settings` / `save_settings` をフロントエンドへ接続（Web版は `localStorage`）。デスクトップ版で招待URLコピー時に `tauri.localhost` ではなく `apiBaseUrl` 由来の Web 参加URL（`https://.../?room=xxx`）を出力するよう修正。
- **3OS ビルド安定化と macOS カメラ権限クラッシュ防止**:
  - `src-tauri/Cargo.toml` のデフォルトビルドを枯れたコア依存に統一し、画面共有は WebView 標準 `getDisplayMedia` へエラーなしでスムーズに接続。実験的 OS ネイティブキャプチャは Cargo feature へ分離。
  - macOS 用 `src-tauri/Info.plist`（カメラ・マイク・画面収録の使用目的記述）を追加。
- **GitHub Actions CI/Release の初回失敗を修正**: `package-lock.json` 不在時にエラーとなる `cache: npm` 指定を除去。
- **`nativeVideoBridge.ts` の TypeScript strict 型エラー修正**: `window.VideoFrame` 参照を `globalThis` ベースの安全なチェックへ変更。

### 機能追加・UX改善 (P1)
- ホスト専用コントロール（ルームロック切替・参加者キック）を UI へ接続。
- 絵文字リアクション（👍 👏 🎉）の P2P 送受信・トースト表示を追加。
- ブラウザ Autoplay 制限時の「音声を有効化」ワンクリック復旧バナーを追加。
- 自動テスト拡充（Rust コア・PHP SQLite 10項目・Vitest）。

## v0.1.0 (2026-12-21)
- 初回アーキテクチャ・全レイヤー構築。
