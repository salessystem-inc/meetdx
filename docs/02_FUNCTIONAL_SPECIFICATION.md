<p align="right">
  <b>日本語</b> | <a href="./en/02_FUNCTIONAL_SPECIFICATION.md">English</a>
</p>

# 02. 機能詳細仕様書

## 1. ロビー・会議室管理

- **事前診断（Preflight）:** `api/preflight.php` により PHP バージョン、SQLite WAL、ストレージ保護状態を診断します。
- **ルーム作成・参加:** 任意のパスコード付きルームを作成し、ホストには `host_secret` が発行されます。
- **URL 招待:** Web 版・デスクトップ版の双方から `?room=<room_id>` 形式の参加 URL をコピーできます（デスクトップ版は設定済み API URL から Web ベース URL を自動導出）。
- **ホスト進行管理:** ルームロック／解除、参加者キック（対象ピアは `401 PEER_NOT_FOUND` を受信し即座に全トラックを停止してロビーへ復帰）に対応します。

---

## 2. 映像・音声通話とデバイス管理

- **全 4 パターンのデバイス取得:** カメラ＋マイク、マイクのみ、カメラのみ、デバイスなし（聴講のみ）のすべてで入室可能です。保存済みデバイス ID が切断されている場合はシステム既定デバイスへ自動フォールバックし、実取得 ID（`MediaStreamTrack.getSettings().deviceId`）を UI プルダウンへ同期・通知します。
- **通話中デバイス切替・USB 切断復旧:** デバイス切替は会議世代ごとに直列化（最新優先）され、失敗時は旧デバイスへロールバックします。USB 機器切断でトラックが `ended` になった場合は `devicechange` やミュート解除時にライブトラックを再取得します。
- **即時ミュート・退室停止保証:** `CallMediaController` が `activeStream`・`pendingStreams`（`replaceTrack` 実行中）・操作別部分取得ストリームを一元管理し、ミュートや退室の瞬間に全トラックを制御・停止します。

---

## 3. 画面共有

- **標準画面共有:** ブラウザ／WebView 標準の `getDisplayMedia` を使用し、対応環境ではシステム音声も共有できます。
- **状態遷移と保護:** `ScreenShareController`（`idle → starting → sharing → stopping`）により二重開始を抑止し、接続失敗時は全トラック停止・WebRTC 解除・ハンドル解放を原子的にロールバックします。終了イベント（`ended`）は共有世代ごとに分離され、古い共有操作のエラーやロールバック完了が新しい共有を破壊しません。
- **実験的ネイティブキャプチャ（オプトイン）:** `src-tauri/Cargo.toml` の feature（`native-capture-windows` / `native-capture-macos` / `native-capture-linux`）有効化時に利用可能なネイティブ映像・システム音声ブリッジを備えています（既定ビルドは無効）。

---

## 4. チャット・リアクション・P2P ファイル共有

- **DataChannel 通信:** テキストチャット、挙手、絵文字リアクションはすべて WebRTC DataChannel 経由でピア間直接送信されます。
- **P2P ファイル共有（最大 512 MiB）:**
  - 送信前に 1 MiB 単位の増分 `StreamingSha256` でダイジェストを算出（`AbortSignal` キャンセル対応）。
  - 受信側が `transfer_begin` を検証して `transfer_accept`（ネイティブ版は `windowBytes` 付き）を返した後にのみ 32 KiB バイナリチャンク（`MDXT` ヘッダー付き）を送信。
  - ネイティブ版は `transfer_credit` による受信側ペース制御と Rust 側の `.part` 直接書込・原子的リネーム保存を実施。
  - 受信完了検証中は `transfer_progress` ハートビートで送信側 ACK タイムアウトを延長。Web 版はダウンロード開始後に明示的な確認ダイアログ付きでメモリ解放できます。

---

## 5. ローカル録画とリカバリ

> [!NOTE]
> MeetDX のローカル録画は、**録画開始時点でローカル端末が保持しているアクティブストリーム**（画面共有中は共有画面、それ以外はローカルカメラ・マイク）を録画する機能です。会議参加者全員を合成するサーバー録画機能ではありません。

- **デスクトップ（Tauri ネイティブ）版:**
  - `RecorderManager` が録画ごとの `.part`（OS 排他ロック: Unix `flock` / Windows `share_mode(0)`）へ逐次追記し、5 チャンクごとに `sync_data()` を実行します。
  - 録画結果は `<recordings_dir>/.recording_outcomes.json` へプロセス間排他ロック＋最新マージ＋非破壊的置換（Windows `MoveFileExW` / Unix `rename`）で永続化されます。
  - `.meta.json` は結果の永続化が成功した後にのみ削除され、異常終了や永続化失敗時は次回起動時の `recover_incomplete()` で `.part` および確定済みファイルを自動復旧・照合します。
  - 0 バイト録画の確定を拒否し、リネーム失敗時は残存 `.part` を `failed_recoverable` としてパス・容量付きで通知します。
  - ディスク応答遅延時は `pending_salvage` として自動ポーリング＋画面の「保存状況を確認」ボタンで再照会できます。
- **Web 版:**
  - 録画中（Active）・停止処理中（Finalizing）・保持済み（Retained）の合算容量を 512 MiB（最大 3 件）以内で一元管理し、未保存の保持録画を無通知で削除しません。
  - 終了時は「ダウンロード開始（`download_started` / `partial_download_started`）」として通知し、ブラウザダイアログをキャンセルした場合でもバナーから「再ダウンロード」および確認ダイアログ付き「解放」を行えます。未保存録画保持中のタブ離脱時は `beforeunload` 警告を表示します。


---

## 6. 通信経路・3 モード管理（v0.4.0〜）

ロビー画面の「現在の通信経路」カードおよび設定モーダルから、PHP ファイルを直接編集せず以下の 3 モードを切り替えられます（SQLite `meta` へ管理者認証付きで永続化、`config.php` で `allow_ui_network_config => false` による固定運用も可能）。

| モード | STUN | メディア経路 |
| :--- | :--- | :--- |
| **標準モード (`standard`)** | Google STUN 利用 | P2P 直接通信（＋任意で自社 TURN） |
| **プライベートモード (`private`)** | 公開 STUN 拒否・自社 STUN のみ | P2P 直接通信＋自社 TURN（推奨） |
| **完全閉域モード (`closed`)** | 外部 STUN 無効 | 社内 LAN/VPN 向け直接通信、または自社 TURN 強制中継（`iceTransportPolicy: "relay"`） |

> [!IMPORTANT]
> **アプリ側ポリシーとネットワーク閉域化の区別（P2-02）**
> - MeetDX の通信モードは **アプリケーション層の WebRTC ICE / STUN / TURN 経路ポリシー** を制御する機能です。STUN 無効化のみで端末の外部ネットワーク到達自体を遮断するものではありません。
> - 外部ネットワークへの接続を厳密に禁止する完全閉域運用を行う場合は、社内 LAN / VPN、ファイアウォールのアウトバウンド制限、社内 DNS、および閉域網内への MeetDX PHP サーバー・coturn 配置を併用してください。
> - 管理 UI による設定変更を行うには `server-php/config.php` に `admin_secret` または 1 回限りの `admin_setup_token`（16 文字以上）の設定が必須です（未設定時は閲覧専用）。`allow_ui_network_config => false` 設定時は DB 設定を無視して `config.php` のみを強制適用し、DB ポリシー破損時は標準モードへフォールバックせず 503 Fail-Closed で新規参加を停止します。
