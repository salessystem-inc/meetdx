# MeetDX v0.10.20 Collaboration（共同作業・ローカル合成録画）仕様書

**対象バージョン:** MeetDX v0.10.20
**アーキテクチャ方針:** 既存の自社 PHP / SQLite シグナリング＋WebRTC P2P 構成を維持し、外部クラウド・外部同期サーバー・常駐 Node.js を一切追加せずに全 26 項目を統合しています。

---

## 1. 会議全体のローカル合成録画（項目 01, 08〜12, 18, 24）

* **ローカル完結・非破壊トラック所有権 (`src/media/meetingCompositeRecorder.ts`):**
  * `MeetingCompositeSource` が Canvas 2D で参加者全員映像（アスペクト比維持・名前・ミュート状態・発言者枠）・共有画面＋注釈・共同ホワイトボードを合成し、`AudioContext` → `MediaStreamAudioDestinationNode` で自分・他参加者・共有システム音声をミックスします（スピーカー出力 `audioCtx.destination` へは一切接続しないためエコー・二重入力が発生しません）。
  * 会議本体のカメラ／マイク／共有トラックは一切停止・変更せず、録画停止時は自モジュールが生成した Canvas 映像トラック・AudioContext・隠し `<video>`・タイマーのみを解放します。録画 OFF 時は合成タイマーを起動しないため平常時の CPU 負荷増はゼロです。
* **録画権限・参加者告知 (`server-php/api/SignalingService.php`, `src/App.tsx`):**
  * ホスト／共同ホストはセキュリティモーダルから `recording_permission`（`all` / `host_cohost` / `host_only`）および個別 `recording_allowed` を設定できます。禁止された参加者の `set_recording_status` は `403 RECORDING_RESTRICTED` で拒否されます。
  * 録画開始時に全参加者（途中参加者含む）へ `active_recorders` バナーで録画中であることと録画者名を表示します。※OS 独自録画や外部撮影の技術的防止は保証しません。
* **品質プリセット・実行時 MIME 検査・一時停止／再開 (`src/components/RecordingControlModal.tsx`, `src/media/platformMedia.ts`):**
  * 軽量（`960x540 @ 15fps / 1.2Mbps`）・標準（`1280x720 @ 24fps / 2.5Mbps`）・高画質（`1920x1080 @ 30fps / 4.5Mbps`）の 3 プリセットと、`MediaRecorder.isTypeSupported()` で実行時確認済みの形式（WebM / MP4）のみを提示し、拡張子と実データ形式を一致させます。
  * 2 秒チャンク逐次収集（Tauri デスクトップ版は逐次 Rust ディスク書き出し＋クラッシュ復旧、Web 版は 512 MiB ハード上限）および対応環境での一時停止／再開・経過時間表示を備えます。

---

## 2. 画面共有注釈・レーザーポインター・共同ホワイトボード（項目 02〜04, 13〜21）

* **正規化座標と表示領域変換 (`src/collab/collabBoardEngine.ts`):**
  * すべての座標はコンテンツ表示矩形（`computeContainedContentRect` によるレターボックス／ピラーボックス補正済み）内の正規化座標 `[0, 1]` で送受信するため、異なる解像度・画面比率・DPI・ズーム環境でも同じ位置に描画されます。
* **描画ツール・色／太さ／透明度・個人別 Undo/Redo・全消去世代管理:**
  * 8 ツール（ペン・蛍光ペン・直線・矢印・矩形・楕円・テキスト・消しゴム）＋一時表示のレーザーポインター（約 1.6 秒で自動フェード、32ms 間引き、履歴非混入、切断時即時消去）を提供します。
  * `undoSelf()` / `redoSelf()` は `authorPeerId === localPeerId` の操作のみを対象とし、他参加者の同時描画を巻き戻しません。全消去（`board_clear`）は `clearEpoch` を単調増加させ、遅延到着した旧世代ストロークの復活を拒否します。
* **保存・検証済みインポート:**
  * PNG 画像のローカル保存およびバージョン付き JSON（`format: "meetdx-board-json"`, `version: 1`）の入出力に対応します。JSON 読込時はサイズ上限（2 MiB）・スキーマ・座標範囲・ツール種別・Prototype Pollution キーを厳格検証し、テキスト描画は Canvas `fillText` のみを使用して XSS を防止します。
* **通信プロトコルと権限検証 (`crates/meetdx-core/src/protocol.rs`, `src/rtc/meetClient.ts`):**
  * 既存認証済み WebRTC DataChannel の `DataChannelMessage::CollabOp`（上限 64 KiB、`validate_dc_sender` で送信者なりすまし防止）を再利用します。受信側でも `roomId`・`targetId`・`boardEpoch`・`opId` 重複・120 ops/秒洪水制限・`annotation_permission`（`all` / `presenter_only` / `host_cohost` / `host_only` / `disabled`）を強制し、`authorPeerId` を認証済みトランスポート ID に束縛します。

---

## 3. ピン留め・発言者自動拡大・プレゼンターモード（項目 05〜07, 22, 23）

* **表示優先順位の固定 (`src/collab/layoutController.ts`):**
  1. **ローカルピン留め（最優先）:** 自分の画面のみに適用し他参加者の表示を変えません。対象参加者の退室時は自動解除します。
  2. **プレゼンターモード:** 共有画面またはホワイトボード表示時に、コンテンツ領域と発表者映像を見やすく配置します。
  3. **発言者自動拡大:** ON 閾値 `0.14`・OFF 閾値 `0.06`（ヒステリシス）・最低保持時間 `1800ms` により雑音や短い間でのちらつきを抑止し、ミュート中・退室済み参加者を除外します。
  4. **通常グリッド:** 上記非該当時の均等表示。
* **アクセシビリティ・タッチ対応 (`src/components/CollaborationOverlay.tsx`, `src/styles.css`):**
  * キーボードショートカット（`P`/`H`/`L`/`A`/`R`/`O`/`T`/`E`/`K`、`Ctrl+Z`/`Ctrl+Y`）は入力欄フォーカス時には奪いません。キャンバスは描画時に `touch-action: none` を設定し意図しないページスクロールを防止します。

---

## 4. v0.6.9 レビュー反映（P1-01 / P2-01〜P2-03）

* **P1-01（旧版参加者の原子的失効）:** 会議中に厳格モードや管理制限を強化した際、非対応旧版クライアント（`client_mc_version < 2`）を DB から即時失効させて正常参加者の一覧から除外し、`heartbeat` / `pollSignals` / `sendSignal` / `refreshIceCredentials` で `last_seen_at` を更新せず `426 CLIENT_UPGRADE_REQUIRED` を返します。
* **P2-01（ホスト復帰冪等キー固定）:** `App.tsx` で `(roomId, hostSecret)` に紐づく `hostRecoveryKeyRef` を再試行間で保持し、HTTP 応答消失後の再クリックでも重複ホストなく復帰します。
* **P2-02（画面共有システム音声の受信側遮断）:** `MeetClient.enforceReceiverMediaForPeer()` でマイク音声と画面共有システム音声を分離し、画面共有禁止時は映像・システム音声の両方を無効化します。
* **P2-03（認可リース復旧時のネットワークポリシー確認）:** `getMeetingPolicy` / `roomControl` に `policy_revision` を含め、`MeetClient` はネットワークポリシー確認完了前には認可停止状態を解除しません。


---

## 5. v0.10.20 Collaboration Stability ハードニング（P1 全 2 件・P2 全 8 件修正）

* **P1-01（ボード同期・置換の厳格な権限分離）:** `board_replace`（`importJsonString`）を状態同期（`snapshot_state` / `snapshot_chunk`）から分離し、ボード置換・JSON 読込には管理権限（`canPeerClearAll`）を必須化。描画禁止ピアからのスナップショットや未要求スナップショットは受信側で完全に拒否します。
* **P1-02（サーバー先行録画認可＆権限取り消し時自動停止）:** `toggleRecording()` はローカル録画開始前にサーバーの `setRecordingStatus(true)` で認可と告知を取得し、403 拒否や通信失敗時は録画を開始しません。録画中に権限が取り消された場合・認可リースが失効した場合は安全に自動停止して録画済みデータを保存し、告知バナーを更新します。
* **P2-01（チャンク分割スナップショット同期）:** 20 KiB 超のスナップショットを UTF-8 24 KiB 以下に自動分割（`snapshot_chunk` / `snapshot_ack`・最大 2 MiB・2,000 図形・欠落チャンク再送・タイムアウト）し、64 KiB DataChannel 上限を維持したまま大規模ホワイトボードを完全同期します。
* **P2-02（図形単位リビジョン＆トゥームストーン）:** 各図形に単調増加する `rev` を導入し、通信断中に発生した Undo / Redo / 個別消去を再接続スナップショット同期で確実に収束させます。
* **P2-03（LWW 同時全消去収束＆ページ単位消去分離）:** 全消去に決定論的ウォーターマーク `(epoch, clearId)` を採用し、複数管理者の同時全消去でも全参加者が同一世代へ収束。ページ単位の消去は別ウォーターマークで管理し他ページへ影響を与えません。
* **P2-04（DataChannel 確立・再接続イベント起点の同期）:** `onPeerDataChannelConnected` で接続・再接続完了時に即座にユニキャスト同期要求を送信し、未完了・欠落チャンクに対して有界リトライを行います。
* **P2-05（最大 32 人対応の全参加者合成レイアウト）:** 固定の 6 人／12 人上限を撤廃し、通常グリッドおよび共有画面／ホワイトボード併用時の多列サイドストリップで最大 32 人全員分の映像領域を自動確保します。
* **P2-06（リモート発言者の実音声レベル計測）:** `RemoteAudioLevelMonitor`（Web Audio `AnalyserNode`）および WebRTC `getStats()` `inbound-rtp` `audioLevel` の併用により、画面共有システム音声を除外した実リモート音声で発言者自動拡大を動作させます。
* **P2-07（実映像アスペクト比追従＆複数共有画面の完全分離）:** `VideoTile` から `videoWidth` / `videoHeight` を動的取得して注釈レイヤーへ渡し、共有ストリーム ID ごとに独立した `CollabBoardEngine` を管理します。
* **P2-08（ホワイトボードのページ同期＆個別閲覧モード）:** 衝突しないページ ID、ページ追加／選択／削除の LWW 同期、および「ページ同期 ON / 個別閲覧中」切替トグルを追加しました。


---

## 6. v0.10.20 Collaboration Reliability モジュール分割＆信頼性完成（P1 全 2 件・P2 全 6 件）

* **4 モジュール分離アーキテクチャ:** `src/collab/authz.ts`（権限制御）・`src/collab/state.ts`（トランザクション状態検証＆収束）・`src/collab/transfer.ts`（コンパクト符号化・チャンク・参加者別 ACK・複数応答管理）・`src/collab/collabBoardEngine.ts`（統合オーケストレータ）へ責務分離しました。
* **P1-01（他者図形の権限外削除を全経路で遮断）:** `shape_add` の事前削除／上書き禁止に加え、`snapshot_state` / `snapshot_chunk` マージ時でも作成者本人または管理権限者（`canPeerClearAll`）以外の他者図形 `deleted: true` 変更を完全に拒否します。
* **P1-02（録画認可中・開始中・録画中の全フェーズ強制停止）:** `RecordingController.forceCancelOrStopForPolicy()` と `App.tsx` の `recordingPolicyRevRef` / `recordingAuthInFlightRef` により、サーバー認可待機中・`starting` 中・`recording` 中のどのタイミングで権限取り消しや認可リース失効が発生しても確実にキャンセル／安全停止します。
* **P2-01（2 MiB 超高密度ボードの完全同期）:** ライブ同期スナップショットを量子化コンパクト表現（`compact_v1`・1/10,000 精度）で 24 KiB UTF-8 チャンク分割し、転送上限 16 MiB・最大 1,024 チャンクへ拡張（JSON ファイル読込の 2 MiB 上限は維持）。100 本×512 点（生 JSON 約 2.37 MiB）のボードも 64 KiB DataChannel 上限内でゼロ欠損同期します。
* **P2-02（削除済みページ・描画の復活防止）:** `deletedPages` トゥームストーンをスナップショットと `page_delete` で永続同期し、オフライン端末からの遅延操作や古いスナップショットによる削除済みページの復活を完全に防止します。
* **P2-03（ページ上限 20 件付近の同時追加収束）:** `reconcilePagesDeterministic()` により全ページを `(createdAtMs, id)` で決定論的ソート・上限超過分の同一淘汰を行い、19 ページからの同時追加でも全端末が同一の 20 ページへ収束します。
* **P2-04 / P2-05（参加者別 ACK・再送＆複数参加者同期応答管理）:** ブロードキャストチャンク転送は `ackedPeers` で管理し他参加者の完了 ACK で早期削除せず、同期要求も `respondedPeers` 付きで全参加者からの正当な応答をすべて受理します。
* **P2-06（スナップショット反映のトランザクション原子性）:** `validateAndStageSnapshot()` が全フィールド・全ページ・全図形を事前検証して一時領域へ構築し、100% 検証成功時のみ既存状態へ一括コミットします（`null` ページ等の不正データ受信時も既存状態を一切破壊しません）。


---

## 7. v0.10.20 Collaboration Integrity（P1 全 2 件・P2 全 6 件根本修正＆多シード決定論的収束）

* **P1-01（図形所有者の不変性＆全フィールド権限検証）:** 既存図形の `authorPeerId` を不変化し、スナップショットで所有者が偽装された場合はスナップショット全体を原子拒否。さらに `deleted` だけでなく `rev`・`deletedByPeerId`・`lastModifiedByPeerId` のすべての変更に `isAuthorizedShapeMutationInSnapshot()` と自己なりすまし防止（`localIssuedShapeRevs`）を適用しました。
* **P1-02（確定済み既存ページ・描画の保護）:** `reconcilePagesProtected()` により確定済み・描画ありの既存ページを保護し、非管理者による `createdAtMs` 偽装・上限超過時の既存ページ強制除外を完全に遮断しました。
* **P2-01（ホスト退室後の管理者操作再同期＆出所検証）:** `MeetingControlController.wasPeerEverBoardManager()`・`knownManagerPeerIds`・`clearByPeerId` / `deletedByPeerId` / `lastModifiedByPeerId`（および任意暗号検証フック `signOriginOp` / `verifyOriginProof`）により、ホスト退室後に一般参加者経由でリレーされた正当な図形削除・全消去・ページ削除を確実に復旧します。
* **P2-02（2,000 図形上限の半束決定論的収束）:** `(createdAtMs ASC, id ASC)` による結合半束演算 `reconcileShapesDeterministic()` を導入し、各端末が互いに異なる 2,000 図形を保持した状態から相互同期しても全端末が完全に同一の 2,000 図形へ収束。上限到達時は新規描画を制限し `collabShapeLimitReached` を案内します。
* **P2-03（同時ページ削除後の非トゥームストーン復旧ページ）:** 全ページ同時削除時に `deletedPages` キー集合の決定論的ハッシュから全端末同一の未使用 ID（`page_recovery_<hash12>`）を生成し、最低 1 ページの描画可能性と収束を両立しました。
* **P2-04（プロトコル能力ネゴシエーション＆v0.7.9 混在互換）:** `collab_hello` と `snapshot_request` で `capVersion` / `encodings` を交換し、旧版（v0.7.9 等）へは 2 MiB 以下なら標準 JSON チャンクへ自動フォールバック、2 MiB 超は `collabLegacyUpgradeRequired` で更新必要性を明示します。
* **P2-05（成功 ACK・失敗 NACK・総転送バイト数厳密検証）:** `receiveChunk()` で再構成後 UTF-8 バイト数と宣言 `totalBytes` の完全一致を検証し、デコード・権限・状態反映がすべて成功した場合のみ `complete: true` ACK を返却（失敗時は `complete: false, rejected: true` NACK を送信）。
* **P2-06（合成録画ストリームのホールド連動保護）:** `App.tsx` に `releaseCompositeSourceSafely()` と `deferredCompositeSourcesRef` を導入し、`allowImmediateTrackDisposal === false` の場合は `onRecordingHoldReleased(holdKey)` まで合成ストリームの破棄を遅延し、セッション照合により新録画への誤破棄を防止しました。


---

## 8. v0.10.20 Collaboration Trust（暗号学的操作出所証明・ハイブリッド信頼モデル・100 シード検証）

* **P1-01（サーバー認定 Schnorr 暗号証明によるリレー操作の厳格検証）:** 自社 PHP/SQLite 管理サーバーに `room_collab_keys` テーブルと `register_collab_key` コマンドを追加し、各参加者のエフェメラル Schnorr 公開鍵（IETF RFC 5114 2048-bit MODP / 256-bit 素数位数部分群・外部依存ゼロ）と `can_manage` 権限を会議単位で認定・永続配信します。第三者リレーの管理者操作・作成者操作は `(roomId, targetId, actor, roleAtOp, epoch, action, detail)` を束縛した暗号署名が一致しない限り Fail-Closed で拒否します。
* **P1-02（2,000 図形上限での確定済み描画保護）:** ライブ `shape_add` で 2,000 図形到達時の押し出しを全面禁止し、スナップショット統合の `reconcileShapesProtected()` でも確定済み図形を保護しつつ未確定競合から偽装可能な `createdAtMs` 依存を排除しました。
* **P2-01（20 ページ目同時追加＋即描画の収束＆描画退避）:** ローカル描画による未確定 20 ページ目の誤確定を廃止し、同時追加競合で淘汰された未確定ページ上のローカル描画を勝者 20 ページ目へ安全に移行します。
* **P2-02（共有ページ選択の LWW レジスタ分離）:** 共有ページ選択状態を純粋な LWW レジスタ `(rev, clock, targetPageId)` と決定論的射影 `projectEffectivePageId()` へ分離し、v0.7.13 で失敗した全 5 シード（38・47・52・56・92）を含む 100 シード（2〜32 人）すべてで完全収束します。
* **P2-03（同一リビジョン競合解決の完全統一）:** ライブ `shape_set_deleted` とスナップショット統合で同一の `compareShapeVersions(rev, deleted, originOpId, lastModifiedByPeerId)` を適用し、同時削除時の `deletedByPeerId`・`originOpId` を全端末で完全一致させます。
* **P2-04（NACK 後の自動再同期＆指数バックオフ復旧）:** `isRetryableSyncRejectionReason()` で一時障害と権限不備を分類し、一時障害時は有界再送（最大 3 回）と受信側指数バックオフ再同期を会議ライフタイム全体で実行、非再試行障害時は再送せず `collabSyncFailedNotice` で通知します。
* **P2-05（退室・待機室移動・再参加時の録画保護トラック維持）:** `RecordingController.forceStopDetached()` がアクティブな `holdKey` を返し、`cleanupCallResources()` が録画保存用 `deferredCompositeSourcesRef` を破棄せず `onRecordingHoldReleased(holdKey)` まで保護します。


---

## 9. v0.10.20 Collaboration Authorization（本人認証と管理者認可の完全分離・200 シード検証）

* **P1-01（本人認証と時間・対象スコープ付き管理者認可の分離）:** `room_collab_keys` を純粋な本人公開鍵（secp256k1 圧縮公開鍵 66 hex・署名 134 文字）のみへ簡素化し、永続 `canManage` フラグを撤廃しました。自社 PHP/SQLite サーバーに単調増加する `rooms.collab_authz_epoch`（共同管理者付与・剥奪・ホスト移譲で自動インクリメント）、`room_collab_receipts` テーブル、および `authorize_collab_op` コマンドを追加。権限取り消し前の正当な操作のみレシートにより再同期可能とし、取り消し後の新規署名は全経路で拒否します。
* **P1-02（初回同期時の署名・レシート検証必須化＆保留リプレイ）:** `state.ts` の `isFreshEmptyReceiver` 認可バイパスを全面削除。署名やレシートのない `clearEpoch: 50` 等の不正スナップショットは初回同期でも即座に拒否し、公開鍵・レシート到着前の正当なスナップショットは `deferredSnapshots` へ一時保留して到着後に自動反映します。
* **P2-01（新規図形の作成者＆内容出所証明）:** `addLocalShape()` で `(id, pageId, authorPeerId, boardEpoch, tool, color, width, opacity, points, text)` の決定的ダイジェストを secp256k1 Schnorr 署名した `createProof` を付与。リレーされた新規図形の作成者偽装・内容改ざんをすべて拒否します。
* **P2-02（2,000 図形上限の対称収束＋オーバーフロー保護アーカイブ）:** 対称結合半束 `reconcileShapesConvergent()`（管理者優先＋ハッシュ決定的順位・`createdAtMs` 非依存）により非管理者 2 端末の異なる 2,000 図形でも完全に同一の 2,000 図形へ収束させ、押し出された図形は `overflowArchiveById`（`getOverflowShapes()` / `exportOverflowJsonString()`）へ安全保護します。
* **P2-03（論理同期セッション ID による NACK 再送上限保証）:** `transferId` が更新されても `logicalSessionId` で再試行回数（最大 3 回）と総バイト予算を引き継ぎ、永続障害時の無限再送を防止します。
* **P2-04（画面共有プレゼンター限定レシート＆鍵登録リトライ通知）:** `authorize_collab_op` が画面共有者へ `screen:<streamId>` 限定の `role_at_op = 'presenter'` レシートを発行（`whiteboard` への流用不可）。`App.tsx` の `registerCollabKey` に 3 回リトライ＋失敗時通知（`collabKeyRegisterFailed`）を実装しました。


---

## 10. v0.10.20 Collaboration Authorization Stability（サーバー先行認可＆所有者照合・証跡ページネーション・退避 UI）

* **P1-01（サーバー側画面共有セッション所有者照合）:** `room_screen_shares` テーブルと `register_screen_share` / `end_screen_share` コマンドを導入し、クライアント申告フラグ `is_screen_presenter` を完全撤廃。`authorize_collab_op` はサーバー上の有効な所有者レコードと一致する場合のみ `presenter` レシートを発行します。
* **P1-02（サーバー先行認可＆受信側厳格レシート検証）:** `clearBoardAuthorized` / `deletePageAuthorized` / `eraseShapeByIdAuthorized` / `importJsonStringAuthorized` によりサーバー認可取得後にのみ破壊的状態変更・配信を実行。受信側も `requireReceiptForDirectOps: true` で直接・リレーを問わずレシートを検証します。
* **P2-01（256 件超レシートのカーソルページネーション＆個別 ID 取得）:** `get_collab_receipts` コマンド（`after_seq` / `limit` / `has_more` および `receipt_ids` 指定取得）と `collab_receipts_total` / `collab_receipts_latest_seq` を実装し、300 件以上の長時間会議でも全レシートを欠損なく取得可能にしました。
* **P2-02（未到着レシートと不正署名の明確分離）:** `verifyManagerOpInSnapshot` が署名の正当性を先に検証し、署名が正当でレシートのみ未到着の場合は `"missing_key_or_receipt"` として安全に保留しつつ `fetchCollabReceipts({ receiptIds })` で即時照会・再検証します。
* **P2-03（不変 `originPageId` と可変表示 `pageId` の分離）:** 作成署名（`createProof`）を不変の `originPageId` へ束縛し、20 ページ競合解決による図形移動後も第三者再同期で検証が通るようにしました。
* **P2-04（退避図形 UI・復元・メモリ上限・退室ガード）:** `CollaborationOverlay` に退避件数表示・JSON 保存・新規ページ復元ボタンを追加し、2,000 件メモリ上限と未保存退避図形がある場合の退室確認ダイアログを実装しました。
* **P2-05（権限変更に非依存な 2,000 図形保持順位）:** `reconcileShapesConvergent()` から現在の管理者権限依存を撤廃し、不変の `(hash(id | authorPeerId), id)` のみで全端末が同一集合へ収束する結合半束を確立しました。


---

## 11. v0.10.20 Collaboration Stability（保留ライブ操作保護・同時認可整合・300 件超履歴補完・一括復元＆無損失退避）

* **M20-01（P1: 保留ライブ操作の部分更新耐性）:** `deferLiveManagerOp` / `replayDeferredSnapshots` が鍵一覧のみの部分更新（`syncCertifiedPeerKeys`）で証跡待ち中のライブ操作を破棄しないよう修正し、鍵→証跡・証跡→鍵のどちらの順で到着しても全消去・削除が確実に反映されるようにしました。
* **M20-02（P2: 同時管理者操作の事前認可整合チェック）:** `clearBoardAuthorized`・`eraseShapeByIdAuthorized`・`deletePageAuthorized`・`importJsonStringAuthorized` で待機中のボード世代／ページ世代／リビジョン変動を検出し、認可済み内容と異なる操作を古いレシートで確定しないよう防止しました。
* **M20-03（P2: 連続取得カーソル分離＆一括／連鎖不足証跡取得）:** `CollabReceiptBackfillTracker` で欠落なく同期済みの `contiguousSeq` を最新 256 件の最大 `seq` から分離し、さらに `validateAndStageSnapshot` が不足する全鍵・全レシート ID を一括収集して連鎖リプレイ時にも自動要求するようにしました。
* **M20-04（P2: 信頼できる `shape_add_batch` 一括復元＆ACK 確認）:** `restoreOverflowShapesToNewPage()` を最大 25 図形／20 KiB 単位の `shape_add_batch`＋`shape_batch_ack`（欠損再送・3 秒タイムアウト再試行付き）へ刷新し、300 件以上の一括復元でも 120 ops/s 制限に抵触せず相手側へ全件到達します。
* **M20-05（P2: ホットキャッシュ上限＋無損失コンパクト退避スピルオーバー）:** ホット RAM キャッシュ（2,000 図形）を超過した未保存図形を黙って削除せず、コンパクト圧縮セグメント（ブラウザでは `sessionStorage` 連携 `OverflowStorageAdapter`）へ退避し、3 端末分断同期（6,000 図形）でも未保存図形を 1 件も失いません。
* **M20-06（P2: リロード／タブ終了・画面共有終了時の退避保護）:** `pageLeaveGuard` に `hasUnsavedCollabOverflow` を追加し、画面共有終了時には未保存退避データを `detachedOverflowArchives` へ退避して保存／破棄バナーを表示します。
* **M20-07（P2: 画面共有登録の状態機械＆自動再試行・認可前自己修復）:** `ScreenShareRegistrationController` により登録成功まで `registered` にせず最大 3 回再試行＋失敗通知を行い、共有者による注釈管理操作前にも未登録なら自動再登録します。


---

## 12. v0.10.20 Collaboration Vault & Mixed-Version Compatibility（退避整合性・参加者別 ACK・混在互換）

* **M22-01（保存失敗伝播＆読戻し検証・不完全 JSON の保存成功扱い防止）:** `OverflowStorageAdapter.writeSegment()` が `boolean` を返す仕様とし、`sessionStorage.setItem()` の失敗・読戻し不一致時は `inlineCompact` を保持。`exportOverflowPackage()` で全セグメントの可読性を検証し、欠損がある場合は `markOverflowExported()` を呼ばずエラー通知します。
* **M22-02（受信側上限到達時の全件退避＆正直な ACK）:** `shape_add_batch` 受信時に 2,000 件で早期打ち切りせず全件を `reconcileShapesConvergent()` へ通し、溢れた図形および押し出された既存図形をすべて退避アーカイブへ保全。上限超過が発生した場合は `complete: false, rejected: true, reason: "receiver_shape_limit_overflow"` を返して再同期を促します。
* **M22-03（参加者別 ACK 管理＆タイムアウト時の保護維持）:** `OutboundRestoreBatch` が `expectedPeers` 単位で ACK を追跡し、全参加者が完了するまで再送データを保持。全再送失敗・60 秒超過時は `status: "failed"` へ遷移して `onSyncError` を発火しつつ回収用 JSON に全図形を残します。
* **M22-04（部分復元後の未 ACK 図形の常時合成出力）:** `exportOverflowPackage()` が残存退避と未 ACK／失敗復元図形を常に ID 重複排除して合成します。
* **M22-05（強制終了・キック・待機室移動時の未保存退避引継ぎ＆ロビー／待機室回収 UI）:** `cleanupCallResources()` がエンジン破棄前にホワイトボード・全画面共有エンジンの未保存退避を同期保全し、ロビー・待機室・通話中の全画面からダウンロード可能にしました。
* **M22-06（終了画面共有の退避件数上限による無通知切捨て廃止）:** `.slice(-7)` による 8 件切捨てを撤廃し、個別ストレージキー＋インラインフォールバックで 9 件以上も全件保持します。
* **M22-07（能力バージョン 3 ＆ `shape_add_batch_v1` 交渉・v0.7.20 互換フォールバック）:** `COLLAB_CAPABILITY_VERSION = 3` と `features: ["shape_add_batch_v1"]` を導入し、v0.7.20 相当の旧版参加者へは `shape_add_batch` を送らず互換スナップショット同期（管理者の場合）または明示的な更新案内・単体フォールバックへ自動切替します。


---

## 13. v0.10.20 Collaboration Recovery UI & Fallback Contract Alignment（回収 UI・通知整合・旧版転送契約統一）

* **M24-01（未 ACK／失敗復元バッチ単独時の回収保存 UI 表示）:** `CollabBoardEngine.getOverflowRecoveryStatus()` を追加し、`CollaborationOverlay` の回収バー表示を未復元退避件数だけでなく未 ACK・失敗復元バッチ（`hasPendingOrFailed` / `hasUnsavedOverflow`）にも連動させました。未復元退避が 0 件でも「退避データ保存」ボタンを表示し、「退避を復元」ボタンのみを無効化します。
* **M24-02（ローカル復元と共有失敗の分離通知＆更新案内の刷新）:** `restoreOverflowShapesToNewPage()` が `syncStatus`（`"synced" | "pending" | "partial_failed" | "failed"`）・`failedPeers`・`legacyUpgradeRequired` を明示返却し、`CollaborationOverlay` が失敗時に通常の復元成功通知で上書きせず「ローカル復元済み・一部参加者へ未同期／最新版更新必要」を明示表示します。旧版更新案内の固定文字列 `v0.7.12` も現行バージョン基準へ刷新しました。
* **S24-C1（旧版向け復元と `snapshot_ack` の厳密な転送セッション紐付け）:** `OutboundRestoreBatch.legacyFallbackSessionByPeer` に各旧版参加者向けフォールバック転送の `logicalSessionId` を記録し、同一相手との別スナップショット完了 ACK で復元バッチが誤完了しないよう分離しました。
* **S24-C2（20 KiB 以下の小規模旧版フォールバックに対する強制チャンク ACK 契約）:** 管理者による旧版フォールバック送信時に `transmitSnapshot(..., { forceChunked: true })` を指定し、20 KiB 以下の小規模スナップショットでも必ず `snapshot_chunk` → `snapshot_ack` の完了契約を通るように統一しました。
* **M24-03（新規退避エントリ破棄時の `sessionStorage` 残留キー完全削除）:** `clearDetachedOverflowStorageKeys()` が `entry.storageKey` の有無にかかわらず `entry.id` から導出される個別キーも必ず削除し、孤立ペイロード残留を 0 バイトにしました。


---

## 14. v0.10.20 Collaboration Legacy Dispatch & Transfer Lifecycle（旧版単発送信保護・17〜32人有界キュー・遅延ACK完結）

* **M26-01（非管理者の旧版向け少量復元における送信失敗保護＆未確認ステータス分離）:** 100 件以下の単発 `shape_add` 送信で `emitWire()` の戻り値を全件集約し、`false` が 1 件でもあれば `failedPeers`・`failed` バッチ・回収 JSON 保護・`onSyncError` 通知を維持します。全件送信受付された場合も自動 ACK 不在のため `syncStatus: "dispatched_unconfirmed"` として適用完了済みの `"synced"` と区別します。
* **M26-02（17〜32 人旧版向け復元の保護キャッシュ＆最大 12 並行有界キュー）:** `OutboundChunkTransfer.protectedForRestore` により進行中の復元フォールバック転送を通常の 16 件 LRU キャッシュ整理から保護しつつ、`OutboundRestoreBatch.queuedLegacyPeers` で同時送信数を最大 12 宛先へ制限。ACK・失敗・切断のたびに次宛先を自動送出し、17 人以上（上限 32 人）でも ACK 前に転送記録が消失しません。
* **S26-C2（一時保留スナップショットの `deferred: true` 応答＆後着認可時の遅延完了 ACK）:** 鍵・証跡待ちで保留したチャンクスナップショットは `rejected: true` ではなく `deferred: true` を返して送信側リースを延長し、`replayDeferredSnapshots()` での適用成功時に元の `transferId` へ `complete: true` ACK を返送します（旧版 v0.7.20 の `missing_key_or_receipt` 応答にも 2 秒遅延リトライで対応）。
* **S26-P3-01（完全引き継ぎ後の元 `meetdx_ovf_*` スピルキー自動解放）:** `CollabBoardEngine.disposeOverflowStorage()` を新設し、画面共有終了・会議終了時に `pkg.complete === true` で退避バナーへ引き継ぎ完了した後、元エンジン所有の `meetdx_ovf_*` 外部セグメントを解放します。


---

## 15. v0.10.20 Collaboration Failure Recovery & Retry Lifecycle（送信枠解放・不完全引き継ぎ再回収・旧版再送上限制御）

* **M27-01（期限切れ復元バッチからの送信枠解放と回収データ保持の分離）:** `OutboundRestoreBatch` に実転送 ID マップ `legacyFallbackTransferIdByPeer` と収束判定 `settleOutboundRestoreBatch()` を導入し、`countActiveLegacyFallbackTransfers()` が `pending` バッチかつキャッシュ上に生存中の実転送のみを計数するよう修正しました。30 秒の転送期限切れ・60 秒のバッチ期限切れで送信枠と不要転送を確実に解放し、待機中の旧版宛先および後続復元が詰まらず進行しつつ、回収用図形データはそのまま保持されます。
* **M27-02（不完全引き継ぎ後の読込み復旧に対する保存 UI 再回収）:** `OverflowExportPackage.unreadableSpillSegments` と `DetachedOverflowArchiveEntry.pendingSpillSegments` に未読込の `meetdx_ovf_*` セグメント記述を保持し、保存ボタン再実行時に `rehydrateDetachedOverflowEntry()` が元のストレージ領域を再読込して完全な回収 JSON を再構築します。完全保存または明示破棄が成立した時点で元の `meetdx_ovf_*` キーも清掃します。
* **S27-C2（旧版 `missing_key_or_receipt` 再送の永続カウンタ分離＆総送信量・最大 3 回制限）:** 再送予約時刻（`deferredLegacyRetryAtByPeer`）と試行回数・総送信量（`deferredLegacyRetryCountByPeer` / `deferredLegacyBytesSentByPeer`）を分離し、旧転送を即座に解放しつつ最大 3 回（初回含め計 4 転送）・総送信量上限を厳密に適用します。


---

## 16. v0.10.20 Collaboration Ownership Isolation & Mixed-Batch Convergence（所有権分離・項目別救出・混在収束統一）

* **M28-01（エンジン世代別スピルキー分離＆所有権・図形 ID ダイジェスト検証）:** 各 `CollabBoardEngine` にモジュール連番付きの一意な `engineInstanceId` を付与し、`meetdx_ovf_<room>_<target>_<engineInstanceId>_<seq>` で同一会議再参加時のキー衝突を防止しました。さらに外部スピルデータを `meetdx-spill-segment-v1` エンベロープ（`ownerId`・`segmentId`・`roomId`・`targetId`・`shapeIdsDigest`）で保護し、再読込および削除の両方で所有権とダイジェスト一致を厳密検証するため、他世代データの混入や稼働中エンジンの退避削除が起こりません。
* **M28-02（回収一覧の項目別独立救出）:** `partitionDetachedOverflowForSave()` を新設し、回収一覧に不完全な項目が含まれていても、完全な別項目を即座にダウンロード・個別清掃し、不完全な項目のみを保護継続して `collabExportedOverflowPartial` で件数を明示通知します。
* **M28-03（新旧混在復元バッチの参加者別失敗収束＆共通リトライ予算）:** 新方式側の再送枯渇・`shape_batch_ack` 拒否／完了のいずれでもバッチ全体を強制終了せず、参加者単位の失敗・完了を記録して `settleOutboundRestoreBatch()` へ統一しました。待機中の旧版宛先キューが最後まで送出され、終端バッチに未処理キューが残らないほか、旧版保留 NACK と通常 NACK で論理セッション単位の最大 3 回・総送信量予算を共有します。
