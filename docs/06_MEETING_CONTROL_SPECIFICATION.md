# MeetDX v0.10.18 会議管理（Meeting Control）仕様書

* **対象バージョン:** `v0.10.18`
* **最終更新日:** 2026-12-26
* **提供方針:** 無料・MIT ライセンス OSS（外部サービス不要・PHP 8.2+ / SQLite WAL / WebRTC P2P 完結）

---

## 1. 概要と設計原則

MeetDX v0.10.18 では、自社管理型・機密会議向けの運営およびセキュリティ制御として **Meeting Control（会議管理機能）** を追加しました。

1. **安全性（サーバー権威）:** 認証・役割・待機室承認・管理ポリシーはすべて自社 PHP/SQLite サーバーで検証し、`meeting_policy_revision` による単調増加バージョン管理で古いポリシーの上書きを防止します。
2. **プライバシー（同意ベース）:** ホスト・共同ホストが参加者のマイクやカメラを本人の意思に反して自動的に有効化することは一切ありません。解除操作は「要求（Ask to Unmute / Ask to Start Video）」として通知され、本人が明示的に許可した場合にのみ有効化されます。
3. **軽量性（既存構成維持）:** Node.js 常駐サーバーや Redis を追加せず、既存の短周期シグナリング・`heartbeat`・軽量な DataChannel 再同期ヒント（`control_sync`）で同期します。

---

## 2. 待機室（Waiting Room）仕様

* **有効化:** 会議作成時の折りたたみ詳細設定、または会議中の「セキュリティ」メニューから ON/OFF 可能です（既存会議の設定はアップデート時に無断変更しません）。
* **通信隔離:** 待機室入室申請者には専用の `waiting_token`（`wt_...`）のみが発行され、承認前は参加者一覧・ICE/TURN 認証情報・シグナリング・WebRTC 接続・チャット・ファイル転送・管理 API へのアクセスを拒否します。
* **単回承認交換（`redeem_admission`）:** ホストまたは共同ホストの承認後、60 秒以内に 1 回限り正式セッション（`peer_id` + `token`）へ交換されます。再利用・他会議利用・会議終了後の交換は拒否されます。
* **有効期限と上限:** 待機申請の有効期限は 30 分、未応答整理 90 秒、待機人数上限 50 人（`max_waiting_room_requests`）、全員入室許可（`approve_all_waiting`）は `max_peers` を超えない範囲で承認します。
* **会議ロックとの整合:** 会議ロック中の承認には明示的な例外フラグ（`allow_locked_override: true`）が必要です。待機室を OFF にしても待機中の申請者は自動入室されません。

---

## 3. 役割（Host / Co-host / Participant）と権限一覧

| 操作 | ホスト (`host`) | 共同ホスト (`cohost`) | 参加者 (`participant`) |
| :--- | :---: | :---: | :---: |
| 会議参加 | ○ | ○ | ○ |
| 待機室閲覧・個別/一括承認・拒否 | ○ | ○ | × |
| 全員ミュート | ○（自分除く） | ○（通常参加者のみ） | × |
| 個別ミュート / 解除要求 / カメラ制限・要求 | ○ | ○（通常参加者のみ） | × |
| 個別画面共有・チャット許可/制限 | ○ | ○（通常参加者のみ） | × |
| 参加者の待機室移動 / 強制退室 (`kick`) | ○ | ○（通常参加者のみ） | × |
| 会議ロック・セキュリティポリシー変更 | ○ | ○ | × |
| 共同ホストの指定・解除 | ○ | × (`HOST_REQUIRED`) | × |
| ホスト権限の移譲 | ○ | × (`HOST_REQUIRED`) | × |
| 全員の会議終了 (`end_meeting`) | ○ | × (`HOST_REQUIRED`) | × |

### ホスト権限移譲と認証保護
* `transfer_host` 実行時、トランザクション内で対象者を `host` へ昇格し、旧ホストを既定で `cohost`（または `participant`）へ降格すると同時に、`rooms.host_secret_hash` を新しいランダム値へ原子的にローテーションして旧シークレットを永久失効させます。
* ホストが退室またはタイムアウト切断した際は、共同ホストが存在する場合に限り最古の共同ホストを安全に自動昇格します（通常参加者への無条件昇格は行いません）。

---

## 4. 会議中の権限制御

* **全員ミュート・個別ミュート・解除制限:** `CallMediaController.applyModerationPolicy()` が音声トラックを即時無効化し、`self_unmute_allowed === false` の間はミュート解除操作および自動デバイス復旧後もミュート状態を維持します。
* **カメラ利用制限:** `MeetClient.setCameraPolicyAllowed(false)` が送信用クローン同期遮断と加工済み映像許可リストと連携し、生映像・加工済み映像の双方を即座に遮断します。制限解除時にカメラが自動 ON になることはありません。
* **画面共有制限:** `ScreenShareController` が `getDisplayMedia()` 呼び出し前および完了後の双方で権限を検証し、共有中またはピッカー表示中に禁止された場合は即座にトラックを停止・デタッチします。
* **チャット制限:** 送信側（`MeetClient.sendChat()`）だけでなく受信側（`handleIncomingDcRaw()`）でもサーバー認証済みポリシーと送信者権限を検証し、権限違反や偽装メッセージを破棄します（既存のファイル転送機能は無断で無効化しません）。

---

## 5. SQLite スキーマ拡張と非破壊マイグレーション

`SignalingService::initSchema()` 起動時に既存の `rooms` / `peers` データを保持したまま不足カラムのみ `ALTER TABLE` で追加します（冪等実行対応）。

* **`rooms` 追加カラム:** `waiting_room_enabled`, `meeting_status`, `meeting_policy_revision`, `screen_share_permission`, `chat_permission`, `camera_permission`, `self_unmute_allowed`, `mute_on_entry`, `ended_at`
* **`peers` 追加カラム:** `audio_moderation_state`, `camera_allowed`, `camera_enable_requested`, `screen_share_allowed`, `chat_allowed`, `unmute_request_pending`, `screen_share_request_pending`, `peer_policy_revision`
* **追加テーブル:** `waiting_room_requests`, `peer_revocations`（5 分 TTL の 1 回限りハンドオフ）, `meeting_control_events`（最小限の監査ログ。音声・映像・チャット本文・トークン・シークレットは一切記録せず 7 日間 / 最大 5,000 件で自動整理）

---

## 6. API エンドポイント・エラーコード

* **エンドポイント (`server-php/api/index.php`):** `create_room`（`meeting_options` 対応）, `request_join` / `join_room`, `waiting_status`, `cancel_join`, `redeem_admission`, `get_meeting_policy`, `room_control`（`lock`, `unlock`, `kick`, `update_meeting_policy`, `list_waiting`, `approve_join`, `approve_all_waiting`, `reject_join`, `reject_all_waiting`, `mute_all`, `mute_peer`, `ask_unmute`, `ask_enable_camera`, `update_peer_permissions`, `assign_cohost`, `revoke_cohost`, `transfer_host`, `move_to_waiting_room`, `end_meeting`, `request_self_unmute`, `request_self_screen_share`, `clear_host_prompts`）, `leave_room`（`transfer_to_peer_id` 対応）
* **主なエラーコード:** `WAITING_FOR_ADMISSION` (403), `ADMISSION_REJECTED` (403), `ADMISSION_EXPIRED` (404/409/410), `ROOM_LOCKED` (403), `ROOM_FULL` (409/429), `MEETING_ENDED` (410), `MOVED_TO_WAITING_ROOM` (401), `HOST_REQUIRED` (403), `FORBIDDEN` (403), `POLICY_CONFLICT` (400/409)

---

## 7. P2P 方式における制約と推奨運用

* MeetDX は軽量な WebRTC P2P 構成を採用しているため、正規クライアント間ではサーバー認証済みポリシーを送受信双方で強制し未承認者・失効済み参加者の接続を遮断しますが、**改造クライアント同士の直接通信や OS・外部機器による画面録画をアプリケーション単体で完全に防止することはできません。**
* 高度な機密会議では、既存の **完全閉域モード（Closed Intranet）＋専用 TURN 強制中継＋社内ファイアウォール制御** と組み合わせて運用してください。


---

## 8. v0.10.18 認証・認可・状態管理ハードニング仕様（P1-01 / P2-01〜P2-06）

* **認可リースと管理通信断絶時の Fail-Closed 停止（P1-01）:** 各会議セッションはサーバー発行の `auth_lease_ttl_sec`（既定 25 秒）に基づく認可リースを持ち、管理サーバーからの認証済み応答が上限時間以上途絶えた場合、クライアントは既存 PeerConnection・DataChannel・ファイル転送を安全に停止（`authLeaseSuspended`）して画面に警告を表示します。管理サーバー復旧後は最新ポリシーと有効参加者一覧を再取得し、失効済み参加者へは再接続しません。
* **厳格な単調改訂番号と整合スナップショット（P2-01）:** 入室・退室・タイムアウト整理を含むすべての参加者変動で `rooms.meeting_policy_revision` を単調増加させ、サーバーの `poll` / `heartbeat` / `get_meeting_policy` は単一 SQLite トランザクション内で整合したスナップショットを返します。クライアントは状態更新より先に改訂番号を検証し、古い応答・`0`/欠落応答をすべて破棄します。
* **1 回限りミュート命令と解除禁止の分離（P2-02）:** `peers.audio_mute_epoch` / `unmute_request_epoch` / `camera_request_epoch` を導入し、「全員ミュート（自己解除許可）」で一度ミュートされた参加者が自分で解除した後、後続 heartbeat で再ミュートされない動作を保証します。
* **プロトコル互換確認と受信側メディア制御（P2-03）:** `meeting_control_version: 2` の能力申告を導入し、厳格会議では非対応旧版クライアントを `426 CLIENT_UPGRADE_REQUIRED` で拒否します。また正常クライアントの受信側でも、制限されている音声・カメラ・画面共有トラックを即座に無効化します（改造クライアント同士の直接通信や OS 録画の完全禁止は P2P の性質上保証不可）。
* **待機室移動ハンドオフと承認交換の障害耐性（P2-04 / P2-05）:** `MOVED_TO_WAITING_ROOM` を全認証 API で共通処理し、クライアントの待機室到達（`waiting_status` / `ack_waiting_handoff`）まで冪等に再取得可能としました。`redeem_admission` には `idempotency_key` を導入し、応答消失時の重複セッション生成防止と、交換中キャンセル時の参加枠解放を実装しています。
* **ホスト権限移譲後の安全な復帰手段（P2-06）:** `transfer_host` および共同ホスト自動昇格時に旧 `host_secret_hash` を失効させつつ、新ホスト本人へ期限付き（1 時間）・利用時自動ローテーション式の `host_recovery_token` を専用配布します（他参加者には一切公開しません）。


---

## 9. v0.10.18 最終ハードニング（P2-01〜P2-06 完成仕様）

* **認可リース更新順序と鮮度検証（P2-01）:** `MeetClient.applyAuthoritativeRoomState()` はセッション世代・自ピア在籍確認・ポリシー改訂番号の厳格検証を通過した後にのみ `recordServerAuthorization()` を実行し、リクエスト開始時刻を基準に鮮度を評価します。古い応答・`0`/欠落リビジョン・前セッションの遅延応答によって通信停止状態（`authLeaseSuspended`）が誤解除されることはありません。
* **接続世代紐付けのメディア複合権限管理（P2-02）:** 受信側 `enforceReceiverMediaForPeer()` はストリーム本数や受信順序に依存せず、ピア別・接続世代別のメタ情報と「最大 1 画面共有スロット／最大 1 カメラスロット」規律により、カメラ禁止＋画面共有許可の 1 ストリーム画面共有を正常再生しつつ、複数ストリームへの種別偽装や旧世代メタ情報の残留を防止します。**制約事項:** 改変された送信側クライアントが許可された画面共有スロットへカメラ映像を流し込む行為を P2P 受信側だけで暗号学的に判別することはできないため、高機密会議では完全閉域モード・強制 TURN・組織管理端末の併用を推奨します。
* **旧クライアントのプロトコル互換性管理（P2-03）:** 待機室または各種管理制限が有効な会議および厳格モード会議では、`client_capabilities` を省略したクライアントも `v1` 申告クライアントも等しく `426 CLIENT_UPGRADE_REQUIRED` で拒否します（管理制限なしの通常会議のみ旧版互換を維持）。会議中に管理制限を強化した際も既存参加者の `client_mc_version` を再評価し、ロビーおよびセキュリティモーダルに厳格モード設定 UI を備えています。※バージョン申告は互換性管理であり、改変クライアントの真正性保証とは区別されます。
* **承認交換・ホスト復帰の障害復旧と UI 導線（P2-04 / P2-05）:** `waiting_status` が未確認の `redeemed`（`redeem_recoverable: true`）を返した際も待機室画面が同一 `idempotency_key` で自動再試行して重複ピアゼロで復帰します。ホスト復帰コードはセキュリティモーダルからホスト本人のみ表示・コピーでき、ロビーの専用入力欄からアプリ再起動後も復帰可能です（招待 URL・平文ストレージへは一切保存せず、降格・会議変更時に自動消去し、`recovery_idempotency_key` により応答消失時も重複ホストを防ぎます）。
* **強制 TURN×会議管理 E2E のスキップ防止（P2-06）:** CI で `MEETDX_E2E_COTURN_ENABLED=1` が有効な場合に 1 件でも E2E がスキップされると CI 失敗とする監査ステップを追加しました。
