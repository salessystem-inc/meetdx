<p align="right">
  <b>日本語</b> | <a href="./en/01_SYSTEM_SPECIFICATION.md">English</a>
</p>

# 01. システム全体仕様書

## 1. 製品概要

MeetDX は、ブラウザからの URL 参加（Web 版）とネイティブデスクトップアプリ（Tauri v2 + Rust）の両方を同一の PHP / SQLite シグナリングバックエンドで接続できる、セルフホスト型オープンソースオンライン会議システムです。

- **現行バージョン:** `v0.10.20`
- **ライセンス:** MIT License
- **対象リポジトリ:** https://github.com/salessystem-inc/meetdx

---

## 2. システム構成要素

| レイヤー | 実装ディレクトリ | 役割 |
| :--- | :--- | :--- |
| **共有コア（Rust / WASM）** | `crates/meetdx-core/` | ルーム ID 検証、Polite/Impolite ネゴシエーション役割判定、セッション状態遷移、プロトコル型定義 |
| **デスクトップネイティブ（Rust / Tauri v2）** | `src-tauri/` | ポータブル実行パス解決、設定永続化、512 MiB ファイルの `.part` 原子的受信、クラッシュ耐性ローカル録画、オプトインネイティブキャプチャ |
| **フロントエンド UI / WebRTC（TypeScript / React 19）** | `src/` | ロビー・会議 UI、WebRTC メッシュ P2P 制御、4 つの専用ライフサイクルコントローラー、日英 i18n |
| **シグナリングサーバー（PHP 8.2 / SQLite WAL）** | `server-php/` | ルーム作成・参加・認証、SDP/ICE リレー、ホスト制御、coturn REST 認証生成、レート制限、SQLite 隔離保護 |

---

## 3. 対応環境・動作要件

### クライアント

| プラットフォーム | 動作要件 |
| :--- | :--- |
| **Web 版** | WebRTC・HTTPS（または `localhost`）に対応したモダンブラウザ（Chrome / Edge 等） |
| **Windows デスクトップ** | Windows 10 / 11 (x64) + WebView2 ランタイム |
| **macOS デスクトップ** | macOS（Universal Binary: Apple Silicon / Intel 対応、タグリリース時生成） |
| **Linux デスクトップ** | Ubuntu 22.04 以降（WebKitGTK 4.1 ベース、タグリリース時生成） |

### シグナリングサーバー（Web 版ホスティング）

- **PHP:** 8.2 以上（拡張モジュール: `pdo_sqlite`, `sqlite3`, `mbstring`）
- **Web サーバー:** Apache（`.htaccess` 対応）、Nginx（`nginx.meetdx.conf.example` 適用）、または Plesk 環境
- **通信要件:** 本番運用では HTTPS 必須（ブラウザの `getUserMedia` / `getDisplayMedia` 要件）
- **NAT 越え:** 既定で Google STUN を利用。対称 NAT・厳格なファイアウォール環境では `config.php` で coturn（TURN）を設定可能

---

## 4. 既定のシステム制限・仕様値

| 項目 | 既定値 | 定義箇所 |
| :--- | :--- | :--- |
| ルームあたり既定最大人数 / 上限 | 8 人 / 最大 32 人 | `server-php/config.example.php` |
| シグナリングポーリング間隔（接続中 / 安定時） | 400 ms / 5,000 ms | `server-php/config.example.php` |
| P2P ファイル転送 最大サイズ | 512 MiB / ファイル | `src/rtc/fileTransfer.ts`, `src-tauri/src/transfer.rs` |
| P2P ファイル転送 チャンクサイズ | 32 KiB | `src/rtc/fileTransfer.ts` |
| Web ローカル録画 合算上限（Active + Finalizing + Retained） | 512 MiB / 最大 3 件 | `src/media/platformMedia.ts`, `src/media/recordingController.ts` |
| Rust 録画結果永続履歴上限 | 256 件 | `src-tauri/src/media/recorder.rs` |

---

## 5. セキュリティ・データ保護方針

1. **SQLite の非公開隔離（Fail-Closed）:** 既定（`'db_path' => 'auto'`）で `DOCUMENT_ROOT` の 1 階層上のインスタンス別ディレクトリへ SQLite を保存します。公開領域フォールバックは既定拒否（`503 STORAGE_UNSAFE`）であり、有効化時は 2 段階 `origin_probe` と `.sqlite` / `.sqlite-wal` / `.sqlite-shm` の HTTP 拒否確認を必須とします。
2. **所有者照合と欠落検知:** DB 内部 `meta.owner_instance_id` とパスハッシュ付き初期化マーカー（`.<name>.<sha256>.initialized.json`）の両方を照合し、不一致時は `503 DB_MISMATCH`、初期化済み DB 消失時は空 DB を自動作成せず `503 DB_MISSING` で安全停止します。
3. **メディアのプライバシー保証:** すべてのカメラ・マイク・画面共有・録画処理に会議世代管理を適用し、ミュート操作や退室・強制退室時に接続処理中のトラックを含めて即時遮断します。
